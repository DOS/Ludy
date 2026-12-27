// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Monthly Operating Expense Budgets (Budget vs Actual, #7929, Wave 65a; Refs #7892, #12384,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Maps posted operating expense ledger lines to 7 fixed SME
// operating categories under Vietnam TT133/TT99 (641/642/154) and Global pack regimes US GAAP, UK GAAP, IFRS for SMEs
// (6100/6200/6300/1220), computes zero-setup defaults from trailing 3 ended months in the same chart, and evaluates
// Budget vs Actual status with exact decimal.js arithmetic (never JS numbers for money).
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  BUDGET_LINE_CATEGORIES,
  EXPENSE_BUDGET_CATEGORIES,
  EXPENSE_BUDGET_DEFAULT_MONTHS,
  EXPENSE_BUDGET_OVER_PERCENT,
  EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  EXPENSE_BUDGET_WARNING_PERCENT,
  type BudgetLineCategory,
  type BudgetRollupAlert,
  type BudgetRollupGranularity,
  type BudgetRollupLine,
  type BudgetRollupPeriodState,
  type BudgetRollupProfitBlock,
  type BudgetRollupSummary,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetKpis,
  type ExpenseBudgetRegime,
  type ExpenseBudgetSource,
  type ExpenseBudgetStatus,
} from '@ludy/kernel-contract';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { accountingBooksOnDate, addMonths, monthBounds, type BooksRow, type MonthAmounts } from './expense-variance.ts';
import { minorUnits } from './money.ts';

const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);
const WARNING_THRESHOLD = new Decimal(EXPENSE_BUDGET_WARNING_PERCENT);
const OVER_THRESHOLD = new Decimal(EXPENSE_BUDGET_OVER_PERCENT);

const text = (value: DecimalValue): string => (value.isZero() ? '0' : value.toFixed());

const VN_OPERATING_EXPENSE_PREFIXES = ['641', '642', '154'] as const;

/** Operating expense account prefixes tracked by monthly budgets for the active accounting regime. */
export function operatingExpensePrefixes(regime: ExpenseBudgetRegime = 'tt133'): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [
      accountFor(regime, 'selling_expense'),
      accountFor(regime, 'admin_expense'),
      accountFor(regime, 'operating_expense'),
      accountFor(regime, 'inventory_wip'),
    ];
  }
  return VN_OPERATING_EXPENSE_PREFIXES;
}

/** Whether an account code is a P&L operating expense account (excludes WIP inventory 154/1220). */
export function isPnlOperatingExpenseAccount(code: string, regime: ExpenseBudgetRegime = 'tt133'): boolean {
  if (!isOperatingExpenseAccount(code, regime)) return false;
  if (isInternationalRegime(regime)) {
    return !code.startsWith(accountFor(regime, 'inventory_wip'));
  }
  return !code.startsWith('154');
}

/** Whether an account code is an operating expense account tracked by monthly budgets (641/642/154 for VN; 6100/6200/6300/1220 for Global). */
export function isOperatingExpenseAccount(code: string, regime: ExpenseBudgetRegime = 'tt133'): boolean {
  return operatingExpensePrefixes(regime).some((prefix) => code.startsWith(prefix));
}

/** Revenue account prefixes for Net Revenue rollup (511 for TT133; 511/521 for TT99; 4000/4100 for Global). */
export function revenueAccountPrefixes(regime: ExpenseBudgetRegime = 'tt133'): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [accountFor(regime, 'operating_revenue'), accountFor(regime, 'sales_deductions')];
  }
  if (regime === 'tt99') return ['511', '521'];
  return ['511'];
}

/** COGS account prefixes for Cost of Goods Sold rollup (632 for VN; 5000 for Global). */
export function cogsAccountPrefixes(regime: ExpenseBudgetRegime = 'tt133'): readonly string[] {
  if (isInternationalRegime(regime)) {
    return [accountFor(regime, 'cost_of_goods_sold')];
  }
  return ['632'];
}

/** Deduplicated union of Revenue, COGS, and OpEx prefixes for one-pass SQL rollup reads. */
export function budgetRollupAccountPrefixes(regime: ExpenseBudgetRegime = 'tt133'): readonly string[] {
  return [...new Set([...revenueAccountPrefixes(regime), ...cogsAccountPrefixes(regime), ...operatingExpensePrefixes(regime)])];
}

export function isRevenueAccount(code: string, regime: ExpenseBudgetRegime = 'tt133'): boolean {
  return revenueAccountPrefixes(regime).some((prefix) => code.startsWith(prefix));
}

export function isCogsAccount(code: string, regime: ExpenseBudgetRegime = 'tt133'): boolean {
  return cogsAccountPrefixes(regime).some((prefix) => code.startsWith(prefix));
}

export interface OrgAccountCategoryRule {
  accountPrefix: string;
  category: ExpenseBudgetCategory;
}

interface PrefixRule {
  prefix: string;
  category: ExpenseBudgetCategory;
}

// Built-in deterministic prefix rules per regime (longest prefix wins).
const TT133_PREFIX_RULES: readonly PrefixRule[] = [
  { prefix: '642271', category: 'rent' },
  { prefix: '642272', category: 'utilities' },
  { prefix: '642273', category: 'saas_software' },
  { prefix: '64211', category: 'payroll_bhxh' },
  { prefix: '64221', category: 'payroll_bhxh' },
  { prefix: '64217', category: 'logistics' },
  { prefix: '64223', category: 'saas_software' },
  { prefix: '64227', category: 'rent' },
  { prefix: '1541', category: 'payroll_bhxh' },
  { prefix: '6421', category: 'ads' },
];

const TT99_PREFIX_RULES: readonly PrefixRule[] = [
  { prefix: '64271', category: 'rent' },
  { prefix: '64272', category: 'utilities' },
  { prefix: '64273', category: 'saas_software' },
  { prefix: '6411', category: 'payroll_bhxh' },
  { prefix: '6421', category: 'payroll_bhxh' },
  { prefix: '6417', category: 'logistics' },
  { prefix: '6423', category: 'saas_software' },
  { prefix: '6427', category: 'rent' },
  { prefix: '1541', category: 'payroll_bhxh' },
  { prefix: '641', category: 'ads' },
];

const TT133_CATEGORY_HINTS: Record<ExpenseBudgetCategory, readonly string[]> = {
  rent: ['64227'],
  payroll_bhxh: ['64211', '64221', '1541'],
  ads: ['6421'],
  saas_software: ['64223'],
  utilities: ['642272'],
  logistics: ['64217'],
  office_other: ['6422', '154'],
};

const TT99_CATEGORY_HINTS: Record<ExpenseBudgetCategory, readonly string[]> = {
  rent: ['6427'],
  payroll_bhxh: ['6411', '6421', '1541'],
  ads: ['641'],
  saas_software: ['6423'],
  utilities: ['64272'],
  logistics: ['6417'],
  office_other: ['642', '154'],
};

/** Display prefix hints for a category under the active regime. */
export function categoryAccountPrefixes(category: ExpenseBudgetCategory, regime: ExpenseBudgetRegime): string[] {
  if (regime === 'tt99') return [...TT99_CATEGORY_HINTS[category]];
  if (isInternationalRegime(regime)) {
    const selling = accountFor(regime, 'selling_expense');
    const admin = accountFor(regime, 'admin_expense');
    const operating = accountFor(regime, 'operating_expense');
    const wip = accountFor(regime, 'inventory_wip');
    const hints: Record<ExpenseBudgetCategory, readonly string[]> = {
      rent: [admin],
      payroll_bhxh: [admin, wip],
      ads: [selling],
      saas_software: [admin],
      utilities: [admin],
      logistics: [selling],
      office_other: [admin, operating, wip],
    };
    return [...hints[category]];
  }
  return [...TT133_CATEGORY_HINTS[category]];
}

function prefixRulesForRegime(regime: ExpenseBudgetRegime): readonly PrefixRule[] {
  if (regime === 'tt99') return TT99_PREFIX_RULES;
  if (isInternationalRegime(regime)) {
    return [{ prefix: accountFor(regime, 'selling_expense'), category: 'ads' }];
  }
  return TT133_PREFIX_RULES;
}

/**
 * Deterministic account-to-category mapping in strict precedence order:
 * 1. Explicit org account mapping (longest prefix match).
 * 2. Recurring template provenance (when no finer org rule overrides it).
 * 3. Built-in regime prefix table (longest prefix match), with unmatched operating expense lines rolling into office_other.
 */
export function classifyExpenseAccount(
  accountCode: string,
  regime: ExpenseBudgetRegime,
  options?: {
    orgRules?: readonly OrgAccountCategoryRule[] | undefined;
    templateCategory?: ExpenseBudgetCategory | null | undefined;
  },
): ExpenseBudgetCategory {
  if (options?.orgRules && options.orgRules.length > 0) {
    let best: OrgAccountCategoryRule | null = null;
    for (const rule of options.orgRules) {
      if (accountCode.startsWith(rule.accountPrefix) && (best === null || rule.accountPrefix.length > best.accountPrefix.length)) {
        best = rule;
      }
    }
    if (best) return best.category;
  }

  if (options?.templateCategory) return options.templateCategory;

  const rules = prefixRulesForRegime(regime);
  let matched: PrefixRule | null = null;
  for (const rule of rules) {
    if (accountCode.startsWith(rule.prefix) && (matched === null || rule.prefix.length > matched.prefix.length)) {
      matched = rule;
    }
  }
  return matched ? matched.category : 'office_other';
}

const chartKey = (books: { regime: string; version: string }) => `${books.regime}@${books.version}`;

/**
 * Prior ended months (up to 3, oldest first) eligible to compute zero-setup default budgets for `month`:
 * - Strictly before `month` and strictly before `today.slice(0, 7)` (ended months only).
 * - Same `(regime, chartVersion)` as `month`'s end date (no cross-regime mixing).
 * - On or after `booksStart` (the entity's earliest posted journal entry date).
 */
export function usableDefaultMonths(
  month: string,
  today: string,
  books: readonly BooksRow[],
  booksStart: string | null,
): { regime: ExpenseBudgetRegime; chartVersion: string; months: string[] } {
  const currentYm = today.slice(0, 7);
  const targetBounds = monthBounds(month);
  const targetDate = month === currentYm && targetBounds.to > today ? today : targetBounds.to;
  const here = accountingBooksOnDate(books, targetDate);
  const hereKey = chartKey(here);
  const candidates = Array.from({ length: EXPENSE_BUDGET_DEFAULT_MONTHS }, (_, i) => addMonths(month, i - EXPENSE_BUDGET_DEFAULT_MONTHS));
  const months =
    booksStart === null
      ? []
      : candidates.filter((m) => {
          if (m >= currentYm) return false;
          const bounds = monthBounds(m);
          if (bounds.to < booksStart) return false;
          return chartKey(accountingBooksOnDate(books, bounds.to)) === hereKey;
        });
  return { regime: here.regime, chartVersion: here.version, months };
}

/**
 * Exact decimal evaluation of utilization percentage and budget status.
 * Uses cross-multiplication (`actual * 100 >= budget * threshold`) so display rounding (e.g. 79.96% -> 80.0%)
 * never silently flips a status without crossing the exact threshold.
 */
export function evaluateBudgetStatus(
  actual: DecimalValue,
  budget: DecimalValue,
  warningPct: number = EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  periodState?: BudgetRollupPeriodState,
): { remaining: string; percentUsed: string | null; status: ExpenseBudgetStatus } {
  const remaining = budget.minus(actual);
  const warnThreshold = warningPct === EXPENSE_BUDGET_WARNING_PCT_DEFAULT ? WARNING_THRESHOLD : new Decimal(warningPct);
  let percentUsed: string | null = null;
  if (!budget.isZero()) {
    if (actual.lessThan(ZERO)) {
      percentUsed = '0.0';
    } else {
      percentUsed = actual.dividedBy(budget).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    }
  }

  if (periodState === 'future') {
    return { remaining: text(remaining), percentUsed, status: 'ok' };
  }

  let status: ExpenseBudgetStatus = 'ok';
  if ((budget.greaterThan(ZERO) && actual.times(HUNDRED).greaterThanOrEqualTo(budget.times(OVER_THRESHOLD))) || (budget.isZero() && actual.greaterThan(ZERO))) {
    status = 'over';
  } else if (
    budget.greaterThan(ZERO) &&
    actual.times(HUNDRED).greaterThanOrEqualTo(budget.times(warnThreshold)) &&
    actual.times(HUNDRED).lessThan(budget.times(OVER_THRESHOLD))
  ) {
    status = 'warning';
  }

  return { remaining: text(remaining), percentUsed, status };
}

export interface BuildExpenseBudgetsInput {
  month: string;
  today: string;
  books: readonly BooksRow[];
  booksStart: string | null;
  monthlyAmounts: readonly MonthAmounts[];
  manualBudgets: ReadonlyMap<ExpenseBudgetCategory, string>;
  manualWarningPcts?: ReadonlyMap<ExpenseBudgetCategory, number> | undefined;
  orgRules?: readonly OrgAccountCategoryRule[] | undefined;
  bookCurrency?: string | undefined;
}

export interface BuildExpenseBudgetsOutput {
  regime: ExpenseBudgetRegime;
  chartVersion: string;
  defaultMonthsUsed: string[];
  kpis: ExpenseBudgetKpis;
  categories: ExpenseBudgetCategoryRow[];
}

/** Build the complete Budget vs Actual view for one legal entity and month. */
export function buildExpenseBudgets(input: BuildExpenseBudgetsInput): BuildExpenseBudgetsOutput {
  const scale = minorUnits((input.bookCurrency ?? 'VND').trim().toUpperCase());
  const { regime, chartVersion, months: defaultMonthsUsed } = usableDefaultMonths(input.month, input.today, input.books, input.booksStart);

  // Aggregate net operating expenses by month and category.
  const perMonth = new Map<string, Map<ExpenseBudgetCategory, DecimalValue>>();
  for (const m of input.monthlyAmounts) {
    const sums = new Map<ExpenseBudgetCategory, DecimalValue>();
    for (const row of m.rows) {
      if (!isOperatingExpenseAccount(row.accountCode, regime)) continue;
      const category = classifyExpenseAccount(row.accountCode, regime, { orgRules: input.orgRules });
      sums.set(category, (sums.get(category) ?? ZERO).plus(row.net));
    }
    perMonth.set(m.month, sums);
  }

  const monthAmount = (m: string, category: ExpenseBudgetCategory): DecimalValue => perMonth.get(m)?.get(category) ?? ZERO;

  let totalBudget = ZERO;
  let totalActual = ZERO;
  let warningCount = 0;
  let overCount = 0;
  let manualCount = 0;
  let defaultCount = 0;

  const categories: ExpenseBudgetCategoryRow[] = EXPENSE_BUDGET_CATEGORIES.map((category) => {
    const actual = monthAmount(input.month, category);

    let defaultBudget = ZERO;
    if (defaultMonthsUsed.length > 0) {
      const sum = defaultMonthsUsed.reduce((acc, m) => acc.plus(monthAmount(m, category)), ZERO);
      const avg = sum.dividedBy(defaultMonthsUsed.length).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
      defaultBudget = avg.lessThan(ZERO) ? ZERO : avg;
    }

    const manualRaw = input.manualBudgets.get(category);
    let budget: DecimalValue;
    let source: ExpenseBudgetSource;
    if (manualRaw !== undefined) {
      budget = new Decimal(manualRaw);
      source = 'manual';
      manualCount += 1;
    } else if (defaultMonthsUsed.length > 0) {
      budget = defaultBudget;
      source = 'default_3m_avg';
      defaultCount += 1;
    } else {
      budget = ZERO;
      source = 'none';
    }

    const warningPct = input.manualWarningPcts?.get(category) ?? EXPENSE_BUDGET_WARNING_PCT_DEFAULT;
    const { remaining, percentUsed, status } = evaluateBudgetStatus(actual, budget, warningPct);
    if (status === 'warning') warningCount += 1;
    if (status === 'over') overCount += 1;
    totalBudget = totalBudget.plus(budget);
    totalActual = totalActual.plus(actual);

    return {
      category,
      budget: text(budget),
      actual: text(actual),
      remaining,
      percentUsed,
      status,
      source,
      defaultBudget: text(defaultBudget),
      accountPrefixes: categoryAccountPrefixes(category, regime),
      warningPct,
    };
  });

  const overall = evaluateBudgetStatus(totalActual, totalBudget);

  return {
    regime,
    chartVersion,
    defaultMonthsUsed,
    kpis: {
      totalBudget: text(totalBudget),
      totalActual: text(totalActual),
      totalRemaining: overall.remaining,
      percentUsed: overall.percentUsed,
      warningCount,
      overCount,
      flaggedCount: warningCount + overCount,
      manualCount,
      defaultCount,
    },
    categories,
  };
}

// ---------------------------------------------------------------------------
// Wave 29-4 (#13189): Monthly / Quarterly / YTD Budget vs Actual rollup
// ---------------------------------------------------------------------------

function utcDayNumber(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

function inclusiveDaysBetween(fromDate: string, toDate: string): number {
  return Math.max(1, utcDayNumber(toDate) - utcDayNumber(fromDate) + 1);
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export interface ResolvedBudgetRollupPeriod {
  period: string;
  granularity: BudgetRollupGranularity;
  months: string[];
  fromDate: string;
  toDate: string;
  periodEndDate: string;
  periodState: BudgetRollupPeriodState;
  elapsedDays: number | null;
  totalDays: number;
}

/**
 * Resolves YYYY-MM, YYYY-Q1..Q4, or YYYY (YTD when current year) into exact month list and day bounds.
 * For active YTD year, totalDays matches the elapsed months summed in the budget (Jan 1 .. end of current month)
 * so pace ratios never mix full-year days with partial-year budgets.
 */
export function resolveBudgetRollupPeriod(period: string, todayIso: string): ResolvedBudgetRollupPeriod {
  const today = todayIso.slice(0, 10);
  const currentYm = today.slice(0, 7);
  const currentYear = today.slice(0, 4);

  const monthMatch = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (monthMatch) {
    const bounds = monthBounds(period);
    let periodState: BudgetRollupPeriodState = 'closed';
    let elapsedDays: number | null = null;
    if (period === currentYm) {
      periodState = 'active';
      elapsedDays = inclusiveDaysBetween(bounds.from, today);
    } else if (period > currentYm) {
      periodState = 'future';
    }
    return {
      period,
      granularity: 'month',
      months: [period],
      fromDate: bounds.from,
      toDate: periodState === 'closed' ? bounds.to : today,
      periodEndDate: bounds.to,
      periodState,
      elapsedDays,
      totalDays: inclusiveDaysBetween(bounds.from, bounds.to),
    };
  }

  const quarterMatch = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarterMatch) {
    const year = quarterMatch[1]!;
    const q = Number(quarterMatch[2]);
    const startMonth = (q - 1) * 3 + 1;
    const months = [0, 1, 2].map((offset) => `${year}-${pad2(startMonth + offset)}`);
    const fromDate = monthBounds(months[0]!).from;
    const periodEndDate = monthBounds(months[2]!).to;
    let periodState: BudgetRollupPeriodState = 'closed';
    let elapsedDays: number | null = null;
    if (today >= fromDate && today <= periodEndDate) {
      periodState = 'active';
      elapsedDays = inclusiveDaysBetween(fromDate, today);
    } else if (today < fromDate) {
      periodState = 'future';
    }
    return {
      period,
      granularity: 'quarter',
      months,
      fromDate,
      toDate: periodState === 'closed' ? periodEndDate : today,
      periodEndDate,
      periodState,
      elapsedDays,
      totalDays: inclusiveDaysBetween(fromDate, periodEndDate),
    };
  }

  const yearMatch = /^(\d{4})$/.exec(period);
  if (!yearMatch) {
    throw new Error(`Invalid budget rollup period: ${period}`);
  }
  const year = yearMatch[1]!;
  const fromDate = `${year}-01-01`;
  if (year === currentYear) {
    const currentMonthNum = Number(today.slice(5, 7));
    const months = Array.from({ length: currentMonthNum }, (_, i) => `${year}-${pad2(i + 1)}`);
    const lastMonthEnd = monthBounds(months[months.length - 1]!).to;
    return {
      period,
      granularity: 'year',
      months,
      fromDate,
      toDate: today,
      periodEndDate: lastMonthEnd,
      periodState: 'active',
      elapsedDays: inclusiveDaysBetween(fromDate, today),
      totalDays: inclusiveDaysBetween(fromDate, lastMonthEnd),
    };
  }

  const months = Array.from({ length: 12 }, (_, i) => `${year}-${pad2(i + 1)}`);
  const periodEndDate = `${year}-12-31`;
  const periodState: BudgetRollupPeriodState = year > currentYear ? 'future' : 'closed';
  return {
    period,
    granularity: 'year',
    months,
    fromDate,
    toDate: periodState === 'closed' ? periodEndDate : today,
    periodEndDate,
    periodState,
    elapsedDays: null,
    totalDays: inclusiveDaysBetween(fromDate, periodEndDate),
  };
}

/**
 * Exact decimal evaluation of a revenue target (favorable >= 0: variance = actual - budget).
 * - Closed period: below warningPct% -> 'over' (critical shortfall); below 100% -> 'warning' (below target).
 * - Active period: compares actual vs elapsed linear pace (actual * totalDays vs budget * elapsedDays).
 */
export function evaluateRevenueStatus(
  actual: DecimalValue,
  budget: DecimalValue,
  warningPct: number,
  periodState: BudgetRollupPeriodState,
  elapsedDays: number | null,
  totalDays: number,
): { variance: string; percentUsed: string | null; status: ExpenseBudgetStatus } {
  const variance = actual.minus(budget);
  let percentUsed: string | null = null;
  if (budget.greaterThan(ZERO)) {
    percentUsed = actual.lessThan(ZERO)
      ? '0.0'
      : actual.dividedBy(budget).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  }

  if (budget.lessThanOrEqualTo(ZERO) || periodState === 'future') {
    return { variance: text(variance), percentUsed, status: 'ok' };
  }

  // Cross-multiplied exact check against expected pace after >= 10% of the period has elapsed
  // (prevents noisy Day 1 shortfall alarms before sales start posting).
  const warn = new Decimal(warningPct);
  let status: ExpenseBudgetStatus = 'ok';
  if (periodState === 'active' && elapsedDays !== null && elapsedDays > 0) {
    if (elapsedDays * 10 < totalDays) {
      return { variance: text(variance), percentUsed, status: 'ok' };
    }
    const lhs = actual.times(totalDays);
    const pace = budget.times(elapsedDays);
    if (lhs.times(HUNDRED).lessThan(pace.times(warn))) {
      status = 'over';
    } else if (lhs.lessThan(pace)) {
      status = 'warning';
    }
  } else {
    if (actual.times(HUNDRED).lessThan(budget.times(warn))) {
      status = 'over';
    } else if (actual.times(HUNDRED).lessThan(budget.times(OVER_THRESHOLD))) {
      status = 'warning';
    }
  }

  return { variance: text(variance), percentUsed, status };
}

function profitBlock(
  budget: DecimalValue | null,
  actual: DecimalValue,
  actualRevenue: DecimalValue,
): BudgetRollupProfitBlock {
  const variance = budget === null ? null : actual.minus(budget);
  const marginPct = actualRevenue.greaterThan(ZERO)
    ? actual.dividedBy(actualRevenue).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)
    : null;
  return {
    budget: budget === null ? null : text(budget),
    actual: text(actual),
    variance: variance === null ? null : text(variance),
    marginPct,
  };
}

export interface ManualBudgetEntry {
  periodYm: string;
  category: BudgetLineCategory;
  budgetAmount: string;
  warningPct: number;
}

export interface RollupMonthLedgerAmounts {
  month: string;
  /** Net revenue (credit - debit) across revenueAccountPrefixes(monthRegime). */
  revenue: string;
  /** Net COGS (debit - credit) across cogsAccountPrefixes(monthRegime). */
  cogs: string;
  /** Net operating expense rows (debit - credit) for operatingExpensePrefixes(monthRegime). */
  opexRows: ReadonlyArray<{ accountCode: string; net: string }>;
}

export interface BuildBudgetRollupInput {
  period: string;
  today: string;
  books: readonly BooksRow[];
  booksStart: string | null;
  monthlyLedger: readonly RollupMonthLedgerAmounts[];
  manualEntries: readonly ManualBudgetEntry[];
  orgRules?: readonly OrgAccountCategoryRule[] | undefined;
  bookCurrency?: string | undefined;
}

export interface BuildBudgetRollupOutput {
  period: string;
  granularity: BudgetRollupGranularity;
  months: string[];
  fromDate: string;
  toDate: string;
  periodState: BudgetRollupPeriodState;
  elapsedDays: number | null;
  totalDays: number;
  regime: ExpenseBudgetRegime;
  chartVersion: string;
  currency: string;
  summary: BudgetRollupSummary;
  opexCategories: BudgetRollupLine[];
  alerts: BudgetRollupAlert[];
}

const ALERT_KIND_ORDER: Record<BudgetRollupAlert['kind'], number> = {
  revenue_shortfall: 0,
  over_budget: 1,
  pacing_at_risk: 2,
  revenue_below_pace: 3,
};

function categoryOrderIndex(cat: BudgetLineCategory): number {
  return BUDGET_LINE_CATEGORIES.indexOf(cat);
}

/**
 * Pure Monthly / Quarterly / YTD Budget vs Actual rollup across Revenue, COGS, 7 OpEx categories,
 * Gross Profit, and Net Profit with exact decimal.js math and per-category warning_pct thresholds.
 */
export function buildBudgetRollup(input: BuildBudgetRollupInput): BuildBudgetRollupOutput {
  const currency = (input.bookCurrency ?? 'VND').trim().toUpperCase() || 'VND';
  const scale = minorUnits(currency);
  const resolved = resolveBudgetRollupPeriod(input.period, input.today);
  const endBooks = accountingBooksOnDate(
    input.books,
    resolved.periodState === 'active' ? resolved.toDate : resolved.periodEndDate,
  );
  const regime = endBooks.regime;
  const chartVersion = endBooks.version;

  // Index manual entries by `${periodYm}:${category}`.
  const manualByKey = new Map<string, ManualBudgetEntry>();
  for (const entry of input.manualEntries) {
    manualByKey.set(`${entry.periodYm}:${entry.category}`, entry);
  }

  // Index ledger amounts by month (using each month's effective regime for OpEx classification).
  // Track P&L-only OpEx (excluding balance-sheet WIP inventory 154 / 1220) separately for operating profit.
  const targetMonthSet = new Set(resolved.months);
  const ledgerByMonth = new Map<string, RollupMonthLedgerAmounts>();
  const opexByMonth = new Map<string, Map<ExpenseBudgetCategory, DecimalValue>>();
  const pnlOpexByMonth = new Map<string, Map<ExpenseBudgetCategory, DecimalValue>>();
  for (const row of input.monthlyLedger) {
    ledgerByMonth.set(row.month, row);
    const { to } = monthBounds(row.month);
    const effectiveTo = targetMonthSet.has(row.month) && to > resolved.toDate ? resolved.toDate : to;
    const mBooks = accountingBooksOnDate(input.books, effectiveTo);
    const sums = new Map<ExpenseBudgetCategory, DecimalValue>();
    const pnlSums = new Map<ExpenseBudgetCategory, DecimalValue>();
    for (const op of row.opexRows) {
      if (!isOperatingExpenseAccount(op.accountCode, mBooks.regime)) continue;
      const cat = classifyExpenseAccount(op.accountCode, mBooks.regime, { orgRules: input.orgRules });
      sums.set(cat, (sums.get(cat) ?? ZERO).plus(op.net));
      if (isPnlOperatingExpenseAccount(op.accountCode, mBooks.regime)) {
        pnlSums.set(cat, (pnlSums.get(cat) ?? ZERO).plus(op.net));
      }
    }
    opexByMonth.set(row.month, sums);
    pnlOpexByMonth.set(row.month, pnlSums);
  }

  // Multi-month warning threshold policy: the latest manual month's warning_pct in the period applies.
  const latestWarningPct = (category: BudgetLineCategory): number => {
    for (let i = resolved.months.length - 1; i >= 0; i -= 1) {
      const hit = manualByKey.get(`${resolved.months[i]}:${category}`);
      if (hit) return hit.warningPct;
    }
    return EXPENSE_BUDGET_WARNING_PCT_DEFAULT;
  };

  const resolveSource = (monthsWithManual: number, hasDefault: boolean): ExpenseBudgetSource => {
    if (monthsWithManual > 0) return 'manual';
    if (hasDefault) return 'default_3m_avg';
    return 'none';
  };

  const alerts: BudgetRollupAlert[] = [];

  const projectedPercentFor = (actual: DecimalValue, budget: DecimalValue): string | null => {
    if (
      resolved.periodState !== 'active' ||
      resolved.elapsedDays === null ||
      resolved.elapsedDays <= 0 ||
      budget.lessThanOrEqualTo(ZERO)
    ) {
      return null;
    }
    if (actual.lessThanOrEqualTo(ZERO)) return '0.0';
    return actual
      .times(resolved.totalDays)
      .dividedBy(resolved.elapsedDays)
      .dividedBy(budget)
      .times(HUNDRED)
      .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
      .toFixed(1);
  };

  const maybePushExpenseAlert = (line: BudgetRollupLine, actualDec: DecimalValue, budgetDec: DecimalValue) => {
    const projectedPercent = projectedPercentFor(actualDec, budgetDec);
    if (line.status === 'over') {
      alerts.push({
        category: line.category,
        kind: 'over_budget',
        severity: 'critical',
        budget: line.budget,
        actual: line.actual,
        variance: line.variance,
        percentUsed: line.percentUsed,
        projectedPercent,
        warningPct: line.warningPct,
      });
      return;
    }
    if (line.status === 'warning') {
      alerts.push({
        category: line.category,
        kind: 'pacing_at_risk',
        severity: 'warning',
        budget: line.budget,
        actual: line.actual,
        variance: line.variance,
        percentUsed: line.percentUsed,
        projectedPercent,
        warningPct: line.warningPct,
      });
      return;
    }
    if (
      resolved.periodState === 'active' &&
      resolved.elapsedDays !== null &&
      resolved.elapsedDays > 0 &&
      resolved.elapsedDays * 10 >= resolved.totalDays &&
      budgetDec.greaterThan(ZERO) &&
      actualDec.times(resolved.totalDays).greaterThan(budgetDec.times(resolved.elapsedDays))
    ) {
      alerts.push({
        category: line.category,
        kind: 'pacing_at_risk',
        severity: 'warning',
        budget: line.budget,
        actual: line.actual,
        variance: line.variance,
        percentUsed: line.percentUsed,
        projectedPercent,
        warningPct: line.warningPct,
      });
    }
  };

  // 1. Revenue line (only evaluate target status/alerts when every month in the period has a manual target,
  // avoiding false shortfall/surplus alarms when coverage is empty or partial).
  let revBudget = ZERO;
  let revActual = ZERO;
  let revManualMonths = 0;
  for (const m of resolved.months) {
    const manual = manualByKey.get(`${m}:revenue_target`);
    if (manual) {
      revBudget = revBudget.plus(manual.budgetAmount);
      revManualMonths += 1;
    }
    const ledger = ledgerByMonth.get(m);
    if (ledger) revActual = revActual.plus(ledger.revenue);
  }
  const revWarningPct = latestWarningPct('revenue_target');
  const revFullCoverage = revManualMonths === resolved.months.length;
  const revEval = revFullCoverage
    ? evaluateRevenueStatus(
        revActual,
        revBudget,
        revWarningPct,
        resolved.periodState,
        resolved.elapsedDays,
        resolved.totalDays,
      )
    : {
        variance: text(revActual.minus(revBudget)),
        percentUsed:
          revManualMonths > 0 && revBudget.greaterThan(ZERO)
            ? revActual.lessThan(ZERO)
              ? '0.0'
              : revActual.dividedBy(revBudget).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)
            : null,
        status: 'ok' as ExpenseBudgetStatus,
      };
  const revenueLine: BudgetRollupLine = {
    category: 'revenue_target',
    kind: 'revenue',
    budget: text(revBudget),
    actual: text(revActual),
    variance: revEval.variance,
    percentUsed: revEval.percentUsed,
    warningPct: revWarningPct,
    status: revEval.status,
    source: resolveSource(revManualMonths, false),
    monthsWithManual: revManualMonths,
    monthsInPeriod: resolved.months.length,
    accountPrefixes: [...revenueAccountPrefixes(regime)],
  };
  if (revFullCoverage && revenueLine.status === 'over') {
    alerts.push({
      category: 'revenue_target',
      kind: 'revenue_shortfall',
      severity: 'critical',
      budget: revenueLine.budget,
      actual: revenueLine.actual,
      variance: revenueLine.variance,
      percentUsed: revenueLine.percentUsed,
      projectedPercent: projectedPercentFor(revActual, revBudget),
      warningPct: revWarningPct,
    });
  } else if (revFullCoverage && revenueLine.status === 'warning') {
    alerts.push({
      category: 'revenue_target',
      kind: 'revenue_below_pace',
      severity: 'warning',
      budget: revenueLine.budget,
      actual: revenueLine.actual,
      variance: revenueLine.variance,
      percentUsed: revenueLine.percentUsed,
      projectedPercent: projectedPercentFor(revActual, revBudget),
      warningPct: revWarningPct,
    });
  }

  // 2. COGS line (has no 3-month default fallback: only evaluate status/alerts when every month in the period
  // has an explicit COGS target, avoiding false critical over_budget alarms on unbudgeted 632/5000 postings).
  let cogsBudget = ZERO;
  let cogsActual = ZERO;
  let cogsManualMonths = 0;
  for (const m of resolved.months) {
    const manual = manualByKey.get(`${m}:cogs_target`);
    if (manual) {
      cogsBudget = cogsBudget.plus(manual.budgetAmount);
      cogsManualMonths += 1;
    }
    const ledger = ledgerByMonth.get(m);
    if (ledger) cogsActual = cogsActual.plus(ledger.cogs);
  }
  const cogsWarningPct = latestWarningPct('cogs_target');
  const cogsFullCoverage = cogsManualMonths === resolved.months.length;
  const cogsEval = cogsFullCoverage
    ? evaluateBudgetStatus(cogsActual, cogsBudget, cogsWarningPct, resolved.periodState)
    : {
        remaining: text(cogsBudget.minus(cogsActual)),
        percentUsed:
          cogsManualMonths > 0 && cogsBudget.greaterThan(ZERO)
            ? cogsActual.lessThan(ZERO)
              ? '0.0'
              : cogsActual.dividedBy(cogsBudget).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1)
            : null,
        status: 'ok' as ExpenseBudgetStatus,
      };
  const cogsLine: BudgetRollupLine = {
    category: 'cogs_target',
    kind: 'cogs',
    budget: text(cogsBudget),
    actual: text(cogsActual),
    variance: cogsEval.remaining,
    percentUsed: cogsEval.percentUsed,
    warningPct: cogsWarningPct,
    status: cogsEval.status,
    source: resolveSource(cogsManualMonths, false),
    monthsWithManual: cogsManualMonths,
    monthsInPeriod: resolved.months.length,
    accountPrefixes: [...cogsAccountPrefixes(regime)],
  };
  if (cogsFullCoverage) {
    maybePushExpenseAlert(cogsLine, cogsActual, cogsBudget);
  }

  // 3. 7 OpEx categories (with trailing 3-month zero-setup fallback per month when no manual row)
  const defaultMonthsCache = new Map<string, string[]>();
  const defaultsFor = (m: string): string[] => {
    const hit = defaultMonthsCache.get(m);
    if (hit) return hit;
    const computed = usableDefaultMonths(m, input.today, input.books, input.booksStart).months;
    defaultMonthsCache.set(m, computed);
    return computed;
  };

  let opexBudgetTotal = ZERO;
  let opexActualTotal = ZERO;
  let pnlOpexBudgetTotal = ZERO;
  let pnlOpexActualTotal = ZERO;
  let allOpexFullyCovered = true;
  let hasManualCapWithWip = false;

  const opexCategories: BudgetRollupLine[] = EXPENSE_BUDGET_CATEGORIES.map((category) => {
    let catBudget = ZERO;
    let catActual = ZERO;
    let catPnlBudget = ZERO;
    let catPnlActual = ZERO;
    let manualMonths = 0;
    let coveredMonths = 0;
    let usedDefault = false;

    for (const m of resolved.months) {
      const actualM = opexByMonth.get(m)?.get(category) ?? ZERO;
      const pnlActualM = pnlOpexByMonth.get(m)?.get(category) ?? ZERO;
      catActual = catActual.plus(actualM);
      catPnlActual = catPnlActual.plus(pnlActualM);

      const manual = manualByKey.get(`${m}:${category}`);
      if (manual) {
        catBudget = catBudget.plus(manual.budgetAmount);
        catPnlBudget = catPnlBudget.plus(manual.budgetAmount);
        manualMonths += 1;
        coveredMonths += 1;
        if (!actualM.equals(pnlActualM)) {
          hasManualCapWithWip = true;
        } else {
          const dMonths = defaultsFor(m);
          if (
            dMonths.some((dm) => {
              const da = opexByMonth.get(dm)?.get(category) ?? ZERO;
              const dp = pnlOpexByMonth.get(dm)?.get(category) ?? ZERO;
              return !da.equals(dp);
            })
          ) {
            hasManualCapWithWip = true;
          }
        }
      } else {
        const dMonths = defaultsFor(m);
        if (dMonths.length > 0) {
          const sum = dMonths.reduce((acc, dm) => acc.plus(opexByMonth.get(dm)?.get(category) ?? ZERO), ZERO);
          const avg = sum.dividedBy(dMonths.length).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
          if (avg.greaterThan(ZERO)) catBudget = catBudget.plus(avg);
          const pnlSum = dMonths.reduce((acc, dm) => acc.plus(pnlOpexByMonth.get(dm)?.get(category) ?? ZERO), ZERO);
          const pnlAvg = pnlSum.dividedBy(dMonths.length).toDecimalPlaces(scale, Decimal.ROUND_HALF_UP);
          if (pnlAvg.greaterThan(ZERO)) catPnlBudget = catPnlBudget.plus(pnlAvg);
          usedDefault = true;
          coveredMonths += 1;
        }
      }
    }

    const catFullyCovered = coveredMonths === resolved.months.length;
    if (!catFullyCovered) allOpexFullyCovered = false;
    const warningPct = latestWarningPct(category);
    const ev = catFullyCovered
      ? evaluateBudgetStatus(catActual, catBudget, warningPct, resolved.periodState)
      : {
          remaining: text(catBudget.minus(catActual)),
          percentUsed: null,
          status: 'ok' as ExpenseBudgetStatus,
        };
    opexBudgetTotal = opexBudgetTotal.plus(catBudget);
    opexActualTotal = opexActualTotal.plus(catActual);
    pnlOpexBudgetTotal = pnlOpexBudgetTotal.plus(catPnlBudget);
    pnlOpexActualTotal = pnlOpexActualTotal.plus(catPnlActual);

    const line: BudgetRollupLine = {
      category,
      kind: 'opex',
      budget: text(catBudget),
      actual: text(catActual),
      variance: ev.remaining,
      percentUsed: ev.percentUsed,
      warningPct,
      status: ev.status,
      source: resolveSource(manualMonths, usedDefault),
      monthsWithManual: manualMonths,
      monthsInPeriod: resolved.months.length,
      coveredMonths,
      accountPrefixes: categoryAccountPrefixes(category, regime),
    };
    if (catFullyCovered) {
      maybePushExpenseAlert(line, catActual, catBudget);
    }
    return line;
  });

  const opexTotalEval = allOpexFullyCovered
    ? evaluateBudgetStatus(opexActualTotal, opexBudgetTotal, EXPENSE_BUDGET_WARNING_PCT_DEFAULT, resolved.periodState)
    : {
        remaining: text(opexBudgetTotal.minus(opexActualTotal)),
        percentUsed: null,
        status: 'ok' as ExpenseBudgetStatus,
      };
  const grossTargetsComplete = revFullCoverage && cogsFullCoverage;
  const netTargetsComplete = grossTargetsComplete && allOpexFullyCovered && !hasManualCapWithWip;
  const wipExcluded = opexActualTotal.minus(pnlOpexActualTotal);
  const grossProfit = profitBlock(
    grossTargetsComplete ? revBudget.minus(cogsBudget) : null,
    revActual.minus(cogsActual),
    revActual,
  );
  const netProfit = profitBlock(
    netTargetsComplete ? revBudget.minus(cogsBudget).minus(pnlOpexBudgetTotal) : null,
    revActual.minus(cogsActual).minus(pnlOpexActualTotal),
    revActual,
  );

  const allLines: BudgetRollupLine[] = [revenueLine, cogsLine, ...opexCategories];
  let warningCount = 0;
  let overCount = 0;
  for (const line of allLines) {
    if (line.status === 'warning') warningCount += 1;
    if (line.status === 'over') overCount += 1;
  }

  alerts.sort((a, b) => {
    const sevDiff = (a.severity === 'critical' ? 0 : 1) - (b.severity === 'critical' ? 0 : 1);
    if (sevDiff !== 0) return sevDiff;
    const kindDiff = ALERT_KIND_ORDER[a.kind] - ALERT_KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    return categoryOrderIndex(a.category) - categoryOrderIndex(b.category);
  });

  return {
    period: resolved.period,
    granularity: resolved.granularity,
    months: resolved.months,
    fromDate: resolved.fromDate,
    toDate: resolved.toDate,
    periodState: resolved.periodState,
    elapsedDays: resolved.elapsedDays,
    totalDays: resolved.totalDays,
    regime,
    chartVersion,
    currency,
    summary: {
      revenue: revenueLine,
      cogs: cogsLine,
      opexTotal: {
        budget: text(opexBudgetTotal),
        actual: text(opexActualTotal),
        variance: opexTotalEval.remaining,
        percentUsed: opexTotalEval.percentUsed,
        status: opexTotalEval.status,
      },
      grossProfit,
      netProfit,
      wipExcluded: text(wipExcluded),
      flaggedCount: warningCount + overCount,
      warningCount,
      overCount,
    },
    opexCategories,
    alerts,
  };
}
