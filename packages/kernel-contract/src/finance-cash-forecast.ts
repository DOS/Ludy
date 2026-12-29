// SPDX-License-Identifier: AGPL-3.0-only
// The 30/60/90-day cash-flow forecast of the Kế toán app (#4391): where the booked cash of ONE legal entity is heading over the next 90 days, read only. The finance module decides every
// figure (modules/finance/src/domain/cash-forecast.ts); the screen shows them and the accounting coworker may phrase the low point. Amounts are decimal strings in the book currency (VND).
//
// What it counts, and how (the design is on #4391):
// - opening cash: 111 + 112 in the ledger on the as-of day (booked cash, so a bank line not yet booked is not in it);
// - receipts: the open sales invoices, each on its due date (the invoice date plus the payment terms, an estimate). Overdue invoices are NOT counted, they are shown apart;
// - payments: the open purchase invoices (the 331 balance laid over them), each on the invoice date plus PAYABLE_TERMS_DAYS (an estimate: a received invoice has no due date), an
//   overdue one on day 0, and the approved supplier payments on the first day the bank file may go;
// - NOT counted: payroll, social insurance, tax payments, rent, loans and any other recurring cost (CASH_FORECAST_NOT_INCLUDED); the tax due dates are markers with no amount.
import { z } from 'zod';
import { zExpenseBudgetCategory } from './finance-expense-budgets.ts';
import { zId, zLocalDate, zMoney } from './schemas.ts';

export const CASH_FORECAST_DAYS = 90;
export const CASH_FORECAST_CHECKPOINTS = [30, 60, 90] as const;
// A received invoice carries no due date, so its payment is dated this many days after the invoice date, and the screen says it is an estimate.
export const PAYABLE_TERMS_DAYS = 30;
// The most customers and suppliers with a balance, and the most invoices, one forecast reads; past that the forecast is partial and says so (truncated).
export const CASH_FORECAST_PARTIES_MAX = 500;
export const CASH_FORECAST_DOCUMENTS_MAX = 10_000;
export const CASH_FORECAST_PAYMENTS_MAX = 1_000;
export const CASH_FORECAST_TOP_ITEMS = 5;

// What the forecast leaves out, always shown: the money these would move is not in the figures.
export const CASH_FORECAST_NOT_INCLUDED = ['payroll', 'insurance', 'tax', 'rent', 'loans', 'recurring'] as const;
export const zCashForecastNotIncluded = z.enum(CASH_FORECAST_NOT_INCLUDED);
export type CashForecastNotIncluded = z.infer<typeof zCashForecastNotIncluded>;

// receipt: an open sales invoice on its due date. payable: an open purchase invoice on its estimated date (an overdue one on day 0). approved_payment: an approved supplier payment on the first
// day its bank file may go. unlinked_payable: the part of 331 no purchase invoice covers, on day 0. entered_in and entered_out: an occurrence of an item the owner entered (#5326), money coming in or going out.
// derived_tax: an estimated tax outflow derived from the books (VAT payable or provisional CIT) on its statutory due date (#6773).
// recurring_expense: an active recurring fixed-expense template occurrence projected within the horizon (#10610).
// payroll_estimate: a monthly payroll and statutory insurance outflow derived from the latest posted payroll in ludy_finance (#10610).
// project_inflow: an opt-in unbilled project milestone or projected retainer inflow read through the projects contract query (#10863).
// recurring_ar: a projected upcoming customer invoice cycle from an active recurring_invoice_template, deduplicated against recurring_invoice_generation (#13049).
// scheduled_disbursement: a queued/approved supplier disbursement batch item from ludy_finance.disbursement_batch_item (#13049).
export const CASH_FORECAST_ITEM_KINDS = [
  'receipt',
  'payable',
  'approved_payment',
  'unlinked_payable',
  'entered_in',
  'entered_out',
  'derived_tax',
  'recurring_expense',
  'payroll_estimate',
  'project_inflow',
  'recurring_ar',
  'scheduled_disbursement',
] as const;
export const zCashForecastItemKind = z.enum(CASH_FORECAST_ITEM_KINDS);
export type CashForecastItemKind = z.infer<typeof zCashForecastItemKind>;

// Canonical source tags for toggleable forecast pills and formula-safe CSV export (#13049).
export const CASH_FORECAST_SOURCE_TAGS = [
  'manual',
  'recurring_ar',
  'scheduled_disbursement',
  'open_ar_ap',
] as const;
export const zCashForecastSourceTag = z.enum(CASH_FORECAST_SOURCE_TAGS);
export type CashForecastSourceTag = z.infer<typeof zCashForecastSourceTag>;

// amount is positive; the kind says which way the money goes. Every date is derived (terms, the first day a file may go), none is stated by a document.
export const zCashForecastItem = z.object({
  kind: zCashForecastItemKind,
  date: zLocalDate,
  amount: zMoney,
  // For kind === 'payable': false when a purchase document carries a concrete due_date, true when falling back to +30 days (#4395).
  estimated: z.boolean().optional(),
});
export type CashForecastItem = z.infer<typeof zCashForecastItem>;

export const zCashForecastDay = z.object({ date: zLocalDate, balance: zMoney });
export type CashForecastDay = z.infer<typeof zCashForecastDay>;

// The balance at the end of day `days` (30, 60 or 90) and what came in and went out from day 0 up to it, both inclusive.
export const zCashForecastCheckpoint = z.object({ days: z.union([z.literal(30), z.literal(60), z.literal(90)]), date: zLocalDate, balance: zMoney, receipts: zMoney, payments: zMoney });
export type CashForecastCheckpoint = z.infer<typeof zCashForecastCheckpoint>;

// A tax due date of the horizon, with no amount (no tax amount is computed anywhere yet).
export const zCashForecastTaxMarker = z.object({ obligation: z.string().min(1).max(64), period: z.string().min(1).max(32), dueDate: zLocalDate });
export type CashForecastTaxMarker = z.infer<typeof zCashForecastTaxMarker>;

// Derived read-only tax estimate rows (#6773, #9886, #13683): net VAT payable of the last ended VAT period, provisional CIT of the last ended quarter, open PIT withholding (TK 3335) of the last ended period, and unpaid/unfiled FCT assessments (10-day conservative due date), placed on their statutory due dates when not marked done/paid.
export const CASH_FORECAST_TAX_ESTIMATE_KINDS = ['vat_payable', 'cit_provisional', 'fct_payable', 'pit_withholding'] as const;
export const CASH_FORECAST_TAX_ESTIMATES_MAX = 7;
export const zCashForecastTaxEstimateKind = z.enum(CASH_FORECAST_TAX_ESTIMATE_KINDS);
export type CashForecastTaxEstimateKind = z.infer<typeof zCashForecastTaxEstimateKind>;

export const zCashForecastTaxEstimate = z.object({
  kind: zCashForecastTaxEstimateKind,
  obligation: z.enum(['vat_return', 'cit_provisional', 'fct_withholding', 'pit_withholding']),
  period: z.string().min(1).max(32),
  dueDate: zLocalDate,
  amount: zMoney,
  // Always 'derived_tax': read-only estimate derived from the books, never mixed with the owner's manual items.
  source: z.literal('derived_tax'),
});
export type CashForecastTaxEstimate = z.infer<typeof zCashForecastTaxEstimate>;

const zForecastPeriodYm = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM period');

// Projected outflow occurrence from an active recurring_expense_template (#10610). Carries no template label (PII-free, #5333).
export const zCashForecastRecurringExpense = z.object({
  templateId: zId,
  category: zExpenseBudgetCategory,
  period: zForecastPeriodYm,
  dueDate: zLocalDate,
  amount: zMoney,
  source: z.literal('recurring_template'),
});
export type CashForecastRecurringExpense = z.infer<typeof zCashForecastRecurringExpense>;

// Projected monthly payroll + statutory insurance outflow derived deterministically from ludy_finance ledger (TK 334 / TK 338, #10610).
export const zCashForecastPayrollOccurrence = z.object({
  period: zForecastPeriodYm,
  dueDate: zLocalDate,
  netPayAmount: zMoney,
  statutoryInsuranceAmount: zMoney,
  totalAmount: zMoney,
  source: z.literal('payroll_estimate'),
});
export type CashForecastPayrollOccurrence = z.infer<typeof zCashForecastPayrollOccurrence>;

export const zCashForecastPayrollEstimate = z.object({
  baselinePeriod: zForecastPeriodYm.nullable(),
  payDayOfMonth: z.number().int().min(1).max(31),
  monthlyNetPay: zMoney,
  monthlyStatutoryInsurance: zMoney,
  monthlyTotal: zMoney,
  occurrences: z.array(zCashForecastPayrollOccurrence),
});
export type CashForecastPayrollEstimate = z.infer<typeof zCashForecastPayrollEstimate>;

// Deterministic 30-day cash-dip detection (#10610): flags when projected cash within 30 days drops below zero (unable to cover upcoming payroll + tax and other obligations), with actionable deep-link flags.
export const CASH_FORECAST_DIP_WINDOW_DAYS = 30;
export const CASH_FORECAST_DIP_ACTION_LINKS = ['overdue_ar', 'ap_batch'] as const;
export const zCashForecastDipActionLink = z.enum(CASH_FORECAST_DIP_ACTION_LINKS);
export type CashForecastDipActionLink = z.infer<typeof zCashForecastDipActionLink>;

export const zCashForecastCashDipAlert = z.object({
  date: zLocalDate,
  projectedBalance: zMoney,
  shortfall: zMoney,
  obligations: z.object({
    payroll: zMoney,
    tax: zMoney,
    total: zMoney,
  }),
  actionLinks: z.array(zCashForecastDipActionLink),
});
export type CashForecastCashDipAlert = z.infer<typeof zCashForecastCashDipAlert>;

export const CASH_FORECAST_PROJECT_INFLOW_CONFIDENCE_TIERS = ['high', 'medium', 'projected'] as const;
export const zCashForecastProjectInflowConfidence = z.enum(CASH_FORECAST_PROJECT_INFLOW_CONFIDENCE_TIERS);
export type CashForecastProjectInflowConfidence = z.infer<typeof zCashForecastProjectInflowConfidence>;

export const CASH_FORECAST_PROJECT_INFLOW_SOURCE_KINDS = [
  'accepted_unbilled',
  'invoice_proposed',
  'ready_for_acceptance',
  'acceptance_sent',
  'scheduled_milestone',
  'projected_retainer',
] as const;
export const zCashForecastProjectInflowSourceKind = z.enum(CASH_FORECAST_PROJECT_INFLOW_SOURCE_KINDS);
export type CashForecastProjectInflowSourceKind = z.infer<typeof zCashForecastProjectInflowSourceKind>;

// PII-free project inflow item inside Finance Cash Forecast (#10863): carries zero project, milestone, or client names.
export const zCashForecastProjectInflowItem = z.object({
  expectedDate: zLocalDate,
  amount: zMoney,
  confidence: zCashForecastProjectInflowConfidence,
  sourceKind: zCashForecastProjectInflowSourceKind,
  periodKey: z.string().max(32).nullable(),
});
export type CashForecastProjectInflowItem = z.infer<typeof zCashForecastProjectInflowItem>;

export const zCashForecastProjectInflowsSummary = z.object({
  available: z.boolean(),
  currency: z.string().min(3).max(8).optional(),
  total30: zMoney,
  total60: zMoney,
  total90: zMoney,
  byConfidence: z.object({
    high: zMoney,
    medium: zMoney,
    projected: zMoney,
  }),
  itemCount: z.number().int().nonnegative(),
  excludedAlreadyInvoicedCount: z.number().int().nonnegative(),
  otherCurrenciesCount: z.number().int().nonnegative(),
  orgScopedNote: z.literal(true),
  truncated: z.boolean(),
  items: z.array(zCashForecastProjectInflowItem),
});
export type CashForecastProjectInflowsSummary = z.infer<typeof zCashForecastProjectInflowsSummary>;

// Projected upcoming customer invoice inflow from an active recurring_sales_invoice schedule (#13049, #13038). Carries no schedule name or buyer name (PII-free, #5333).
export const zCashForecastRecurringArItem = z.object({
  templateId: zId,
  period: zForecastPeriodYm,
  dueDate: zLocalDate,
  amount: zMoney,
  frequency: z.enum(['monthly', 'quarterly', 'yearly']),
  source: z.literal('recurring_ar'),
});
export type CashForecastRecurringArItem = z.infer<typeof zCashForecastRecurringArItem>;

export const zCashForecastRecurringArSummary = z.object({
  total30: zMoney,
  total60: zMoney,
  total90: zMoney,
  itemCount: z.number().int().nonnegative(),
  excludedGeneratedCount: z.number().int().nonnegative(),
  otherCurrenciesCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  items: z.array(zCashForecastRecurringArItem),
});
export type CashForecastRecurringArSummary = z.infer<typeof zCashForecastRecurringArSummary>;

// Projected outflow from a queued/approved supplier disbursement batch item (#13049). Carries no supplier name or bank account (PII-free, #5333).
export const zCashForecastScheduledDisbursementItem = z.object({
  batchId: zId,
  itemId: zId,
  scheduledDate: zLocalDate,
  amount: zMoney,
  status: z.enum(['queued', 'submitting', 'submitted', 'ambiguous']),
  provider: z.enum(['disbursement_tingee', 'disbursement_sandbox']),
  source: z.literal('scheduled_disbursement'),
});
export type CashForecastScheduledDisbursementItem = z.infer<typeof zCashForecastScheduledDisbursementItem>;

export const zCashForecastScheduledDisbursementSummary = z.object({
  total30: zMoney,
  total60: zMoney,
  total90: zMoney,
  itemCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  items: z.array(zCashForecastScheduledDisbursementItem),
});
export type CashForecastScheduledDisbursementSummary = z.infer<typeof zCashForecastScheduledDisbursementSummary>;

// Deterministic 90-day low-cash trough warning derived from the daily cash balance series (#13049).
export const zCashForecastTroughWarning = z.object({
  date: zLocalDate,
  projectedBalance: zMoney,
  dayIndex: z.number().int().min(0).max(CASH_FORECAST_DAYS),
  belowZero: z.boolean(),
  shortfall: zMoney,
  severity: z.enum(['critical', 'warning', 'healthy']),
  primaryOutflowSource: zCashForecastSourceTag.nullable(),
});
export type CashForecastTroughWarning = z.infer<typeof zCashForecastTroughWarning>;

export const zCashForecastSourceToggles = z.object({
  openArAp: z.boolean(),
  recurringAr: z.boolean(),
  scheduledDisbursements: z.boolean(),
  manual: z.boolean(),
});
export type CashForecastSourceToggles = z.infer<typeof zCashForecastSourceToggles>;

// asOf is day 0 (the database's today, in Vietnam, when left out); the screen leaves it out. It lies between these days: past the year 9999 a date has no four-digit text and the forecast's own day series (addDays)
// would answer odd dates, and no books reach so far (the same bounds as the dates of an entered item below).
const CASH_FORECAST_AS_OF_FIRST_DAY = '2000-01-01';
const CASH_FORECAST_AS_OF_LAST_DAY = '2100-12-31';
const zForecastAsOf = zLocalDate.refine((d) => d >= CASH_FORECAST_AS_OF_FIRST_DAY && d <= CASH_FORECAST_AS_OF_LAST_DAY, 'between 2000-01-01 and 2100-12-31');
export const zFinanceCashForecastInput = z.object({
  asOf: zForecastAsOf.optional(),
  legalEntityId: zId.optional(),
  includeTaxEstimates: z.boolean().optional(),
  includeProjectInflows: z.boolean().optional(),
  includeRecurringAr: z.boolean().optional(),
  includeScheduledDisbursements: z.boolean().optional(),
  includeManualItems: z.boolean().optional(),
  includeOpenArAp: z.boolean().optional(),
});
export type FinanceCashForecastInput = z.infer<typeof zFinanceCashForecastInput>;

export const zCashForecast = z.object({
  legalEntityId: zId,
  // Day 0 and the day the opening cash is booked up to.
  asOf: zLocalDate,
  openingCash: zMoney,
  // True while the entity's books hold no entry at all: the card is then not drawn (the overview points at the first steps instead).
  empty: z.boolean(),
  // Day 0 to day 90, one balance each, in date order (91 entries).
  series: z.array(zCashForecastDay).length(CASH_FORECAST_DAYS + 1),
  checkpoints: z.array(zCashForecastCheckpoint).length(CASH_FORECAST_CHECKPOINTS.length),
  // The lowest balance of the series and its day (the earliest day on a tie). Always shown, with or without the coworker's sentence.
  low: zCashForecastDay,
  // The largest items on or before the low day, largest first (at most CASH_FORECAST_TOP_ITEMS): what drives the low point. No party names.
  topItems: z.array(zCashForecastItem).max(CASH_FORECAST_TOP_ITEMS),
  // Sales invoices already past their due date (their amount left) and the part of 131 no invoice covers: neither is in the figures.
  overdueReceiptsNotCounted: zMoney,
  unlinkedReceivablesNotCounted: zMoney,
  payableTermsDays: z.literal(PAYABLE_TERMS_DAYS),
  // True when at least one counted payable fell back to invoice date + payableTermsDays; false when all counted payables carry a real due date (#4395).
  estimatedPayables: z.boolean().optional(),
  notIncluded: z.array(zCashForecastNotIncluded),
  taxMarkers: z.array(zCashForecastTaxMarker),
  // Up to six derived read-only tax estimate rows from the books (net VAT payable, provisional CIT, and unpaid/unfiled FCT assessments) on their statutory due dates (#6773, #9886).
  taxEstimates: z.array(zCashForecastTaxEstimate).max(CASH_FORECAST_TAX_ESTIMATES_MAX),
  // Whether derived tax estimates were included in the forecast projection (true by default).
  includeTaxEstimates: z.boolean(),
  // Auto-populated recurring fixed expenses from active recurring_expense_template rows (#10610), deduplicated against paid vouchers, purchase documents and manual items.
  recurringExpenses: z.array(zCashForecastRecurringExpense).optional(),
  // Auto-populated monthly payroll + statutory insurance outflow derived from the latest posted payroll in ludy_finance (#10610).
  payrollEstimate: zCashForecastPayrollEstimate.optional(),
  // Deterministic 30-day cash-dip alert when projected cash falls short within 30 days (#10610); null when projected cash stays non-negative across days 0..30.
  cashDipAlert: zCashForecastCashDipAlert.nullable().optional(),
  // Whether opt-in unbilled project milestone & retainer inflows were included (false by default, #10863).
  includeProjectInflows: z.boolean().optional(),
  // PII-free summary of unbilled project inflows read via projects.cash_forecast.upcoming_inflows when opted in (#10863).
  projectInflows: zCashForecastProjectInflowsSummary.optional(),
  // Projected 90-day recurring customer invoice inflows deduplicated against recurring_invoice_generation (#13049).
  recurringAr: zCashForecastRecurringArSummary.optional(),
  // Projected 90-day queued/approved Tingee supplier disbursement batch outflows (#13049).
  scheduledDisbursements: zCashForecastScheduledDisbursementSummary.optional(),
  // Deterministic 90-day low-cash trough warning date, balance, and primary outflow driver (#13049).
  troughWarning: zCashForecastTroughWarning.optional(),
  // Effective source toggle state applied to this forecast response (#13049).
  sourceToggles: zCashForecastSourceToggles.optional(),
  // True when the entity has more customers, suppliers, invoices or approved payments than one forecast reads: the figures are then partial.
  truncated: z.boolean(),
});
export type CashForecast = z.infer<typeof zCashForecast>;

// The coworker's sentences on the low point. ai: used (text came back), off (the deployment has no model), busy (too many asks at once), budget (the org's AI budget of the month is spent),
// failed (the call failed or its text was refused), quiet (nothing in the 90 days to say). Without text the screen shows the figures alone.
export const zFinanceCashForecastExplainAsk = zFinanceCashForecastInput.extend({ lang: z.enum(['vi', 'en']).optional() });
export type FinanceCashForecastExplainAsk = z.infer<typeof zFinanceCashForecastExplainAsk>;
export const zCashForecastExplanation = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'quiet']),
  text: z.string().nullable(),
});
export type CashForecastExplanation = z.infer<typeof zCashForecastExplanation>;

// The items the owner enters into the forecast (#5326): the costs and receipts it cannot read from the books (rent, a loan, payroll, a one-off). One row per item of ONE legal entity, written by owners and admins
// (finance.cash_forecast_item_set and finance.cash_forecast_item_remove), read by every member with the forecast. The label is the owner's own words: it is shown to the owner, never written to an audit row and never sent to the model.
// category is what the forecast's "left out" line drops once an item of it is entered (loan drops "loans"; other drops "recurring costs" only when it repeats). direction says which way the money goes
// (the amount is above zero). recurrence: once (on the first date), monthly (the day of the first date each month, a short month on its last day) or quarterly (the same every third month); endDate, inclusive,
// only for a repeating item.
export const CASH_FORECAST_ENTERED_CATEGORIES = ['payroll', 'insurance', 'tax', 'rent', 'loan', 'other'] as const;
export const zCashForecastEnteredCategory = z.enum(CASH_FORECAST_ENTERED_CATEGORIES);
export type CashForecastEnteredCategory = z.infer<typeof zCashForecastEnteredCategory>;
export const CASH_FORECAST_ENTERED_DIRECTIONS = ['out', 'in'] as const;
export const zCashForecastEnteredDirection = z.enum(CASH_FORECAST_ENTERED_DIRECTIONS);
export type CashForecastEnteredDirection = z.infer<typeof zCashForecastEnteredDirection>;
export const CASH_FORECAST_ENTERED_RECURRENCES = ['once', 'monthly', 'quarterly'] as const;
export const zCashForecastEnteredRecurrence = z.enum(CASH_FORECAST_ENTERED_RECURRENCES);
export type CashForecastEnteredRecurrence = z.infer<typeof zCashForecastEnteredRecurrence>;
// At most this many items an entity (a bound on the work of every forecast read; the 101st is refused CASH_FORECAST_ITEM_LIMIT).
export const CASH_FORECAST_ITEMS_MAX = 100;
export const CASH_FORECAST_ITEM_LABEL_MAX = 80;
// The first and the end date of an item lie between these days (the table's own check).
export const CASH_FORECAST_ITEM_FIRST_DAY = '2000-01-01';
export const CASH_FORECAST_ITEM_LAST_DAY = '2100-12-31';

// Positive book-currency amount, at most 15 integer digits and up to 4 decimals (server enforces exact currency minor units via assertBookAmount).
const zItemAmount = z
  .string()
  .regex(/^(?:0\.\d{1,4}|[1-9]\d{0,14}(?:\.\d{1,4})?)$/, 'positive book-currency amount')
  .refine((value) => /[1-9]/.test(value), 'amount must be above zero');
const zItemDate = zLocalDate.refine((d) => d >= CASH_FORECAST_ITEM_FIRST_DAY && d <= CASH_FORECAST_ITEM_LAST_DAY, 'between 2000-01-01 and 2100-12-31');
const zItemLabel = z
  .string()
  .trim()
  .min(1)
  .max(CASH_FORECAST_ITEM_LABEL_MAX)
  .refine((label) => !/\p{Cc}/u.test(label), 'no control characters');

// Creates an item (no id) or edits one (id); the entity is the org's default or the one the caller sees when left out, as for the forecast read. An edit keeps the item's entity.
export const zCashForecastItemSet = z
  .object({
    id: zId.optional(),
    legalEntityId: zId.optional(),
    label: zItemLabel,
    category: zCashForecastEnteredCategory,
    direction: zCashForecastEnteredDirection,
    amount: zItemAmount,
    firstDate: zItemDate,
    recurrence: zCashForecastEnteredRecurrence,
    endDate: zItemDate.nullable().optional(),
  })
  .superRefine((item, ctx) => {
    const end = item.endDate ?? null;
    if (end === null) return;
    if (item.recurrence === 'once') ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'a one-off item has no end date' });
    else if (end < item.firstDate) ctx.addIssue({ code: 'custom', path: ['endDate'], message: 'the end date is before the first date' });
  });
export type CashForecastItemSet = z.infer<typeof zCashForecastItemSet>;

export const zCashForecastItemRemove = z.object({ id: zId });
export type CashForecastItemRemove = z.infer<typeof zCashForecastItemRemove>;

// What finance.cash_forecast_item_set answers: which item it wrote, and nothing the owner typed. The label is the owner's own words (often a person's name) and a command's answer may be kept for a
// caller's idempotency key for days, where an erasure does not reach it (#5333); the card reads the list again after a save.
export const zCashForecastItemSaved = z.object({ id: zId, legalEntityId: zId });
export type CashForecastItemSaved = z.infer<typeof zCashForecastItemSaved>;

// An amount as the table holds it (numeric(20,4), above zero, up to 10^15): the list reads back whatever a row holds, so one written by the database owner (a restore, a repair) with a fraction
// or the largest value the table allows does not fail the whole list (#5333). A new item is still whole dong (zItemAmount).
const zStoredItemAmount = z.string().regex(/^\d{1,16}(\.\d{1,4})?$/, 'an amount the table holds');

// An item as the owner sees it: what they entered and its next occurrence on or after day 0 within the 91 days of the forecast (null when none falls in it: finished, or later than day 90).
export const zCashForecastItemView = z.object({
  id: zId,
  legalEntityId: zId,
  label: z.string(),
  category: zCashForecastEnteredCategory,
  direction: zCashForecastEnteredDirection,
  amount: zStoredItemAmount,
  firstDate: zLocalDate,
  recurrence: zCashForecastEnteredRecurrence,
  endDate: zLocalDate.nullable(),
  nextDate: zLocalDate.nullable(),
});
export type CashForecastItemView = z.infer<typeof zCashForecastItemView>;

export const zCashForecastItems = z.object({
  legalEntityId: zId,
  // Day 0 the next dates are counted from.
  asOf: zLocalDate,
  // The items of the entity, the next occurrence first (those with none last), at most CASH_FORECAST_ITEMS_MAX.
  items: z.array(zCashForecastItemView).max(CASH_FORECAST_ITEMS_MAX),
  limit: z.literal(CASH_FORECAST_ITEMS_MAX),
});
export type CashForecastItems = z.infer<typeof zCashForecastItems>;

// Preview-first CSV/XLSX manual cash-schedule import column-mapping suggestion (#13683).
// Only column headers and masked sample shapes (digits as '9', letters as 'a', max 12 chars) leave the browser; raw rows and labels never reach the AI model.
export const CASH_FORECAST_IMPORT_FIELDS = ['label', 'category', 'direction', 'amount', 'firstDate', 'recurrence', 'endDate'] as const;
export const zCashForecastImportField = z.enum(CASH_FORECAST_IMPORT_FIELDS);
export type CashForecastImportField = z.infer<typeof zCashForecastImportField>;

export const CASH_FORECAST_IMPORT_COLUMNS_MAX = 32;
export const CASH_FORECAST_IMPORT_HEADER_MAX = 80;
export const CASH_FORECAST_IMPORT_SAMPLES_MAX = 3;
export const CASH_FORECAST_IMPORT_SAMPLE_MAX = 16;

export const zCashForecastImportColumn = z.object({
  index: z.number().int().min(0).max(CASH_FORECAST_IMPORT_COLUMNS_MAX - 1),
  header: z.string().max(CASH_FORECAST_IMPORT_HEADER_MAX),
  samples: z.array(z.string().max(CASH_FORECAST_IMPORT_SAMPLE_MAX)).max(CASH_FORECAST_IMPORT_SAMPLES_MAX),
});
export type CashForecastImportColumn = z.infer<typeof zCashForecastImportColumn>;

export const zCashForecastImportColumnsAsk = z.object({
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).optional(),
  columns: z.array(zCashForecastImportColumn).min(1).max(CASH_FORECAST_IMPORT_COLUMNS_MAX),
});
export type CashForecastImportColumnsAsk = z.infer<typeof zCashForecastImportColumnsAsk>;

export const zCashForecastImportColumnAssignment = z.object({
  index: z.number().int().min(0).max(CASH_FORECAST_IMPORT_COLUMNS_MAX - 1),
  field: zCashForecastImportField,
});
export type CashForecastImportColumnAssignment = z.infer<typeof zCashForecastImportColumnAssignment>;

export const zCashForecastImportColumnsProposal = z.object({
  ai: z.enum(['used', 'off', 'busy', 'budget', 'failed', 'none']),
  assignments: z.array(zCashForecastImportColumnAssignment).max(CASH_FORECAST_IMPORT_FIELDS.length),
});
export type CashForecastImportColumnsProposal = z.infer<typeof zCashForecastImportColumnsProposal>;
