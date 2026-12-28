// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed MISA 5-catalog .xlsx parser (#13401).
// Runs strictly inside crove-extract (T12 sandbox boundary): reads a base64 .xlsx envelope via readFirstSheet(),
// so ZIP-bomb/CRC guards, XXE/DOCTYPE guards, and the O(n) <row r="0"> normalizer all run before parsing.
// Detects which of the 5 catalog slots (partners, items, units, accounts, general_ledger) the headers match
// and refuses mismatched slot uploads cleanly. Amounts stay as exact decimal strings (never JS floats).
import {
  EXTRACT_LIMITS,
  zMisaCatalogRequestEnvelope,
  type MisaCatalogParsedRow,
  type MisaCatalogResult,
  type MisaCatalogSlot,
} from '@ludy/extract-contract';
import { Decimal } from '@ludy/l10n-vn';
import { readFirstSheet, serialToDate, type Sheet, type SheetCell, type XlsxLimits } from './xlsx.ts';

export class MisaCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MisaCatalogError';
  }
}

const MISA_CATALOG_LIMITS: XlsxLimits = {
  maxPartBytes: 24 * 1024 * 1024,
  maxTotalBytes: 36 * 1024 * 1024,
  maxRows: EXTRACT_LIMITS.maxMisaCatalogRows + 20,
  maxColumns: 64,
  maxCellChars: 500,
  truncateRows: true,
  repairMalformedRows: true,
};

const SLOT_LABELS: Readonly<Record<MisaCatalogSlot, string>> = {
  partners: 'NCC/KH (partners)',
  items: 'Vật tư hàng hóa (items)',
  units: 'Đơn vị tính (units)',
  accounts: 'Hệ thống tài khoản (accounts)',
  general_ledger: 'Sổ nhật ký chung (general_ledger)',
};

const MAX_HEADER_SCAN_ROWS = 15;
const MAX_MISA_CATALOG_BYTES = EXTRACT_LIMITS.maxMisaCatalogBytes;
const MAX_MISA_CATALOG_MIB = MAX_MISA_CATALOG_BYTES / (1024 * 1024);
const PLAIN_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const SCIENTIFIC_DECIMAL_RE = /^-?\d+(?:\.\d+)?[eE][+-]?\d{1,3}$/;
const MAX_DECIMAL_EXPONENT = 30;
const MAX_AMOUNT_CHARS = 40;
const MAX_MANTISSA_SIGNIFICANT_DIGITS = 40;

// Remove Vietnamese diacritics and collapse whitespace for resilient header matching.
function foldHeader(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, (ch) => (ch === 'đ' ? 'd' : 'D'))
    .toLowerCase()
    .replace(/[*():]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cellText(cell: SheetCell | undefined, date1904: boolean): string {
  if (!cell) return '';
  if (cell.kind === 'date') {
    return serialToDate(cell.value, date1904) ?? cell.value;
  }
  if (cell.kind === 'number' && cell.pad && /^\d+$/.test(cell.value)) {
    return cell.value.padStart(cell.pad, '0');
  }
  return cell.value.replace(/\s+/g, ' ').trim();
}

function normalizeDecimalAmount(cell: SheetCell | undefined): string | null {
  if (!cell) return null;
  const cleaned = cell.value.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  // Numeric Excel cell: Excel stores raw invariant decimal digits or scientific notation (never locale thousands separators).
  if (cell.kind === 'number') {
    if (PLAIN_DECIMAL_RE.test(cleaned)) {
      return cleaned.length <= MAX_AMOUNT_CHARS ? cleaned : null;
    }
    if (SCIENTIFIC_DECIMAL_RE.test(cleaned)) {
      const [mantissa = '', expStr = '0'] = cleaned.split(/[eE]/);
      const sigDigits = mantissa.replace(/^-/, '').replace('.', '').replace(/^0+/, '').length;
      const exp = Number(expStr);
      if (!Number.isFinite(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT || sigDigits > MAX_MANTISSA_SIGNIFICANT_DIGITS) {
        return null;
      }
      const parsed = new Decimal(cleaned);
      if (!parsed.isFinite()) return null;
      const fixed = parsed.isZero() ? '0' : parsed.toFixed();
      return fixed.length <= MAX_AMOUNT_CHARS ? fixed : null;
    }
    return null;
  }
  // Text cell: Vietnamese thousands grouping ("15.000", "1.250.000,50") takes precedence over plain dot decimal.
  if (/^-?[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/.test(cleaned)) {
    return cleaned.replace(/\./g, '').replace(',', '.');
  }
  // English thousands grouping ("1,250,000", "1,250,000.50")
  if (/^-?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(cleaned)) {
    return cleaned.replace(/,/g, '');
  }
  // Single comma decimal ("123,45")
  if (/^-?\d+,\d{1,4}$/.test(cleaned)) {
    return cleaned.replace(',', '.');
  }
  // Plain ungrouped integer or decimal with 1-2/4+ fractional digits (3 digits after dot is ambiguous in text).
  if (/^-?\d+$/.test(cleaned)) return cleaned;
  if (/^-?\d+\.\d{1,2}$/.test(cleaned) || /^-?\d+\.\d{4,}$/.test(cleaned)) return cleaned;
  return null;
}

function findColumn(
  headers: ReadonlyMap<number, string>,
  aliases: readonly string[],
  exclude: readonly number[] = [],
  exactOnly = false,
): number | null {
  // Pass 1: exact normalized header match (highest precision).
  for (const [col, h] of headers) {
    if (exclude.includes(col)) continue;
    if (aliases.includes(h)) return col;
  }
  if (exactOnly) return null;
  // Pass 2: bounded substring match only for multi-word unambiguous aliases (>= 6 chars).
  for (const [col, h] of headers) {
    if (exclude.includes(col)) continue;
    if (aliases.some((alias) => alias.length >= 6 && alias.includes(' ') && h.includes(alias))) return col;
  }
  return null;
}

interface DetectedHeader {
  slot: MisaCatalogSlot;
  headerRowIndex: number;
  score: number;
  columns: {
    code: number | null;
    name: number | null;
    taxCode: number | null;
    address: number | null;
    unit: number | null;
    warehouseCode: number | null;
    stockAccount: number | null;
    parentCode: number | null;
    entryDate: number | null;
    voucherNo: number | null;
    debitAccount: number | null;
    creditAccount: number | null;
    amount: number | null;
  };
}

function countMatchedColumns(cols: ReadonlyArray<number | null>): number {
  let count = 0;
  for (const col of cols) {
    if (col !== null) count += 1;
  }
  return count;
}

function matchHeaderRow(
  headers: ReadonlyMap<number, string>,
  rawHeaders: ReadonlyMap<number, string>,
  headerRowIndex: number,
): DetectedHeader | null {
  const partnerCode = findColumn(headers, ['ma doi tuong', 'ma nha cung cap', 'ma ncc', 'ma khach hang', 'ma kh', 'partner code']);
  const partnerName = findColumn(headers, ['ten doi tuong', 'ten nha cung cap', 'ten ncc', 'ten khach hang', 'ten kh', 'partner name']);
  const taxCode = findColumn(headers, ['ma so thue', 'mst', 'tax code']);
  const address = findColumn(headers, ['dia chi', 'address']);

  const itemCode = findColumn(headers, ['ma hang', 'ma vat tu', 'ma vthh', 'ma dich vu', 'item code']);
  const itemName = findColumn(headers, ['ten hang', 'ten vat tu', 'ten vthh', 'ten dich vu', 'item name']);
  const unit = findColumn(headers, ['don vi tinh', 'ma don vi tinh', 'ten don vi tinh', 'dvt', 'unit']);
  const warehouseCode = findColumn(headers, ['ma kho', 'kho ngam dinh', 'kho', 'warehouse']);
  const stockAccount = findColumn(headers, ['tk kho', 'tk vat tu', 'stock account']);

  const accountCode = findColumn(headers, ['so tai khoan', 'ma tai khoan', 'so tk', 'account code']);
  const accountName = findColumn(headers, ['ten tai khoan', 'ten tk', 'account name']);
  const parentCode = findColumn(headers, ['tk tong hop', 'tai khoan tong hop', 'tk cha', 'parent code']);

  const entryDate = findColumn(headers, ['ngay hach toan', 'ngay ghi so', 'ngay chung tu', 'entry date']);
  const voucherNo = findColumn(headers, ['so chung tu', 'so hieu chung tu', 'voucher no']);
  const debitAccount = findColumn(headers, ['tk no', 'tai khoan no', 'debit account']);
  const creditAccount = findColumn(headers, ['tk co', 'tai khoan co', 'credit account']);
  const amount = findColumn(headers, ['so tien', 'phat sinh no', 'phat sinh', 'amount']);

  // Priority: general_ledger > accounts > items > partners > units (most specific header set first).
  if (debitAccount !== null && creditAccount !== null && amount !== null && (entryDate !== null || voucherNo !== null)) {
    const description = findColumn(headers, ['dien giai', 'noi dung', 'description']);
    return {
      slot: 'general_ledger',
      headerRowIndex,
      score: 50 + countMatchedColumns([entryDate, voucherNo, debitAccount, creditAccount, amount, description]),
      columns: {
        code: voucherNo,
        name: description,
        taxCode: null,
        address: null,
        unit: null,
        warehouseCode: null,
        stockAccount: null,
        parentCode: null,
        entryDate,
        voucherNo,
        debitAccount,
        creditAccount,
        amount,
      },
    };
  }

  if (accountCode !== null && accountName !== null) {
    return {
      slot: 'accounts',
      headerRowIndex,
      score: 40 + countMatchedColumns([accountCode, accountName, parentCode]),
      columns: {
        code: accountCode,
        name: accountName,
        taxCode: null,
        address: null,
        unit: null,
        warehouseCode: null,
        stockAccount: null,
        parentCode,
        entryDate: null,
        voucherNo: null,
        debitAccount: null,
        creditAccount: null,
        amount: null,
      },
    };
  }

  if (itemCode !== null && itemName !== null) {
    return {
      slot: 'items',
      headerRowIndex,
      score: 30 + countMatchedColumns([itemCode, itemName, unit, warehouseCode, stockAccount]),
      columns: {
        code: itemCode,
        name: itemName,
        taxCode: null,
        address: null,
        unit,
        warehouseCode,
        stockAccount,
        parentCode: null,
        entryDate: null,
        voucherNo: null,
        debitAccount: null,
        creditAccount: null,
        amount: null,
      },
    };
  }

  if (partnerCode !== null && partnerName !== null) {
    return {
      slot: 'partners',
      headerRowIndex,
      score: 20 + countMatchedColumns([partnerCode, partnerName, taxCode, address]),
      columns: {
        code: partnerCode,
        name: partnerName,
        taxCode,
        address,
        unit: null,
        warehouseCode: null,
        stockAccount: null,
        parentCode: null,
        entryDate: null,
        voucherNo: null,
        debitAccount: null,
        creditAccount: null,
        amount: null,
      },
    };
  }

  // Require exact header matches (and reject metadata notes like "Đơn vị tính: đồng" containing ':')
  // so a sheet note row above the real table never preempts a full header row.
  const unitCode = findColumn(headers, ['ma don vi tinh', 'ma dvt', 'unit code'], [], true);
  const unitName = findColumn(
    headers,
    ['ten don vi tinh', 'don vi tinh', 'dvt', 'unit'],
    unitCode !== null ? [unitCode] : [],
    true,
  );
  const unitCodeValid = unitCode !== null && !(rawHeaders.get(unitCode) ?? '').includes(':');
  const unitNameValid = unitName !== null && !(rawHeaders.get(unitName) ?? '').includes(':');
  const resolvedUnitCode = unitCodeValid ? unitCode : null;
  const resolvedUnitName = unitNameValid ? unitName : null;
  if (resolvedUnitCode !== null || resolvedUnitName !== null) {
    const bothMatched = resolvedUnitCode !== null && resolvedUnitName !== null;
    return {
      slot: 'units',
      headerRowIndex,
      score: bothMatched ? 15 + 2 : 5,
      columns: {
        code: resolvedUnitCode ?? resolvedUnitName,
        name: resolvedUnitName ?? resolvedUnitCode,
        taxCode: null,
        address: null,
        unit: resolvedUnitName ?? resolvedUnitCode,
        warehouseCode: null,
        stockAccount: null,
        parentCode: null,
        entryDate: null,
        voucherNo: null,
        debitAccount: null,
        creditAccount: null,
        amount: null,
      },
    };
  }

  return null;
}

function detectHeader(sheet: Sheet): DetectedHeader | null {
  const limit = Math.min(sheet.rows.length, MAX_HEADER_SCAN_ROWS);
  let best: DetectedHeader | null = null;
  for (let i = 0; i < limit; i += 1) {
    const row = sheet.rows[i];
    if (!row) continue;
    const rawHeaders = new Map<number, string>();
    const folded = new Map<number, string>();
    for (const [col, cell] of row.cells) {
      const raw = cellText(cell, sheet.date1904);
      const value = foldHeader(raw);
      if (value) {
        rawHeaders.set(col, raw);
        folded.set(col, value);
      }
    }
    const matched = matchHeaderRow(folded, rawHeaders, i);
    if (matched && (best === null || matched.score > best.score)) {
      best = matched;
    }
  }
  return best;
}

function optSlice(value: string, max: number): string | null {
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function decodeBase64Strict(encoded: string): Uint8Array {
  const clean = encoded.replace(/\s+/g, '');
  if (clean.length > EXTRACT_LIMITS.maxMisaCatalogRequestBytes) {
    throw new MisaCatalogError(`Dữ liệu tệp Excel danh mục MISA vượt quá giới hạn ${MAX_MISA_CATALOG_MIB} MB`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new MisaCatalogError('Dữ liệu tệp Excel mã hóa base64 không hợp lệ');
  }
  const buf = Buffer.from(clean, 'base64');
  if (buf.byteLength === 0) throw new MisaCatalogError('Tệp Excel danh mục MISA rỗng');
  if (buf.byteLength > MAX_MISA_CATALOG_BYTES) {
    throw new MisaCatalogError(`Tệp Excel danh mục MISA vượt quá giới hạn ${MAX_MISA_CATALOG_MIB} MB`);
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function readMisaCatalogBytes(bytes: Uint8Array, expectedSlot: MisaCatalogSlot): MisaCatalogResult {
  const sheet = readFirstSheet(bytes, MISA_CATALOG_LIMITS);
  const detected = detectHeader(sheet);
  if (!detected) {
    throw new MisaCatalogError(
      `Không nhận diện được cấu trúc tiêu đề MISA cho danh mục ${SLOT_LABELS[expectedSlot]}`,
    );
  }
  if (detected.slot !== expectedSlot) {
    throw new MisaCatalogError(
      `Tệp tải lên không khớp danh mục: đang chọn ${SLOT_LABELS[expectedSlot]} nhưng tệp có cấu trúc ${SLOT_LABELS[detected.slot]}`,
    );
  }

  const rows: MisaCatalogParsedRow[] = [];
  let skippedCount = 0;
  let truncated = Boolean(sheet.truncated);
  const cols = detected.columns;

  for (let i = detected.headerRowIndex + 1; i < sheet.rows.length; i += 1) {
    const row = sheet.rows[i];
    if (!row) continue;
    const get = (col: number | null): string => (col === null ? '' : cellText(row.cells.get(col), sheet.date1904));
    const code = get(cols.code).slice(0, 120);
    const amount = cols.amount !== null ? normalizeDecimalAmount(row.cells.get(cols.amount)) : null;

    if (expectedSlot === 'general_ledger') {
      const debit = optSlice(get(cols.debitAccount), 40);
      const credit = optSlice(get(cols.creditAccount), 40);
      if (!code && !debit && !credit) {
        skippedCount += 1;
        continue;
      }
      if (!debit || !credit || amount === null) {
        skippedCount += 1;
        continue;
      }
    } else if (!code) {
      skippedCount += 1;
      continue;
    }

    if (rows.length >= EXTRACT_LIMITS.maxMisaCatalogRows) {
      truncated = true;
      break;
    }

    rows.push({
      rowNo: row.rowNo,
      code: code || `NKC-${row.rowNo}`,
      name: optSlice(get(cols.name), 500),
      taxCode: optSlice(get(cols.taxCode), 40),
      address: optSlice(get(cols.address), 500),
      unit: optSlice(get(cols.unit), 100),
      warehouseCode: optSlice(get(cols.warehouseCode), 60),
      stockAccount: optSlice(get(cols.stockAccount), 40),
      parentCode: optSlice(get(cols.parentCode), 40),
      entryDate: optSlice(get(cols.entryDate), 20),
      voucherNo: optSlice(get(cols.voucherNo), 80),
      debitAccount: optSlice(get(cols.debitAccount), 40),
      creditAccount: optSlice(get(cols.creditAccount), 40),
      amount,
    });
  }

  return {
    ok: true,
    kind: 'misa_catalog',
    slot: expectedSlot,
    detectedSlot: detected.slot,
    sheetName: sheet.name.slice(0, 200),
    rows,
    skippedCount,
    truncated,
  };
}

export function readMisaCatalog(envelopeBytes: Uint8Array): MisaCatalogResult {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(envelopeBytes));
  } catch {
    throw new MisaCatalogError('Yêu cầu nhập danh mục MISA không phải JSON hợp lệ');
  }
  const envelope = zMisaCatalogRequestEnvelope.safeParse(parsedJson);
  if (!envelope.success) {
    throw new MisaCatalogError('Tham số nhập danh mục MISA không hợp lệ');
  }
  const xlsxBytes = decodeBase64Strict(envelope.data.xlsxBase64);
  return readMisaCatalogBytes(xlsxBytes, envelope.data.expectedSlot);
}
