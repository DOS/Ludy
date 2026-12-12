// SPDX-License-Identifier: AGPL-3.0-only
// Pure Circular 78/2014 & Circular 96/2015 Form 01/TNDN (purchases without invoice) builder
// and RFC-4180 + Excel formula-injection-safe CSV generator (Wave 70d, Refs #8128).
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export const FORM_01_TNDN_ROW_LIMIT = 500;

export interface Form01TndnSourceRow {
  documentId: string;
  lineNo: number | null;
  purchaseDate: string;
  sellerName: string;
  sellerAddress: string | null;
  sellerTaxCode: string | null;
  description: string;
  quantity: string | null;
  unitPrice: string | null;
  totalAmount: string;
}

export interface Form01TndnRow {
  index: number;
  documentId: string;
  purchaseDate: string;
  sellerName: string;
  sellerAddressOrId: string;
  description: string;
  quantity: string;
  unitPrice: string;
  totalAmount: string;
  missingSellerInfo: boolean;
}

export interface Form01TndnReport {
  legalEntityId: string;
  from: string;
  to: string;
  rows: Form01TndnRow[];
  rowCount: number;
  totalAmount: string;
  missingSellerInfoCount: number;
  truncated: boolean;
}

export interface BuildForm01TndnInput {
  legalEntityId: string;
  from: string;
  to: string;
  sourceRows: readonly Form01TndnSourceRow[];
  truncated?: boolean;
}

function normalizeText(value: string | null | undefined): string {
  return value ? value.trim() : '';
}

function normalizeDecimal(value: string | null | undefined, fallback: string): string {
  const trimmed = normalizeText(value);
  if (trimmed.length === 0) return fallback;
  return canonical(money(trimmed));
}

export function buildForm01TndnReport(input: BuildForm01TndnInput): Form01TndnReport {
  const rows: Form01TndnRow[] = [];
  let total: ReturnType<typeof money> = money(0);
  let missingSellerInfoCount = 0;

  for (let i = 0; i < input.sourceRows.length; i += 1) {
    const src = input.sourceRows[i]!;
    const sellerName = normalizeText(src.sellerName);
    const address = normalizeText(src.sellerAddress);
    const taxCode = normalizeText(src.sellerTaxCode);
    const sellerAddressOrId =
      address.length > 0 && taxCode.length > 0
        ? `${address} - ${taxCode}`
        : address.length > 0
          ? address
          : taxCode;
    const missingSellerInfo = sellerName.length === 0 || sellerAddressOrId.length === 0;
    if (missingSellerInfo) missingSellerInfoCount += 1;

    const totalAmount = normalizeDecimal(src.totalAmount, '0');
    const quantity = normalizeDecimal(src.quantity, '1');
    const unitPrice = normalizeDecimal(src.unitPrice, totalAmount);
    total = total.plus(money(totalAmount));

    rows.push({
      index: i + 1,
      documentId: src.documentId,
      purchaseDate: src.purchaseDate,
      sellerName,
      sellerAddressOrId,
      description: normalizeText(src.description),
      quantity,
      unitPrice,
      totalAmount,
      missingSellerInfo,
    });
  }

  return {
    legalEntityId: input.legalEntityId,
    from: input.from,
    to: input.to,
    rows,
    rowCount: rows.length,
    totalAmount: canonical(total),
    missingSellerInfoCount,
    truncated: input.truncated ?? false,
  };
}

function isFormulaPrefixChar(ch: string): boolean {
  return ch === '=' || ch === '+' || ch === '-' || ch === '@' || ch === '\t' || ch === '\r';
}

// RFC-4180 quoting + Excel formula-injection neutralization (OWASP CSV Injection defense).
export function escapeForm01TndnCsvCell(raw: string): string {
  const safe = raw.length > 0 && isFormulaPrefixChar(raw.charAt(0)) ? `'${raw}` : raw;
  let needsQuotes = false;
  for (let i = 0; i < safe.length; i += 1) {
    const ch = safe.charAt(i);
    if (ch === ',' || ch === '"' || ch === '\n' || ch === '\r') {
      needsQuotes = true;
      break;
    }
  }
  if (!needsQuotes) return safe;
  return `"${safe.replaceAll('"', '""')}"`;
}

const CSV_HEADERS = [
  'STT',
  'Ngày mua hàng',
  'Tên người bán',
  'Địa chỉ / CMND / MST',
  'Tên mặt hàng',
  'Số lượng',
  'Đơn giá',
  'Tổng giá thanh toán',
  'Ghi chú',
] as const;

export function buildForm01TndnCsv(report: Form01TndnReport): string {
  const lines: string[] = [CSV_HEADERS.map((h) => escapeForm01TndnCsvCell(h)).join(',')];
  for (const row of report.rows) {
    const note = row.missingSellerInfo ? 'Thiếu thông tin người bán' : '';
    const cells = [
      String(row.index),
      row.purchaseDate,
      row.sellerName,
      row.sellerAddressOrId,
      row.description,
      row.quantity,
      row.unitPrice,
      row.totalAmount,
      note,
    ];
    lines.push(cells.map((c) => escapeForm01TndnCsvCell(c)).join(','));
  }
  const totalCells = ['Tổng cộng', '', '', '', '', '', '', report.totalAmount, ''];
  lines.push(totalCells.map((c) => escapeForm01TndnCsvCell(c)).join(','));
  return lines.join('\r\n');
}
