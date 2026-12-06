// Excel export for the accountant: one row per debit/credit pair (Nợ/Có), the layout most Vietnamese
// accounting software imports for "chứng từ nghiệp vụ khác". Not a vendor-specific template.
//
// Two rules keep the file safe to open:
// - Money is exact. A numeric cell is used only when the double Excel stores shows the same decimal
//   (at most 15 significant digits, and the shortest double string equals the amount); otherwise the
//   amount is written as a text cell holding the exact decimal string. See `moneyCell`.
// - No text cell is read as a formula. ExcelJS writes a string as a string cell (only `{ formula }`
//   values become formulas), and text columns carry the Text number format, so a value such as
//   `=HYPERLINK(...)` stays inert text. No apostrophe is added: in xlsx it would become part of the
//   data (a vendor named `-ABC` or a phone `+84...` would read back as `'-ABC`). See `textCell`.
//
// There is no CSV export. CSV has no cell types, so one must prefix trigger characters with
// `csvSafeText` (OWASP "CSV Injection") and use `moneyCell` (or the same rules).
import ExcelJS from 'exceljs';
import { Decimal, money, toMoney } from '@ludy/l10n-vn';
import {
  bookHeaderRowCount,
  resolveBookUnit,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import type { JournalEntryView } from './queries.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

// Excel keeps 15 significant digits of a number; anything longer is silently changed on entry.
const EXCEL_SIGNIFICANT_DIGITS = 15;

// OWASP CSV Injection: in CSV, cells starting with these characters may be interpreted as formulas.
const FORMULA_TRIGGERS = new Set(['=', '+', '-', '@', '\t', '\r', '\n']);

export type MoneyCell =
  | { kind: 'number'; value: number; numFmt: string }
  | { kind: 'text'; value: string };

/**
 * Chooses how to store an amount. The decimal is never rounded through a JavaScript number: the number
 * is used only after checking that it converts back to the identical decimal and fits in Excel's 15
 * significant digits, so Excel shows and sums the exact amount. Larger amounts become text, exact.
 */
export function moneyCell(amount: string): MoneyCell {
  return decimalCell(toMoney(money(amount)));
}

/**
 * The same rule for any decimal string (a quantity, a unit price with 8 decimals), without rounding it to the
 * 4 decimals of an amount first.
 */
export function decimalCell(value: string): MoneyCell {
  const exact = money(value);
  if (exact.isZero()) return { kind: 'number', value: 0, numFmt: '#,##0' };
  const canonical = exact.toFixed();
  if (exact.precision(true) <= EXCEL_SIGNIFICANT_DIGITS) {
    const asNumber = Number(canonical);
    if (Number.isFinite(asNumber) && new Decimal(String(asNumber)).eq(exact)) {
      const places = exact.decimalPlaces();
      return { kind: 'number', value: asNumber, numFmt: places === 0 ? '#,##0' : `#,##0.${'0'.repeat(places)}` };
    }
  }
  return { kind: 'text', value: canonical };
}

/** CSV only: neutralizes formula injection by prefixing a single quote to trigger-led values. */
export function csvSafeText(value: string | null | undefined): string {
  const text = value ?? '';
  return text.length > 0 && FORMULA_TRIGGERS.has(text.charAt(0)) ? `'${text}` : text;
}

/** xlsx: the value as a plain string; a string cell with the Text format is never evaluated. */
export function textCell(value: string | null | undefined): string {
  return value ?? '';
}

const TEXT_FORMAT = '@';

/** Writes an amount by the moneyCell rule: a number with its format, or the exact decimal as right-aligned text. */
export function setMoneyCell(cell: ExcelJS.Cell, amount: string): void {
  const value = moneyCell(amount);
  cell.value = value.value;
  if (value.kind === 'number') {
    cell.numFmt = value.numFmt;
  } else {
    // Exact decimal kept as text (more digits than Excel can hold); aligned like a number.
    cell.numFmt = TEXT_FORMAT;
    cell.alignment = { horizontal: 'right' };
  }
}

/** Writes text as a string cell with the Text format, never read as a formula. */
export function setTextCell(cell: ExcelJS.Cell, value: string | null | undefined): void {
  cell.value = textCell(value);
  cell.numFmt = TEXT_FORMAT;
}

export interface JournalExportOptions {
  unit?: BookExportUnit | undefined;
  period?: string | null | undefined;
  from?: string | null | undefined;
  to?: string | null | undefined;
}

function journalPeriodLabel(entries: JournalEntryView[], options: JournalExportOptions): string | undefined {
  if (options.period?.trim()) return options.period.trim();
  const from = options.from?.trim();
  const to = options.to?.trim();
  if (from && to) return `Từ ngày ${from} đến ngày ${to}`;
  if (from) return `Từ ngày ${from}`;
  if (to) return `Đến ngày ${to}`;
  if (entries.length === 0) return undefined;
  let min = entries[0]?.entryDate ?? '';
  let max = min;
  for (const entry of entries) {
    if (entry.entryDate < min) min = entry.entryDate;
    if (entry.entryDate > max) max = entry.entryDate;
  }
  return min && max ? `Từ ngày ${min} đến ngày ${max}` : undefined;
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
// Written as a stream (#2121): up to 50,000 entries, so the workbook is never held as cell objects.
export function buildJournalWorkbook(
  entries: JournalEntryView[],
  orgName: string,
  brand = 'Ludy',
  options: JournalExportOptions = {},
): Promise<Uint8Array> {
  return streamWorkbook((workbook) => writeJournal(workbook, entries, orgName, brand, options));
}

async function writeJournal(
  workbook: StreamedWorkbook,
  entries: JournalEntryView[],
  orgName: string,
  brand: string,
  options: JournalExportOptions,
): Promise<void> {
  workbook.creator = brand;
  workbook.lastModifiedBy = brand;
  const resolvedUnit = resolveBookUnit(options.unit, orgName);
  const period = journalPeriodLabel(entries, options);
  const header = { unit: resolvedUnit, title: 'Sổ nhật ký chung', period, commit: true };
  const sheet = workbook.addWorksheet('Bút toán', { views: [{ state: 'frozen', ySplit: bookHeaderRowCount(header) + 1 }] });
  sheet.columns = [
    { key: 'entryDate', width: 14 },
    { key: 'invoiceDate', width: 14 },
    { key: 'series', width: 12 },
    { key: 'number', width: 12 },
    { key: 'taxCode', width: 16 },
    { key: 'partyName', width: 36 },
    { key: 'memo', width: 40 },
    { key: 'debitAccount', width: 8 },
    { key: 'creditAccount', width: 8 },
    { key: 'amount', width: 22 },
  ];
  writeBookHeader(sheet, header);
  const head = sheet.addRow([]);
  const columnLabels: Array<[string, string]> = [
    ['entryDate', 'Ngày hạch toán'],
    ['invoiceDate', 'Ngày hóa đơn'],
    ['series', 'Ký hiệu HĐ'],
    ['number', 'Số HĐ'],
    ['taxCode', 'MST đối tượng'],
    ['partyName', 'Tên đối tượng'],
    ['memo', 'Diễn giải'],
    ['debitAccount', 'TK Nợ'],
    ['creditAccount', 'TK Có'],
    ['amount', 'Số tiền'],
  ];
  for (const [key, label] of columnLabels) setTextCell(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  const textKeys = ['entryDate', 'invoiceDate', 'series', 'number', 'taxCode', 'partyName', 'memo', 'debitAccount', 'creditAccount'];

  let written = 0;
  for (const entry of entries) {
    const credits = entry.lines.filter((l) => !money(l.credit).isZero());
    const debits = entry.lines.filter((l) => !money(l.debit).isZero());
    // Purchase entries have a single credit (331); pair each debit with it. Otherwise list lines as they are.
    const pairs =
      credits.length === 1 && credits[0]
        ? debits.map((d) => ({ debitAccount: d.accountCode, creditAccount: credits[0]?.accountCode ?? '', amount: d.debit }))
        : entry.lines.map((l) =>
            money(l.debit).isZero()
              ? { debitAccount: '', creditAccount: l.accountCode, amount: l.credit }
              : { debitAccount: l.accountCode, creditAccount: '', amount: l.debit },
          );
    for (const pair of pairs) {
      const amount = moneyCell(pair.amount);
      const row = sheet.addRow({
        entryDate: textCell(entry.entryDate),
        invoiceDate: textCell(entry.document?.issueDate),
        series: textCell(entry.document?.series),
        number: textCell(entry.document?.number),
        taxCode: textCell(entry.document?.partyTaxCode),
        partyName: textCell(entry.document?.partyName),
        memo: textCell(entry.description),
        debitAccount: textCell(pair.debitAccount),
        creditAccount: textCell(pair.creditAccount),
        amount: amount.value,
      });
      for (const key of textKeys) row.getCell(key).numFmt = TEXT_FORMAT;
      const amountCell = row.getCell('amount');
      if (amount.kind === 'number') {
        amountCell.numFmt = amount.numFmt;
      } else {
        // Exact decimal kept as text (more digits than Excel can hold); aligned like a number.
        amountCell.numFmt = TEXT_FORMAT;
        amountCell.alignment = { horizontal: 'right' };
      }
      row.commit();
      await pace(++written);
    }
  }
  writeBookSignatureFooter(sheet, { columnCount: 10, commit: true });
  workbook.title = `Bút toán ${orgName}`;
  sheet.commit();
}
