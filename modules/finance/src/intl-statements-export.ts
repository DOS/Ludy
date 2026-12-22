// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware international financial statements Excel (.xlsx) and printable PDF/HTML export
// for US GAAP (us_gaap), UK GAAP (uk_gaap), and IFRS for SMEs (ifrs_sme) (Refs #11830, #11253).
// Preserves exact book-currency decimal precision (0, 2, or 3 decimals) via decimal.js (@ludy/l10n-vn)
// and neutralizes spreadsheet formula injection (=, +, -, @, \t, \r, \n) on every text cell.
import ExcelJS from 'exceljs';
import {
  ACCOUNTING_STANDARD_META,
  CURRENCY_MINOR_UNITS,
  isInternationalRegime,
  type InternationalAccountingRegime,
  type InternationalBalanceSheetOut,
  type InternationalCashFlowDirectOut,
  type InternationalIncomeStatementOut,
  type InternationalStatementsPayload,
  type IntlReportLineOut,
  type IntlReportSectionOut,
  type IntlUnmappedRowOut,
  type StatementVarianceMap,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { resolveBookUnit, signatureColumns, type BookExportUnit } from './book-export-chrome.ts';
import { decimalCell, type MoneyCell } from './export.ts';
import { computeLineVariance } from './domain/statement-variance.ts';
import type { ColumnAmounts, FinancialStatements } from './statements.ts';

const TEXT_FORMAT = '@';
const NOTICE_COLOR = 'FFB45309';
const EXCEL_SIGNIFICANT_DIGITS = 15;
const PCT_NUM_FMT = '+0.00"%";-0.00"%";0.00"%"';
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r\n]/;

export const INTL_SIGNATURE_DATE_LINE = 'Date: ........................';
export const INTL_SIGNATURE_ROLES = [
  'Prepared by',
  'Chief Accountant',
  'Authorized Signatory',
] as const;
export const INTL_SIGNATURE_HINTS = [
  '(Signature, Full Name)',
  '(Signature, Full Name)',
  '(Signature, Full Name, Stamp)',
] as const;
export const INTL_SIGNATURE_ROW_COUNT = 4;

export const INTL_MIXED_CHARTS_NOTICE =
  'Warning: Part of this period or a comparison column was recorded under a different chart of accounts; figures may not be directly comparable.';

export function intlDraftNotice(regime: InternationalAccountingRegime, currency: string): string {
  const meta = ACCOUNTING_STANDARD_META[regime];
  return `DRAFT: Financial statements prepared under ${meta.displayLabel} in ${currency}. Review with your accountant before external filing.`;
}

/**
 * Neutralizes spreadsheet formula/cell injection on text values by prefixing a single quote
 * whenever the string starts with '=', '+', '-', '@', '\t', '\r', or '\n'.
 */
export function sanitizeSpreadsheetText(value: string | null | undefined): string {
  const text = value ?? '';
  return FORMULA_TRIGGER_RE.test(text) ? `'${text}` : text;
}

/** Resolves ISO 4217 minor units (0 for VND/JPY/KRW, 2 for USD/EUR/GBP, 3 for KWD/BHD/OMR). */
export function currencyMinorUnits(currency: string): number {
  const code = currency.trim().toUpperCase();
  return CURRENCY_MINOR_UNITS[code] ?? 2;
}

/**
 * Formats a decimal string to exact book-currency decimal precision using decimal.js (never JS floats).
 * Never silently truncates fractional digits already present in the ledger amount.
 */
export function formatCurrencyDecimal(amount: string, currency: string): string {
  const exact = money(amount);
  const places = Math.max(currencyMinorUnits(currency), exact.decimalPlaces());
  const fixed = exact.toFixed(places);
  const negative = fixed.startsWith('-');
  const unsigned = negative ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const formatted = fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
  return negative ? `-${formatted}` : formatted;
}

/**
 * Chooses how to store an international statement amount in Excel with exact book-currency precision.
 * Uses a numeric cell with explicit currency decimal numFmt only when exact within Excel's 15
 * significant digits; otherwise writes the exact formatted decimal string as right-aligned text.
 */
export function currencyMoneyCell(amount: string, currency: string): MoneyCell {
  const exact = money(amount);
  const places = Math.max(currencyMinorUnits(currency), exact.decimalPlaces());
  const numFmt = places === 0 ? '#,##0' : `#,##0.${'0'.repeat(places)}`;
  if (exact.isZero()) return { kind: 'number', value: 0, numFmt };
  const canonical = exact.toFixed();
  if (exact.precision(true) <= EXCEL_SIGNIFICANT_DIGITS) {
    const asNumber = Number(canonical);
    if (Number.isFinite(asNumber) && new Decimal(String(asNumber)).eq(exact)) {
      return { kind: 'number', value: asNumber, numFmt };
    }
  }
  return { kind: 'text', value: exact.toFixed(places) };
}

function setSafeText(cell: ExcelJS.Cell, value: string | null | undefined): void {
  cell.value = sanitizeSpreadsheetText(value);
  cell.numFmt = TEXT_FORMAT;
}

function setCurrencyMoney(cell: ExcelJS.Cell, amount: string, currency: string): void {
  const value = currencyMoneyCell(amount, currency);
  cell.value = value.value;
  if (value.kind === 'number') {
    cell.numFmt = value.numFmt;
  } else {
    cell.numFmt = TEXT_FORMAT;
    cell.alignment = { horizontal: 'right' };
  }
}

function setPercentCell(cell: ExcelJS.Cell, deltaPct: string | null): void {
  if (deltaPct === null) {
    setSafeText(cell, 'N/A');
    cell.alignment = { horizontal: 'right' };
    return;
  }
  const value = decimalCell(deltaPct);
  if (value.kind === 'number') {
    cell.value = value.value;
    cell.numFmt = PCT_NUM_FMT;
  } else {
    setSafeText(cell, `${value.value}%`);
    cell.alignment = { horizontal: 'right' };
  }
}

interface IntlComparisonColumn {
  header: string;
  amounts: ColumnAmounts;
  varianceSuffix?: string;
  variance?: StatementVarianceMap | null;
  balanced?: boolean;
  unmapped: number;
}

const SHEET_NAMES: Readonly<
  Record<InternationalAccountingRegime, { balanceSheet: string; incomeStatement: string; cashFlow: string }>
> = {
  us_gaap: {
    balanceSheet: 'Balance Sheet',
    incomeStatement: 'Income Statement',
    cashFlow: 'Cash Flow Statement',
  },
  uk_gaap: {
    balanceSheet: 'Balance Sheet',
    incomeStatement: 'Profit and Loss',
    cashFlow: 'Cash Flow Statement',
  },
  ifrs_sme: {
    balanceSheet: 'Statement of Financial Position',
    incomeStatement: 'Comprehensive Income',
    cashFlow: 'Cash Flow Statement',
  },
};

function writeIntlHeader(
  sheet: ExcelJS.Worksheet,
  options: {
    regime: InternationalAccountingRegime;
    currency: string;
    unit: BookExportUnit;
    title: string;
    periodLabel: string;
  },
): number {
  const meta = ACCOUNTING_STANDARD_META[options.regime];
  const lines: Array<{ text: string; bold: boolean; notice?: boolean }> = [
    { text: intlDraftNotice(options.regime, options.currency), bold: true, notice: true },
  ];
  if (options.unit.name) {
    lines.push({ text: `Entity: ${sanitizeSpreadsheetText(options.unit.name)}`, bold: true });
  }
  if (options.unit.taxCode) {
    lines.push({ text: `Tax ID: ${sanitizeSpreadsheetText(options.unit.taxCode)}`, bold: false });
  }
  if (options.unit.address) {
    lines.push({ text: `Address: ${sanitizeSpreadsheetText(options.unit.address)}`, bold: false });
  }
  lines.push({ text: options.title, bold: true });
  lines.push({ text: `Accounting Standard: ${meta.displayLabel}`, bold: false });
  lines.push({ text: `Reporting Period: ${options.periodLabel}`, bold: false });
  lines.push({ text: `Currency: ${options.currency}`, bold: false });

  for (const line of lines) {
    const row = sheet.addRow([]);
    setSafeText(row.getCell('label'), line.text);
    if (line.notice) row.font = { bold: true, color: { argb: NOTICE_COLOR } };
    else if (line.bold) row.font = { bold: true };
  }
  return lines.length;
}

function writeIntlSignatureFooter(sheet: ExcelJS.Worksheet, columnCount: number): number {
  const [col1, col2, col3] = signatureColumns(columnCount);
  sheet.addRow([]);

  const dateRow = sheet.addRow([]);
  setSafeText(dateRow.getCell(col3), INTL_SIGNATURE_DATE_LINE);
  dateRow.font = { italic: true };

  const roleRow = sheet.addRow([]);
  setSafeText(roleRow.getCell(col1), INTL_SIGNATURE_ROLES[0]);
  setSafeText(roleRow.getCell(col2), INTL_SIGNATURE_ROLES[1]);
  setSafeText(roleRow.getCell(col3), INTL_SIGNATURE_ROLES[2]);
  roleRow.font = { bold: true };

  const hintRow = sheet.addRow([]);
  setSafeText(hintRow.getCell(col1), INTL_SIGNATURE_HINTS[0]);
  setSafeText(hintRow.getCell(col2), INTL_SIGNATURE_HINTS[1]);
  setSafeText(hintRow.getCell(col3), INTL_SIGNATURE_HINTS[2]);
  hintRow.font = { italic: true };

  return INTL_SIGNATURE_ROW_COUNT;
}

function setupIntlColumns(
  sheet: ExcelJS.Worksheet,
  comparisons: readonly IntlComparisonColumn[],
  amountHeader: string,
  currency: string,
  headerRows: number,
): number {
  const columnCount = 3 + comparisons.length * 3;
  sheet.columns = [
    { key: 'label', width: 58 },
    { key: 'accounts', width: 18 },
    { key: 'amount', width: 22 },
    ...comparisons.flatMap((_, i) => [
      { key: `compare${i}`, width: 24 },
      { key: `deltaAmt${i}`, width: 22 },
      { key: `deltaPct${i}`, width: 16 },
    ]),
  ];
  const head = sheet.addRow([]);
  setSafeText(head.getCell('label'), 'Line Item');
  setSafeText(head.getCell('accounts'), 'Accounts');
  setSafeText(head.getCell('amount'), `${amountHeader} (${currency})`);
  comparisons.forEach((c, i) => {
    const suffix = comparisons.length > 1 && c.varianceSuffix ? ` ${c.varianceSuffix}` : '';
    setSafeText(head.getCell(`compare${i}`), `${c.header} (${currency})`);
    setSafeText(head.getCell(`deltaAmt${i}`), `Change${suffix} (${currency})`);
    setSafeText(head.getCell(`deltaPct${i}`), `Change${suffix} (%)`);
  });
  head.font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: headerRows + 1 }];
  return columnCount;
}

function appendLineRow(
  sheet: ExcelJS.Worksheet,
  options: {
    key: string;
    label: string;
    accounts?: readonly string[];
    amount: string;
    bold?: boolean;
    indent?: boolean;
  },
  currency: string,
  comparisons: readonly IntlComparisonColumn[],
): void {
  const row = sheet.addRow([]);
  setSafeText(row.getCell('label'), options.indent ? `  ${options.label}` : options.label);
  setSafeText(row.getCell('accounts'), options.accounts && options.accounts.length > 0 ? options.accounts.join(', ') : '');
  setCurrencyMoney(row.getCell('amount'), options.amount, currency);
  comparisons.forEach((c, i) => {
    const prior = c.amounts[options.key] ?? '0';
    const variance = c.variance?.[options.key] ?? computeLineVariance(options.amount, prior);
    setCurrencyMoney(row.getCell(`compare${i}`), prior, currency);
    setCurrencyMoney(row.getCell(`deltaAmt${i}`), variance.deltaVnd, currency);
    setPercentCell(row.getCell(`deltaPct${i}`), variance.deltaPct);
  });
  if (options.bold) row.font = { bold: true };
}

function appendSection(
  sheet: ExcelJS.Worksheet,
  section: IntlReportSectionOut,
  totalKey: string,
  currency: string,
  comparisons: readonly IntlComparisonColumn[],
): void {
  const heading = sheet.addRow([]);
  setSafeText(heading.getCell('label'), section.labelEn);
  heading.font = { bold: true };

  for (const line of section.lines) {
    appendLineRow(
      sheet,
      {
        key: line.key,
        label: line.labelEn,
        accounts: line.accountCodes,
        amount: line.amount,
        bold: Boolean(line.total),
        indent: true,
      },
      currency,
      comparisons,
    );
  }

  appendLineRow(
    sheet,
    {
      key: totalKey,
      label: `Total ${section.labelEn}`,
      amount: section.total,
      bold: true,
    },
    currency,
    comparisons,
  );
}

function appendUnmappedRows(
  sheet: ExcelJS.Worksheet,
  unmapped: readonly IntlUnmappedRowOut[],
  currency: string,
): void {
  if (unmapped.length === 0) return;
  sheet.addRow([]);
  const warn = sheet.addRow([]);
  setSafeText(
    warn.getCell('label'),
    'Warning: The following account balances are not mapped to any statement line (debit positive, credit negative):',
  );
  warn.font = { bold: true };
  for (const u of unmapped) {
    const row = sheet.addRow([]);
    const displayLabel = [u.accountName, u.partyName].filter(Boolean).join(', ') || u.accountCode;
    setSafeText(row.getCell('label'), displayLabel);
    setSafeText(row.getCell('accounts'), u.accountCode);
    setCurrencyMoney(row.getCell('amount'), u.amount, currency);
  }
}

function appendComparisonWarnings(sheet: ExcelJS.Worksheet, comparisons: readonly IntlComparisonColumn[]): void {
  for (const c of comparisons) {
    if (c.balanced === false) {
      setSafeText(sheet.addRow([]).getCell('label'), `Warning: Balance Sheet for column ${c.header} is out of balance.`);
    }
    if (c.unmapped > 0) {
      setSafeText(
        sheet.addRow([]).getCell('label'),
        `Warning: Column ${c.header} has ${c.unmapped} unmapped account balance(s); figures may be incomplete.`,
      );
    }
  }
}

function buildBalanceSheetWorksheet(
  workbook: ExcelJS.Workbook,
  bs: InternationalBalanceSheetOut,
  asOf: string,
  unit: BookExportUnit,
  comparisons: readonly IntlComparisonColumn[],
): { sheet: ExcelJS.Worksheet; columnCount: number } {
  const sheet = workbook.addWorksheet(SHEET_NAMES[bs.regime].balanceSheet);
  const currency = bs.currency.trim().toUpperCase();
  sheet.columns = [{ key: 'label', width: 58 }];
  const headerRows = writeIntlHeader(sheet, {
    regime: bs.regime,
    currency,
    unit,
    title: bs.titleEn,
    periodLabel: `As of ${asOf}`,
  });
  const columnCount = setupIntlColumns(sheet, comparisons, `As of ${asOf}`, currency, headerRows);

  appendSection(sheet, bs.currentAssets, 'current_assets_total', currency, comparisons);
  appendSection(sheet, bs.nonCurrentAssets, 'non_current_assets_total', currency, comparisons);
  appendLineRow(
    sheet,
    { key: 'total_assets', label: bs.totalLabels.totalAssets.en, amount: bs.totalAssets, bold: true },
    currency,
    comparisons,
  );

  appendSection(sheet, bs.currentLiabilities, 'current_liabilities_total', currency, comparisons);
  appendSection(sheet, bs.nonCurrentLiabilities, 'non_current_liabilities_total', currency, comparisons);
  appendLineRow(
    sheet,
    { key: 'total_liabilities', label: bs.totalLabels.totalLiabilities.en, amount: bs.totalLiabilities, bold: true },
    currency,
    comparisons,
  );

  appendSection(sheet, bs.equity, 'total_equity', currency, comparisons);
  appendLineRow(
    sheet,
    { key: 'total_equity', label: bs.totalLabels.totalEquity.en, amount: bs.totalEquity, bold: true },
    currency,
    comparisons,
  );
  appendLineRow(
    sheet,
    {
      key: 'total_liabilities_and_equity',
      label: bs.totalLabels.totalLiabilitiesAndEquity.en,
      amount: bs.totalLiabilitiesAndEquity,
      bold: true,
    },
    currency,
    comparisons,
  );

  appendUnmappedRows(sheet, bs.unmapped, currency);
  appendComparisonWarnings(sheet, comparisons);

  if (!bs.balanced) {
    const note = sheet.addRow([]);
    setSafeText(
      note.getCell('label'),
      `Warning: Balance Sheet is out of balance (difference: ${formatCurrencyDecimal(bs.diff, currency)} ${currency}).`,
    );
    note.font = { bold: true };
  }

  return { sheet, columnCount };
}

function buildIncomeStatementWorksheet(
  workbook: ExcelJS.Workbook,
  incomeStatement: InternationalIncomeStatementOut,
  period: { period: string; from: string; to: string },
  unit: BookExportUnit,
  comparisons: readonly IntlComparisonColumn[],
): { sheet: ExcelJS.Worksheet; columnCount: number } {
  const sheet = workbook.addWorksheet(SHEET_NAMES[incomeStatement.regime].incomeStatement);
  const currency = incomeStatement.currency.trim().toUpperCase();
  sheet.columns = [{ key: 'label', width: 58 }];
  const headerRows = writeIntlHeader(sheet, {
    regime: incomeStatement.regime,
    currency,
    unit,
    title: incomeStatement.titleEn,
    periodLabel: `${period.period} (${period.from} to ${period.to})`,
  });
  const columnCount = setupIntlColumns(sheet, comparisons, 'Current Period', currency, headerRows);

  for (const line of incomeStatement.lines) {
    appendLineRow(
      sheet,
      {
        key: line.key,
        label: line.labelEn,
        accounts: line.accountCodes,
        amount: line.amount,
        bold: Boolean(line.total),
      },
      currency,
      comparisons,
    );
  }

  appendUnmappedRows(sheet, incomeStatement.unmapped, currency);
  appendComparisonWarnings(sheet, comparisons);

  return { sheet, columnCount };
}

function buildCashFlowWorksheet(
  workbook: ExcelJS.Workbook,
  cashFlow: InternationalCashFlowDirectOut,
  period: { period: string; from: string; to: string },
  unit: BookExportUnit,
  comparisons: readonly IntlComparisonColumn[],
): { sheet: ExcelJS.Worksheet; columnCount: number } {
  const sheet = workbook.addWorksheet(SHEET_NAMES[cashFlow.regime].cashFlow);
  const currency = cashFlow.currency.trim().toUpperCase();
  sheet.columns = [{ key: 'label', width: 58 }];
  const headerRows = writeIntlHeader(sheet, {
    regime: cashFlow.regime,
    currency,
    unit,
    title: cashFlow.titleEn,
    periodLabel: `${period.period} (${period.from} to ${period.to})`,
  });
  const columnCount = setupIntlColumns(sheet, comparisons, 'Current Period', currency, headerRows);

  appendSection(sheet, cashFlow.operating, 'operating_total', currency, comparisons);
  appendSection(sheet, cashFlow.investing, 'investing_total', currency, comparisons);
  appendSection(sheet, cashFlow.financing, 'financing_total', currency, comparisons);

  for (const line of cashFlow.summaryLines) {
    appendLineRow(
      sheet,
      {
        key: line.key,
        label: line.labelEn,
        accounts: line.accountCodes,
        amount: line.amount,
        bold: Boolean(line.total),
      },
      currency,
      comparisons,
    );
  }

  appendComparisonWarnings(sheet, comparisons);

  if (!cashFlow.balanced) {
    const note = sheet.addRow([]);
    setSafeText(
      note.getCell('label'),
      `Warning: Cash Flow Statement closing cash differs from Balance Sheet cash by ${formatCurrencyDecimal(cashFlow.diff, currency)} ${currency}.`,
    );
    note.font = { bold: true };
  }

  return { sheet, columnCount };
}

function buildFlatFallbackWorksheet(
  workbook: ExcelJS.Workbook,
  options: {
    sheetName: string;
    regime: InternationalAccountingRegime;
    currency: string;
    unit: BookExportUnit;
    title: string;
    periodLabel: string;
    amountHeader: string;
    lines: readonly { code: string; label: string; amount: string; total: boolean }[];
    unmapped: readonly IntlUnmappedRowOut[];
    comparisons: readonly IntlComparisonColumn[];
    unbalancedMessage?: string;
  },
): { sheet: ExcelJS.Worksheet; columnCount: number } {
  const sheet = workbook.addWorksheet(options.sheetName);
  sheet.columns = [{ key: 'label', width: 58 }];
  const headerRows = writeIntlHeader(sheet, {
    regime: options.regime,
    currency: options.currency,
    unit: options.unit,
    title: options.title,
    periodLabel: options.periodLabel,
  });
  const columnCount = setupIntlColumns(sheet, options.comparisons, options.amountHeader, options.currency, headerRows);
  for (const line of options.lines) {
    appendLineRow(
      sheet,
      { key: line.code, label: line.label, amount: line.amount, bold: line.total },
      options.currency,
      options.comparisons,
    );
  }
  appendUnmappedRows(sheet, options.unmapped, options.currency);
  appendComparisonWarnings(sheet, options.comparisons);
  if (options.unbalancedMessage) {
    const note = sheet.addRow([]);
    setSafeText(note.getCell('label'), options.unbalancedMessage);
    note.font = { bold: true };
  }
  return { sheet, columnCount };
}

/**
 * Builds a dedicated international Excel (.xlsx) workbook for US GAAP, UK GAAP, or IFRS for SMEs.
 * Never falls back to Vietnam TT133/TT99 templates.
 */
export async function buildInternationalStatementsWorkbook(
  statements: FinancialStatements,
  orgName: string,
  brand = 'Ludy',
  unit?: BookExportUnit,
): Promise<Uint8Array> {
  const intl = statements.international;
  const regimeCandidate = intl?.regime ?? statements.regime;
  if (!regimeCandidate || !isInternationalRegime(regimeCandidate)) {
    throw new Error(`expected an international accounting regime (us_gaap, uk_gaap, ifrs_sme), got ${String(regimeCandidate)}`);
  }
  const regime: InternationalAccountingRegime = regimeCandidate;
  const currency = (intl?.currency ?? statements.currency ?? 'USD').trim().toUpperCase();
  const meta = ACCOUNTING_STANDARD_META[regime];
  const resolvedUnit = resolveBookUnit(unit ?? statements.unit, orgName);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = brand;
  workbook.title = `${meta.displayLabel} Financial Statements ${statements.period.period} ${resolvedUnit.name ?? orgName}`;

  const { startOfYear, lastYear, previous } = statements.comparison;
  const bsComparisons: IntlComparisonColumn[] = startOfYear
    ? [
        {
          header: `Start of Year (${startOfYear.asOf})`,
          amounts: startOfYear.amounts,
          variance: statements.variance?.b01StartOfYear ?? null,
          balanced: startOfYear.balanced,
          unmapped: startOfYear.unmapped,
        },
      ]
    : [];

  const isComparisons: IntlComparisonColumn[] = [
    ...(lastYear
      ? [
          {
            header: `${statements.period.kind === 'year' ? 'Prior Year' : 'Prior Year Period'} (${lastYear.period})`,
            amounts: lastYear.amounts,
            varianceSuffix: 'YoY',
            variance: statements.variance?.b02LastYear ?? null,
            unmapped: lastYear.unmapped,
          },
        ]
      : []),
    ...(previous
      ? [
          {
            header: `Prior Period (${previous.period})`,
            amounts: previous.amounts,
            varianceSuffix: 'PoP',
            variance: statements.variance?.b02Previous ?? null,
            unmapped: previous.unmapped,
          },
        ]
      : []),
  ];

  const cfComparisons: IntlComparisonColumn[] = statements.b03?.lastYear
    ? [
        {
          header: `${statements.period.kind === 'year' ? 'Prior Year' : 'Prior Year Period'} (${statements.b03.lastYear.period})`,
          amounts: statements.b03.lastYear.amounts,
          variance: statements.variance?.b03LastYear ?? null,
          unmapped: 0,
        },
      ]
    : [];

  const sheets: Array<{ sheet: ExcelJS.Worksheet; columnCount: number }> = [];

  if (intl) {
    sheets.push(
      buildBalanceSheetWorksheet(workbook, intl.balanceSheet, statements.b01.asOf, resolvedUnit, bsComparisons),
      buildIncomeStatementWorksheet(
        workbook,
        intl.incomeStatement,
        { period: statements.period.period, from: statements.b02.from, to: statements.b02.to },
        resolvedUnit,
        isComparisons,
      ),
    );
    if (intl.cashFlow) {
      sheets.push(
        buildCashFlowWorksheet(
          workbook,
          intl.cashFlow,
          {
            period: statements.period.period,
            from: statements.b03?.from ?? statements.period.from,
            to: statements.b03?.to ?? statements.period.to,
          },
          resolvedUnit,
          cfComparisons,
        ),
      );
    }
  } else {
    sheets.push(
      buildFlatFallbackWorksheet(workbook, {
        sheetName: SHEET_NAMES[regime].balanceSheet,
        regime,
        currency,
        unit: resolvedUnit,
        title: meta.statementTitles.balanceSheet,
        periodLabel: `As of ${statements.b01.asOf}`,
        amountHeader: `As of ${statements.b01.asOf}`,
        lines: statements.b01.lines,
        unmapped: statements.b01.unmapped,
        comparisons: bsComparisons,
        ...(!statements.b01.balanced ? { unbalancedMessage: 'Warning: Balance Sheet is out of balance.' } : {}),
      }),
      buildFlatFallbackWorksheet(workbook, {
        sheetName: SHEET_NAMES[regime].incomeStatement,
        regime,
        currency,
        unit: resolvedUnit,
        title: meta.statementTitles.incomeStatement,
        periodLabel: `${statements.period.period} (${statements.b02.from} to ${statements.b02.to})`,
        amountHeader: 'Current Period',
        lines: statements.b02.lines,
        unmapped: statements.b02.unmapped,
        comparisons: isComparisons,
      }),
    );
    if (statements.b03) {
      sheets.push(
        buildFlatFallbackWorksheet(workbook, {
          sheetName: SHEET_NAMES[regime].cashFlow,
          regime,
          currency,
          unit: resolvedUnit,
          title: meta.statementTitles.cashFlow,
          periodLabel: `${statements.period.period} (${statements.b03.from} to ${statements.b03.to})`,
          amountHeader: 'Current Period',
          lines: statements.b03.lines,
          unmapped: [],
          comparisons: cfComparisons,
        }),
      );
    }
  }

  for (const entry of sheets) {
    if (statements.mixedCharts === true) {
      setSafeText(entry.sheet.addRow([]).getCell(1), INTL_MIXED_CHARTS_NOTICE);
    }
    writeIntlSignatureFooter(entry.sheet, entry.columnCount);
  }

  return new Uint8Array(await workbook.xlsx.writeBuffer());
}

function escapeHtml(value: string | null | undefined): string {
  return (value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderHtmlSectionRows(section: IntlReportSectionOut, currency: string, locale: 'en' | 'vi'): string {
  const isEn = locale === 'en';
  const sectionLabel = isEn ? section.labelEn : section.labelVi;
  const totalLabel = isEn ? `Total ${sectionLabel}` : `Cộng ${sectionLabel}`;
  const lineRows = section.lines
    .map((line: IntlReportLineOut) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? ' class="subtotal"' : '';
      return `<tr${cls}><td class="indent">${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatCurrencyDecimal(line.amount, currency))}</td></tr>`;
    })
    .join('\n');
  return [
    `<tr class="section-head"><td colspan="3">${escapeHtml(sectionLabel)}</td></tr>`,
    lineRows,
    `<tr class="subtotal"><td>${escapeHtml(totalLabel)}</td><td></td><td class="num">${escapeHtml(formatCurrencyDecimal(section.total, currency))}</td></tr>`,
  ].join('\n');
}

function renderHtmlUnmapped(unmapped: readonly IntlUnmappedRowOut[], currency: string, locale: 'en' | 'vi'): string {
  if (unmapped.length === 0) return '';
  const heading =
    locale === 'en'
      ? 'Accounts not yet mapped to a statement line'
      : 'Các tài khoản chưa ánh xạ vào chỉ tiêu báo cáo';
  const items = unmapped
    .map((u) => {
      const desc = [u.accountName, u.partyName].filter(Boolean).join(', ');
      return `<li><span class="mono">${escapeHtml(u.accountCode)}</span>${desc ? ` ${escapeHtml(desc)}` : ''}: <span class="num">${escapeHtml(formatCurrencyDecimal(u.amount, currency))} ${escapeHtml(currency)}</span></li>`;
    })
    .join('\n');
  return `<div class="warning-box"><strong>${escapeHtml(heading)}</strong><ul>${items}</ul></div>`;
}

export interface InternationalPrintHtmlOptions {
  readonly locale?: 'en' | 'vi';
  readonly unit?: BookExportUnit;
  readonly printHint?: string;
}

/**
 * Builds a clean, audit-ready, print-optimized HTML document (for browser Print / Save as PDF)
 * for US GAAP, UK GAAP, and IFRS for SMEs financial statements.
 */
export function buildInternationalStatementsPrintHtml(
  international: InternationalStatementsPayload,
  period: { period?: string; from: string; to: string },
  orgName: string,
  options: InternationalPrintHtmlOptions = {},
): string {
  const locale: 'en' | 'vi' = options.locale === 'vi' ? 'vi' : 'en';
  const isEn = locale === 'en';
  const meta = ACCOUNTING_STANDARD_META[international.regime];
  const currency = international.currency.trim().toUpperCase();
  const resolvedUnit = resolveBookUnit(options.unit, orgName);
  const entityName = resolvedUnit.name ?? orgName;
  const { balanceSheet: bs, incomeStatement: is, cashFlow: cf } = international;
  const pick = (pair: { en: string; vi: string }) => (isEn ? pair.en : pair.vi);

  const periodRange = period.period ? `${period.period} (${period.from} to ${period.to})` : `${period.from} to ${period.to}`;
  const periodRangeVi = period.period ? `${period.period} (${period.from} đến ${period.to})` : `${period.from} đến ${period.to}`;

  const copy = isEn
    ? {
        docTitle: `${meta.displayLabel} Financial Statements - ${entityName}`,
        printHint:
          options.printHint ??
          'Use your browser Print dialog (Ctrl+P / Cmd+P) and choose "Save as PDF" to save an audit-ready PDF copy.',
        draftNotice: intlDraftNotice(international.regime, currency),
        entityLabel: 'Entity',
        taxIdLabel: 'Tax ID',
        addressLabel: 'Address',
        standardLabel: 'Accounting Standard',
        currencyLabel: 'Book Currency',
        periodLabel: 'Reporting Period',
        asOf: `As of ${period.to}`,
        forPeriod: `For the period ${periodRange}`,
        colLine: 'Line Item',
        colAccounts: 'Accounts',
        colAmount: `Amount (${currency})`,
        balanced: 'Balanced',
        outOfBalance: (diff: string) => `Out of balance (diff ${formatCurrencyDecimal(diff, currency)} ${currency})`,
        sigDate: INTL_SIGNATURE_DATE_LINE,
        sigRoles: INTL_SIGNATURE_ROLES,
        sigHints: INTL_SIGNATURE_HINTS,
      }
    : {
        docTitle: `Báo cáo tài chính ${meta.displayLabel} - ${entityName}`,
        printHint:
          options.printHint ??
          'Dùng hộp thoại In của trình duyệt (Ctrl+P / Cmd+P) và chọn "Lưu dưới dạng PDF" để lưu bản PDF hoàn chỉnh.',
        draftNotice: `BẢN NHÁP: Báo cáo tài chính lập theo chuẩn mực ${meta.displayLabel} bằng đơn vị tiền tệ ${currency}. Kiểm tra cùng kế toán trước khi nộp bên ngoài.`,
        entityLabel: 'Đơn vị',
        taxIdLabel: 'Mã số thuế',
        addressLabel: 'Địa chỉ',
        standardLabel: 'Chuẩn mực kế toán',
        currencyLabel: 'Đồng tiền hạch toán',
        periodLabel: 'Kỳ báo cáo',
        asOf: `Tại ngày ${period.to}`,
        forPeriod: `Kỳ ${periodRangeVi}`,
        colLine: 'Chỉ tiêu',
        colAccounts: 'Tài khoản',
        colAmount: `Số tiền (${currency})`,
        balanced: 'Cân đối',
        outOfBalance: (diff: string) => `Chênh lệch (${formatCurrencyDecimal(diff, currency)} ${currency})`,
        sigDate: 'Ngày ..... tháng ..... năm .....',
        sigRoles: ['Người lập biểu', 'Kế toán trưởng', 'Người đại diện theo pháp luật'] as const,
        sigHints: ['(Ký, họ tên)', '(Ký, họ tên)', '(Ký, họ tên, đóng dấu)'] as const,
      };

  const bsTitle = isEn ? bs.titleEn : bs.titleVi;
  const isTitle = isEn ? is.titleEn : is.titleVi;
  const cfTitle = cf ? (isEn ? cf.titleEn : cf.titleVi) : '';

  const bsHtml = `
<section class="statement">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(bsTitle)}</h2>
      <p class="sub">${escapeHtml(copy.asOf)}</p>
    </div>
    <span class="badge ${bs.balanced ? 'badge-ok' : 'badge-warn'}">${escapeHtml(bs.balanced ? copy.balanced : copy.outOfBalance(bs.diff))}</span>
  </div>
  ${renderHtmlUnmapped(bs.unmapped, currency, locale)}
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${renderHtmlSectionRows(bs.currentAssets, currency, locale)}
      ${renderHtmlSectionRows(bs.nonCurrentAssets, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalAssets))}</td><td></td><td class="num">${escapeHtml(formatCurrencyDecimal(bs.totalAssets, currency))}</td></tr>
      ${renderHtmlSectionRows(bs.currentLiabilities, currency, locale)}
      ${renderHtmlSectionRows(bs.nonCurrentLiabilities, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalLiabilities))}</td><td></td><td class="num">${escapeHtml(formatCurrencyDecimal(bs.totalLiabilities, currency))}</td></tr>
      ${renderHtmlSectionRows(bs.equity, currency, locale)}
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalEquity))}</td><td></td><td class="num">${escapeHtml(formatCurrencyDecimal(bs.totalEquity, currency))}</td></tr>
      <tr class="grand-total"><td>${escapeHtml(pick(bs.totalLabels.totalLiabilitiesAndEquity))}</td><td></td><td class="num">${escapeHtml(formatCurrencyDecimal(bs.totalLiabilitiesAndEquity, currency))}</td></tr>
    </tbody>
  </table>
</section>`;

  const isRows = is.lines
    .map((line) => {
      const label = isEn ? line.labelEn : line.labelVi;
      const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
      const cls = line.total ? ' class="grand-total"' : '';
      return `<tr${cls}><td>${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatCurrencyDecimal(line.amount, currency))}</td></tr>`;
    })
    .join('\n');

  const isHtml = `
<section class="statement page-break">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(isTitle)}</h2>
      <p class="sub">${escapeHtml(copy.forPeriod)}</p>
    </div>
  </div>
  ${renderHtmlUnmapped(is.unmapped, currency, locale)}
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${isRows}
    </tbody>
  </table>
</section>`;

  const cfHtml = cf
    ? `
<section class="statement page-break">
  <div class="statement-head">
    <div>
      <h2>${escapeHtml(cfTitle)}</h2>
      <p class="sub">${escapeHtml(copy.forPeriod)}</p>
    </div>
    <span class="badge ${cf.balanced ? 'badge-ok' : 'badge-warn'}">${escapeHtml(cf.balanced ? copy.balanced : copy.outOfBalance(cf.diff))}</span>
  </div>
  <table>
    <thead><tr><th>${escapeHtml(copy.colLine)}</th><th class="w-acct">${escapeHtml(copy.colAccounts)}</th><th class="num w-amt">${escapeHtml(copy.colAmount)}</th></tr></thead>
    <tbody>
      ${renderHtmlSectionRows(cf.operating, currency, locale)}
      ${renderHtmlSectionRows(cf.investing, currency, locale)}
      ${renderHtmlSectionRows(cf.financing, currency, locale)}
      ${cf.summaryLines
        .map((line) => {
          const label = isEn ? line.labelEn : line.labelVi;
          const codes = line.accountCodes && line.accountCodes.length > 0 ? line.accountCodes.join(', ') : '';
          const cls = line.total ? ' class="grand-total"' : '';
          return `<tr${cls}><td>${escapeHtml(label)}</td><td class="mono">${escapeHtml(codes)}</td><td class="num">${escapeHtml(formatCurrencyDecimal(line.amount, currency))}</td></tr>`;
        })
        .join('\n')}
    </tbody>
  </table>
</section>`
    : '';

  const metaRows = [
    `<dt>${escapeHtml(copy.entityLabel)}</dt><dd><strong>${escapeHtml(entityName)}</strong></dd>`,
    ...(resolvedUnit.taxCode ? [`<dt>${escapeHtml(copy.taxIdLabel)}</dt><dd>${escapeHtml(resolvedUnit.taxCode)}</dd>`] : []),
    ...(resolvedUnit.address ? [`<dt>${escapeHtml(copy.addressLabel)}</dt><dd>${escapeHtml(resolvedUnit.address)}</dd>`] : []),
    `<dt>${escapeHtml(copy.standardLabel)}</dt><dd>${escapeHtml(meta.displayLabel)}</dd>`,
    `<dt>${escapeHtml(copy.periodLabel)}</dt><dd>${escapeHtml(isEn ? periodRange : periodRangeVi)}</dd>`,
    `<dt>${escapeHtml(copy.currencyLabel)}</dt><dd class="mono">${escapeHtml(currency)}</dd>`,
  ].join('\n');

  return `<!DOCTYPE html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(copy.docTitle)}</title>
<style>
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #111827; background: #ffffff; margin: 0; padding: 20px; font-size: 12px; line-height: 1.45; }
.hint { border: 1px dashed #9ca3af; background: #f9fafb; padding: 8px 12px; margin-bottom: 14px; border-radius: 6px; font-size: 12px; }
.draft { border: 1px solid #f59e0b; background: #fffbeb; color: #92400e; padding: 8px 12px; margin-bottom: 16px; border-radius: 6px; font-weight: 600; }
header { border-bottom: 2px solid #111827; padding-bottom: 12px; margin-bottom: 20px; }
header h1 { margin: 0 0 8px; font-size: 18px; }
dl.meta { display: grid; grid-template-columns: 150px 1fr; gap: 3px 12px; margin: 0; }
dl.meta dt { color: #4b5563; }
dl.meta dd { margin: 0; }
section.statement { margin-bottom: 24px; }
.statement-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 8px; }
.statement-head h2 { margin: 0; font-size: 15px; }
.sub { margin: 2px 0 0; color: #4b5563; font-size: 11px; }
.badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
.badge-ok { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
.badge-warn { background: #fffbeb; color: #92400e; border: 1px solid #fcd34d; }
.warning-box { border: 1px solid #fcd34d; background: #fffbeb; color: #92400e; padding: 8px 10px; margin-bottom: 10px; border-radius: 6px; }
.warning-box ul { margin: 4px 0 0; padding-left: 18px; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th, td { border-bottom: 1px solid #e5e7eb; padding: 5px 8px; text-align: left; vertical-align: top; overflow-wrap: anywhere; }
thead th { background: #f3f4f6; border-top: 1px solid #9ca3af; border-bottom: 1px solid #9ca3af; font-weight: 600; }
.w-acct { width: 18%; }
.w-amt { width: 24%; }
.indent { padding-left: 20px; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: #4b5563; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
tr.section-head td { background: #f9fafb; font-weight: 600; padding-top: 8px; }
tr.subtotal td { font-weight: 600; border-top: 1px solid #9ca3af; }
tr.grand-total td { font-weight: 700; border-top: 1.5px solid #111827; border-bottom: 2px solid #111827; background: #f9fafb; }
footer.signatures { margin-top: 28px; page-break-inside: avoid; }
footer.signatures .date { text-align: right; font-style: italic; margin-bottom: 12px; }
footer.signatures .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; text-align: center; }
footer.signatures .role { font-weight: 600; }
footer.signatures .sig-hint { font-style: italic; color: #6b7280; font-size: 11px; margin-top: 2px; }
@media print {
  body { padding: 0; }
  .hint { display: none; }
  .page-break { page-break-before: always; }
}
</style>
</head>
<body>
<div class="hint">${escapeHtml(copy.printHint)}</div>
<div class="draft">${escapeHtml(copy.draftNotice)}</div>
<header>
  <h1>${escapeHtml(copy.docTitle)}</h1>
  <dl class="meta">
    ${metaRows}
  </dl>
</header>
${bsHtml}
${isHtml}
${cfHtml}
<footer class="signatures">
  <div class="date">${escapeHtml(copy.sigDate)}</div>
  <div class="grid">
    <div><div class="role">${escapeHtml(copy.sigRoles[0])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[0])}</div></div>
    <div><div class="role">${escapeHtml(copy.sigRoles[1])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[1])}</div></div>
    <div><div class="role">${escapeHtml(copy.sigRoles[2])}</div><div class="sig-hint">${escapeHtml(copy.sigHints[2])}</div></div>
  </div>
</footer>
</body>
</html>`;
}
