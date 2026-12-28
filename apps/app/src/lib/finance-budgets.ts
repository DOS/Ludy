// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for the Monthly Expense Budgets & Recurring Fixed-Expense Drafts workbench (Wave 65c).
// All monetary values stay canonical decimal strings (never JS number arithmetic); the kernel enforces every rule again.
import {
  EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  EXPENSE_BUDGET_WARNING_PCT_MAX,
  EXPENSE_BUDGET_WARNING_PCT_MIN,
  RECURRING_EXPENSE_TEMPLATE_LABEL_MAX,
  isInternationalRegime,
  type BudgetLineCategory,
  type BudgetRollupGranularity,
  type BudgetRollupLine,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetRegime,
  type ExpenseBudgetStatus,
  type FinanceExpenseBudgetsRollup,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVoucherType,
} from '@ludy/kernel-contract';
import {
  BUDGET_PACING_CSV_UTF8_BOM,
  escapeCsvDecimalCell,
  escapeCsvTextCell,
  neutralizeCsvFormulaText,
  pacingStatusToCsvCode,
  type BudgetPacingCsvHeaders,
  type BudgetPacingSummary,
} from './budget-pacing.ts';
import {
  EMPTY_COST_OBJECT_DRAFT,
  costObjectDraftOf,
  validateCostObjectDraft,
  type CostObjectDraft,
} from './costing-project-pnl.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export type BudgetStatusFilter = 'all' | 'flagged' | 'over';
export type BudgetsWorkbenchTab = 'budgets' | 'recurring';

export const BUDGETS_WORKBENCH_TABS = ['budgets', 'recurring'] as const;

const MANAGER_ROLES = new Set(['owner', 'admin']);
const DRAFT_REQUESTER_ROLES = new Set(['owner', 'admin', 'member']);

export function isBudgetManagerRole(role: string | null | undefined): boolean {
  return Boolean(role && MANAGER_ROLES.has(role));
}

export function canGenerateRecurringDrafts(role: string | null | undefined): boolean {
  return Boolean(role && DRAFT_REQUESTER_ROLES.has(role));
}

const GLOBAL_DEFAULT_EXPENSE_ACCOUNTS: Record<ExpenseBudgetCategory, string> = {
  rent: '6200',
  payroll_bhxh: '6200',
  ads: '6100',
  saas_software: '6200',
  utilities: '6200',
  logistics: '6100',
  office_other: '6300',
};

export const DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY: Record<ExpenseBudgetRegime, Record<ExpenseBudgetCategory, string>> = {
  tt133: {
    rent: '6422',
    payroll_bhxh: '64221',
    ads: '6421',
    saas_software: '64227',
    utilities: '64227',
    logistics: '64217',
    office_other: '6422',
  },
  tt99: {
    rent: '6427',
    payroll_bhxh: '6421',
    ads: '641',
    saas_software: '6427',
    utilities: '6427',
    logistics: '6417',
    office_other: '6428',
  },
  us_gaap: GLOBAL_DEFAULT_EXPENSE_ACCOUNTS,
  uk_gaap: GLOBAL_DEFAULT_EXPENSE_ACCOUNTS,
  ifrs_sme: GLOBAL_DEFAULT_EXPENSE_ACCOUNTS,
};

export function defaultCashAccountForVoucherType(voucherType: RecurringExpenseVoucherType, regime?: ExpenseBudgetRegime): string {
  if (regime && isInternationalRegime(regime)) {
    return voucherType === 'cash_payment' ? '1000' : '1010';
  }
  return voucherType === 'cash_payment' ? '1111' : '1121';
}

export function cashAccountPrefixForVoucherType(voucherType: RecurringExpenseVoucherType, regime?: ExpenseBudgetRegime): string {
  if (regime && isInternationalRegime(regime)) {
    return voucherType === 'cash_payment' ? '1000' : '1010';
  }
  return voucherType === 'cash_payment' ? '111' : '112';
}

export function recentBudgetMonths(todayIso: string, count = 12): string[] {
  const match = /^(\d{4})-(\d{2})/.exec(todayIso);
  const startYear = match ? Number(match[1]) : 2026;
  const startMonth = match ? Number(match[2]) : 1;
  const result: string[] = [];
  let y = startYear;
  let m = startMonth;
  for (let i = 0; i < count; i += 1) {
    result.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m -= 1;
    if (m === 0) {
      m = 12;
      y -= 1;
    }
  }
  return result;
}

export function recentBudgetQuarters(todayIso: string, count = 8): string[] {
  const match = /^(\d{4})-(\d{2})/.exec(todayIso);
  let y = match ? Number(match[1]) : 2026;
  const m = match ? Number(match[2]) : 1;
  let q = Math.floor((m - 1) / 3) + 1;
  const result: string[] = [];
  for (let i = 0; i < count; i += 1) {
    result.push(`${String(y).padStart(4, '0')}-Q${String(q)}`);
    q -= 1;
    if (q === 0) {
      q = 4;
      y -= 1;
    }
  }
  return result;
}

export function recentBudgetYears(todayIso: string, count = 4): string[] {
  const match = /^(\d{4})/.exec(todayIso);
  const startYear = match ? Number(match[1]) : 2026;
  return Array.from({ length: count }, (_, i) => String(startYear - i).padStart(4, '0'));
}

export function isValidWarningPct(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^\d{2}$/.test(trimmed)) return false;
  const n = Number.parseInt(trimmed, 10);
  return Number.isInteger(n) && n >= EXPENSE_BUDGET_WARNING_PCT_MIN && n <= EXPENSE_BUDGET_WARNING_PCT_MAX;
}

export function parseWarningPctOrDefault(raw: string): number {
  if (!isValidWarningPct(raw)) return EXPENSE_BUDGET_WARNING_PCT_DEFAULT;
  return Number.parseInt(raw.trim(), 10);
}

export function buildBudgetVyPrompt(input: {
  period: string;
  granularity: BudgetRollupGranularity;
  lang: 'vi' | 'en';
  alertsCount: number;
  criticalCount: number;
  summaryFacts?: string | undefined;
}): string {
  const { period, granularity, lang, alertsCount, criticalCount, summaryFacts } = input;
  const factsSuffix = summaryFacts ? ` (${summaryFacts})` : '';
  if (lang === 'en') {
    const scope = granularity === 'year' ? `YTD ${period}` : granularity === 'quarter' ? `quarter ${period}` : `month ${period}`;
    if (alertsCount === 0) {
      return `Analyze Budget vs Actual (Revenue, COGS, OpEx, Operating profit) for ${scope}${factsSuffix}.`;
    }
    return `Analyze Budget vs Actual for ${scope}${factsSuffix} focusing on ${String(alertsCount)} flagged variance alert(s) (${String(criticalCount)} critical) and suggest concrete actions.`;
  }
  const scope = granularity === 'year' ? `lũy kế năm ${period}` : granularity === 'quarter' ? `quý ${period}` : `tháng ${period}`;
  if (alertsCount === 0) {
    return `Phân tích Ngân sách & Thực chi (Doanh thu, Giá vốn, Chi phí, Lợi nhuận hoạt động) cho ${scope}${factsSuffix}.`;
  }
  return `Phân tích Ngân sách & Thực chi ${scope}${factsSuffix}, tập trung vào ${String(alertsCount)} cảnh báo lệch (${String(criticalCount)} nghiêm trọng) và đề xuất hướng xử lý.`;
}

export interface BudgetRollupCsvHeaders {
  period: string;
  lineType: string;
  categoryCode: string;
  accountCodes: string;
  lineName: string;
  currency: string;
  budget: string;
  actual: string;
  variance: string;
  utilizationPct: string;
  warningPct: string;
  status: string;
}

export interface BuildBudgetRollupCsvInput {
  rollup: FinanceExpenseBudgetsRollup;
  headers: BudgetRollupCsvHeaders;
  categoryNames: Readonly<Partial<Record<BudgetLineCategory, string>>>;
  summaryNames: {
    grossProfit: string;
    opexTotal: string;
    netProfit: string;
  };
  kindNames: {
    revenue: string;
    cogs: string;
    opex: string;
    summary: string;
  };
}

export function buildBudgetRollupCsv(input: BuildBudgetRollupCsvInput): string {
  const { rollup } = input;
  const currency = (rollup.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    input.headers.period,
    input.headers.lineType,
    input.headers.categoryCode,
    input.headers.accountCodes,
    input.headers.lineName,
    input.headers.currency,
    input.headers.budget,
    input.headers.actual,
    input.headers.variance,
    input.headers.utilizationPct,
    input.headers.warningPct,
    input.headers.status,
  ];
  const lines: string[] = [headerCells.map(escapeBudgetCsvTextCell).join(',')];

  const pushLine = (line: BudgetRollupLine) => {
    const lineIncomplete =
      line.kind === 'opex'
        ? (line.coveredMonths ?? line.monthsInPeriod) < line.monthsInPeriod
        : line.monthsWithManual < line.monthsInPeriod;
    lines.push(
      [
        escapeBudgetCsvTextCell(rollup.period),
        escapeBudgetCsvTextCell(input.kindNames[line.kind]),
        escapeBudgetCsvTextCell(line.category),
        escapeBudgetCsvTextCell(line.accountPrefixes.join('; ')),
        escapeBudgetCsvTextCell(input.categoryNames[line.category] ?? line.category),
        escapeBudgetCsvTextCell(currency),
        escapeBudgetCsvDecimalCell(line.budget),
        escapeBudgetCsvDecimalCell(line.actual),
        escapeBudgetCsvDecimalCell(line.variance),
        escapeBudgetCsvDecimalCell(line.percentUsed),
        escapeBudgetCsvDecimalCell(String(line.warningPct)),
        escapeBudgetCsvTextCell(lineIncomplete ? '' : budgetStatusToCsvCode(line.status)),
      ].join(','),
    );
  };

  pushLine(rollup.summary.revenue);
  pushLine(rollup.summary.cogs);
  lines.push(
    [
      escapeBudgetCsvTextCell(rollup.period),
      escapeBudgetCsvTextCell(input.kindNames.summary),
      escapeBudgetCsvTextCell('gross_profit'),
      escapeBudgetCsvTextCell(''),
      escapeBudgetCsvTextCell(input.summaryNames.grossProfit),
      escapeBudgetCsvTextCell(currency),
      escapeBudgetCsvDecimalCell(rollup.summary.grossProfit.budget),
      escapeBudgetCsvDecimalCell(rollup.summary.grossProfit.actual),
      escapeBudgetCsvDecimalCell(rollup.summary.grossProfit.variance),
      escapeBudgetCsvDecimalCell(rollup.summary.grossProfit.marginPct),
      escapeBudgetCsvTextCell(''),
      escapeBudgetCsvTextCell(''),
    ].join(','),
  );
  for (const row of rollup.opexCategories) {
    pushLine(row);
  }
  const allOpexComplete = rollup.opexCategories.every(
    (row) => (row.coveredMonths ?? row.monthsInPeriod) >= row.monthsInPeriod,
  );
  lines.push(
    [
      escapeBudgetCsvTextCell(rollup.period),
      escapeBudgetCsvTextCell(input.kindNames.summary),
      escapeBudgetCsvTextCell('opex_total'),
      escapeBudgetCsvTextCell(''),
      escapeBudgetCsvTextCell(input.summaryNames.opexTotal),
      escapeBudgetCsvTextCell(currency),
      escapeBudgetCsvDecimalCell(rollup.summary.opexTotal.budget),
      escapeBudgetCsvDecimalCell(rollup.summary.opexTotal.actual),
      escapeBudgetCsvDecimalCell(rollup.summary.opexTotal.variance),
      escapeBudgetCsvDecimalCell(rollup.summary.opexTotal.percentUsed),
      escapeBudgetCsvDecimalCell(String(EXPENSE_BUDGET_WARNING_PCT_DEFAULT)),
      escapeBudgetCsvTextCell(allOpexComplete ? budgetStatusToCsvCode(rollup.summary.opexTotal.status) : ''),
    ].join(','),
  );
  lines.push(
    [
      escapeBudgetCsvTextCell(rollup.period),
      escapeBudgetCsvTextCell(input.kindNames.summary),
      escapeBudgetCsvTextCell('net_profit'),
      escapeBudgetCsvTextCell(''),
      escapeBudgetCsvTextCell(input.summaryNames.netProfit),
      escapeBudgetCsvTextCell(currency),
      escapeBudgetCsvDecimalCell(rollup.summary.netProfit.budget),
      escapeBudgetCsvDecimalCell(rollup.summary.netProfit.actual),
      escapeBudgetCsvDecimalCell(rollup.summary.netProfit.variance),
      escapeBudgetCsvDecimalCell(rollup.summary.netProfit.marginPct),
      escapeBudgetCsvTextCell(''),
      escapeBudgetCsvTextCell(''),
    ].join(','),
  );

  return `${BUDGET_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function budgetRollupCsvFilename(period: string, orgSlug?: string): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const safePeriod = /^20\d{2}(?:-(?:0[1-9]|1[0-2])|-Q[1-4])?$/.test(period) ? period : 'export';
  return sanitizeDownloadFilename(`${cleanSlug ? `${cleanSlug}-` : ''}budget-rollup-${safePeriod}.csv`);
}

export function filterBudgetRows(
  rows: readonly ExpenseBudgetCategoryRow[],
  filter: BudgetStatusFilter,
): ExpenseBudgetCategoryRow[] {
  if (filter === 'all') return [...rows];
  if (filter === 'over') return rows.filter((row) => row.status === 'over');
  return rows.filter((row) => row.status === 'warning' || row.status === 'over');
}

export function countBudgetRowsByFilter(
  rows: readonly ExpenseBudgetCategoryRow[],
): Record<BudgetStatusFilter, number> {
  let flagged = 0;
  let over = 0;
  for (const row of rows) {
    if (row.status === 'over') {
      flagged += 1;
      over += 1;
    } else if (row.status === 'warning') {
      flagged += 1;
    }
  }
  return {
    all: rows.length,
    flagged,
    over,
  };
}

export type BudgetCsvStatus = 'on_track' | 'warning' | 'over_budget';

export const BUDGET_CSV_UTF8_BOM = BUDGET_PACING_CSV_UTF8_BOM;

export function budgetStatusToCsvCode(status: ExpenseBudgetStatus): BudgetCsvStatus {
  if (status === 'over') return 'over_budget';
  if (status === 'warning') return 'warning';
  return 'on_track';
}

export function neutralizeBudgetCsvText(raw: string): string {
  return neutralizeCsvFormulaText(raw);
}

export function escapeBudgetCsvTextCell(raw: string | null | undefined): string {
  return escapeCsvTextCell(raw);
}

export function escapeBudgetCsvDecimalCell(raw: string | null | undefined): string {
  return escapeCsvDecimalCell(raw);
}

export interface BudgetVsActualCsvHeaders {
  period: string;
  categoryCode: string;
  accountCodes: string;
  categoryName: string;
  currency: string;
  budget: string;
  actual: string;
  variance: string;
  utilizationPct: string;
  status: string;
}

export interface BuildBudgetVsActualCsvInput {
  period: string;
  currency: string;
  rows: readonly ExpenseBudgetCategoryRow[];
  headers: BudgetVsActualCsvHeaders;
  categoryNames: Readonly<Partial<Record<ExpenseBudgetCategory, string>>>;
  pacing?: BudgetPacingSummary | undefined;
  pacingHeaders?: BudgetPacingCsvHeaders | undefined;
}

export function buildBudgetVsActualCsv(input: BuildBudgetVsActualCsvInput): string {
  const currency = (input.currency || 'VND').trim().toUpperCase() || 'VND';
  const includePacing = Boolean(input.pacing && input.pacingHeaders);
  const headerCells = [
    input.headers.period,
    input.headers.categoryCode,
    input.headers.accountCodes,
    input.headers.categoryName,
    input.headers.currency,
    input.headers.budget,
    input.headers.actual,
    input.headers.variance,
    input.headers.utilizationPct,
    input.headers.status,
    ...(includePacing && input.pacingHeaders
      ? [
          input.pacingHeaders.elapsedPct,
          input.pacingHeaders.projectedEom,
          input.pacingHeaders.projectedVariance,
          input.pacingHeaders.pacingStatus,
        ]
      : []),
  ];
  const lines: string[] = [headerCells.map(escapeBudgetCsvTextCell).join(',')];

  for (const row of input.rows) {
    const categoryName = input.categoryNames[row.category] ?? row.category;
    const accountCodes = row.accountPrefixes.join('; ');
    const rowPacing = includePacing ? input.pacing?.byCategory[row.category] : undefined;
    const isActivePacing = Boolean(includePacing && input.pacing?.isActiveMonth && rowPacing);
    const rowCells = [
      escapeBudgetCsvTextCell(input.period),
      escapeBudgetCsvTextCell(row.category),
      escapeBudgetCsvTextCell(accountCodes),
      escapeBudgetCsvTextCell(categoryName),
      escapeBudgetCsvTextCell(currency),
      escapeBudgetCsvDecimalCell(row.budget),
      escapeBudgetCsvDecimalCell(row.actual),
      escapeBudgetCsvDecimalCell(row.remaining),
      escapeBudgetCsvDecimalCell(row.percentUsed),
      escapeBudgetCsvTextCell(budgetStatusToCsvCode(row.status)),
      ...(includePacing
        ? [
            escapeBudgetCsvDecimalCell(isActivePacing ? input.pacing?.elapsedPct : null),
            escapeBudgetCsvDecimalCell(isActivePacing ? rowPacing?.projectedEomSpend : null),
            escapeBudgetCsvDecimalCell(isActivePacing ? rowPacing?.projectedVariance : null),
            escapeBudgetCsvTextCell(isActivePacing && rowPacing ? pacingStatusToCsvCode(rowPacing.pacingStatus) : ''),
          ]
        : []),
    ];
    lines.push(rowCells.join(','));
  }

  return `${BUDGET_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function budgetVsActualCsvFilename(
  period: string,
  filter: BudgetStatusFilter,
  orgSlug?: string,
): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const safePeriod = /^\d{4}-\d{2}$/.test(period) ? period : 'export';
  const filterSuffix = filter === 'all' ? '' : `-${filter}`;
  const rawName = `${cleanSlug ? `${cleanSlug}-` : ''}budgets-${safePeriod}${filterSuffix}.csv`;
  return sanitizeDownloadFilename(rawName);
}

export function downloadBudgetVsActualCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeDownloadFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    link.style.display = 'none';
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
    return true;
  } finally {
    try {
      if (typeof setTimeout === 'function') {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Best-effort cleanup.
          }
        }, 10_000);
        revokeScheduled = true;
      }
    } catch {
      // Fall through to immediate revoke below.
    }
    if (!revokeScheduled) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

export function isNegativeDecimal(amount: string): boolean {
  return amount.startsWith('-') && !/^-0(\.0+)?$/.test(amount);
}

// Progress bar width (0..100) for visual utilization bar and aria-valuenow. Never used for money math.
export function clampProgressPercent(percentUsed: string | null): number {
  if (percentUsed === null) return 0;
  const parsed = Number.parseFloat(percentUsed);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  if (parsed >= 100) return 100;
  return Math.round(parsed);
}

const NON_NEGATIVE_BUDGET_RE = /^(0|[1-9]\d{0,14})(\.\d{1,4})?$|^1000000000000000(\.0{1,4})?$/;
const GROUPED_INTEGER_RE = /^(?:\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)$/;

export function normalizeBudgetAmount(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return '';
  if (GROUPED_INTEGER_RE.test(trimmed)) {
    return trimmed.replace(/[ .,]/g, '').replace(/^0+(?=\d)/, '');
  }
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/, '');
  }
  return trimmed;
}

export function isValidBudgetAmount(raw: string): boolean {
  const normalized = normalizeBudgetAmount(raw);
  return NON_NEGATIVE_BUDGET_RE.test(normalized);
}

export function isValidPositiveAmount(raw: string): boolean {
  const normalized = normalizeBudgetAmount(raw);
  return NON_NEGATIVE_BUDGET_RE.test(normalized) && !/^0+(\.0+)?$/.test(normalized);
}

// Exact BigInt scaled-integer sum for up to 4 fractional digits (matching numeric(20, 4)).
const SCALE = 10000n;

function toScaledBigInt(value: string): bigint {
  const trimmed = value.trim();
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [intPart = '0', fracPart = ''] = unsigned.split('.');
  const paddedFrac = fracPart.slice(0, 4).padEnd(4, '0');
  const scaled = BigInt(intPart || '0') * SCALE + BigInt(paddedFrac || '0');
  return negative ? -scaled : scaled;
}

export function sumDecimalStrings(values: readonly string[]): string {
  let total = 0n;
  for (const v of values) {
    if (!v || !/^-?\d+(\.\d+)?$/.test(v.trim())) continue;
    total += toScaledBigInt(v);
  }
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const intPart = abs / SCALE;
  const fracPart = abs % SCALE;
  const sign = negative ? '-' : '';
  if (fracPart === 0n) return `${sign}${intPart.toString()}`;
  const fracStr = fracPart.toString().padStart(4, '0').replace(/0+$/, '');
  return `${sign}${intPart.toString()}.${fracStr}`;
}

export interface RecurringTemplateDraft {
  label: string;
  category: ExpenseBudgetCategory;
  voucherType: RecurringExpenseVoucherType;
  amount: string;
  partyId: string;
  expenseAccount: string;
  cashAccount: string;
  dayOfMonth: string;
  active: boolean;
  costObjectDraft: CostObjectDraft;
}

export type RecurringTemplateDraftError =
  | 'label'
  | 'amount'
  | 'expenseAccount'
  | 'cashAccount'
  | 'partyId'
  | 'dayOfMonth'
  | 'costObject';

export function blankRecurringTemplateDraft(regime: ExpenseBudgetRegime): RecurringTemplateDraft {
  return {
    label: '',
    category: 'rent',
    voucherType: 'bank_debit',
    amount: '',
    partyId: '',
    expenseAccount: DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime].rent,
    cashAccount: defaultCashAccountForVoucherType('bank_debit', regime),
    dayOfMonth: '5',
    active: true,
    costObjectDraft: { ...EMPTY_COST_OBJECT_DRAFT },
  };
}

export function draftFromRecurringTemplate(item: RecurringExpenseTemplateView): RecurringTemplateDraft {
  return {
    label: item.label,
    category: item.category,
    voucherType: item.voucherType,
    amount: item.amount,
    partyId: item.partyId ?? '',
    expenseAccount: item.expenseAccount,
    cashAccount: item.cashAccount,
    dayOfMonth: String(item.dayOfMonth),
    active: item.active,
    costObjectDraft: costObjectDraftOf(item.costObject),
  };
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function validateRecurringTemplateDraft(
  draft: RecurringTemplateDraft,
  regime?: ExpenseBudgetRegime,
): Partial<Record<RecurringTemplateDraftError, true>> {
  const errors: Partial<Record<RecurringTemplateDraftError, true>> = {};
  const label = draft.label.trim();
  if (label.length === 0 || label.length > RECURRING_EXPENSE_TEMPLATE_LABEL_MAX || hasControlChar(label)) {
    errors.label = true;
  }
  if (!isValidPositiveAmount(draft.amount)) {
    errors.amount = true;
  }
  const expenseAccount = draft.expenseAccount.trim();
  if (expenseAccount.length === 0 || expenseAccount.length > 20 || hasControlChar(expenseAccount)) {
    errors.expenseAccount = true;
  }
  const cashAccount = draft.cashAccount.trim();
  const cashPrefixMatches = regime
    ? cashAccount.startsWith(cashAccountPrefixForVoucherType(draft.voucherType, regime))
    : draft.voucherType === 'cash_payment'
      ? cashAccount.startsWith('111') || cashAccount.startsWith('1000')
      : cashAccount.startsWith('112') || cashAccount.startsWith('1010');
  if (
    cashAccount.length === 0 ||
    cashAccount.length > 20 ||
    hasControlChar(cashAccount) ||
    !cashPrefixMatches
  ) {
    errors.cashAccount = true;
  }
  const requiresParty = regime
    ? expenseAccount.startsWith(isInternationalRegime(regime) ? '2000' : '331')
    : expenseAccount.startsWith('331') || expenseAccount.startsWith('2000');
  if (requiresParty && draft.partyId.trim() === '') {
    errors.partyId = true;
  }
  const day = Number.parseInt(draft.dayOfMonth.trim(), 10);
  if (!/^\d{1,2}$/.test(draft.dayOfMonth.trim()) || !Number.isInteger(day) || day < 1 || day > 31) {
    errors.dayOfMonth = true;
  }
  const costObjectCheck = validateCostObjectDraft(draft.costObjectDraft);
  if (!costObjectCheck.ok) {
    errors.costObject = true;
  }
  return errors;
}

export function eligibleTemplatesForDraftGeneration(
  templates: readonly RecurringExpenseTemplateView[],
): RecurringExpenseTemplateView[] {
  return templates.filter(
    (item) =>
      item.active &&
      (item.generationStatus === 'not_generated' || item.generationStatus === 'rejected'),
  );
}
