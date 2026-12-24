// Opening balances from Excel (issue #320, Refs #12512): the template and reading a filled one back into the rows the kernel
// checks. The kernel decides every rule (accounts, amounts, totals, dates); this only moves cells into text.
import { CURRENCY_MINOR_UNITS, OPENING_BALANCE_MAX_ROWS, normalizeAmountText, type OpeningBalanceRow } from '@ludy/kernel-contract';
import { withBrand } from '../i18n/brand.ts';
import { writeWorkbook, type SheetCell, type SheetRows } from './xlsx.ts';

export const OPENING_BALANCE_SOURCE = 'finance.opening_balance';

// The roles that may post opening balances (finance.opening_balance.post); the kernel checks again.
export function canImportOpeningBalance(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

// The template is Vietnamese whatever the interface language: it is a file format, read back by these headers.
export const TEMPLATE_HEADERS = ['Mã tài khoản', 'Tên tài khoản', 'Dư Nợ', 'Dư Có'] as const;
// Optional party columns after them (#689), for 131 and 331 rows split per customer or vendor. A template without them
// (downloaded before) still imports.
export const PARTY_HEADERS = ['MST đối tượng', 'Tên đối tượng'] as const;
// Optional open-invoice columns after the party columns (#6905), for 131 and 331 party rows split per open invoice.
// A 4-column or 6-column template downloaded before still imports identically.
export const INVOICE_HEADERS = ['Số hóa đơn', 'Ngày hóa đơn', 'Hạn thanh toán'] as const;
export const TEMPLATE_SHEET = 'Số dư đầu kỳ';
const GUIDE_SHEET = 'Hướng dẫn';
const GUIDE_SHEET_GLOBAL = 'Instructions';
// {brand}: the product name users see (BRAND_NAME, issue #1040), filled in when the template is built.
const GUIDE = [
  'Cách điền bảng số dư đầu kỳ',
  '1. Điền số dư cuối ngày của từng tài khoản vào cột "Dư Nợ" hoặc "Dư Có", bằng số nguyên đồng (không có phần thập phân).',
  '2. Dòng không có số dư được bỏ qua, nên có thể để nguyên các tài khoản không dùng.',
  '3. Tài khoản vừa có dư Nợ vừa có dư Có (ví dụ 131, 331 theo từng khách hàng) thì điền cả hai cột.',
  '4. Mỗi tài khoản chỉ xuất hiện một lần. Không đổi tên hoặc thứ tự các cột ở dòng đầu tiên.',
  '   Riêng 131 và 331 (và tài khoản chi tiết của chúng) có thể tách theo từng khách hàng, nhà cung cấp: mỗi đối tượng một dòng, ghi mã số thuế ở cột "MST đối tượng" (hoặc tên ở cột "Tên đối tượng" nếu không có mã số thuế).',
  '   Nếu muốn theo dõi tuổi nợ từng hóa đơn còn mở của 131 hoặc 331, điền thêm "Số hóa đơn", "Ngày hóa đơn" và "Hạn thanh toán" (không bắt buộc); mỗi hóa đơn một dòng, {brand} sẽ cộng gộp thành một dòng bút toán cho mỗi đối tượng.',
  '   Phần không tách được để ở một dòng không ghi đối tượng; {brand} hiện phần đó là "Chưa gắn đối tượng".',
  '5. Tổng dư Nợ phải bằng tổng dư Có. {brand} kiểm tra và hiện lỗi từng dòng trước khi ghi sổ.',
];

export interface BuildTemplateOptions {
  readonly isGlobal?: boolean | undefined;
  readonly bookCurrency?: string | undefined;
}

function templateMinorUnits(options?: BuildTemplateOptions): { currency: string; units: number } {
  const isGlobal = options?.isGlobal === true;
  const currency = (options?.bookCurrency ?? (isGlobal ? 'USD' : 'VND')).trim().toUpperCase() || (isGlobal ? 'USD' : 'VND');
  const units = CURRENCY_MINOR_UNITS[currency] ?? (isGlobal ? 2 : 0);
  return { currency, units };
}

export function templateGuideLines(options?: BuildTemplateOptions): readonly string[] {
  if (options?.isGlobal !== true) {
    return GUIDE.map((line) => withBrand(line));
  }
  const { currency, units } = templateMinorUnits(options);
  const amountRule =
    units === 0
      ? `1. Enter each account's end-of-day balance in "Dư Nợ" (Debit) or "Dư Có" (Credit) in whole ${currency} (no decimals).`
      : `1. Enter each account's end-of-day balance in "Dư Nợ" (Debit) or "Dư Có" (Credit) in ${currency} (up to ${units} decimal places).`;
  return [
    'How to fill in the opening balances sheet',
    amountRule,
    '2. Rows with no balance are skipped, so unused accounts can be left as they are.',
    '3. If an account has both a debit and a credit balance (for example 1100 or 2000 across customers and suppliers), fill both columns.',
    '4. Each account appears once. Do not rename or reorder the header columns in row 1.',
    '   Accounts 1100 (receivables) and 2000 (payables) and their sub-accounts can be split per customer or vendor: one row per party, with tax ID in "MST đối tượng" or party name in "Tên đối tượng".',
    '   To track open invoice aging on 1100 or 2000, also fill "Số hóa đơn" (invoice number), "Ngày hóa đơn" (issue date), and "Hạn thanh toán" (due date, optional); one row per open invoice, and {brand} aggregates them into one journal line per party.',
    '   Leave the party columns blank for any unallocated balance.',
    '5. Total debit must equal total credit. {brand} validates every row before posting.',
  ].map((line) => withBrand(line));
}

// Column widths: code, name, debit, credit, party tax code, party name, invoice number, issue date, due date.
const WIDTHS = [16, 48, 20, 20, 18, 40, 20, 16, 16];

// The template, pre-filled with the org's active chart of accounts and no amounts.
export function buildTemplate(
  accounts: ReadonlyArray<{ code: string; name: string }>,
  options?: BuildTemplateOptions,
): Uint8Array {
  const isGlobal = options?.isGlobal === true;
  const { units } = templateMinorUnits(options);
  const guideLines = templateGuideLines(options);
  return writeWorkbook([
    {
      name: TEMPLATE_SHEET,
      widths: WIDTHS,
      headerRows: 1,
      rows: [[...TEMPLATE_HEADERS, ...PARTY_HEADERS, ...INVOICE_HEADERS], ...accounts.map((a) => [a.code, a.name])],
      textColumns: [0, 4, 6, 7, 8],
      ...(units === 0 ? { amountColumns: [2, 3] } : {}),
      formattedBlankRows: 20,
    },
    { name: isGlobal ? GUIDE_SHEET_GLOBAL : GUIDE_SHEET, widths: [120], headerRows: 1, rows: guideLines.map((line) => [line]) },
  ]);
}

export type SheetProblem = 'template' | 'empty' | 'too_many';
// extraColumns: some row has a cell after the last column read (D, F with party, or I with invoice columns), which the
// import does not read (the screen says so).
export type SheetImport = { ok: true; rows: OpeningBalanceRow[]; extraColumns: boolean } | { ok: false; problem: SheetProblem };

const header = (text: string) => text.normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('vi');
const MAX_CELL = 50;

// Text sent for a cell. A value too long for the wire is replaced by one the kernel refuses, never cut: a cut amount
// would be another number.
const bounded = (text: string) => (text.length > MAX_CELL ? '?' : text);
const codeOf = (cell: SheetCell | undefined) => bounded(cell?.value.trim() ?? '');
// Invoice numbers preserve leading zeros if Excel stored a zero-padded number format, and values over 50 chars stay
// over 50 chars (capped at 60) so the kernel refuses them as too long instead of seeing a 1-char placeholder.
const invoiceNumberOf = (cell: SheetCell | undefined) => {
  if (!cell) return '';
  const trimmed = cell.value.trim();
  const text = cell.kind === 'number' && cell.pad !== undefined && /^\d+$/.test(trimmed) ? trimmed.padStart(cell.pad, '0') : trimmed;
  return text.slice(0, 60);
};
// A number cell's stored value may carry an exponent (Excel writes 1E+16); a typed text never does, so a text such as
// "1e3" is sent as a value the kernel refuses instead of 1000 (#366). For 3+-decimal currencies (KWD/BHD/CLF), a lone
// ".ddd" text value such as "1.250" is kept as a decimal instead of letting normalizeAmountText strip the dot (#12512).
const amountOf = (cell: SheetCell | undefined, bookCurrency?: string) => {
  if (!cell) return '';
  if (cell.kind === 'number') return bounded(cell.value);
  const raw = cell.value.trim();
  const units = bookCurrency ? (CURRENCY_MINOR_UNITS[bookCurrency.trim().toUpperCase()] ?? 0) : 0;
  if (units >= 3 && /^\d{1,3}\.\d{3}$/.test(raw)) return bounded(raw);
  const text = normalizeAmountText(cell.value);
  return /[eE]/.test(text) ? '?' : bounded(text);
};

// The rows of a filled template: row 1 must be the template's headers; every later row with any of its cells filled
// is sent, with its sheet row number. The party and invoice columns are read only when row 1 names them (#689, #6905).
export function sheetToRows(sheet: SheetRows, bookCurrency?: string): SheetImport {
  const first = sheet.get(1);
  const named = (headers: readonly string[], from: number) => headers.every((h, i) => header(first?.get(from + i)?.value ?? '') === header(h));
  if (!named(TEMPLATE_HEADERS, 0)) return { ok: false, problem: 'template' };
  const withParty = named(PARTY_HEADERS, TEMPLATE_HEADERS.length);
  const withInvoice = withParty && named(INVOICE_HEADERS, TEMPLATE_HEADERS.length + PARTY_HEADERS.length);
  const lastColumn = withInvoice ? 8 : withParty ? 5 : 3;
  const rows: OpeningBalanceRow[] = [];
  let extraColumns = false;
  for (const rowNo of [...sheet.keys()].sort((a, b) => a - b)) {
    const cells = sheet.get(rowNo);
    for (const [col, cell] of cells ?? []) {
      if (col > lastColumn && cell.value.trim() !== '') extraColumns = true;
    }
    if (rowNo === 1) continue;
    const values = Array.from({ length: lastColumn + 1 }, (_, col) => cells?.get(col)?.value.trim() ?? '');
    if (values.every((v) => v === '')) continue;
    if (rows.length === OPENING_BALANCE_MAX_ROWS) return { ok: false, problem: 'too_many' };
    const partyTaxCode = withParty ? codeOf(cells?.get(4)) : '';
    const partyName = withParty ? (cells?.get(5)?.value.trim() ?? '').slice(0, 200) : '';
    const invoiceNumber = withInvoice ? invoiceNumberOf(cells?.get(6)) : '';
    const issueDate = withInvoice ? codeOf(cells?.get(7)) : '';
    const dueDate = withInvoice ? codeOf(cells?.get(8)) : '';
    rows.push({
      rowNo,
      accountCode: codeOf(cells?.get(0)),
      accountName: (cells?.get(1)?.value.trim() ?? '').slice(0, 200),
      debit: amountOf(cells?.get(2), bookCurrency),
      credit: amountOf(cells?.get(3), bookCurrency),
      ...(partyTaxCode ? { partyTaxCode } : {}),
      ...(partyName ? { partyName } : {}),
      ...(invoiceNumber ? { invoiceNumber } : {}),
      ...(issueDate ? { issueDate } : {}),
      ...(dueDate ? { dueDate } : {}),
    });
  }
  return rows.length === 0 ? { ok: false, problem: 'empty' } : { ok: true, rows, extraColumns };
}
