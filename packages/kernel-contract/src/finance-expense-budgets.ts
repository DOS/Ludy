// SPDX-License-Identifier: AGPL-3.0-only
// Monthly operating expense budgets (Budget vs Actual) for one legal entity and calendar month (#7929, Wave 65a; Refs #7892,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Seven fixed SME operating categories compatible with TT133 and TT99;
// zero-setup defaults initialize from the trailing 3 ended months of posted 641/642/154 ledger averages in the same chart.
// All monetary values are canonical decimal strings; JS numbers are never used for money or threshold checks.
import { z } from 'zod';
import { zId, zMoney } from './schemas.ts';

export const EXPENSE_BUDGET_CATEGORIES = ['rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'] as const;
export const zExpenseBudgetCategory = z.enum(EXPENSE_BUDGET_CATEGORIES);
export type ExpenseBudgetCategory = z.infer<typeof zExpenseBudgetCategory>;

export const EXPENSE_BUDGET_STATUSES = ['ok', 'warning', 'over'] as const;
export const zExpenseBudgetStatus = z.enum(EXPENSE_BUDGET_STATUSES);
export type ExpenseBudgetStatus = z.infer<typeof zExpenseBudgetStatus>;

export const EXPENSE_BUDGET_SOURCES = ['manual', 'default_3m_avg', 'none'] as const;
export const zExpenseBudgetSource = z.enum(EXPENSE_BUDGET_SOURCES);
export type ExpenseBudgetSource = z.infer<typeof zExpenseBudgetSource>;

export const EXPENSE_BUDGET_REGIMES = ['tt133', 'tt99'] as const;
export const zExpenseBudgetRegime = z.enum(EXPENSE_BUDGET_REGIMES);
export type ExpenseBudgetRegime = z.infer<typeof zExpenseBudgetRegime>;

export const EXPENSE_BUDGET_WARNING_PERCENT = '80';
export const EXPENSE_BUDGET_OVER_PERCENT = '100';
export const EXPENSE_BUDGET_DEFAULT_MONTHS = 3;
export const RECURRING_EXPENSE_TEMPLATES_MAX = 100;
export const RECURRING_EXPENSE_TEMPLATE_LABEL_MAX = 120;

export const zExpenseBudgetMonth = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/, 'YYYY-MM month');
export type ExpenseBudgetMonth = z.infer<typeof zExpenseBudgetMonth>;

// Non-negative budget cap up to 10^15 (matching numeric(20, 4) CHECK budget_amount >= 0 AND budget_amount <= 1000000000000000).
const zBudgetAmount = z
  .string()
  .regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$|^1000000000000000(\.0{1,4})?$/, 'non-negative amount up to 10^15');

export const zFinanceExpenseBudgetsGetInput = z.object({
  month: zExpenseBudgetMonth,
  legalEntityId: zId.optional(),
});
export type FinanceExpenseBudgetsGetInput = z.infer<typeof zFinanceExpenseBudgetsGetInput>;

export const zExpenseBudgetCategoryRow = z.object({
  category: zExpenseBudgetCategory,
  budget: zMoney,
  actual: zMoney,
  remaining: zMoney,
  percentUsed: z.string().nullable(),
  status: zExpenseBudgetStatus,
  source: zExpenseBudgetSource,
  defaultBudget: zMoney,
  accountPrefixes: z.array(z.string()),
});
export type ExpenseBudgetCategoryRow = z.infer<typeof zExpenseBudgetCategoryRow>;

export const zExpenseBudgetKpis = z.object({
  totalBudget: zMoney,
  totalActual: zMoney,
  totalRemaining: zMoney,
  percentUsed: z.string().nullable(),
  warningCount: z.number().int().nonnegative(),
  overCount: z.number().int().nonnegative(),
  flaggedCount: z.number().int().nonnegative(),
  manualCount: z.number().int().nonnegative(),
  defaultCount: z.number().int().nonnegative(),
});
export type ExpenseBudgetKpis = z.infer<typeof zExpenseBudgetKpis>;

export const zFinanceExpenseBudgets = z.object({
  legalEntityId: zId,
  month: zExpenseBudgetMonth,
  regime: zExpenseBudgetRegime,
  chartVersion: z.string(),
  kpis: zExpenseBudgetKpis,
  categories: z.array(zExpenseBudgetCategoryRow),
  defaultMonthsUsed: z.array(zExpenseBudgetMonth),
});
export type FinanceExpenseBudgets = z.infer<typeof zFinanceExpenseBudgets>;

export const zFinanceExpenseBudgetSetInput = z.object({
  legalEntityId: zId.optional(),
  month: zExpenseBudgetMonth,
  category: zExpenseBudgetCategory,
  budgetAmount: zBudgetAmount,
});
export type FinanceExpenseBudgetSetInput = z.infer<typeof zFinanceExpenseBudgetSetInput>;

export const zFinanceExpenseBudgetSaved = z.object({
  id: zId,
  legalEntityId: zId,
  month: zExpenseBudgetMonth,
  category: zExpenseBudgetCategory,
  budgetAmount: zMoney,
});
export type FinanceExpenseBudgetSaved = z.infer<typeof zFinanceExpenseBudgetSaved>;

export const zFinanceExpenseBudgetResetDefaultsInput = z.object({
  legalEntityId: zId.optional(),
  month: zExpenseBudgetMonth,
  category: zExpenseBudgetCategory.optional(),
});
export type FinanceExpenseBudgetResetDefaultsInput = z.infer<typeof zFinanceExpenseBudgetResetDefaultsInput>;

export const zFinanceExpenseBudgetResetDefaultsResult = z.object({
  legalEntityId: zId,
  month: zExpenseBudgetMonth,
  categoriesReset: z.array(zExpenseBudgetCategory),
});
export type FinanceExpenseBudgetResetDefaultsResult = z.infer<typeof zFinanceExpenseBudgetResetDefaultsResult>;
