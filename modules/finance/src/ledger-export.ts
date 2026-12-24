// Excel export of a period's ledger reports (issue #321) for the accountant, one workbook: the trial balance, the
// general ledger of every top-level account (each with its sub-accounts), then receivables and payables per party.
// Same cell rules as the journal export (export.ts): amounts exact through moneyCell, text never read as a formula.
// Vietnam orgs keep Vietnamese headers and TT133/TT99 labels; Global orgs (localizationPack === 'global') emit
// English international sheet names, headers, and regime account codes (e.g. 1100 / 2000).
import type ExcelJS from 'exceljs';
import { money } from '@ludy/l10n-vn';
import {
  bookHeaderRowCount,
  resolveBookUnit,
  signatureColumns,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import type { PartyLedger } from './domain/ledger-reports.ts';
import type { LedgerBook } from './ledger-reports.ts';
import { pace, streamWorkbook, type StreamedWorkbook } from './xlsx-stream.ts';

const GLOBAL_SIGNATURE_DATE_LINE = 'Date: ........................';
const GLOBAL_SIGNATURE_ROLES = [
  'Prepared by',
  'Chief Accountant',
  'Authorized Signatory',
] as const;
const GLOBAL_SIGNATURE_HINTS = [
  '(Signature, Full Name)',
  '(Signature, Full Name)',
  '(Signature, Full Name, Stamp)',
] as const;

interface LedgerWorkbookCopy {
  isGlobal: boolean;
  workbookTitle: (period: string, orgName: string) => string;
  periodRange: (period: string, from: string, to: string) => string;
  trialBalance: {
    sheetName: string;
    title: string;
    headers: {
      code: string;
      name: string;
      openingDebit: string;
      openingCredit: string;
      debit: string;
      credit: string;
      closingDebit: string;
      closingCredit: string;
    };
    total: string;
    unbalanced: string;
  };
  generalLedger: {
    sheetName: string;
    title: string;
    headers: {
      date: string;
      reference: string;
      description: string;
      account: string;
      counter: string;
      party: string;
      debit: string;
      credit: string;
      balanceDebit: string;
      balanceCredit: string;
    };
    accountHeading: (code: string, name: string) => string;
    opening: string;
    turnover: string;
    closing: string;
  };
  parties: {
    taxCodeHeader: string;
    openingHeader: string;
    increaseHeader: string;
    decreaseHeader: string;
    closingHeader: string;
    noParty: string;
    total: string;
    receivables: {
      sheetName: string;
      title: string;
      partyHeader: string;
      negativeNote: string;
    };
    payables: {
      sheetName: string;
      title: string;
      partyHeader: string;
      negativeNote: string;
    };
  };
}

const VN_COPY: LedgerWorkbookCopy = {
  isGlobal: false,
  workbookTitle: (period, orgName) => `Sổ sách ${period} ${orgName}`,
  periodRange: (period, from, to) => `kỳ ${period} (${from} đến ${to})`,
  trialBalance: {
    sheetName: 'Cân đối phát sinh',
    title: 'Bảng cân đối số phát sinh',
    headers: {
      code: 'Số hiệu TK',
      name: 'Tên tài khoản',
      openingDebit: 'Dư Nợ đầu kỳ',
      openingCredit: 'Dư Có đầu kỳ',
      debit: 'Phát sinh Nợ',
      credit: 'Phát sinh Có',
      closingDebit: 'Dư Nợ cuối kỳ',
      closingCredit: 'Dư Có cuối kỳ',
    },
    total: 'Tổng cộng',
    unbalanced: 'Cảnh báo: tổng Nợ và tổng Có không bằng nhau',
  },
  generalLedger: {
    sheetName: 'Sổ cái',
    title: 'Sổ cái',
    headers: {
      date: 'Ngày ghi sổ',
      reference: 'Số chứng từ',
      description: 'Diễn giải',
      account: 'TK',
      counter: 'TK đối ứng',
      party: 'Đối tượng',
      debit: 'Phát sinh Nợ',
      credit: 'Phát sinh Có',
      balanceDebit: 'Dư Nợ',
      balanceCredit: 'Dư Có',
    },
    accountHeading: (code, name) => `Tài khoản ${code}: ${name}`,
    opening: 'Số dư đầu kỳ',
    turnover: 'Cộng phát sinh',
    closing: 'Số dư cuối kỳ',
  },
  parties: {
    taxCodeHeader: 'Mã số thuế',
    openingHeader: 'Số dư đầu kỳ',
    increaseHeader: 'Phát sinh tăng',
    decreaseHeader: 'Phát sinh giảm',
    closingHeader: 'Số dư cuối kỳ',
    noParty: 'Chưa gắn đối tượng',
    total: 'Tổng cộng',
    receivables: {
      sheetName: 'Phải thu',
      title: 'Công nợ phải thu khách hàng (TK 131)',
      partyHeader: 'Khách hàng',
      negativeNote: 'Số âm: khoản trả trước',
    },
    payables: {
      sheetName: 'Phải trả',
      title: 'Công nợ phải trả người bán (TK 331)',
      partyHeader: 'Nhà cung cấp',
      negativeNote: 'Số âm: khoản trả trước',
    },
  },
};

function globalCopy(arCode: string, apCode: string): LedgerWorkbookCopy {
  return {
    isGlobal: true,
    workbookTitle: (period, orgName) => `Ledgers ${period} ${orgName}`,
    periodRange: (period, from, to) => `${period} (${from} to ${to})`,
    trialBalance: {
      sheetName: 'Trial Balance',
      title: 'Trial Balance',
      headers: {
        code: 'Account Code',
        name: 'Account Name',
        openingDebit: 'Opening Debit',
        openingCredit: 'Opening Credit',
        debit: 'Period Debit',
        credit: 'Period Credit',
        closingDebit: 'Closing Debit',
        closingCredit: 'Closing Credit',
      },
      total: 'Total',
      unbalanced: 'Warning: total debits and total credits do not balance',
    },
    generalLedger: {
      sheetName: 'General Ledger',
      title: 'General Ledger',
      headers: {
        date: 'Posting Date',
        reference: 'Document',
        description: 'Description',
        account: 'Account',
        counter: 'Counter Account',
        party: 'Party',
        debit: 'Debit',
        credit: 'Credit',
        balanceDebit: 'Debit Balance',
        balanceCredit: 'Credit Balance',
      },
      accountHeading: (code, name) => `Account ${code}: ${name}`,
      opening: 'Opening balance',
      turnover: 'Period total',
      closing: 'Closing balance',
    },
    parties: {
      taxCodeHeader: 'Tax ID',
      openingHeader: 'Opening Balance',
      increaseHeader: 'Increase',
      decreaseHeader: 'Decrease',
      closingHeader: 'Closing Balance',
      noParty: 'No party',
      total: 'Total',
      receivables: {
        sheetName: 'Accounts Receivable',
        title: `Accounts Receivable (${arCode})`,
        partyHeader: 'Customer',
        negativeNote: 'Negative: customer advance / credit',
      },
      payables: {
        sheetName: 'Accounts Payable',
        title: `Accounts Payable (${apCode})`,
        partyHeader: 'Vendor',
        negativeNote: 'Negative: vendor advance / credit',
      },
    },
  };
}

function buildGlobalHeaderLines(unit: BookExportUnit, title: string, range: string): Array<{ text: string; bold: boolean }> {
  const lines: Array<{ text: string; bold: boolean }> = [];
  const name = unit.name?.trim();
  if (name) lines.push({ text: `Entity: ${name}`, bold: true });
  const taxCode = unit.taxCode?.trim();
  if (taxCode) lines.push({ text: `Tax ID: ${taxCode}`, bold: false });
  const address = unit.address?.trim();
  if (address) lines.push({ text: `Address: ${address}`, bold: false });
  lines.push({ text: title, bold: true });
  const period = range.trim();
  if (period) lines.push({ text: `Reporting Period: ${period}`, bold: false });
  return lines;
}

function writeSheetHeader(
  sheet: ExcelJS.Worksheet,
  isGlobal: boolean,
  unit: BookExportUnit,
  title: string,
  range: string,
): void {
  if (!isGlobal) {
    writeBookHeader(sheet, { unit, title, period: range, commit: true });
    return;
  }
  for (const line of buildGlobalHeaderLines(unit, title, range)) {
    const row = sheet.addRow([]);
    setText(row.getCell(1), line.text);
    if (line.bold) row.font = { bold: true };
    row.commit();
  }
}

function sheetHeaderRowCount(isGlobal: boolean, unit: BookExportUnit, title: string, range: string): number {
  if (!isGlobal) return bookHeaderRowCount({ unit, title, period: range, commit: true });
  return buildGlobalHeaderLines(unit, title, range).length;
}

function writeSheetSignatureFooter(sheet: ExcelJS.Worksheet, isGlobal: boolean, columnCount: number): void {
  if (!isGlobal) {
    writeBookSignatureFooter(sheet, { columnCount, commit: true });
    return;
  }
  const [col1, col2, col3] = signatureColumns(columnCount);
  sheet.addRow([]).commit();

  const dateRow = sheet.addRow([]);
  setText(dateRow.getCell(col3), GLOBAL_SIGNATURE_DATE_LINE);
  dateRow.font = { italic: true };
  dateRow.commit();

  const roleRow = sheet.addRow([]);
  setText(roleRow.getCell(col1), GLOBAL_SIGNATURE_ROLES[0]);
  setText(roleRow.getCell(col2), GLOBAL_SIGNATURE_ROLES[1]);
  setText(roleRow.getCell(col3), GLOBAL_SIGNATURE_ROLES[2]);
  roleRow.font = { bold: true };
  roleRow.commit();

  const hintRow = sheet.addRow([]);
  setText(hintRow.getCell(col1), GLOBAL_SIGNATURE_HINTS[0]);
  setText(hintRow.getCell(col2), GLOBAL_SIGNATURE_HINTS[1]);
  setText(hintRow.getCell(col3), GLOBAL_SIGNATURE_HINTS[2]);
  hintRow.font = { italic: true };
  hintRow.commit();
}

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

async function trialBalanceSheet(
  workbook: StreamedWorkbook,
  book: LedgerBook,
  range: string,
  unit: BookExportUnit,
  copy: LedgerWorkbookCopy,
): Promise<void> {
  const tbCopy = copy.trialBalance;
  const headerRows = sheetHeaderRowCount(copy.isGlobal, unit, tbCopy.title, range);
  const sheet = workbook.addWorksheet(tbCopy.sheetName, { views: [{ state: 'frozen', ySplit: headerRows + 1 }] });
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
  writeSheetHeader(sheet, copy.isGlobal, unit, tbCopy.title, range);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['code', tbCopy.headers.code],
    ['name', tbCopy.headers.name],
    ['openingDebit', tbCopy.headers.openingDebit],
    ['openingCredit', tbCopy.headers.openingCredit],
    ['debit', tbCopy.headers.debit],
    ['credit', tbCopy.headers.credit],
    ['closingDebit', tbCopy.headers.closingDebit],
    ['closingCredit', tbCopy.headers.closingCredit],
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
  setText(total.getCell('name'), tbCopy.total);
  for (const key of amountKeys) setMoney(total.getCell(key), book.trialBalance.totals[key]);
  total.font = { bold: true };
  total.commit();
  if (!book.trialBalance.balanced) {
    const note = sheet.addRow([]);
    setText(note.getCell('name'), tbCopy.unbalanced);
    note.commit();
  }
  writeSheetSignatureFooter(sheet, copy.isGlobal, 8);
  sheet.commit();
}

// One row per ledger line, so the one sheet that grows with the books: every row is committed as it is written (#2121).
async function generalLedgerSheet(
  workbook: StreamedWorkbook,
  book: LedgerBook,
  range: string,
  unit: BookExportUnit,
  copy: LedgerWorkbookCopy,
): Promise<void> {
  const glCopy = copy.generalLedger;
  const headerRows = sheetHeaderRowCount(copy.isGlobal, unit, glCopy.title, range);
  const sheet = workbook.addWorksheet(glCopy.sheetName, { views: [{ state: 'frozen', ySplit: headerRows + 1 }] });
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
  writeSheetHeader(sheet, copy.isGlobal, unit, glCopy.title, range);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['date', glCopy.headers.date],
    ['reference', glCopy.headers.reference],
    ['description', glCopy.headers.description],
    ['account', glCopy.headers.account],
    ['counter', glCopy.headers.counter],
    ['party', glCopy.headers.party],
    ['debit', glCopy.headers.debit],
    ['credit', glCopy.headers.credit],
    ['balanceDebit', glCopy.headers.balanceDebit],
    ['balanceCredit', glCopy.headers.balanceCredit],
  ];
  for (const [key, label] of labels) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  let written = 0;
  for (const ledger of book.ledgers) {
    sheet.addRow([]).commit();
    heading(sheet, 'description', glCopy.accountHeading(ledger.account.code, ledger.account.name)).commit();
    const opening = sheet.addRow([]);
    setText(opening.getCell('description'), glCopy.opening);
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
    setText(turnover.getCell('description'), glCopy.turnover);
    setMoney(turnover.getCell('debit'), ledger.debit);
    setMoney(turnover.getCell('credit'), ledger.credit);
    turnover.font = { bold: true };
    turnover.commit();
    const closing = sheet.addRow([]);
    setText(closing.getCell('description'), glCopy.closing);
    balanceCells(closing, 'balanceDebit', 'balanceCredit', ledger.closing);
    closing.font = { bold: true };
    closing.commit();
  }
  writeSheetSignatureFooter(sheet, copy.isGlobal, 10);
  sheet.commit();
}

async function partySheet(
  workbook: StreamedWorkbook,
  side: 'receivables' | 'payables',
  range: string,
  unit: BookExportUnit,
  ledger: PartyLedger,
  copy: LedgerWorkbookCopy,
): Promise<void> {
  const partiesCopy = copy.parties;
  const sideCopy = partiesCopy[side];
  const headerRows = sheetHeaderRowCount(copy.isGlobal, unit, sideCopy.title, range);
  const sheet = workbook.addWorksheet(sideCopy.sheetName, { views: [{ state: 'frozen', ySplit: headerRows + 1 }] });
  sheet.columns = [
    { key: 'taxCode', width: 16 },
    { key: 'party', width: 44 },
    { key: 'opening', width: 20 },
    { key: 'increase', width: 20 },
    { key: 'decrease', width: 20 },
    { key: 'closing', width: 20 },
  ];
  writeSheetHeader(sheet, copy.isGlobal, unit, sideCopy.title, range);
  const head = sheet.addRow([]);
  const labels: Array<[string, string]> = [
    ['taxCode', partiesCopy.taxCodeHeader],
    ['party', sideCopy.partyHeader],
    ['opening', partiesCopy.openingHeader],
    ['increase', partiesCopy.increaseHeader],
    ['decrease', partiesCopy.decreaseHeader],
    ['closing', partiesCopy.closingHeader],
  ];
  for (const [key, label] of labels) setText(head.getCell(key), label);
  head.font = { bold: true };
  head.commit();
  let written = 0;
  for (const r of ledger.rows) {
    const row = sheet.addRow([]);
    setText(row.getCell('taxCode'), r.partyTaxCode);
    setText(row.getCell('party'), r.partyId === null ? partiesCopy.noParty : r.partyName);
    setMoney(row.getCell('opening'), r.opening);
    setMoney(row.getCell('increase'), r.increase);
    setMoney(row.getCell('decrease'), r.decrease);
    setMoney(row.getCell('closing'), r.closing);
    row.commit();
    await pace(++written);
  }
  const total = sheet.addRow([]);
  setText(total.getCell('party'), partiesCopy.total);
  setMoney(total.getCell('opening'), ledger.totals.opening);
  setMoney(total.getCell('increase'), ledger.totals.increase);
  setMoney(total.getCell('decrease'), ledger.totals.decrease);
  setMoney(total.getCell('closing'), ledger.totals.closing);
  total.font = { bold: true };
  total.commit();
  const note = sheet.addRow([]);
  setText(note.getCell('party'), sideCopy.negativeNote);
  note.commit();
  writeSheetSignatureFooter(sheet, copy.isGlobal, 6);
  sheet.commit();
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
// Written as a stream (#2121): the general ledger has a row per posted line of the period.
export function buildLedgerWorkbook(book: LedgerBook, orgName: string, brand = 'Ludy', unit?: BookExportUnit): Promise<Uint8Array> {
  return streamWorkbook(async (workbook) => {
    const resolvedUnit = resolveBookUnit(unit ?? book.unit, orgName);
    const isGlobal = book.localizationPack === 'global';
    const arCode = (book.receivableCode ?? book.receivables.accountCode)?.trim() || (isGlobal ? '1100' : '131');
    const apCode = (book.payableCode ?? book.payables.accountCode)?.trim() || (isGlobal ? '2000' : '331');
    const copy = isGlobal ? globalCopy(arCode, apCode) : VN_COPY;
    workbook.creator = brand;
    workbook.lastModifiedBy = brand;
    workbook.title = copy.workbookTitle(book.period.period, orgName);
    const range = copy.periodRange(book.period.period, book.period.from, book.period.to);
    await trialBalanceSheet(workbook, book, range, resolvedUnit, copy);
    await generalLedgerSheet(workbook, book, range, resolvedUnit, copy);
    await partySheet(workbook, 'receivables', range, resolvedUnit, book.receivables, copy);
    await partySheet(workbook, 'payables', range, resolvedUnit, book.payables, copy);
  });
}
