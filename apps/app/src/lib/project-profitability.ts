// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Portfolio Profitability & Utilization UI: VN date window presets & validation,
// decimal.js sorting/filtering, stacked utilization bar geometry, badge tones, and formula-safe CSV export (Wave 34B S2, #10648).
import {
  isCalendarDate,
  type ProjectBudgetCurrency,
  type ProjectMarginStatus,
  type ProjectPortfolioProfitabilityResult,
  type ProjectPortfolioUtilizationResult,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { brandFileName } from '../i18n/brand.ts';
import { CSV_UTF8_BOM, sanitizeCsvCell } from './project-csv-export.ts';
import { formatDecimalMoney, formatSignedDecimalMoney } from './projects-time.ts';

const PROFITABILITY_MAX_WINDOW_DAYS = 366;
const UTILIZATION_MAX_WINDOW_DAYS = 90;

export type ProjectPortfolioUtilizationStatus =
  ProjectPortfolioUtilizationResult['members'][number]['status'];
export type ProfitabilityTableMode = 'clients' | 'projects';
export type ProfitabilityWindowPreset =
  | 'all'
  | 'this_month'
  | 'last_30d'
  | 'last_90d'
  | 'this_quarter'
  | 'this_year'
  | 'custom';
export type UtilizationWindowPreset = 'this_month' | 'last_30d' | 'last_60d' | 'custom';
export type ProfitabilitySortKey =
  | 'net_margin_asc'
  | 'net_margin_desc'
  | 'net_profit_desc'
  | 'revenue_desc'
  | 'wip_desc'
  | 'ehr_desc';
export type ProfitabilityHealthFilter = 'all' | ProjectMarginStatus;
export type DateWindowValidationError = 'incomplete' | 'invalid_format' | 'reversed' | 'too_long';

type ProfitabilityProjectRow = ProjectPortfolioProfitabilityResult['projects'][number];
type ProfitabilityClientRow = ProjectPortfolioProfitabilityResult['clients'][number];
type UtilizationMemberRow = ProjectPortfolioUtilizationResult['members'][number];

const MS_PER_DAY = 86_400_000;

function parseIsoDayUtc(day: string): number {
  const parts = day.split('-').map((p) => Number(p));
  const year = parts[0] ?? 1970;
  const month = (parts[1] ?? 1) - 1;
  const date = parts[2] ?? 1;
  return Date.UTC(year, month, date);
}

function formatIsoDayUtc(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  return formatIsoDayUtc(parseIsoDayUtc(isoDate) + deltaDays * MS_PER_DAY);
}

function calendarDaysInclusive(fromOn: string, toOn: string): number {
  return Math.round((parseIsoDayUtc(toOn) - parseIsoDayUtc(fromOn)) / MS_PER_DAY) + 1;
}

function isoMonthStart(todayVn: string): string {
  return `${todayVn.slice(0, 7)}-01`;
}

function isoQuarterStart(todayVn: string): string {
  const year = todayVn.slice(0, 4);
  const month = Number(todayVn.slice(5, 7));
  const qStartMonth = Math.floor((Math.max(1, month) - 1) / 3) * 3 + 1;
  return `${year}-${String(qStartMonth).padStart(2, '0')}-01`;
}

function isoYearStart(todayVn: string): string {
  return `${todayVn.slice(0, 4)}-01-01`;
}

interface ResolvedOptionalDateWindow {
  fromOn: string | undefined;
  toOn: string | undefined;
  error: DateWindowValidationError | null;
  maxDays: number;
}

export function resolveProfitabilityDateWindow(
  preset: ProfitabilityWindowPreset,
  todayVn: string,
  customFrom: string,
  customTo: string,
): ResolvedOptionalDateWindow {
  const maxDays = PROFITABILITY_MAX_WINDOW_DAYS;
  if (preset === 'all') {
    return { fromOn: undefined, toOn: undefined, error: null, maxDays };
  }
  if (preset === 'this_month') {
    return { fromOn: isoMonthStart(todayVn), toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'last_30d') {
    return { fromOn: shiftIsoDate(todayVn, -29), toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'last_90d') {
    return { fromOn: shiftIsoDate(todayVn, -89), toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'this_quarter') {
    return { fromOn: isoQuarterStart(todayVn), toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'this_year') {
    return { fromOn: isoYearStart(todayVn), toOn: todayVn, error: null, maxDays };
  }
  const fromTrim = customFrom.trim();
  const toTrim = customTo.trim();
  if (!fromTrim && !toTrim) {
    return { fromOn: undefined, toOn: undefined, error: null, maxDays };
  }
  if (!fromTrim || !toTrim) {
    return { fromOn: undefined, toOn: undefined, error: 'incomplete', maxDays };
  }
  if (!isCalendarDate(fromTrim) || !isCalendarDate(toTrim)) {
    return { fromOn: undefined, toOn: undefined, error: 'invalid_format', maxDays };
  }
  if (toTrim < fromTrim) {
    return { fromOn: undefined, toOn: undefined, error: 'reversed', maxDays };
  }
  if (calendarDaysInclusive(fromTrim, toTrim) > maxDays) {
    return { fromOn: undefined, toOn: undefined, error: 'too_long', maxDays };
  }
  return { fromOn: fromTrim, toOn: toTrim, error: null, maxDays };
}

interface ResolvedRequiredDateWindow {
  fromOn: string;
  toOn: string;
  error: DateWindowValidationError | null;
  maxDays: number;
}

export function resolveUtilizationDateWindow(
  preset: UtilizationWindowPreset,
  todayVn: string,
  customFrom: string,
  customTo: string,
): ResolvedRequiredDateWindow {
  const maxDays = UTILIZATION_MAX_WINDOW_DAYS;
  const defaultFrom = shiftIsoDate(todayVn, -29);
  if (preset === 'this_month') {
    return { fromOn: isoMonthStart(todayVn), toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'last_30d') {
    return { fromOn: defaultFrom, toOn: todayVn, error: null, maxDays };
  }
  if (preset === 'last_60d') {
    return { fromOn: shiftIsoDate(todayVn, -59), toOn: todayVn, error: null, maxDays };
  }
  const fromTrim = customFrom.trim();
  const toTrim = customTo.trim();
  if (!fromTrim || !toTrim) {
    return { fromOn: defaultFrom, toOn: todayVn, error: 'incomplete', maxDays };
  }
  if (!isCalendarDate(fromTrim) || !isCalendarDate(toTrim)) {
    return { fromOn: defaultFrom, toOn: todayVn, error: 'invalid_format', maxDays };
  }
  if (toTrim < fromTrim) {
    return { fromOn: defaultFrom, toOn: todayVn, error: 'reversed', maxDays };
  }
  if (calendarDaysInclusive(fromTrim, toTrim) > maxDays) {
    return { fromOn: defaultFrom, toOn: todayVn, error: 'too_long', maxDays };
  }
  return { fromOn: fromTrim, toOn: toTrim, error: null, maxDays };
}

export function formatProfitabilityMoney(
  raw: string,
  currency: ProjectBudgetCurrency,
  locale: 'vi' | 'en',
  options?: { signed?: boolean | undefined },
): string {
  const keepZeroDecimals = currency !== 'VND';
  const normalized =
    currency === 'VND'
      ? money(raw).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0)
      : money(raw).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  const formatted = options?.signed
    ? formatSignedDecimalMoney(normalized, locale, keepZeroDecimals)
    : formatDecimalMoney(normalized, locale, keepZeroDecimals);
  return `${formatted} ${currency}`;
}

export function formatPercentDisplay(raw: string | null, locale: 'vi' | 'en'): string {
  if (raw === null || raw.trim() === '') return '--';
  const formatted = formatSignedDecimalMoney(raw, locale, false);
  return `${formatted}%`;
}

export function marginHealthBadgeVariant(
  health: ProjectMarginStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  switch (health) {
    case 'healthy':
      return 'success';
    case 'thin':
      return 'warning';
    case 'negative':
      return 'destructive';
    case 'none':
      return 'secondary';
  }
}

export function utilizationStatusBadgeVariant(
  status: ProjectPortfolioUtilizationStatus,
): 'destructive' | 'warning' | 'success' | 'secondary' {
  switch (status) {
    case 'overloaded':
      return 'destructive';
    case 'high':
      return 'warning';
    case 'optimal':
      return 'success';
    case 'underutilized':
    case 'no_capacity':
      return 'secondary';
  }
}

function compareNullableDecimal(
  a: string | null,
  b: string | null,
  direction: 'asc' | 'desc',
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const cmp = money(a).comparedTo(money(b));
  return direction === 'asc' ? cmp : -cmp;
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, 'vi', { sensitivity: 'base' });
}

interface SortableMarginRow {
  recognizedRevenueAmount: string;
  unbilledWipAmount: string;
  netProfitAmount: string;
  netMarginPct: string | null;
  effectiveHourlyRate: string | null;
}

function compareMarginMetric(
  a: SortableMarginRow,
  b: SortableMarginRow,
  sortKey: ProfitabilitySortKey,
): number {
  switch (sortKey) {
    case 'net_margin_asc':
      return compareNullableDecimal(a.netMarginPct, b.netMarginPct, 'asc');
    case 'net_margin_desc':
      return compareNullableDecimal(a.netMarginPct, b.netMarginPct, 'desc');
    case 'net_profit_desc':
      return compareNullableDecimal(a.netProfitAmount, b.netProfitAmount, 'desc');
    case 'revenue_desc':
      return compareNullableDecimal(a.recognizedRevenueAmount, b.recognizedRevenueAmount, 'desc');
    case 'wip_desc':
      return compareNullableDecimal(a.unbilledWipAmount, b.unbilledWipAmount, 'desc');
    case 'ehr_desc':
      return compareNullableDecimal(a.effectiveHourlyRate, b.effectiveHourlyRate, 'desc');
  }
}

export function sortProfitabilityProjects(
  rows: readonly ProfitabilityProjectRow[],
  sortKey: ProfitabilitySortKey,
): ProfitabilityProjectRow[] {
  return [...rows].sort(
    (a, b) =>
      compareMarginMetric(a, b, sortKey) ||
      compareText(a.projectName, b.projectName) ||
      compareText(a.projectId, b.projectId),
  );
}

export function sortProfitabilityClients(
  rows: readonly ProfitabilityClientRow[],
  sortKey: ProfitabilitySortKey,
): ProfitabilityClientRow[] {
  return [...rows].sort(
    (a, b) =>
      compareMarginMetric(a, b, sortKey) ||
      compareText(a.clientPartyName ?? '', b.clientPartyName ?? '') ||
      compareText(a.currency, b.currency),
  );
}

interface ProfitabilityFilterOptions {
  currency: ProjectBudgetCurrency | 'all';
  health: ProfitabilityHealthFilter;
  search: string;
}

export function filterProfitabilityProjects(
  rows: readonly ProfitabilityProjectRow[],
  filters: ProfitabilityFilterOptions,
): ProfitabilityProjectRow[] {
  const term = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.currency !== 'all' && row.currency !== filters.currency) return false;
    if (filters.health !== 'all' && row.marginHealth !== filters.health) return false;
    if (term) {
      const hay = `${row.projectName} ${row.clientPartyName ?? ''} ${row.ownerName ?? ''}`.toLowerCase();
      if (!hay.includes(term)) return false;
    }
    return true;
  });
}

export function filterProfitabilityClients(
  rows: readonly ProfitabilityClientRow[],
  filters: ProfitabilityFilterOptions,
  unassignedClientLabel: string,
): ProfitabilityClientRow[] {
  const term = filters.search.trim().toLowerCase();
  return rows.filter((row) => {
    if (filters.currency !== 'all' && row.currency !== filters.currency) return false;
    if (filters.health !== 'all' && row.marginHealth !== filters.health) return false;
    if (term) {
      const label = (row.clientPartyName ?? unassignedClientLabel).toLowerCase();
      if (!label.includes(term)) return false;
    }
    return true;
  });
}

interface UtilizationBarSegments {
  billableWidthPct: number;
  nonBillableWidthPct: number;
  isOverloaded: boolean;
}

/**
 * Computes clamped stacked bar segment widths (0..100%) for Billable vs Non-Billable hours
 * against Available Capacity. When total logged exceeds capacity, segments are scaled proportionally
 * to fill 100% while signaling `isOverloaded = true`.
 */
export function computeUtilizationBarSegments(
  member: Pick<
    UtilizationMemberRow,
    'availableCapacityMinutes' | 'billableLoggedMinutes' | 'nonBillableLoggedMinutes' | 'totalLoggedMinutes'
  >,
): UtilizationBarSegments {
  const cap = Math.max(0, member.availableCapacityMinutes);
  const billable = Math.max(0, member.billableLoggedMinutes);
  const nonBillable = Math.max(0, member.nonBillableLoggedMinutes);
  const total = Math.max(0, member.totalLoggedMinutes);

  if (total <= 0) {
    return { billableWidthPct: 0, nonBillableWidthPct: 0, isOverloaded: false };
  }
  if (cap <= 0 || total > cap) {
    const billablePct = new Decimal(billable)
      .mul(100)
      .div(total)
      .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
      .toNumber();
    const clampedBillable = Math.min(100, Math.max(0, billablePct));
    const clampedNonBillable = Math.max(0, Math.round((100 - clampedBillable) * 10) / 10);
    return {
      billableWidthPct: clampedBillable,
      nonBillableWidthPct: clampedNonBillable,
      isOverloaded: true,
    };
  }
  const billablePct = new Decimal(billable)
    .mul(100)
    .div(cap)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toNumber();
  const nonBillablePct = new Decimal(nonBillable)
    .mul(100)
    .div(cap)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toNumber();
  const clampedBillable = Math.min(100, Math.max(0, billablePct));
  const clampedNonBillable = Math.min(Math.max(0, 100 - clampedBillable), Math.max(0, nonBillablePct));
  return {
    billableWidthPct: clampedBillable,
    nonBillableWidthPct: clampedNonBillable,
    isOverloaded: false,
  };
}

export interface ProfitabilityCsvLabels {
  headers: {
    name: string;
    client: string;
    projectCount: string;
    status: string;
    billingMode: string;
    currency: string;
    billedRevenue: string;
    unbilledWip: string;
    recognizedRevenue: string;
    laborCost: string;
    directExpense: string;
    materialCost?: string | undefined;
    totalCost: string;
    netProfit: string;
    netMarginPct: string;
    marginHealth: string;
    billableHours: string;
    nonBillableHours: string;
    totalHours: string;
    effectiveHourlyRate: string;
    owner: string;
  };
  unassignedClient: string;
  statusLabels: Readonly<Record<string, string>>;
  billingModeLabels: Readonly<Record<string, string>>;
  marginHealthLabels: Readonly<Record<ProjectMarginStatus, string>>;
}

const SAFE_CSV_NUMBER_RE = /^-?\d+(\.\d+)?$/;

/**
 * Formats strictly finite numeric literals (including negative money/margin values like `-1000.00`
 * or `-25.0`) as unprefixed numeric CSV cells so Excel and Google Sheets can sum and sort them,
 * while falling back to `sanitizeCsvCell` for any unexpected non-numeric value.
 */
function formatCsvNumericCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw === '') return '';
  if (SAFE_CSV_NUMBER_RE.test(raw)) return raw;
  return sanitizeCsvCell(raw);
}

export function buildProjectsProfitabilityCsv(
  projects: readonly ProfitabilityProjectRow[],
  labels: ProfitabilityCsvLabels,
): string {
  const header = [
    labels.headers.name,
    labels.headers.client,
    labels.headers.status,
    labels.headers.billingMode,
    labels.headers.currency,
    labels.headers.billedRevenue,
    labels.headers.unbilledWip,
    labels.headers.recognizedRevenue,
    labels.headers.laborCost,
    ...(labels.headers.materialCost ? [labels.headers.materialCost] : []),
    labels.headers.directExpense,
    labels.headers.totalCost,
    labels.headers.netProfit,
    labels.headers.netMarginPct,
    labels.headers.marginHealth,
    labels.headers.billableHours,
    labels.headers.nonBillableHours,
    labels.headers.totalHours,
    labels.headers.effectiveHourlyRate,
    labels.headers.owner,
  ];
  const lines: string[] = [header.map(sanitizeCsvCell).join(',')];
  for (const row of projects) {
    const cells = [
      sanitizeCsvCell(row.projectName),
      sanitizeCsvCell(row.clientPartyName ?? labels.unassignedClient),
      sanitizeCsvCell(labels.statusLabels[row.status] ?? row.status),
      sanitizeCsvCell(row.billingMode ? (labels.billingModeLabels[row.billingMode] ?? row.billingMode) : ''),
      sanitizeCsvCell(row.currency),
      formatCsvNumericCell(row.billedRevenueAmount),
      formatCsvNumericCell(row.unbilledWipAmount),
      formatCsvNumericCell(row.recognizedRevenueAmount),
      formatCsvNumericCell(row.laborCostAmount),
      ...(labels.headers.materialCost ? [formatCsvNumericCell(row.materialCostAmount ?? '0.0000')] : []),
      formatCsvNumericCell(row.directExpenseAmount),
      formatCsvNumericCell(row.totalCostAmount),
      formatCsvNumericCell(row.netProfitAmount),
      formatCsvNumericCell(row.netMarginPct),
      sanitizeCsvCell(labels.marginHealthLabels[row.marginHealth]),
      formatCsvNumericCell(row.billableLoggedHours),
      formatCsvNumericCell(row.nonBillableLoggedHours),
      formatCsvNumericCell(row.totalLoggedHours),
      formatCsvNumericCell(row.effectiveHourlyRate),
      sanitizeCsvCell(row.ownerName ?? ''),
    ];
    lines.push(cells.join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function buildClientsProfitabilityCsv(
  clients: readonly ProfitabilityClientRow[],
  labels: ProfitabilityCsvLabels,
): string {
  const header = [
    labels.headers.client,
    labels.headers.projectCount,
    labels.headers.currency,
    labels.headers.billedRevenue,
    labels.headers.unbilledWip,
    labels.headers.recognizedRevenue,
    labels.headers.laborCost,
    ...(labels.headers.materialCost ? [labels.headers.materialCost] : []),
    labels.headers.directExpense,
    labels.headers.totalCost,
    labels.headers.netProfit,
    labels.headers.netMarginPct,
    labels.headers.marginHealth,
    labels.headers.billableHours,
    labels.headers.nonBillableHours,
    labels.headers.totalHours,
    labels.headers.effectiveHourlyRate,
  ];
  const lines: string[] = [header.map(sanitizeCsvCell).join(',')];
  for (const row of clients) {
    const cells = [
      sanitizeCsvCell(row.clientPartyName ?? labels.unassignedClient),
      formatCsvNumericCell(String(row.projectCount)),
      sanitizeCsvCell(row.currency),
      formatCsvNumericCell(row.billedRevenueAmount),
      formatCsvNumericCell(row.unbilledWipAmount),
      formatCsvNumericCell(row.recognizedRevenueAmount),
      formatCsvNumericCell(row.laborCostAmount),
      ...(labels.headers.materialCost ? [formatCsvNumericCell(row.materialCostAmount ?? '0.0000')] : []),
      formatCsvNumericCell(row.directExpenseAmount),
      formatCsvNumericCell(row.totalCostAmount),
      formatCsvNumericCell(row.netProfitAmount),
      formatCsvNumericCell(row.netMarginPct),
      sanitizeCsvCell(labels.marginHealthLabels[row.marginHealth]),
      formatCsvNumericCell(row.billableLoggedHours),
      formatCsvNumericCell(row.nonBillableLoggedHours),
      formatCsvNumericCell(row.totalLoggedHours),
      formatCsvNumericCell(row.effectiveHourlyRate),
    ];
    lines.push(cells.join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export interface UtilizationCsvLabels {
  headers: {
    member: string;
    email: string;
    availableCapacityHours: string;
    leaveDays: string;
    billableHours: string;
    nonBillableHours: string;
    totalLoggedHours: string;
    billableUtilizationPct: string;
    totalUtilizationPct: string;
    billableRatioPct: string;
    status: string;
  };
  statusLabels: Readonly<Record<ProjectPortfolioUtilizationStatus, string>>;
}

export function buildUtilizationCsv(
  members: readonly UtilizationMemberRow[],
  labels: UtilizationCsvLabels,
): string {
  const header = [
    labels.headers.member,
    labels.headers.email,
    labels.headers.availableCapacityHours,
    labels.headers.leaveDays,
    labels.headers.billableHours,
    labels.headers.nonBillableHours,
    labels.headers.totalLoggedHours,
    labels.headers.billableUtilizationPct,
    labels.headers.totalUtilizationPct,
    labels.headers.billableRatioPct,
    labels.headers.status,
  ];
  const lines: string[] = [header.map(sanitizeCsvCell).join(',')];
  for (const member of members) {
    const name = member.displayName?.trim() || member.email?.trim() || member.userId.slice(0, 8);
    const cells = [
      sanitizeCsvCell(name),
      sanitizeCsvCell(member.email ?? ''),
      formatCsvNumericCell(member.availableCapacityHours),
      formatCsvNumericCell(member.leaveDays),
      formatCsvNumericCell(member.billableLoggedHours),
      formatCsvNumericCell(member.nonBillableLoggedHours),
      formatCsvNumericCell(member.totalLoggedHours),
      formatCsvNumericCell(member.billableUtilizationPct),
      formatCsvNumericCell(member.totalUtilizationPct),
      formatCsvNumericCell(member.billableRatioPct),
      sanitizeCsvCell(labels.statusLabels[member.status]),
    ];
    lines.push(cells.join(','));
  }
  return `${CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function downloadProfitabilityCsv(csv: string, filename: string): void {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = brandFileName(filename);
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
