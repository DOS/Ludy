// SPDX-License-Identifier: AGPL-3.0-only
// Monthly operating expense budgets (Budget vs Actual) for one legal entity and calendar month (#7929, Wave 65a; Refs #7892, #12384,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md). Seven fixed SME operating categories compatible with Vietnam TT133/TT99
// (641/642/154) and Global pack regimes US GAAP, UK GAAP, IFRS for SMEs (6100/6200/6300/1220); zero-setup defaults initialize from
// the trailing 3 ended months of posted operating expense ledger averages in the same chart.
// All monetary values are canonical decimal strings; JS numbers are never used for money or threshold checks.
import { z } from 'zod';
import { ACCOUNTING_REGIMES, zAccountingRegime } from './accounting-standards.ts';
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

export const EXPENSE_BUDGET_REGIMES = ACCOUNTING_REGIMES;
export const zExpenseBudgetRegime = zAccountingRegime;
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

// ---------------------------------------------------------------------------
// Wave 65b: Recurring fixed-expense voucher templates & draft generator + Ly finance.budget_alert
// ---------------------------------------------------------------------------

export const RECURRING_EXPENSE_VOUCHER_TYPES = ['cash_payment', 'bank_debit'] as const;
export const zRecurringExpenseVoucherType = z.enum(RECURRING_EXPENSE_VOUCHER_TYPES);
export type RecurringExpenseVoucherType = z.infer<typeof zRecurringExpenseVoucherType>;

export const RECURRING_EXPENSE_GENERATION_STATUSES = ['not_generated', 'pending_approval', 'approved', 'rejected'] as const;
export const zRecurringExpenseGenerationStatus = z.enum(RECURRING_EXPENSE_GENERATION_STATUSES);
export type RecurringExpenseGenerationStatus = z.infer<typeof zRecurringExpenseGenerationStatus>;

export const RECURRING_EXPENSE_VARIANCE_STATUSES = ['missing_bill', 'price_spike', 'on_track', 'inactive'] as const;
export const zRecurringExpenseVarianceStatus = z.enum(RECURRING_EXPENSE_VARIANCE_STATUSES);
export type RecurringExpenseVarianceStatus = z.infer<typeof zRecurringExpenseVarianceStatus>;

export const RECURRING_EXPENSE_SPIKE_THRESHOLD_PERCENT = '20';

// Strictly positive amount up to 10^15 (matching numeric(20, 4) CHECK amount > 0 AND amount <= 1000000000000000).
const zPositiveRecurringAmount = z
  .string()
  .regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$|^1000000000000000(\.0{1,4})?$/, 'positive amount up to 10^15')
  .refine((v) => !/^0+(\.0+)?$/.test(v), 'amount must be greater than 0');

const noControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
};

const zRecurringExpenseLabel = z
  .string()
  .trim()
  .min(1)
  .max(RECURRING_EXPENSE_TEMPLATE_LABEL_MAX)
  .refine(noControlChars, 'no control characters');

const zRecurringAccountCode = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .refine(noControlChars, 'no control characters');

export const zFinanceRecurringExpenseTemplatesListInput = z.object({
  month: zExpenseBudgetMonth,
  legalEntityId: zId.optional(),
});
export type FinanceRecurringExpenseTemplatesListInput = z.infer<typeof zFinanceRecurringExpenseTemplatesListInput>;

export const zRecurringExpenseTemplateView = z.object({
  id: zId,
  legalEntityId: zId,
  label: z.string(),
  category: zExpenseBudgetCategory,
  voucherType: zRecurringExpenseVoucherType,
  amount: zMoney,
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  expenseAccount: z.string(),
  cashAccount: z.string(),
  dayOfMonth: z.number().int().min(1).max(31),
  active: z.boolean(),
  generationStatus: zRecurringExpenseGenerationStatus,
  proposalId: zId.nullable(),
  voucherDate: z.string(),
});
export type RecurringExpenseTemplateView = z.infer<typeof zRecurringExpenseTemplateView>;

export const zRecurringExpenseVarianceItem = z.object({
  templateId: zId,
  label: z.string(),
  category: zExpenseBudgetCategory,
  voucherType: zRecurringExpenseVoucherType,
  expenseAccount: z.string(),
  cashAccount: z.string(),
  partyId: zId.nullable(),
  partyName: z.string().nullable(),
  dayOfMonth: z.number().int().min(1).max(31),
  voucherDate: z.string(),
  generationStatus: zRecurringExpenseGenerationStatus,
  proposalId: zId.nullable(),
  expectedAmount: zMoney,
  postedAmount: zMoney,
  varianceAmount: zMoney,
  variancePercent: z.string().nullable(),
  status: zRecurringExpenseVarianceStatus,
  accrualNeeded: z.boolean(),
});
export type RecurringExpenseVarianceItem = z.infer<typeof zRecurringExpenseVarianceItem>;

// Aggregate totals across up to RECURRING_EXPENSE_TEMPLATES_MAX (100) templates can reach 10^17,
// exceeding single-item zMoney's 16 integer digit limit.
const zAggregateMoney = z.string().regex(/^-?\d{1,20}(\.\d{1,8})?$/, 'aggregate decimal string');

export const zRecurringExpenseVarianceSummary = z.object({
  month: zExpenseBudgetMonth,
  spikeThresholdPercent: z.string(),
  activeCount: z.number().int().nonnegative(),
  missingBillCount: z.number().int().nonnegative(),
  priceSpikeCount: z.number().int().nonnegative(),
  onTrackCount: z.number().int().nonnegative(),
  actionableAccrualCount: z.number().int().nonnegative(),
  totalExpectedAmount: zAggregateMoney,
  totalPostedAmount: zAggregateMoney,
  totalMissingAmount: zAggregateMoney,
  totalSpikeExcessAmount: zAggregateMoney,
  items: z.array(zRecurringExpenseVarianceItem),
});
export type RecurringExpenseVarianceSummary = z.infer<typeof zRecurringExpenseVarianceSummary>;

export const zFinanceRecurringExpenseTemplatesList = z.object({
  legalEntityId: zId,
  month: zExpenseBudgetMonth,
  templates: z.array(zRecurringExpenseTemplateView),
  limit: z.number().int().positive(),
  varianceSummary: zRecurringExpenseVarianceSummary.optional(),
});
export type FinanceRecurringExpenseTemplatesList = z.infer<typeof zFinanceRecurringExpenseTemplatesList>;

export const zFinanceRecurringExpenseTemplateSetInput = z.object({
  id: zId.optional(),
  legalEntityId: zId.optional(),
  label: zRecurringExpenseLabel,
  category: zExpenseBudgetCategory,
  voucherType: zRecurringExpenseVoucherType,
  amount: zPositiveRecurringAmount,
  partyId: zId.nullable().optional(),
  expenseAccount: zRecurringAccountCode,
  cashAccount: zRecurringAccountCode,
  dayOfMonth: z.number().int().min(1).max(31),
  active: z.boolean().optional(),
});
export type FinanceRecurringExpenseTemplateSetInput = z.infer<typeof zFinanceRecurringExpenseTemplateSetInput>;

// Save returns id and legalEntityId only (never label, #5333 erasure safety).
export const zFinanceRecurringExpenseTemplateSaved = z.object({
  id: zId,
  legalEntityId: zId,
});
export type FinanceRecurringExpenseTemplateSaved = z.infer<typeof zFinanceRecurringExpenseTemplateSaved>;

export const zFinanceRecurringExpenseTemplateRemoveInput = z.object({
  id: zId,
  legalEntityId: zId.optional(),
});
export type FinanceRecurringExpenseTemplateRemoveInput = z.infer<typeof zFinanceRecurringExpenseTemplateRemoveInput>;

export const zFinanceRecurringExpenseTemplateRemoved = z.object({
  id: zId,
});
export type FinanceRecurringExpenseTemplateRemoved = z.infer<typeof zFinanceRecurringExpenseTemplateRemoved>;

export const zFinanceRecurringExpenseGenerateDraftsInput = z.object({
  legalEntityId: zId.optional(),
  month: zExpenseBudgetMonth,
  templateIds: z.array(zId).min(1).max(RECURRING_EXPENSE_TEMPLATES_MAX).optional(),
});
export type FinanceRecurringExpenseGenerateDraftsInput = z.infer<typeof zFinanceRecurringExpenseGenerateDraftsInput>;

export const zRecurringExpenseGeneratedItem = z.object({
  templateId: zId,
  proposalId: zId,
  voucherDate: z.string(),
});
export type RecurringExpenseGeneratedItem = z.infer<typeof zRecurringExpenseGeneratedItem>;

export const zRecurringExpenseSkippedItem = z.object({
  templateId: zId,
  reason: z.enum(['already_generated', 'inactive']),
  proposalId: zId.nullable(),
});
export type RecurringExpenseSkippedItem = z.infer<typeof zRecurringExpenseSkippedItem>;

export const zRecurringExpenseFailedItem = z.object({
  templateId: zId,
  code: z.string(),
  message: z.string(),
});
export type RecurringExpenseFailedItem = z.infer<typeof zRecurringExpenseFailedItem>;

export const zFinanceRecurringExpenseGenerateDraftsResult = z.object({
  legalEntityId: zId,
  month: zExpenseBudgetMonth,
  created: z.array(zRecurringExpenseGeneratedItem),
  skipped: z.array(zRecurringExpenseSkippedItem),
  failed: z.array(zRecurringExpenseFailedItem),
});
export type FinanceRecurringExpenseGenerateDraftsResult = z.infer<typeof zFinanceRecurringExpenseGenerateDraftsResult>;

export const zFinanceExpenseBudgetsExplainAsk = z.object({
  month: zExpenseBudgetMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
});
export type FinanceExpenseBudgetsExplainAsk = z.infer<typeof zFinanceExpenseBudgetsExplainAsk>;

export const zBudgetAlertExplanation = z.object({
  ai: z.enum(['used', 'quiet', 'off', 'budget', 'busy', 'failed']),
  text: z.string().nullable(),
  fallbackText: z.string().nullable(),
});
export type BudgetAlertExplanation = z.infer<typeof zBudgetAlertExplanation>;
