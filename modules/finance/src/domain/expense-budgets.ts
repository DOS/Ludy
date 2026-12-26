// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for Monthly Operating Expense Budgets (Budget vs Actual, #7929, Wave 65a; Refs #7892, #12384,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Maps posted operating expense ledger lines to 7 fixed SME
// operating categories under Vietnam TT133/TT99 (641/642/154) and Global pack regimes US GAAP, UK GAAP, IFRS for SMEs
// (6100/6200/6300/1220), computes zero-setup defaults from trailing 3 ended months in the same chart, and evaluates
// Budget vs Actual status with exact decimal.js arithmetic (never JS numbers for money).
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  EXPENSE_BUDGET_CATEGORIES,
  EXPENSE_BUDGET_DEFAULT_MONTHS,
  EXPENSE_BUDGET_OVER_PERCENT,
  EXPENSE_BUDGET_WARNING_PERCENT,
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

/** Whether an account code is an operating expense account tracked by monthly budgets (641/642/154 for VN; 6100/6200/6300/1220 for Global). */
export function isOperatingExpenseAccount(code: string, regime: ExpenseBudgetRegime = 'tt133'): boolean {
  return operatingExpensePrefixes(regime).some((prefix) => code.startsWith(prefix));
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
  const here = accountingBooksOnDate(books, monthBounds(month).to);
  const hereKey = chartKey(here);
  const currentYm = today.slice(0, 7);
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
): { remaining: string; percentUsed: string | null; status: ExpenseBudgetStatus } {
  const remaining = budget.minus(actual);
  let percentUsed: string | null = null;
  if (!budget.isZero()) {
    if (actual.lessThan(ZERO)) {
      percentUsed = '0.0';
    } else {
      percentUsed = actual.dividedBy(budget).times(HUNDRED).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
    }
  }

  let status: ExpenseBudgetStatus = 'ok';
  if ((budget.greaterThan(ZERO) && actual.times(HUNDRED).greaterThanOrEqualTo(budget.times(OVER_THRESHOLD))) || (budget.isZero() && actual.greaterThan(ZERO))) {
    status = 'over';
  } else if (
    budget.greaterThan(ZERO) &&
    actual.times(HUNDRED).greaterThanOrEqualTo(budget.times(WARNING_THRESHOLD)) &&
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

    const { remaining, percentUsed, status } = evaluateBudgetStatus(actual, budget);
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
