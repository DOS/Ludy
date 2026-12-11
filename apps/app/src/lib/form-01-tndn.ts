// SPDX-License-Identifier: AGPL-3.0-only
// Client-side period range helpers and RFC-4180 + Excel formula-injection-safe CSV builder
// for Circular 78/96 Form 01/TNDN (Wave 70d, Refs #8128).
import type { Form01TndnContractReport } from '@ludy/kernel-contract';

export type Form01PeriodMode = 'month' | 'quarter' | 'custom';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function monthDateRange(year: number, month: number): { from: string; to: string } {
  const m = Math.max(1, Math.min(12, month));
  const last = lastDayOfMonth(year, m);
  return {
    from: `${year}-${pad2(m)}-01`,
    to: `${year}-${pad2(m)}-${pad2(last)}`,
  };
}

export function quarterDateRange(year: number, quarter: 1 | 2 | 3 | 4): { from: string; to: string } {
  const startMonth = (quarter - 1) * 3 + 1;
  const endMonth = startMonth + 2;
  const last = lastDayOfMonth(year, endMonth);
  return {
    from: `${year}-${pad2(startMonth)}-01`,
    to: `${year}-${pad2(endMonth)}-${pad2(last)}`,
  };
}

export function parseYearMonth(isoDate: string): { year: number; month: number; quarter: 1 | 2 | 3 | 4 } {
  const parts = isoDate.split('-');
  const year = Number(parts[0]) || 2026;
  const month = Math.max(1, Math.min(12, Number(parts[1]) || 1));
  const quarter = (Math.floor((month - 1) / 3) + 1) as 1 | 2 | 3 | 4;
  return { year, month, quarter };
}

function isFormulaPrefixChar(ch: string): boolean {
  return ch === '=' || ch === '+' || ch === '-' || ch === '@' || ch === '\t' || ch === '\r';
}

export function escapeForm01CsvCell(raw: string): string {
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

export function buildForm01TndnCsvClient(report: Form01TndnContractReport): string {
  const lines: string[] = [CSV_HEADERS.map((h) => escapeForm01CsvCell(h)).join(',')];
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
    lines.push(cells.map((c) => escapeForm01CsvCell(c)).join(','));
  }
  const totalCells = ['Tổng cộng', '', '', '', '', '', '', report.totalAmount, ''];
  lines.push(totalCells.map((c) => escapeForm01CsvCell(c)).join(','));
  return lines.join('\r\n');
}

export function downloadForm01TndnCsv(report: Form01TndnContractReport): void {
  const csv = buildForm01TndnCsvClient(report);
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `01-TNDN_${report.from}_${report.to}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
