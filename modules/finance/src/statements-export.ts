// Excel export of a period's financial statements (issue #154) for the accountant: B01-DNN at the period's last day
// and B02-DNN for the period, one sheet each, with the comparison columns of the screen (#2090): B01's start of year,
// and B02 for the same period of the previous year and, for a month or a quarter, for the period right before. A
// comparison that does not exist (before the year 2000) has no column. The line codes and the account mapping are a DRAFT nobody has verified
// (domain/tt133-reports.ts), so each sheet says so on its first line, and lists the balances no line reads. Same cell
// rules as the other exports (export.ts): amounts exact through moneyCell, text never read as a formula. Labels stay
// Vietnamese in every locale.
import ExcelJS from 'exceljs';
import { isInternationalRegime, type StatementVarianceMap } from '@ludy/kernel-contract';
import {
  resolveBookUnit,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import { decimalCell, setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import { buildInternationalStatementsWorkbook } from './intl-statements-export.ts';
import type { B09AccountLine, B09NotesReport, B09PartyLine } from './domain/b09-notes.ts';
import { computeLineVariance } from './domain/statement-variance.ts';
import { b01For } from './domain/tt99-reports.ts';
import type { ColumnAmounts, FinancialStatements, StatementLine, UnmappedRow } from './statements.ts';

export const DRAFT_NOTICE = 'BẢN NHÁP: mã chỉ tiêu và cách lấy số liệu từ tài khoản chưa được kế toán kiểm tra; không dùng để nộp.';
export const B03_DRAFT_NOTICE = 'BẢN NHÁP B03-DNN (phương pháp trực tiếp): cách phân loại dòng tiền từ tài khoản đối ứng chờ kế toán xác nhận tại #61; không dùng để nộp.';
export const B09_DRAFT_NOTICE = 'BẢN NHÁP B09-DNN (Thuyết minh BCTC): tổng hợp số liệu từ sổ cái, bố cục và các mục thuyết minh chữ chờ kế toán xác nhận tại #61; dùng để đối chiếu và nhập HTKK.';
// B02 read under the TT99 chart (#5187): the line codes and the account map were checked against the official text (#5269) but not confirmed by the accountant (#61).
export const TT99_NOTICE = 'Kết quả hoạt động kinh doanh (B02) đọc theo hệ thống tài khoản Thông tư 99, mã chỉ tiêu đã đối chiếu với văn bản chính thức, kế toán chưa xác nhận.';
// The fixed label of a TT99 B01 (#5204): every placement of an account on a line is Ludy's own, until the accountant confirms it (#61). It sits under the draft notice at the top of the sheet.
export const B01_TT99_DRAFT = 'Bản nháp, kế toán chưa xác nhận cách lập';
export const MIXED_CHARTS_NOTICE = 'Cảnh báo: kỳ này hoặc một cột so sánh có phần ghi sổ theo hệ thống tài khoản khác; mọi cột đọc theo hệ thống của ngày cuối kỳ nên số liệu có thể lệch.';

// A column beside the period's own: its heading, and the amount of each line by code (a line the column's period has no
// entries for reads 0), paired with its exact Delta VND and Delta % variance columns (#10959).
interface ComparisonColumn {
  header: string;
  amounts: ColumnAmounts;
  /** Optional short label appended to variance headers when a sheet carries multiple comparison columns (e.g. B02). */
  varianceSuffix?: string;
  variance?: StatementVarianceMap | null;
  // B01's two warnings for the column's date, and the balances of the column's period no line reads.
  balanced?: boolean;
  unmapped: number;
}

const PCT_NUM_FMT = '+0.00"%";-0.00"%";0.00"%"';

function setPercentCell(cell: ExcelJS.Cell, deltaPct: string | null): void {
  if (deltaPct === null) {
    setText(cell, 'N/A');
    cell.alignment = { horizontal: 'right' };
    return;
  }
  const value = decimalCell(deltaPct);
  if (value.kind === 'number') {
    cell.value = value.value;
    cell.numFmt = PCT_NUM_FMT;
  } else {
    setText(cell, `${value.value}%`);
    cell.alignment = { horizontal: 'right' };
  }
}

function statementSheet(
  workbook: ExcelJS.Workbook,
  name: string,
  title: string,
  period: string,
  unit: BookExportUnit,
  column: string,
  lines: readonly StatementLine[],
  unmapped: readonly UnmappedRow[],
  comparisons: readonly ComparisonColumn[] = [],
  // Fixed lines under the draft notice (the TT99 B01's draft label).
  notices: readonly string[] = [],
  // The codes of total assets and total sources the unbalanced warnings of the columns name.
  totals: { assets: string; sources: string } = { assets: '200', sources: '500' },
  currency = 'VND',
): { sheet: ExcelJS.Worksheet; columnCount: number } {
  const sheet = workbook.addWorksheet(name);
  const columnCount = 3 + comparisons.length * 3;
  sheet.columns = [
    { key: 'label', width: 64 },
    { key: 'code', width: 10 },
    { key: 'amount', width: 22 },
    ...comparisons.flatMap((_, i) => [
      { key: `compare${i}`, width: 26 },
      { key: `deltaVnd${i}`, width: 22 },
      { key: `deltaPct${i}`, width: 18 },
    ]),
  ];
  const headerRows = writeBookHeader(sheet, {
    notices: [DRAFT_NOTICE, ...notices],
    unit,
    title,
    period,
    col: 'label',
  });
  const head = sheet.addRow([]);
  setText(head.getCell('label'), 'Chỉ tiêu');
  setText(head.getCell('code'), 'Mã số');
  setText(head.getCell('amount'), column);
  comparisons.forEach((c, i) => {
    const suffix = comparisons.length > 1 && c.varianceSuffix ? ` ${c.varianceSuffix}` : '';
    setText(head.getCell(`compare${i}`), c.header);
    setText(head.getCell(`deltaVnd${i}`), `Chênh lệch${suffix} (${currency})`);
    setText(head.getCell(`deltaPct${i}`), `Chênh lệch${suffix} (%)`);
  });
  head.font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: headerRows + 1 }];
  for (const line of lines) {
    const row = sheet.addRow([]);
    setText(row.getCell('label'), line.label);
    setText(row.getCell('code'), line.code);
    setMoney(row.getCell('amount'), line.amount);
    comparisons.forEach((c, i) => {
      const prior = c.amounts[line.code] ?? '0';
      const variance = c.variance?.[line.code] ?? computeLineVariance(line.amount, prior);
      setMoney(row.getCell(`compare${i}`), prior);
      setMoney(row.getCell(`deltaVnd${i}`), variance.deltaVnd);
      setPercentCell(row.getCell(`deltaPct${i}`), variance.deltaPct);
    });
    if (line.total) row.font = { bold: true };
  }
  if (unmapped.length > 0) {
    sheet.addRow([]);
    const warn = sheet.addRow([]);
    setText(warn.getCell('label'), 'Cảnh báo: các số dư dưới đây chưa được chỉ tiêu nào đọc, báo cáo chưa đầy đủ (số dư Nợ dương, Có âm)');
    warn.font = { bold: true };
    for (const u of unmapped) {
      const row = sheet.addRow([]);
      setText(row.getCell('label'), [u.accountName, u.partyName].filter(Boolean).join(', ') || u.accountCode);
      setText(row.getCell('code'), u.accountCode);
      setMoney(row.getCell('amount'), u.amount);
    }
  }
  // A comparison column that is incomplete or does not balance says so, as the sheet's own figures do.
  for (const c of comparisons) {
    if (c.balanced === false) {
      setText(sheet.addRow([]).getCell('label'), `Cảnh báo: tổng tài sản (mã ${totals.assets}) và tổng nguồn vốn (mã ${totals.sources}) của cột ${c.header} không bằng nhau`);
    }
    if (c.unmapped > 0) {
      setText(sheet.addRow([]).getCell('label'), `Cảnh báo: cột ${c.header} có số dư chưa được chỉ tiêu nào đọc, báo cáo chưa đầy đủ`);
    }
  }
  return { sheet, columnCount };
}

// brand: the product name users see (BRAND_NAME, #1045), as the file's creator.
export async function buildStatementsWorkbook(
  statements: FinancialStatements,
  orgName: string,
  brand = 'Ludy',
  unit?: BookExportUnit,
): Promise<Uint8Array> {
  if (statements.international || (statements.regime && isInternationalRegime(statements.regime))) {
    return buildInternationalStatementsWorkbook(statements, orgName, brand, unit);
  }
  const workbook = new ExcelJS.Workbook();
  const resolvedUnit = resolveBookUnit(unit ?? statements.unit, orgName);
  workbook.creator = brand;
  workbook.title = `Báo cáo tài chính ${statements.period.period} ${orgName}`;
  const { startOfYear, lastYear, previous } = statements.comparison;
  const tt99 = statements.regime === 'tt99';
  // The form's own name: B01-DNN / B02-DNN under Circular 133, B 01-DN / B 02-DN under Circular 99.
  const form = tt99 ? 'DN' : 'DNN';
  const totals = b01For(tt99 ? 'tt99' : 'tt133');
  const currency = (statements.currency ?? 'VND').trim().toUpperCase();
  const b01 = statementSheet(
    workbook,
    `B01-${form}`,
    `Báo cáo tình hình tài chính (B01-${form}) tại ngày ${statements.b01.asOf}`,
    `Tại ngày ${statements.b01.asOf}`,
    resolvedUnit,
    `Số cuối kỳ (${statements.b01.asOf})`,
    statements.b01.lines,
    statements.b01.unmapped,
    startOfYear
      ? [
          {
            header: `Số đầu năm (${startOfYear.asOf})`,
            amounts: startOfYear.amounts,
            variance: statements.variance?.b01StartOfYear ?? null,
            balanced: startOfYear.balanced,
            unmapped: startOfYear.unmapped,
          },
        ]
      : [],
    tt99 ? [B01_TT99_DRAFT] : [],
    totals,
    currency,
  );
  if (!statements.b01.balanced) {
    const note = b01.sheet.addRow([]);
    setText(note.getCell('label'), `Cảnh báo: tổng tài sản (mã ${totals.assets}) và tổng nguồn vốn (mã ${totals.sources}) không bằng nhau`);
    note.font = { bold: true };
  }
  const b02 = statementSheet(
    workbook,
    `B02-${form}`,
    `Báo cáo kết quả hoạt động kinh doanh (B02-${form})`,
    `kỳ ${statements.period.period} (${statements.b02.from} đến ${statements.b02.to})`,
    resolvedUnit,
    `Kỳ này`,
    statements.b02.lines,
    statements.b02.unmapped,
    [
      ...(lastYear
        ? [
            {
              header: `${statements.period.kind === 'year' ? 'Năm trước' : 'Cùng kỳ năm trước'} (${lastYear.period})`,
              amounts: lastYear.amounts,
              varianceSuffix: 'cùng kỳ',
              variance: statements.variance?.b02LastYear ?? null,
              unmapped: lastYear.unmapped,
            },
          ]
        : []),
      ...(previous
        ? [
            {
              header: `Kỳ liền trước (${previous.period})`,
              amounts: previous.amounts,
              varianceSuffix: 'kỳ trước',
              variance: statements.variance?.b02Previous ?? null,
              unmapped: previous.unmapped,
            },
          ]
        : []),
    ],
    [],
    totals,
    currency,
  );
  if (tt99) setText(b02.sheet.addRow([]).getCell('label'), TT99_NOTICE);
  const extraSheets: Array<{ sheet: ExcelJS.Worksheet; columnCount: number }> = [];
  if (statements.b03) {
    const b03Last = statements.b03.lastYear;
    const b03 = statementSheet(
      workbook,
      'B03-DNN',
      'Báo cáo lưu chuyển tiền tệ - phương pháp trực tiếp (B03-DNN)',
      `kỳ ${statements.period.period} (${statements.b03.from} đến ${statements.b03.to})`,
      resolvedUnit,
      'Kỳ này',
      statements.b03.lines,
      [],
      b03Last
        ? [
            {
              header: `${statements.period.kind === 'year' ? 'Năm trước' : 'Cùng kỳ năm trước'} (${b03Last.period})`,
              amounts: b03Last.amounts,
              variance: statements.variance?.b03LastYear ?? null,
              unmapped: 0,
            },
          ]
        : [],
      [B03_DRAFT_NOTICE],
      totals,
      currency,
    );
    extraSheets.push(b03);
  }
  if (statements.b09) {
    extraSheets.push({
      sheet: buildB09Sheet(workbook, statements.b09, statements.period.period, statements.period.from, statements.period.to, resolvedUnit),
      columnCount: 8,
    });
  }
  for (const entry of [b01, b02, ...extraSheets]) {
    if (statements.mixedCharts === true) setText(entry.sheet.addRow([]).getCell(1), MIXED_CHARTS_NOTICE);
    writeBookSignatureFooter(entry.sheet, { columnCount: entry.columnCount });
  }
  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

function addMovementSection(
  sheet: ExcelJS.Worksheet,
  headingText: string,
  rows: readonly B09AccountLine[],
  total: { opening: string; increase: string; decrease: string; closing: string },
): void {
  sheet.addRow([]);
  const title = sheet.addRow([]);
  setText(title.getCell('col1'), headingText);
  title.font = { bold: true };
  const head = sheet.addRow([]);
  setText(head.getCell('col1'), 'Số hiệu TK');
  setText(head.getCell('col2'), 'Chỉ tiêu');
  setText(head.getCell('col3'), 'Số đầu kỳ');
  setText(head.getCell('col4'), 'Tăng trong kỳ');
  setText(head.getCell('col5'), 'Giảm trong kỳ');
  setText(head.getCell('col6'), 'Số cuối kỳ');
  head.font = { bold: true };
  for (const r of rows) {
    const row = sheet.addRow([]);
    setText(row.getCell('col1'), r.accountCode);
    setText(row.getCell('col2'), r.label);
    setMoney(row.getCell('col3'), r.opening);
    setMoney(row.getCell('col4'), r.increase);
    setMoney(row.getCell('col5'), r.decrease);
    setMoney(row.getCell('col6'), r.closing);
  }
  const foot = sheet.addRow([]);
  setText(foot.getCell('col2'), 'Cộng');
  setMoney(foot.getCell('col3'), total.opening);
  setMoney(foot.getCell('col4'), total.increase);
  setMoney(foot.getCell('col5'), total.decrease);
  setMoney(foot.getCell('col6'), total.closing);
  foot.font = { bold: true };
}

function addPartySection(
  sheet: ExcelJS.Worksheet,
  headingText: string,
  partyLabel: string,
  rows: readonly B09PartyLine[],
  total: { openingDebit: string; openingCredit: string; debit: string; credit: string; closingDebit: string; closingCredit: string },
): void {
  sheet.addRow([]);
  const title = sheet.addRow([]);
  setText(title.getCell('col1'), headingText);
  title.font = { bold: true };
  const head = sheet.addRow([]);
  setText(head.getCell('col1'), 'MST');
  setText(head.getCell('col2'), partyLabel);
  setText(head.getCell('col3'), 'Dư Nợ đầu kỳ');
  setText(head.getCell('col4'), 'Dư Có đầu kỳ');
  setText(head.getCell('col5'), 'Phát sinh Nợ');
  setText(head.getCell('col6'), 'Phát sinh Có');
  setText(head.getCell('col7'), 'Dư Nợ cuối kỳ');
  setText(head.getCell('col8'), 'Dư Có cuối kỳ');
  head.font = { bold: true };
  for (const r of rows) {
    const row = sheet.addRow([]);
    setText(row.getCell('col1'), r.partyTaxCode ?? '');
    setText(row.getCell('col2'), r.partyName ?? 'Chưa gắn đối tượng');
    setMoney(row.getCell('col3'), r.openingDebit);
    setMoney(row.getCell('col4'), r.openingCredit);
    setMoney(row.getCell('col5'), r.debit);
    setMoney(row.getCell('col6'), r.credit);
    setMoney(row.getCell('col7'), r.closingDebit);
    setMoney(row.getCell('col8'), r.closingCredit);
  }
  const foot = sheet.addRow([]);
  setText(foot.getCell('col2'), 'Tổng cộng');
  setMoney(foot.getCell('col3'), total.openingDebit);
  setMoney(foot.getCell('col4'), total.openingCredit);
  setMoney(foot.getCell('col5'), total.debit);
  setMoney(foot.getCell('col6'), total.credit);
  setMoney(foot.getCell('col7'), total.closingDebit);
  setMoney(foot.getCell('col8'), total.closingCredit);
  foot.font = { bold: true };
}

function buildB09Sheet(
  workbook: ExcelJS.Workbook,
  b09: B09NotesReport,
  period: string,
  from: string,
  to: string,
  unit: BookExportUnit,
): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet('B09-DNN');
  sheet.columns = [
    { key: 'col1', width: 16 },
    { key: 'col2', width: 44 },
    { key: 'col3', width: 20 },
    { key: 'col4', width: 20 },
    { key: 'col5', width: 20 },
    { key: 'col6', width: 20 },
    { key: 'col7', width: 20 },
    { key: 'col8', width: 20 },
  ];
  const headerRows = writeBookHeader(sheet, {
    notices: [DRAFT_NOTICE, B09_DRAFT_NOTICE],
    unit,
    title: 'Thuyết minh báo cáo tài chính (B09-DNN)',
    period: `kỳ ${period} (${from} đến ${to})`,
    col: 'col1',
  });
  sheet.views = [{ state: 'frozen', ySplit: headerRows }];

  addMovementSection(sheet, '1. Tiền (TK 111, 112)', b09.cash.rows, b09.cash.total);
  addPartySection(sheet, '2. Phải thu của khách hàng (TK 131 theo đối tượng)', 'Khách hàng', b09.receivables.rows, b09.receivables.total);
  addMovementSection(sheet, '3. Hàng tồn kho (TK 151 - 157)', b09.inventories.rows, b09.inventories.total);

  sheet.addRow([]);
  const faTitle = sheet.addRow([]);
  setText(faTitle.getCell('col1'), '4. Tài sản cố định hữu hình và vô hình (TK 211, 214)');
  faTitle.font = { bold: true };
  const faHead = sheet.addRow([]);
  setText(faHead.getCell('col1'), 'Số hiệu TK');
  setText(faHead.getCell('col2'), 'Chỉ tiêu');
  setText(faHead.getCell('col3'), 'Số đầu kỳ');
  setText(faHead.getCell('col4'), 'Tăng trong kỳ');
  setText(faHead.getCell('col5'), 'Giảm trong kỳ');
  setText(faHead.getCell('col6'), 'Số cuối kỳ');
  faHead.font = { bold: true };
  for (const item of [b09.fixedAssets.cost, b09.fixedAssets.accumulatedDepreciation]) {
    const row = sheet.addRow([]);
    setText(row.getCell('col1'), item.accountCode);
    setText(row.getCell('col2'), item.label);
    setMoney(row.getCell('col3'), item.opening);
    setMoney(row.getCell('col4'), item.increase);
    setMoney(row.getCell('col5'), item.decrease);
    setMoney(row.getCell('col6'), item.closing);
  }
  const nbvRow = sheet.addRow([]);
  setText(nbvRow.getCell('col2'), 'Giá trị còn lại của TSCĐ (211 - 214)');
  setMoney(nbvRow.getCell('col3'), b09.fixedAssets.netBookValue.opening);
  setMoney(nbvRow.getCell('col6'), b09.fixedAssets.netBookValue.closing);
  nbvRow.font = { bold: true };

  addPartySection(sheet, '5. Phải trả người bán (TK 331 theo đối tượng)', 'Nhà cung cấp', b09.payables.rows, b09.payables.total);
  addMovementSection(sheet, '6. Vốn chủ sở hữu (TK 411, 421)', b09.equity.rows, b09.equity.total);

  return sheet;
}
