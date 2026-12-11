// SPDX-License-Identifier: AGPL-3.0-only
// Tier 1 deterministic Vietnamese/English header & description mapper for custom Excel export templates (Wave 68b, #8066).
// Runs 100% locally with AI OFF, maps tokens strictly onto the closed EXPORT_FIELD_KEYS_BY_VOUCHER_KIND catalog,
// preserves user custom headers, deduplicates fieldKeys, infers dateFormat, and sanitizes Excel sheetName.
import {
  EXPORT_FIELD_KEYS_BY_VOUCHER_KIND,
  EXPORT_TEMPLATE_MAX_COLUMNS,
  type CanonicalVoucherFieldKey,
  type ExportTemplateColumn,
  type ExportTemplateDateFormat,
  type ExportTemplateVoucherKind,
} from '@ludy/kernel-contract';

export interface DeterministicExportTemplateSuggestInput {
  voucherKind: ExportTemplateVoucherKind;
  prompt: string;
}

export interface DeterministicExportTemplateSuggestResult {
  sheetName: string;
  dateFormat: ExportTemplateDateFormat;
  columns: ExportTemplateColumn[];
  matchedCount: number;
  unmatchedTokens: string[];
}

interface CatalogEntry {
  readonly fieldKey: CanonicalVoucherFieldKey;
  readonly defaultHeader: string;
  readonly aliases: readonly string[];
}

// Closed synonym catalog over CANONICAL_VOUCHER_FIELD_KEYS (excluding 'static' from auto-match).
// Aliases are pre-normalized (lowercase, ASCII, no diacritics).
export const EXPORT_FIELD_CATALOG: readonly CatalogEntry[] = [
  {
    fieldKey: 'invoice.date',
    defaultHeader: 'Ngày hóa đơn',
    aliases: [
      'ngay hoa don',
      'ngay hd',
      'ngay lap hoa don',
      'ngay lap hd',
      'invoice date',
      'invoicedate',
      'inv date',
    ],
  },
  {
    fieldKey: 'invoice.series',
    defaultHeader: 'Ký hiệu hóa đơn',
    aliases: [
      'ky hieu hoa don',
      'ky hieu hd',
      'mau so ky hieu',
      'ky hieu',
      'invoice series',
      'invoiceseries',
      'inv series',
      'series',
      'serial',
    ],
  },
  {
    fieldKey: 'invoice.number',
    defaultHeader: 'Số hóa đơn',
    aliases: [
      'so hoa don',
      'so hd',
      'shd',
      'hoa don',
      'invoice number',
      'invoice no',
      'invoiceno',
      'inv no',
      'inv number',
    ],
  },
  {
    fieldKey: 'entryDate',
    defaultHeader: 'Ngày hạch toán',
    aliases: [
      'ngay hach toan',
      'ngay chung tu',
      'ngay ct',
      'ngay ghi so',
      'ngay thu chi',
      'ngay phieu',
      'entry date',
      'posting date',
      'voucher date',
      'doc date',
      'docdate',
      'document date',
      'ngay',
      'date',
    ],
  },
  {
    fieldKey: 'voucherNo',
    defaultHeader: 'Số chứng từ',
    aliases: [
      'so chung tu',
      'so ct',
      'ma chung tu',
      'so phieu',
      'so phieu thu',
      'so phieu chi',
      'voucher number',
      'voucher no',
      'voucherno',
      'doc number',
      'doc no',
      'docno',
      'document no',
      'ref no',
    ],
  },
  {
    fieldKey: 'party.taxCode',
    defaultHeader: 'Mã số thuế',
    aliases: [
      'ma so thue ncc',
      'ma so thue khach hang',
      'ma so thue kh',
      'ma so thue doi tuong',
      'ma so thue nguoi ban',
      'ma so thue nguoi mua',
      'ma so thue',
      'mst ncc',
      'mst khach hang',
      'mst kh',
      'mst nguoi ban',
      'mst nguoi mua',
      'mst',
      'tax code',
      'taxcode',
      'tax id',
      'vat id',
      'tin',
    ],
  },
  {
    fieldKey: 'party.address',
    defaultHeader: 'Địa chỉ',
    aliases: [
      'dia chi nha cung cap',
      'dia chi ncc',
      'dia chi khach hang',
      'dia chi kh',
      'dia chi doi tuong',
      'dia chi',
      'party address',
      'vendor address',
      'supplier address',
      'customer address',
      'address',
    ],
  },
  {
    fieldKey: 'party.name',
    defaultHeader: 'Tên đối tượng',
    aliases: [
      'ten nha cung cap',
      'nha cung cap',
      'ten ncc',
      'ncc',
      'ten nguoi ban',
      'nguoi ban',
      'don vi ban',
      'ten khach hang',
      'khach hang',
      'ten kh',
      'nguoi mua',
      'don vi mua',
      'ten doi tuong',
      'doi tuong',
      'ten cong ty',
      'vendor name',
      'vendorname',
      'vendor',
      'supplier name',
      'suppliername',
      'supplier',
      'customer name',
      'customername',
      'customer',
      'party name',
      'partyname',
      'party',
      'counterparty',
      'company name',
      'companyname',
    ],
  },
  {
    fieldKey: 'personName',
    defaultHeader: 'Người nộp/nhận',
    aliases: [
      'nguoi nop nhan',
      'nguoi nop tien',
      'nguoi nhan tien',
      'nguoi giao dich',
      'nguoi nop',
      'nguoi nhan',
      'ho ten nguoi nop',
      'ho ten nguoi nhan',
      'person name',
      'personname',
      'person',
      'payer',
      'payee',
    ],
  },
  {
    fieldKey: 'vatAccount',
    defaultHeader: 'TK thuế GTGT',
    aliases: [
      'tai khoan thue gtgt',
      'tai khoan thue',
      'tk thue gtgt',
      'tk thue',
      'tk vat',
      'vat account',
      'tax account',
      'taxaccount',
    ],
  },
  {
    fieldKey: 'vat.otherRate',
    defaultHeader: 'Tỷ lệ thuế khác',
    aliases: [
      'ty le thue khac',
      'thue suat khac',
      'other vat rate',
      'other tax rate',
      'other rate',
    ],
  },
  {
    fieldKey: 'vat.code',
    defaultHeader: '% thuế GTGT',
    aliases: [
      '% thue gtgt',
      '% thue',
      '% vat',
      'thue suat gtgt',
      'thue suat',
      'ty suat thue',
      'muc thue',
      'vat rate',
      'vat code',
      'tax rate',
      'taxrate',
    ],
  },
  {
    fieldKey: 'vatAmount',
    defaultHeader: 'Tiền thuế GTGT',
    aliases: [
      'tien thue gtgt',
      'tien thue',
      'thue gtgt',
      'tien vat',
      'vat amount',
      'tax amount',
      'taxamount',
      'vat',
      'gtgt',
    ],
  },
  {
    fieldKey: 'line.debitAccount',
    defaultHeader: 'TK Nợ',
    aliases: [
      'tai khoan no',
      'tk chi phi tk kho',
      'tk tien chi phi no',
      'tk chi phi',
      'tk kho',
      'tk no',
      'debit account',
      'debitaccount',
      'dr account',
      'debit',
    ],
  },
  {
    fieldKey: 'line.creditAccount',
    defaultHeader: 'TK Có',
    aliases: [
      'tai khoan co',
      'tk cong no tk tien',
      'tk doanh thu co',
      'tk cong no',
      'tk doanh thu',
      'tk co',
      'credit account',
      'creditaccount',
      'cr account',
      'credit',
    ],
  },
  {
    fieldKey: 'line.lineNo',
    defaultHeader: 'STT',
    aliases: [
      'stt dong',
      'so thu tu',
      'stt',
      'line number',
      'line no',
      'lineno',
      'row no',
    ],
  },
  {
    fieldKey: 'line.description',
    defaultHeader: 'Tên hàng hóa/dịch vụ',
    aliases: [
      'ten hang hoa dich vu',
      'hang hoa dich vu',
      'ten hang hoa',
      'ten dich vu',
      'ten san pham',
      'ten hang',
      'mat hang',
      'noi dung dong',
      'dien giai dong',
      'chi tiet dong',
      'line description',
      'item name',
      'itemname',
      'product name',
      'service name',
      'item',
    ],
  },
  {
    fieldKey: 'line.unit',
    defaultHeader: 'ĐVT',
    aliases: [
      'don vi tinh',
      'dvt',
      'unit of measure',
      'uom',
      'unit',
    ],
  },
  {
    fieldKey: 'line.quantity',
    defaultHeader: 'Số lượng',
    aliases: [
      'so luong',
      'sl',
      'quantity',
      'qty',
    ],
  },
  {
    fieldKey: 'line.unitPrice',
    defaultHeader: 'Đơn giá',
    aliases: [
      'don gia',
      'gia don vi',
      'gia ban',
      'gia mua',
      'unit price',
      'unitprice',
      'unit cost',
      'unitcost',
      'price',
    ],
  },
  {
    fieldKey: 'line.amount',
    defaultHeader: 'Thành tiền',
    aliases: [
      'tien truoc thue',
      'gia tri truoc thue',
      'tien hang chua thue',
      'chua thue',
      'thanh tien',
      'tien hang',
      'doanh thu',
      'so tien',
      'tong tien',
      'tong cong',
      'tong thanh toan',
      'line amount',
      'net amount',
      'total amount',
      'subtotal',
      'amount',
      'revenue',
      'total',
    ],
  },
  {
    fieldKey: 'description',
    defaultHeader: 'Diễn giải',
    aliases: [
      'dien giai chung tu',
      'dien giai',
      'noi dung chung tu',
      'noi dung',
      'ly do thu chi',
      'ly do',
      'mo ta',
      'description',
      'narration',
      'memo',
    ],
  },
];

const SHEET_NAME_FORBIDDEN_RE = /[:\\/?*[\]]+/g;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const INVISIBLE_FORMAT_RE = /\p{Cf}+/gu;
const FORMULA_PREFIX_RE = /^[=+\-@]+/;

export function normalizeVietnameseToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(\*\)/g, ' ')
    .replace(/[^a-z0-9%]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function defaultSheetNameForKind(voucherKind: ExportTemplateVoucherKind): string {
  if (voucherKind === 'purchase') return 'Mua_Hang';
  if (voucherKind === 'sale') return 'Ban_Hang';
  return 'Thu_Chi';
}

export function sanitizeSheetName(raw: string, voucherKind: ExportTemplateVoucherKind): string {
  let cleaned = raw
    .normalize('NFKC')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(SHEET_NAME_FORBIDDEN_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  let prev = '';
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned.replace(/^'+|'+$/g, '').replace(FORMULA_PREFIX_RE, '').trim();
  }
  const bounded = Array.from(cleaned)
    .slice(0, 31)
    .join('')
    .replace(/^'+|'+$/g, '')
    .trim();
  if (bounded.length === 0 || bounded.toLowerCase() === 'history') {
    return defaultSheetNameForKind(voucherKind);
  }
  return bounded;
}

export function inferDateFormat(prompt: string): ExportTemplateDateFormat {
  const norm = normalizeVietnameseToken(prompt);
  if (
    /\byyyy mm dd\b/.test(norm) ||
    /\biso\b/.test(norm) ||
    /\bbravo\b/.test(norm) ||
    /\bnam thang ngay\b/.test(norm)
  ) {
    return 'YYYY-MM-DD';
  }
  return 'DD/MM/YYYY';
}

export function inferSheetName(prompt: string, voucherKind: ExportTemplateVoucherKind): string {
  const explicitMatch =
    /(?:^|[\s,;(|])(?:sheet|ten\s*sheet|tên\s*sheet|trang\s*t[ií]nh)\s*(?::|=|\s+tên\s+là\s+|\s+là\s+)\s*"?([^"\n,;|]+)"?/iu.exec(
      prompt,
    );
  if (explicitMatch?.[1]) {
    const candidate = explicitMatch[1].trim();
    if (candidate.length > 0) {
      return sanitizeSheetName(candidate, voucherKind);
    }
  }
  const norm = normalizeVietnameseToken(prompt);
  if (/\bbang ke\b/.test(norm) || /\bvat\b/.test(norm) || /\bgtgt\b/.test(norm)) {
    if (voucherKind === 'purchase') return 'Bang_Ke_Mua_Vao';
    if (voucherKind === 'sale') return 'Bang_Ke_Ban_Ra';
    return 'So_Thu_Chi';
  }
  return defaultSheetNameForKind(voucherKind);
}

const META_TOKEN_RE =
  /^(?:dd mm yyyy|yyyy mm dd|iso|iso date|dinh dang ngay(?: dd mm yyyy| yyyy mm dd| iso)?|date format(?: dd mm yyyy| yyyy mm dd| iso)?|sheet .+|ten sheet .+|trang tinh .+)$/;

const PREAMBLE_PATTERNS: readonly RegExp[] = [
  /^.*?(?:bao\s+gồm|gồm\s+các\s+cột|gồm|với\s+các\s+cột|các\s+cột|columns?|including|with\s+columns?|with)\s*:?\s*/iu,
  /^.*?(?:bao\s+gom|gom\s+cac\s+cot|gom|voi\s+cac\s+cot|cac\s+cot)\s*:?\s*/iu,
];

function cleanRawToken(token: string): string {
  return token
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(/^\s*[-*•\d.)]+\s+/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.;:]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatPreservedHeader(cleaned: string): string {
  const sanitized = cleaned.replace(CONTROL_CHARS_RE, ' ').replace(INVISIBLE_FORMAT_RE, '').trim();
  if (!sanitized || FORMULA_PREFIX_RE.test(sanitized)) return '';
  const bounded = Array.from(sanitized).slice(0, 120).join('').trim();
  if (!bounded) return '';
  // Preserve casing if the user already used uppercase letters (e.g. "MST", "Ngày chứng từ", "DocDate").
  if (/[A-ZÀ-Ỹ]/.test(bounded)) return bounded;
  const chars = Array.from(bounded);
  return (chars[0] ?? '').toLocaleUpperCase('vi') + chars.slice(1).join('');
}

function stripMetadataClauses(text: string): string {
  return text
    .replace(/(?:^|[,;\n|])\s*(?:sheet|ten\s*sheet|tên\s*sheet|trang\s*t[ií]nh)\s*(?::|=|\s+là\s+)[^,\n;|]+/giu, '')
    .replace(/(?:^|[,;\n|])\s*(?:định\s*dạng\s*ngày|dinh\s*dang\s*ngay|date\s*format)\s*:?\s*(?:dd\/mm\/yyyy|yyyy-mm-dd|iso)?/giu, '')
    .replace(/\b(?:định\s*dạng\s*ngày|dinh\s*dang\s*ngay|date\s*format)\s+(?:dd\/mm\/yyyy|yyyy-mm-dd|iso)\b/giu, '')
    .replace(/\b(?:ngày\s+iso|iso\s+date|yyyy-mm-dd|dd\/mm\/yyyy)\b/giu, '')
    .trim();
}

function extractPromptTokens(prompt: string): string[] {
  const rawLines = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (rawLines.length === 0) return [];

  // Mode 1: Pasted TSV / semicolon / pipe delimited header row (e.g. copied straight from Excel).
  const firstLine = rawLines[0] ?? '';
  for (const delim of ['\t', ';', '|']) {
    if (firstLine.includes(delim)) {
      return firstLine
        .split(delim)
        .map(cleanRawToken)
        .filter((t) => t.length > 0);
    }
  }

  // Mode 2: Multi-line list where each line is a single column header (no sentence preamble).
  if (rawLines.length >= 2 && rawLines.every((line) => !line.includes(',') && line.length <= 80)) {
    return rawLines.map(cleanRawToken).filter((t) => t.length > 0);
  }

  // Mode 3: CSV header row or Vietnamese/English natural description.
  let body = stripMetadataClauses(rawLines.join(', '));
  for (const pattern of PREAMBLE_PATTERNS) {
    if (pattern.test(body)) {
      const stripped = body.replace(pattern, '').trim();
      if (stripped.length > 0) {
        body = stripped;
        break;
      }
    }
  }

  return body
    .split(/,|;|\||\s+và\s+|\s+va\s+|\s+and\s+|\s*\+\s*/iu)
    .map(cleanRawToken)
    .filter((t) => t.length > 0)
    .filter((t) => !META_TOKEN_RE.test(normalizeVietnameseToken(t)));
}

function matchCatalogEntry(
  normalizedToken: string,
  allowedEntries: readonly CatalogEntry[],
): CatalogEntry | null {
  if (!normalizedToken) return null;

  // Pass 1: exact alias match.
  for (const entry of allowedEntries) {
    for (const alias of entry.aliases) {
      if (normalizedToken === alias) return entry;
    }
  }

  // Pass 2: longest word-boundary phrase match.
  let bestEntry: CatalogEntry | null = null;
  let bestLen = 0;
  for (const entry of allowedEntries) {
    for (const alias of entry.aliases) {
      if (alias.length < 3) continue;
      const paddedToken = ` ${normalizedToken} `;
      const paddedAlias = ` ${alias} `;
      if (paddedToken.includes(paddedAlias) && alias.length > bestLen) {
        bestEntry = entry;
        bestLen = alias.length;
      }
    }
  }
  return bestEntry;
}

export function suggestExportTemplateDeterministic(
  input: DeterministicExportTemplateSuggestInput,
): DeterministicExportTemplateSuggestResult {
  const allowedSet = new Set<CanonicalVoucherFieldKey>(EXPORT_FIELD_KEYS_BY_VOUCHER_KIND[input.voucherKind]);
  const allowedEntries = EXPORT_FIELD_CATALOG.filter((entry) => allowedSet.has(entry.fieldKey));

  const dateFormat = inferDateFormat(input.prompt);
  const sheetName = inferSheetName(input.prompt, input.voucherKind);
  const tokens = extractPromptTokens(input.prompt);

  const columns: ExportTemplateColumn[] = [];
  const usedKeys = new Set<CanonicalVoucherFieldKey>();
  const unmatchedTokens: string[] = [];
  const seenUnmatched = new Set<string>();

  for (const rawToken of tokens) {
    const normalized = normalizeVietnameseToken(rawToken);
    if (!normalized) continue;

    const matched = matchCatalogEntry(normalized, allowedEntries);
    if (matched) {
      if (usedKeys.has(matched.fieldKey)) continue;
      if (columns.length >= EXPORT_TEMPLATE_MAX_COLUMNS) break;
      usedKeys.add(matched.fieldKey);
      const header = formatPreservedHeader(rawToken) || matched.defaultHeader;
      columns.push({ header, fieldKey: matched.fieldKey });
    } else if (!seenUnmatched.has(normalized) && unmatchedTokens.length < EXPORT_TEMPLATE_MAX_COLUMNS) {
      seenUnmatched.add(normalized);
      unmatchedTokens.push(Array.from(rawToken).slice(0, 120).join('').trim());
    }
  }

  return {
    sheetName,
    dateFormat,
    columns,
    matchedCount: columns.length,
    unmatchedTokens,
  };
}
