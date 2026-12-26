// SPDX-License-Identifier: AGPL-3.0-only
// Formula-safe UTF-8 BOM RFC 4180 CSV export helpers for Working Capital Workbench (#12111):
// AR/AP 5-bucket aging summary (with undated/advances lines and partial/estimated metadata rows)
// and Credit-Risk Watchlist schedule. Preserves canonical decimal strings without JS float math.
import {
  WORKING_CAPITAL_AGING_BUCKET_KEYS,
  type CreditRiskWatchlistRowOut,
  type FinanceWorkingCapitalOut,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

export const CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;
const SAFE_SIGNED_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const NEGATIVE_ZERO_RE = /^-0+(?:\.0+)?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkingCapitalAgingCsvLabels {
  headers: {
    period: string;
    asOf: string;
    currency: string;
    lineItem: string;
    arAmount: string;
    arSharePct: string;
    apAmount: string;
    apSharePct: string;
    notes: string;
  };
  buckets: Readonly<Record<(typeof WORKING_CAPITAL_AGING_BUCKET_KEYS)[number], string>>;
  rows: {
    datedSubtotal: string;
    overdueTotal: string;
    undatedBalance: string;
    totalOpenBalance: string;
    advances: string;
    metadataTruncated: string;
    metadataEstimatedDueDates: string;
  };
  notes: {
    truncatedBody: string;
    estimatedDueDatesBody: string;
    scopeAr: string;
    scopeAp: string;
    scopeBoth: string;
  };
}

export interface CreditWatchlistCsvLabels {
  headers: {
    period: string;
    asOf: string;
    customerName: string;
    riskLevel: string;
    overdueAmount: string;
    openBalance: string;
    oldestOverdueDays: string;
    grossMarginPct: string;
    riskReasons: string;
    currency: string;
  };
  unnamedCustomer: string;
  riskLevels: Readonly<Record<CreditRiskWatchlistRowOut['riskLevel'], string>>;
  reasons: Readonly<Record<CreditRiskWatchlistRowOut['reasons'][number], string>>;
  truncatedRowLabel: string;
  truncatedNotice: string;
  arScanTruncatedRowLabel: string;
  arScanTruncatedNotice: string;
}

export interface WorkingCapitalExecutiveCsvLabels {
  headers: {
    section: string;
    item: string;
    amount: string;
    daysOrShare: string;
    statusOrDue: string;
    currency: string;
  };
  sections: {
    kpi: string;
    slowPayers: string;
    upcomingPayables: string;
    metadata: string;
  };
  kpis: {
    period: string;
    asOf: string;
    openAr: string;
    openAp: string;
    netArMinusAp: string;
    closingInventory: string;
    dsoDays: string;
    dpoDays: string;
    dioDays: string;
    cccDays: string;
    arOverdue: string;
    apOverdue: string;
  };
  unnamedCustomer: string;
  unnamedSupplier: string;
  notAvailable: string;
  cccWithInventoryNote: string;
  cccServiceNote: string;
  truncatedNote: string;
  estimatedDueDatesNote: string;
}

/**
 * Escapes a single text CSV cell per RFC 4180 and neutralizes spreadsheet formula injection
 * (`=`, `+`, `-`, `@`, `\t`, `\r` both raw and after leading whitespace).
 */
export function sanitizeWorkingCapitalCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Preserves canonical decimal strings (including signed decimals such as negative gross margins)
 * with zero JS floating-point drift, while neutralizing any non-numeric or formula-like input.
 */
export function formatWorkingCapitalDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (SAFE_SIGNED_DECIMAL_RE.test(trimmed)) {
    return NEGATIVE_ZERO_RE.test(trimmed) ? trimmed.slice(1) : trimmed;
  }
  if (FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(trimmed)) {
    return sanitizeWorkingCapitalCsvCell(raw);
  }
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return sanitizeWorkingCapitalCsvCell(raw);
    const fixed = dec.toFixed();
    const normalized = NEGATIVE_ZERO_RE.test(fixed) ? fixed.slice(1) : fixed;
    return SAFE_SIGNED_DECIMAL_RE.test(normalized)
      ? normalized
      : sanitizeWorkingCapitalCsvCell(raw);
  } catch {
    return sanitizeWorkingCapitalCsvCell(raw);
  }
}

function resolveCsvPartyName(partyName: string | null | undefined, fallbackLabel: string): string {
  const raw = partyName ?? '';
  const trimmed = raw.trim();
  if (!trimmed || UUID_PATTERN.test(trimmed)) return fallbackLabel;
  // Preserve leading whitespace when neutralizing formula payloads so leading-space attacks stay visibly escaped.
  if (FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(trimmed)) {
    return raw;
  }
  return trimmed;
}

function resolveAgingScopeText(
  arFlag: boolean,
  apFlag: boolean,
  notes: WorkingCapitalAgingCsvLabels['notes'],
): string {
  if (arFlag && apFlag) return notes.scopeBoth;
  return arFlag ? notes.scopeAr : notes.scopeAp;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CSV for AR (131) vs AP (331) Aging Summary,
 * including all 5 buckets, shares, undated/advances lines, and explicit metadata rows
 * whenever AR or AP aging data is truncated or uses estimated due dates.
 */
export function buildWorkingCapitalAgingCsv(
  data: Pick<FinanceWorkingCapitalOut, 'period' | 'asOf' | 'arAging' | 'apAging'>,
  bookCurrency: string,
  labels: WorkingCapitalAgingCsvLabels,
): string {
  const currency = bookCurrency.trim() || 'VND';
  const headerCells = [
    labels.headers.period,
    labels.headers.asOf,
    labels.headers.currency,
    labels.headers.lineItem,
    labels.headers.arAmount,
    labels.headers.arSharePct,
    labels.headers.apAmount,
    labels.headers.apSharePct,
    labels.headers.notes,
  ];
  const lines: string[] = [headerCells.map(sanitizeWorkingCapitalCsvCell).join(',')];

  const pushRow = (
    lineItem: string,
    arAmount: string,
    arSharePct: string,
    apAmount: string,
    apSharePct: string,
    notes: string = '',
  ): void => {
    lines.push(
      [
        sanitizeWorkingCapitalCsvCell(data.period),
        sanitizeWorkingCapitalCsvCell(data.asOf),
        sanitizeWorkingCapitalCsvCell(currency),
        sanitizeWorkingCapitalCsvCell(lineItem),
        formatWorkingCapitalDecimalCell(arAmount),
        formatWorkingCapitalDecimalCell(arSharePct),
        formatWorkingCapitalDecimalCell(apAmount),
        formatWorkingCapitalDecimalCell(apSharePct),
        sanitizeWorkingCapitalCsvCell(notes),
      ].join(','),
    );
  };

  for (const bucketKey of WORKING_CAPITAL_AGING_BUCKET_KEYS) {
    pushRow(
      labels.buckets[bucketKey],
      data.arAging.buckets[bucketKey],
      data.arAging.bucketSharesPct[bucketKey],
      data.apAging.buckets[bucketKey],
      data.apAging.bucketSharesPct[bucketKey],
    );
  }

  pushRow(labels.rows.datedSubtotal, data.arAging.datedTotal, '', data.apAging.datedTotal, '');
  pushRow(
    labels.rows.overdueTotal,
    data.arAging.overdueTotal,
    data.arAging.overdueSharePct,
    data.apAging.overdueTotal,
    data.apAging.overdueSharePct,
  );
  pushRow(labels.rows.undatedBalance, data.arAging.undated, '', data.apAging.undated, '');
  pushRow(labels.rows.totalOpenBalance, data.arAging.totalOpen, '', data.apAging.totalOpen, '');
  pushRow(labels.rows.advances, data.arAging.advances, '', data.apAging.advances, '');

  const isAgingTruncated = data.arAging.truncated || data.apAging.truncated;
  if (isAgingTruncated) {
    const scope = resolveAgingScopeText(data.arAging.truncated, data.apAging.truncated, labels.notes);
    pushRow(
      labels.rows.metadataTruncated,
      '',
      '',
      '',
      '',
      `${labels.notes.truncatedBody} (${scope})`,
    );
  }

  const hasEstimatedDueDates = data.arAging.estimatedDueDates || data.apAging.estimatedDueDates;
  if (hasEstimatedDueDates) {
    const scope = resolveAgingScopeText(
      data.arAging.estimatedDueDates,
      data.apAging.estimatedDueDates,
      labels.notes,
    );
    pushRow(
      labels.rows.metadataEstimatedDueDates,
      '',
      '',
      '',
      '',
      `${labels.notes.estimatedDueDatesBody} (${scope})`,
    );
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CSV for the Credit-Risk Watchlist,
 * guarding against UUID leaks, float drift, formula injection, and undisclosed truncation
 * (distinguishing AR scan cap from the watchlist display limit; unaffected by AP-only truncation).
 */
export function buildCreditWatchlistCsv(
  data: Pick<
    FinanceWorkingCapitalOut,
    'period' | 'asOf' | 'arAging' | 'watchlist' | 'watchlistSummary'
  >,
  bookCurrency: string,
  labels: CreditWatchlistCsvLabels,
): string {
  const currency = bookCurrency.trim() || 'VND';
  const headerCells = [
    labels.headers.period,
    labels.headers.asOf,
    labels.headers.customerName,
    labels.headers.riskLevel,
    labels.headers.overdueAmount,
    labels.headers.openBalance,
    labels.headers.oldestOverdueDays,
    labels.headers.grossMarginPct,
    labels.headers.riskReasons,
    labels.headers.currency,
  ];
  const lines: string[] = [headerCells.map(sanitizeWorkingCapitalCsvCell).join(',')];

  for (const row of data.watchlist) {
    const customerName = resolveCsvPartyName(row.partyName, labels.unnamedCustomer);
    const riskLevelLabel = labels.riskLevels[row.riskLevel] ?? row.riskLevel;
    const oldestOverdueDays =
      Number.isInteger(row.maxDaysOverdue) && row.maxDaysOverdue >= 0
        ? String(row.maxDaysOverdue)
        : '0';
    const grossMarginCell =
      row.grossMarginPct !== null && row.marginStatus !== 'unknown'
        ? formatWorkingCapitalDecimalCell(row.grossMarginPct)
        : '';
    const riskReasons = row.reasons.map((code) => labels.reasons[code] ?? code).join('; ');

    lines.push(
      [
        sanitizeWorkingCapitalCsvCell(data.period),
        sanitizeWorkingCapitalCsvCell(data.asOf),
        sanitizeWorkingCapitalCsvCell(customerName),
        sanitizeWorkingCapitalCsvCell(riskLevelLabel),
        formatWorkingCapitalDecimalCell(row.overdueTotal),
        formatWorkingCapitalDecimalCell(row.totalOpenAr),
        oldestOverdueDays,
        grossMarginCell,
        sanitizeWorkingCapitalCsvCell(riskReasons),
        sanitizeWorkingCapitalCsvCell(currency),
      ].join(','),
    );
  }

  if (data.watchlistSummary.truncated) {
    lines.push(
      [
        sanitizeWorkingCapitalCsvCell(data.period),
        sanitizeWorkingCapitalCsvCell(data.asOf),
        sanitizeWorkingCapitalCsvCell(labels.truncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        sanitizeWorkingCapitalCsvCell(labels.truncatedNotice),
        sanitizeWorkingCapitalCsvCell(currency),
      ].join(','),
    );
  }

  if (data.arAging.truncated) {
    lines.push(
      [
        sanitizeWorkingCapitalCsvCell(data.period),
        sanitizeWorkingCapitalCsvCell(data.asOf),
        sanitizeWorkingCapitalCsvCell(labels.arScanTruncatedRowLabel),
        '',
        '',
        '',
        '',
        '',
        sanitizeWorkingCapitalCsvCell(labels.arScanTruncatedNotice),
        sanitizeWorkingCapitalCsvCell(currency),
      ].join(','),
    );
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 executive/banker Working Capital CSV
 * covering DSO/DPO/DIO/CCC KPIs, Top-5 Slow-Paying Customers, Top-5 Upcoming Supplier Payables,
 * and explicit truncation / estimated-due-date disclosures.
 */
export function buildWorkingCapitalExecutiveCsv(
  data: Pick<
    FinanceWorkingCapitalOut,
    | 'period'
    | 'from'
    | 'flowTo'
    | 'asOf'
    | 'arAging'
    | 'apAging'
    | 'ratios'
    | 'topSlowPayingCustomers'
    | 'topUpcomingSupplierPayables'
    | 'truncated'
  >,
  bookCurrency: string,
  labels: WorkingCapitalExecutiveCsvLabels,
): string {
  const currency = bookCurrency.trim() || 'VND';
  const lines: string[] = [
    [
      labels.headers.section,
      labels.headers.item,
      labels.headers.amount,
      labels.headers.daysOrShare,
      labels.headers.statusOrDue,
      labels.headers.currency,
    ]
      .map(sanitizeWorkingCapitalCsvCell)
      .join(','),
  ];

  const pushRow = (
    section: string,
    item: string,
    amount: string,
    daysOrShare: string,
    statusOrDue: string,
    rowCurrency: string = currency,
  ): void => {
    lines.push(
      [
        sanitizeWorkingCapitalCsvCell(section),
        sanitizeWorkingCapitalCsvCell(item),
        formatWorkingCapitalDecimalCell(amount),
        formatWorkingCapitalDecimalCell(daysOrShare),
        sanitizeWorkingCapitalCsvCell(statusOrDue),
        sanitizeWorkingCapitalCsvCell(rowCurrency),
      ].join(','),
    );
  };

  pushRow(
    labels.sections.kpi,
    labels.kpis.period,
    '',
    String(data.ratios.periodDays),
    `${data.period} (${data.from}..${data.flowTo})`,
    '',
  );
  pushRow(labels.sections.kpi, labels.kpis.asOf, '', '', data.asOf, '');
  pushRow(labels.sections.kpi, labels.kpis.openAr, data.ratios.closingAr, '', String(data.arAging.openPartyCount), currency);
  pushRow(labels.sections.kpi, labels.kpis.openAp, data.ratios.closingAp, '', String(data.apAging.openPartyCount), currency);
  pushRow(labels.sections.kpi, labels.kpis.netArMinusAp, data.ratios.netArMinusAp, '', '', currency);
  pushRow(labels.sections.kpi, labels.kpis.closingInventory, data.ratios.closingInventory, '', '', currency);
  pushRow(
    labels.sections.kpi,
    labels.kpis.dsoDays,
    data.ratios.periodRevenue,
    data.ratios.dsoDays ?? '',
    data.ratios.dsoDays === null ? labels.notAvailable : '',
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.dpoDays,
    data.ratios.dpoDenominator,
    data.ratios.dpoDays ?? '',
    data.ratios.dpoDays === null ? labels.notAvailable : data.ratios.dpoDenominatorSource,
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.dioDays,
    data.ratios.periodCogs,
    data.ratios.dioDays ?? '',
    data.ratios.dioDays === null ? labels.notAvailable : '',
    currency,
  );
  pushRow(
    labels.sections.kpi,
    labels.kpis.cccDays,
    '',
    data.ratios.cashConversionCycleDays ?? '',
    data.ratios.cashConversionCycleDays === null
      ? labels.notAvailable
      : data.ratios.cccIncludesInventory
        ? labels.cccWithInventoryNote
        : labels.cccServiceNote,
    '',
  );
  pushRow(labels.sections.kpi, labels.kpis.arOverdue, data.arAging.overdueTotal, data.arAging.overdueSharePct, '', currency);
  pushRow(labels.sections.kpi, labels.kpis.apOverdue, data.apAging.overdueTotal, data.apAging.overdueSharePct, '', currency);

  for (const row of data.topSlowPayingCustomers) {
    pushRow(
      labels.sections.slowPayers,
      resolveCsvPartyName(row.partyName, labels.unnamedCustomer),
      row.overdueTotal,
      row.overdueSharePct,
      `${row.maxDaysOverdue}d (${row.overdueInvoiceCount})`,
      currency,
    );
  }

  for (const row of data.topUpcomingSupplierPayables) {
    const dueNote =
      row.earliestDueDate !== null
        ? `${row.earliestDueDate} (${row.daysUntilDue ?? 0}d)`
        : labels.notAvailable;
    pushRow(
      labels.sections.upcomingPayables,
      resolveCsvPartyName(row.partyName, labels.unnamedSupplier),
      row.totalOpenAp,
      row.daysUntilDue !== null ? String(row.daysUntilDue) : '',
      dueNote,
      currency,
    );
  }

  if (data.truncated || data.arAging.truncated || data.apAging.truncated) {
    pushRow(labels.sections.metadata, labels.sections.metadata, '', '', labels.truncatedNote, '');
  }
  if (data.arAging.estimatedDueDates || data.apAging.estimatedDueDates) {
    pushRow(labels.sections.metadata, labels.sections.metadata, '', '', labels.estimatedDueDatesNote, '');
  }

  return `${CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function sanitizeCsvFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength: number = 48,
): string {
  const cleaned = (raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeCsvFilename(rawFilename: string, fallbackBase: string = 'working-capital-export'): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeCsvFilenameSegment(withoutExt, fallbackBase, 120);
  return `${base}.csv`;
}

export function workingCapitalAgingCsvFilename(
  period: string,
  asOf: string,
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizeCsvFilenameSegment(orgSlug, '') : '';
  const periodSegment = sanitizeCsvFilenameSegment(period, 'period');
  const asOfSegment = sanitizeCsvFilenameSegment(asOf, 'as-of');
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return `${prefix}working-capital-aging-${periodSegment}-${asOfSegment}.csv`;
}

export function creditWatchlistCsvFilename(
  period: string,
  asOf: string,
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizeCsvFilenameSegment(orgSlug, '') : '';
  const periodSegment = sanitizeCsvFilenameSegment(period, 'period');
  const asOfSegment = sanitizeCsvFilenameSegment(asOf, 'as-of');
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return `${prefix}working-capital-watchlist-${periodSegment}-${asOfSegment}.csv`;
}

export function workingCapitalExecutiveCsvFilename(
  period: string,
  asOf: string,
  orgSlug?: string,
): string {
  const slugSegment = orgSlug ? sanitizeCsvFilenameSegment(orgSlug, '') : '';
  const periodSegment = sanitizeCsvFilenameSegment(period, 'period');
  const asOfSegment = sanitizeCsvFilenameSegment(asOf, 'as-of');
  const prefix = slugSegment ? `${slugSegment}-` : '';
  return `${prefix}working-capital-executive-${periodSegment}-${asOfSegment}.csv`;
}

export function downloadWorkingCapitalCsv(filename: string, csvContent: string): void {
  const safeFilename = sanitizeCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
  } finally {
    anchor?.parentNode?.removeChild(anchor);
    if (clicked) {
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 1000);
    } else {
      URL.revokeObjectURL(url);
    }
  }
}
