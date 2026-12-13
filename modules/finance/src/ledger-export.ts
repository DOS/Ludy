// Excel export of a period's ledger reports (issue #321) for the accountant, one workbook: the trial balance, the
// general ledger of every top-level account (each with its sub-accounts), then receivables and payables per party.
// Same cell rules as the journal export (export.ts): amounts exact through moneyCell, text never read as a formula.
// Headers and labels stay Vietnamese in every locale: the file goes to Vietnamese accountants and their software.
import type ExcelJS from 'exceljs';
import { money } from '@ludy/l10n-vn';
import {
  bookHeaderRowCount,
  resolveBookUnit,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import type { PartyLedger } from './domain/ledger-reports.ts';
import type { LedgerBook } from './ledger-reports.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

const NO_PARTY = 'Chưa gắn đối tượng';

// A signed balance (debit minus credit) in the debit or the credit column.
function balanceCells(row: ExcelJS.Row, debitKey: string, creditKey: string, balance: string): void {
  const value = money(balance);
  if (value.isZero()) return;
  if (value.isNegative()) setMoney(row.getCell(creditKey), value.negated().toFixed());
  else setMoney(row.getCell(debitKey), value.toFixed());
}

function heading(sheet: ExcelJS.Worksheet, key: string, text: string): ExcelJS.Row {
  const row = sheet.addRow([]);
  setText(row.getCell(key), text);
  row.font = { bold: true };
  return row;
}

async function trialBalanceSheet(workbook: StreamedWorkbook, book: LedgerBook, range: string, unit: BookExportUnit): Promise<void> {
  const header = { unit, title: 'Bảng cân đối số phát sinh', period: range, commit: true };
  const sheet = workbook.addWorksheet('Cân đối phát sinh', { views: [{ state: 'frozen', ySplit: bookHeaderRowCount(header) + 1 }] });
  sheet.columns = [
    { key: 'code', width: 12 },
    { key: 'name', width: 48 },
    { key: 'openingDebit', width: 20 },
    { key: 'openingCredit', width: 20 },
    { key: 'debit', width: 20 },
    { key: 'credit', width: 20 },
    { key: 'closingDebit', width: 20 },
    { key: 'closingCredit', width: 20 },
  ];
  writeBookHeader(sheet, header);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['code', 'Số hiệu TK'],
    ['name', 'Tên tài khoản'],
    ['openingDebit', 'Dư Nợ đầu kỳ'],
    ['openingCredit', 'Dư Có đầu kỳ'],
    ['debit', 'Phát sinh Nợ'],
    ['credit', 'Phát sinh Có'],
    ['closingDebit', 'Dư Nợ cuối kỳ'],
    ['closingCredit', 'Dư Có cuối kỳ'],
  ];
  for (const [key, label] of labels) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  const amountKeys = ['openingDebit', 'openingCredit', 'debit', 'credit', 'closingDebit', 'closingCredit'] as const;
  let written = 0;
  for (const r of book.trialBalance.rows) {
    const row = sheet.addRow([]);
    setText(row.getCell('code'), r.accountCode);
    setText(row.getCell('name'), r.accountName);
    // Sub-accounts indented under their parent.
    if (r.level > 0) row.getCell('name').alignment = { indent: r.level * 2 };
    for (const key of amountKeys) setMoney(row.getCell(key), r[key]);
    if (r.level === 0) row.font = { bold: true };
    row.commit();
    await pace(++written);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('name'), 'Tổng cộng');
  for (const key of amountKeys) setMoney(total.getCell(key), book.trialBalance.totals[key]);
  total.font = { bold: true };
  total.commit();
  if (!book.trialBalance.balanced) {
    const note = sheet.addRow([]);
    setText(note.getCell('name'), 'Cảnh báo: tổng Nợ và tổng Có không bằng nhau');
    note.commit();
  }
  writeBookSignatureFooter(sheet, { columnCount: 8, commit: true });
  sheet.commit();
}

// One row per ledger line, so the one sheet that grows with the books: every row is committed as it is written (#2121).
async function generalLedgerSheet(workbook: StreamedWorkbook, book: LedgerBook, range: string, unit: BookExportUnit): Promise<void> {
  const header = { unit, title: 'Sổ cái', period: range, commit: true };
  const sheet = workbook.addWorksheet('Sổ cái', { views: [{ state: 'frozen', ySplit: bookHeaderRowCount(header) + 1 }] });
  sheet.columns = [
    { key: 'date', width: 12 },
    { key: 'reference', width: 16 },
    { key: 'description', width: 44 },
    { key: 'account', width: 10 },
    { key: 'counter', width: 14 },
    { key: 'party', width: 32 },
    { key: 'debit', width: 18 },
    { key: 'credit', width: 18 },
    { key: 'balanceDebit', width: 18 },
    { key: 'balanceCredit', width: 18 },
  ];
  writeBookHeader(sheet, header);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['date', 'Ngày ghi sổ'],
    ['reference', 'Số chứng từ'],
    ['description', 'Diễn giải'],
    ['account', 'TK'],
    ['counter', 'TK đối ứng'],
    ['party', 'Đối tượng'],
    ['debit', 'Phát sinh Nợ'],
    ['credit', 'Phát sinh Có'],
    ['balanceDebit', 'Dư Nợ'],
    ['balanceCredit', 'Dư Có'],
  ];
  for (const [key, label] of labels) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  let written = 0;
  for (const ledger of book.ledgers) {
    sheet.addRow([]).commit();
    heading(sheet, 'description', `Tài khoản ${ledger.account.code}: ${ledger.account.name}`).commit();
    const opening = sheet.addRow([]);
    setText(opening.getCell('description'), 'Số dư đầu kỳ');
    balanceCells(opening, 'balanceDebit', 'balanceCredit', ledger.opening);
    opening.commit();
    for (const line of ledger.lines) {
      const row = sheet.addRow([]);
      setText(row.getCell('date'), line.entryDate);
      setText(row.getCell('reference'), line.reference);
      setText(row.getCell('description'), line.description);
      setText(row.getCell('account'), line.accountCode);
      setText(row.getCell('counter'), line.counterAccounts.join(', '));
      setText(row.getCell('party'), line.partyName);
      if (!money(line.debit).isZero()) setMoney(row.getCell('debit'), line.debit);
      if (!money(line.credit).isZero()) setMoney(row.getCell('credit'), line.credit);
      balanceCells(row, 'balanceDebit', 'balanceCredit', line.balance);
      row.commit();
      await pace(++written);
    }
    const turnover = sheet.addRow([]);
    setText(turnover.getCell('description'), 'Cộng phát sinh');
    setMoney(turnover.getCell('debit'), ledger.debit);
    setMoney(turnover.getCell('credit'), ledger.credit);
    turnover.font = { bold: true };
    turnover.commit();
    const closing = sheet.addRow([]);
    setText(closing.getCell('description'), 'Số dư cuối kỳ');
    balanceCells(closing, 'balanceDebit', 'balanceCredit', ledger.closing);
    closing.font = { bold: true };
    closing.commit();
  }
  writeBookSignatureFooter(sheet, { columnCount: 10, commit: true });
  sheet.commit();
}

async function partySheet(
  workbook: StreamedWorkbook,
  name: string,
  title: string,
  range: string,
  unit: BookExportUnit,
  ledger: PartyLedger,
  partyHeader: string,
): Promise<void> {
  const header = { unit, title, period: range, commit: true };
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: bookHeaderRowCount(header) + 1 }] });
  sheet.columns = [
    { key: 'taxCode', width: 16 },
    { key: 'party', width: 44 },
    { key: 'opening', width: 20 },
    { key: 'increase', width: 20 },
    { key: 'decrease', width: 20 },
    { key: 'closing', width: 20 },
  ];
  writeBookHeader(sheet, header);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['taxCode', 'Mã số thuế'],
    ['party', partyHeader],
    ['opening', 'Số dư đầu kỳ'],
    ['increase', 'Phát sinh tăng'],
    ['decrease', 'Phát sinh giảm'],
    ['closing', 'Số dư cuối kỳ'],
  ];
  for (const [key, label] of labels) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  let written = 0;
  for (const r of ledger.rows) {
    const row = sheet.addRow([]);
    setText(row.getCell('taxCode'), r.partyTaxCode);
    setText(row.getCell('party'), r.partyId === null ? NO_PARTY : r.partyName);
    setMoney(row.getCell('opening'), r.opening);
    setMoney(row.getCell('increase'), r.increase);
    setMoney(row.getCell('decrease'), r.decrease);
    setMoney(row.getCell('closing'), r.closing);
    row.commit();
    await pace(++written);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('party'), 'Tổng cộng');
  setMoney(total.getCell('opening'), ledger.totals.opening);
  setMoney(total.getCell('increase'), ledger.totals.increase);
  setMoney(total.getCell('decrease'), ledger.totals.decrease);
  setMoney(total.getCell('closing'), ledger.totals.closing);
  total.font = { bold: true };
  total.commit();
  const note = sheet.addRow([]);
  setText(note.getCell('party'), 'Số âm: khoản trả trước');
  note.commit();
  writeBookSignatureFooter(sheet, { columnCount: 6, commit: true });
  sheet.commit();
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
// Written as a stream (#2121): the general ledger has a row per posted line of the period.
export function buildLedgerWorkbook(book: LedgerBook, orgName: string, brand = 'Ludy', unit?: BookExportUnit): Promise<Uint8Array> {
  return streamWorkbook(async (workbook) => {
    const resolvedUnit = resolveBookUnit(unit ?? book.unit, orgName);
    workbook.creator = brand;
    workbook.lastModifiedBy = brand;
    workbook.title = `Sổ sách ${book.period.period} ${orgName}`;
    const range = `kỳ ${book.period.period} (${book.period.from} đến ${book.period.to})`;
    await trialBalanceSheet(workbook, book, range, resolvedUnit);
    await generalLedgerSheet(workbook, book, range, resolvedUnit);
    await partySheet(workbook, 'Phải thu', 'Công nợ phải thu khách hàng (TK 131)', range, resolvedUnit, book.receivables, 'Khách hàng');
    await partySheet(workbook, 'Phải trả', 'Công nợ phải trả người bán (TK 331)', range, resolvedUnit, book.payables, 'Nhà cung cấp');
  });
}
