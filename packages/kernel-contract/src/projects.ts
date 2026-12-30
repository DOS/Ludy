// SPDX-License-Identifier: AGPL-3.0-only
// Projects and a task board on kernel tasks (issue #2591, plan docs/plan/projects.md section 4, ADR-0048).
import { z } from 'zod';
import { DEFAULT_TIME_ZONE, zTimeZone } from './calendar.ts';
import { EMAIL_SUBSCRIPTION_STATUSES } from './email.ts';
import { NOTE_TITLE_MAX } from './notes.ts';
import { zFilterAstShape, zSavedViewSortShape } from './saved-view.ts';
import { zGitProvider, zGithubCiState, zGithubReviewState } from './projects-github.ts';
import {
  PROJECT_CUSTOM_FIELD_FILTER_MAX,
  PROJECT_CUSTOM_FIELDS_MAX,
  zProjectBulkCustomFieldUpdateItem,
  zProjectCustomField,
  zProjectCustomFieldFilter,
  zProjectCustomFieldRollup,
  zProjectCustomFieldSortDirection,
  zProjectTaskCustomFieldValue,
  type ProjectBulkCustomFieldUpdateItem,
} from './projects-custom-fields.ts';
import {
  zProjectMetaField,
  zProjectMetaFieldRollup,
  zProjectMetaFieldValue,
} from './projects-meta-fields.ts';
import { zHrWorkloadHoliday } from './hr.ts';
import { zHrOkrQuarter } from './hr-okr.ts';
import { zProjectGoalAlignmentBadge, zProjectGoalHrAlignment, zProjectGoalStatus } from './projects-goals.ts';
import { zProjectHandoverSnapshotSnags } from './projects-snags-warranty.ts';
import { zAccountCode, zExchangeRate, zId, zLocalDate, zMoney, zPositionStatus, zRole, zTaskChecklist, zTaskChecklistStepView, zTaskStatus } from './schemas.ts';

export const PROJECT_NAME_MAX = 200;
export const PROJECT_DESCRIPTION_MAX = 2000;
export const PROJECT_BOARD_LIMIT = 300;
export const PROJECT_LIST_LIMIT = 200;
export const PROJECT_BOARD_SNAPSHOTS_MAX = 200;
export const PROJECT_UNASSIGNED_LIMIT = 100;
export const PROJECT_TASK_MAP_LIMIT = 500;
export const PROJECT_NOTE_PROPOSAL_MAX = 20;
export const PROJECT_TASK_TITLE_MAX = 300;
export const PROJECT_TEMPLATE_TASKS_MAX = 50;
export const PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX = 2000;
export const PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX = 365;
export const PROJECT_TASK_RECURRENCE_INTERVAL_MAX = 12;
export const PROJECT_TASK_RECURRENCE_TIMES_MAX = 500;
export const PROJECT_COLUMNS_MAX = 12;
export const PROJECT_COLUMN_NAME_MAX = 80;
export const PROJECT_COLUMN_WIP_MAX = 200;
export const PROJECT_CYCLE_NAME_MAX = 120;
export const PROJECT_CYCLE_GOAL_MAX = 1000;
export const PROJECT_CYCLE_DURATION_WEEKS_MIN = 1;
export const PROJECT_CYCLE_DURATION_WEEKS_MAX = 4;
export const PROJECT_CYCLE_MAX_DAYS = 90;
export const PROJECT_CYCLE_LIST_LIMIT = 100;
export const PROJECT_CYCLE_VELOCITY_LIMIT = 12;
export const PROJECT_TASK_STORY_POINTS_MIN = 0;
export const PROJECT_TASK_STORY_POINTS_MAX = 100;
export const PROJECT_WORKLOAD_DEFAULT_WEEKLY_MINUTES = 2400;
export const PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES = 60;
export const PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES = 5040;
export const PROJECT_WORKLOAD_DEFAULT_MAX_ACTIVE_TASKS = 8;
export const PROJECT_WORKLOAD_MIN_ACTIVE_TASKS = 1;
export const PROJECT_WORKLOAD_MAX_ACTIVE_TASKS = 50;
export const PROJECT_TASK_ESTIMATE_MIN_MINUTES = 15;
export const PROJECT_TASK_ESTIMATE_MAX_MINUTES = 60000;
export const PROJECT_WORKLOAD_TASKS_LIMIT = 2000;
export const PROJECT_LABEL_NAME_MAX = 50;
export const PROJECT_LABEL_DESCRIPTION_MAX = 300;
export const PROJECT_LABELS_MAX = 50;
export const PROJECT_TASK_LABELS_MAX = 10;
export const PROJECT_MILESTONE_NAME_MAX = 120;
export const PROJECT_MILESTONE_DESCRIPTION_MAX = 2000;
export const PROJECT_MILESTONES_ACTIVE_MAX = 50;
export const PROJECT_ISSUE_TEMPLATE_NAME_MAX = 120;
export const PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX = 40;
export const PROJECT_ISSUE_TEMPLATE_BODY_MAX = 4000;
export const PROJECT_ISSUE_TEMPLATES_MAX = 20;
export const PROJECT_TASK_SUB_ISSUES_MAX = 100;
export const PROJECT_TASK_ATTACHMENTS_MAX = 20;
export const PROJECT_TASK_ATTACHMENT_MAX_BYTES = 26_214_400;
export const PROJECT_TASK_ATTACHMENT_FILENAME_MAX = 255;
export const PROJECT_SAVED_VIEWS_MAX = 30;
export const PROJECT_SAVED_VIEW_NAME_MAX = 60;
export const PROJECT_SAVED_VIEW_FILTERS_MAX_BYTES = 4096;
export const PROJECT_SAVED_VIEW_SORT_MAX_BYTES = 512;
export const PROJECT_SAVED_VIEW_MODES = ['board', 'list', 'table', 'calendar', 'timeline', 'analytics'] as const;
export const PROJECT_SORT_FIELDS = ['created', 'due', 'updated', 'title', 'priority', 'story_points'] as const;
export const PROJECT_BOARD_FILTER_LABELS_MAX = 20;
export const PROJECT_BULK_UPDATE_MAX_TASKS = 50;

export const PROJECT_TASK_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export type ProjectTaskPriority = (typeof PROJECT_TASK_PRIORITIES)[number];
export const zProjectTaskPriority = z.enum(PROJECT_TASK_PRIORITIES);

export const PROJECT_TASK_ISSUE_TYPES = ['task', 'bug', 'feature', 'improvement'] as const;
export type ProjectTaskIssueType = (typeof PROJECT_TASK_ISSUE_TYPES)[number];
export const zProjectTaskIssueType = z.enum(PROJECT_TASK_ISSUE_TYPES);

export const PROJECT_LABEL_COLOR_TOKENS = [
  'neutral',
  'primary',
  'warning',
  'proposal',
  'success',
  'destructive',
  'label-red',
  'label-orange',
  'label-yellow',
  'label-green',
  'label-teal',
  'label-blue',
  'label-purple',
  'label-pink',
] as const;
export type ProjectLabelColorToken = (typeof PROJECT_LABEL_COLOR_TOKENS)[number];
export const zProjectLabelColorToken = z.enum(PROJECT_LABEL_COLOR_TOKENS);

export const PROJECT_BUDGET_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectBudgetCurrency = (typeof PROJECT_BUDGET_CURRENCIES)[number];
export const zProjectBudgetCurrency = z.enum(PROJECT_BUDGET_CURRENCIES);

export const PROJECT_MILESTONE_STATUSES = ['open', 'completed', 'archived'] as const;
export type ProjectMilestoneStatus = (typeof PROJECT_MILESTONE_STATUSES)[number];
export const zProjectMilestoneStatus = z.enum(PROJECT_MILESTONE_STATUSES);

export const PROJECT_MILESTONE_BILLING_STATUSES = [
  'none',
  'ready_for_acceptance',
  'acceptance_sent',
  'accepted',
  'invoice_proposed',
  'invoiced',
  'partially_collected',
  'collected',
] as const;
export type ProjectMilestoneBillingStatus = (typeof PROJECT_MILESTONE_BILLING_STATUSES)[number];
export const zProjectMilestoneBillingStatus = z.enum(PROJECT_MILESTONE_BILLING_STATUSES);

export const PROJECT_MILESTONE_STANDALONE_BILLING_STATUSES = [
  'none',
  'ready_for_acceptance',
  'accepted',
  'invoiced',
  'partially_collected',
  'collected',
] as const;
export type ProjectMilestoneStandaloneBillingStatus =
  (typeof PROJECT_MILESTONE_STANDALONE_BILLING_STATUSES)[number];
export const zProjectMilestoneStandaloneBillingStatus = z.enum(PROJECT_MILESTONE_STANDALONE_BILLING_STATUSES);

export const PROJECT_MILESTONE_INVOICE_REF_MAX = 120;
export const PROJECT_MILESTONE_CERT_CODE_MAX = 64;

export const zProjectMilestoneBillableAmount = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'positive decimal billable amount up to 4 decimal places')
  .refine((v) => /[1-9]/.test(v), 'billable amount must be greater than zero');

export const zProjectMilestoneMoneyAmount = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'non-negative decimal amount up to 4 decimal places');

export const zProjectLabelSummary = z.object({
  id: zId,
  name: z.string(),
  colorToken: zProjectLabelColorToken,
});
export type ProjectLabelSummary = z.infer<typeof zProjectLabelSummary>;

export const zProjectLabel = z.object({
  id: zId,
  projectId: zId,
  name: z.string(),
  colorToken: zProjectLabelColorToken,
  description: z.string().nullable(),
  createdAt: z.string(),
  taskCount: z.number().int().nonnegative().optional(),
});
export type ProjectLabel = z.infer<typeof zProjectLabel>;

export const zProjectMilestone = z.object({
  id: zId,
  projectId: zId,
  name: z.string(),
  description: z.string().nullable(),
  targetOn: zLocalDate.nullable(),
  status: zProjectMilestoneStatus,
  sortKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  taskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  goals: z.array(zProjectGoalAlignmentBadge).optional(),
  billableAmount: z.string().nullable().optional(),
  billingCurrency: zProjectBudgetCurrency.nullable().optional(),
  billingStatus: zProjectMilestoneBillingStatus.nullable().optional(),
  billingDueOn: zLocalDate.nullable().optional(),
  acceptanceEnvelopeId: zId.nullable().optional(),
  acceptanceCertificateCode: z.string().nullable().optional(),
  acceptedAt: z.string().nullable().optional(),
  billingProposalId: zId.nullable().optional(),
  financeDraftId: zId.nullable().optional(),
  paymentIntentId: zId.nullable().optional(),
  invoiceRef: z.string().nullable().optional(),
  billedAmount: z.string().nullable().optional(),
  billedAt: z.string().nullable().optional(),
  collectedAmount: z.string().nullable().optional(),
  collectedAt: z.string().nullable().optional(),
  retainerPeriodKey: z.string().nullable().optional(),
  retainerPeriodStartOn: zLocalDate.nullable().optional(),
  retainerPeriodEndOn: zLocalDate.nullable().optional(),
  retainerHoursCapSnapshot: z.string().nullable().optional(),
  retainerCarryInHours: z.string().nullable().optional(),
});
export type ProjectMilestone = z.infer<typeof zProjectMilestone>;

export const zProjectMilestoneBillingCurrencyBucket = z.object({
  currency: zProjectBudgetCurrency,
  milestoneCount: z.number().int().nonnegative(),
  plannedBillableAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  pendingAcceptanceAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  acceptedUnbilledAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  billedAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  collectedAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  cashGapAmount: z.string().regex(/^\d{1,24}\.\d{4}$/),
  collectionPct: z.string().nullable(),
  overdueCount: z.number().int().nonnegative(),
  readyForAcceptanceCount: z.number().int().nonnegative(),
});
export type ProjectMilestoneBillingCurrencyBucket = z.infer<typeof zProjectMilestoneBillingCurrencyBucket>;

export const zProjectMilestoneBillingSummary = z.object({
  hasBillableMilestones: z.boolean(),
  totalBillableMilestones: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  readyForAcceptanceCount: z.number().int().nonnegative(),
  currencies: z.array(zProjectMilestoneBillingCurrencyBucket),
});
export type ProjectMilestoneBillingSummary = z.infer<typeof zProjectMilestoneBillingSummary>;

export const zProjectIssueTemplate = z.object({
  id: zId,
  projectId: zId,
  name: z.string(),
  issueType: zProjectTaskIssueType,
  defaultPriority: zProjectTaskPriority,
  defaultLabelIds: z.array(zId),
  titlePrefix: z.string().nullable(),
  bodyTemplate: z.string().nullable(),
  sortKey: z.string(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectIssueTemplate = z.infer<typeof zProjectIssueTemplate>;
export const PROJECT_WORKLOAD_HORIZONS = ['1w', '2w', '4w', '6w'] as const;
export type ProjectWorkloadHorizon = (typeof PROJECT_WORKLOAD_HORIZONS)[number];
export const zProjectWorkloadHorizon = z.enum(PROJECT_WORKLOAD_HORIZONS);
export const PROJECT_WORKLOAD_HEAT_BANDS = ['idle', 'healthy', 'near_limit', 'overloaded', 'unavailable'] as const;
export type ProjectWorkloadHeatBand = (typeof PROJECT_WORKLOAD_HEAT_BANDS)[number];
export const zProjectWorkloadHeatBand = z.enum(PROJECT_WORKLOAD_HEAT_BANDS);
export const PROJECT_WORKLOAD_REBALANCE_BATCH_MAX = 10;
export const zProjectTaskEstimatedMinutes = z
  .number()
  .int()
  .min(PROJECT_TASK_ESTIMATE_MIN_MINUTES)
  .max(PROJECT_TASK_ESTIMATE_MAX_MINUTES);

export const BUILTIN_PROJECT_TEMPLATE_KEYS = [
  'software-project',
  'marketing-project',
  'monthly-close',
  'client-onboarding',
  'campaign-launch',
  'employee-onboarding',
  'client-contract-delivery',
  'branch-opening',
] as const;
export type BuiltinProjectTemplateKey = (typeof BUILTIN_PROJECT_TEMPLATE_KEYS)[number];
export const zBuiltinProjectTemplateKey = z.enum(BUILTIN_PROJECT_TEMPLATE_KEYS);

export const PROJECT_TEMPLATE_CATEGORIES = [
  'operations_hr',
  'client_delivery',
  'marketing_growth',
  'finance_admin',
  'software',
] as const;
export type ProjectTemplateCategory = (typeof PROJECT_TEMPLATE_CATEGORIES)[number];
export const zProjectTemplateCategory = z.enum(PROJECT_TEMPLATE_CATEGORIES);

export const PROJECT_TASK_RECURRENCE_CADENCES = ['weekly', 'monthly'] as const;
export type ProjectTaskRecurrenceCadence = (typeof PROJECT_TASK_RECURRENCE_CADENCES)[number];

export const zProjectTaskRecurrence = z
  .strictObject({
    cadence: z.enum(PROJECT_TASK_RECURRENCE_CADENCES),
    interval: z.number().int().min(1).max(PROJECT_TASK_RECURRENCE_INTERVAL_MAX),
    weekday: z.number().int().min(0).max(6).nullable().optional(),
    monthDay: z
      .number()
      .int()
      .refine((v) => v === -1 || (v >= 1 && v <= 28), 'monthDay must be 1..28 or -1')
      .nullable()
      .optional(),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    until: zLocalDate.nullable().optional(),
    times: z.number().int().min(1).max(PROJECT_TASK_RECURRENCE_TIMES_MAX).nullable().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.cadence === 'weekly') {
      if (v.weekday === undefined || v.weekday === null) {
        ctx.addIssue({ code: 'custom', path: ['weekday'], message: 'weekday is required for weekly cadence' });
      }
      if (v.monthDay !== undefined && v.monthDay !== null) {
        ctx.addIssue({ code: 'custom', path: ['monthDay'], message: 'monthDay is only allowed for monthly cadence' });
      }
    } else {
      if (v.monthDay === undefined || v.monthDay === null) {
        ctx.addIssue({ code: 'custom', path: ['monthDay'], message: 'monthDay is required for monthly cadence' });
      }
      if (v.weekday !== undefined && v.weekday !== null) {
        ctx.addIssue({ code: 'custom', path: ['weekday'], message: 'weekday is only allowed for weekly cadence' });
      }
    }
  });
export type ProjectTaskRecurrence = z.infer<typeof zProjectTaskRecurrence>;
export type ProjectTaskRecurrenceInput = z.input<typeof zProjectTaskRecurrence>;

export const PROJECT_STATUSES = ['active', 'on_hold', 'done', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export const zProjectStatus = z.enum(PROJECT_STATUSES);

export const PROJECT_VISIBILITIES = ['org', 'private'] as const;
export type ProjectVisibility = (typeof PROJECT_VISIBILITIES)[number];
export const zProjectVisibility = z.enum(PROJECT_VISIBILITIES);

export const PROJECT_BILLING_MODES = ['fixed_fee', 'time_and_materials', 'retainer'] as const;
export type ProjectBillingMode = (typeof PROJECT_BILLING_MODES)[number];
export const zProjectBillingMode = z.enum(PROJECT_BILLING_MODES);

export const PROJECT_BUDGET_STATUSES = ['none', 'healthy', 'warning_80', 'over_100'] as const;
export type ProjectBudgetStatus = (typeof PROJECT_BUDGET_STATUSES)[number];
export const zProjectBudgetStatus = z.enum(PROJECT_BUDGET_STATUSES);

export const PROJECT_COST_ALERT_TIERS = ['none', 'warning_80', 'over_100'] as const;
export type ProjectCostAlertTier = (typeof PROJECT_COST_ALERT_TIERS)[number];
export const zProjectCostAlertTier = z.enum(PROJECT_COST_ALERT_TIERS);

export const PROJECT_MARGIN_STATUSES = ['none', 'healthy', 'thin', 'negative'] as const;
export type ProjectMarginStatus = (typeof PROJECT_MARGIN_STATUSES)[number];
export const zProjectMarginStatus = z.enum(PROJECT_MARGIN_STATUSES);

export const PROJECT_EXPENSE_CATEGORIES = ['contractor', 'software', 'travel', 'ads', 'equipment', 'other'] as const;
export type ProjectExpenseCategory = (typeof PROJECT_EXPENSE_CATEGORIES)[number];
export const zProjectExpenseCategory = z.enum(PROJECT_EXPENSE_CATEGORIES);

export const PROJECT_EXPENSE_TITLE_MAX = 200;
export const PROJECT_EXPENSE_VENDOR_MAX = 120;
export const PROJECT_EXPENSE_INVOICE_REF_MAX = 120;
export const PROJECT_EXPENSE_NOTE_MAX = 1000;
export const PROJECT_EXPENSE_LIST_LIMIT = 200;
export const PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX = 100;
export const PROJECT_EXPENSE_LIVE_STATUS_MAX = 50;

export const PROJECT_EXPENSE_VOUCHER_HANDOFF_STATUSES = ['none', 'proposed', 'posted'] as const;
export type ProjectExpenseVoucherHandoffStatus = (typeof PROJECT_EXPENSE_VOUCHER_HANDOFF_STATUSES)[number];
export const zProjectExpenseVoucherHandoffStatus = z.enum(PROJECT_EXPENSE_VOUCHER_HANDOFF_STATUSES);

export const PROJECT_EXPENSE_VOUCHER_MODES = ['cash_voucher', 'journal_voucher'] as const;
export type ProjectExpenseVoucherMode = (typeof PROJECT_EXPENSE_VOUCHER_MODES)[number];
export const zProjectExpenseVoucherMode = z.enum(PROJECT_EXPENSE_VOUCHER_MODES);

export const PROJECT_EXPENSE_CASH_VOUCHER_TYPES = ['cash_payment', 'bank_debit'] as const;
export type ProjectExpenseCashVoucherType = (typeof PROJECT_EXPENSE_CASH_VOUCHER_TYPES)[number];
export const zProjectExpenseCashVoucherType = z.enum(PROJECT_EXPENSE_CASH_VOUCHER_TYPES);

export const PROJECT_HEALTH_STATUSES = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectHealthStatus = (typeof PROJECT_HEALTH_STATUSES)[number];
export const zProjectHealthStatus = z.enum(PROJECT_HEALTH_STATUSES);

export const zProjectBudgetAmount = z
  .string()
  .trim()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'non-negative decimal amount up to 2 decimal places');

export const zProjectBudgetHours = z
  .string()
  .trim()
  .regex(/^\d{1,8}(\.\d{1,2})?$/, 'non-negative decimal hours up to 2 decimal places');

export const zProjectCostRate = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'non-negative decimal cost rate up to 4 decimal places');

export const zProjectExpenseAmount = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'positive decimal expense amount up to 4 decimal places')
  .refine((v) => /[1-9]/.test(v), 'amount must be greater than zero');

export const zProjectExpenseNonNegMoney = z
  .string()
  .regex(/^\d{1,24}\.\d{4}$/, 'non-negative decimal string formatted to 4 decimals');

export const zProjectExpenseSignedMoney = z
  .string()
  .regex(/^-?\d{1,24}\.\d{4}$/, 'decimal string formatted to 4 decimals');

export const zProjectMarginSummary = z.object({
  currency: zProjectBudgetCurrency,
  defaultHourlyCostRate: z.string().nullable(),
  budgetAmount: z.string().nullable(),
  laborMinutesTotal: z.number().int().nonnegative(),
  laborHoursTotal: z.string(),
  laborCostAmount: zProjectExpenseNonNegMoney,
  expenseTotalAmount: zProjectExpenseNonNegMoney,
  billableExpenseAmount: zProjectExpenseNonNegMoney,
  unbilledExpenseAmount: zProjectExpenseNonNegMoney,
  expenseCount: z.number().int().nonnegative(),
  materialCostAmount: zProjectExpenseNonNegMoney.optional(),
  materialIssueCount: z.number().int().nonnegative().optional(),
  hasProvisionalMaterialCost: z.boolean().optional(),
  totalActualCostAmount: zProjectExpenseNonNegMoney,
  openAdvanceAmount: zProjectExpenseNonNegMoney.optional(),
  openAdvanceCount: z.number().int().nonnegative().optional(),
  committedExposureAmount: zProjectExpenseNonNegMoney.optional(),
  grossMarginAmount: zProjectExpenseSignedMoney.nullable(),
  grossMarginPct: z.string().nullable(),
  costBurnPct: z.string().nullable(),
  costAlertTier: zProjectCostAlertTier,
  marginStatus: zProjectMarginStatus,
  weeklyBurnRateAmount: zProjectExpenseNonNegMoney,
  estimatedRunwayWeeks: z.string().nullable(),
  hasCostData: z.boolean(),
});
export type ProjectMarginSummary = z.infer<typeof zProjectMarginSummary>;

export const zProjectBudgetSummary = z.object({
  billingMode: zProjectBillingMode.nullable(),
  currency: zProjectBudgetCurrency,
  budgetAmount: z.string().nullable(),
  spentAmount: z.string(),
  unbilledAmount: z.string(),
  remainingAmount: z.string().nullable(),
  burnPct: z.string().nullable(),
  budgetHours: z.string().nullable(),
  hoursUsed: z.string(),
  remainingHours: z.string().nullable(),
  hoursBurnPct: z.string().nullable(),
  status: zProjectBudgetStatus,
  hasBudget: z.boolean(),
});
export type ProjectBudgetSummary = z.infer<typeof zProjectBudgetSummary>;

// Board columns are the five open/done statuses; cancelled sits behind a filter (ADR-0048 point 2).
export const BOARD_TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review', 'done'] as const;
export type BoardTaskStatus = (typeof BOARD_TASK_STATUSES)[number];
export const zProjectColumnStatus = z.enum(BOARD_TASK_STATUSES);

// Custom project board column semantic colors mapped to @ludy/ui tokens (#2605, ADR-0056).
export const PROJECT_COLUMN_COLORS = ['neutral', 'primary', 'warning', 'proposal', 'success', 'destructive'] as const;
export type ProjectColumnColor = (typeof PROJECT_COLUMN_COLORS)[number];
export const zProjectColumnColor = z.enum(PROJECT_COLUMN_COLORS);

export const zProjectColumnName = z.string().trim().min(1).max(PROJECT_COLUMN_NAME_MAX);
export const zProjectColumnWipLimit = z.number().int().min(1).max(PROJECT_COLUMN_WIP_MAX).nullable();

export const zProjectColumn = z.object({
  id: zId,
  projectId: zId,
  name: z.string(),
  taskStatus: zProjectColumnStatus,
  color: zProjectColumnColor,
  wipLimit: zProjectColumnWipLimit,
  sortKey: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectColumn = z.infer<typeof zProjectColumn>;

export const zProjectColumnInitDefaultsInput = z.strictObject({
  projectId: zId,
  language: z.enum(['vi', 'en']).default('vi'),
});
export type ProjectColumnInitDefaultsInput = z.input<typeof zProjectColumnInitDefaultsInput>;

export const zProjectColumnInitDefaultsResult = z.object({
  projectId: zId,
  columns: z.array(zProjectColumn),
  initialized: z.boolean(),
});
export type ProjectColumnInitDefaultsResult = z.infer<typeof zProjectColumnInitDefaultsResult>;

export const zProjectColumnCreateFields = z.strictObject({
  projectId: zId,
  name: zProjectColumnName,
  taskStatus: zProjectColumnStatus,
  color: zProjectColumnColor.optional(),
  wipLimit: zProjectColumnWipLimit.optional(),
  place: z.enum(['before', 'after']).optional(),
  anchorId: zId.optional(),
});
export const validColumnCreatePlacement = (v: {
  place?: 'before' | 'after' | undefined;
  anchorId?: string | undefined;
}): boolean => (v.place === undefined) === (v.anchorId === undefined);
export const COLUMN_CREATE_PLACEMENT_ISSUE = {
  message: 'Both place and anchorId are required when placing relative to another column',
  path: ['anchorId'],
};
export const zProjectColumnCreateInput = zProjectColumnCreateFields.refine(
  validColumnCreatePlacement,
  COLUMN_CREATE_PLACEMENT_ISSUE,
);
export type ProjectColumnCreateInput = z.infer<typeof zProjectColumnCreateInput>;

export const zProjectColumnUpdateInput = z.strictObject({
  projectId: zId,
  columnId: zId,
  name: zProjectColumnName.optional(),
  taskStatus: zProjectColumnStatus.optional(),
  color: zProjectColumnColor.optional(),
  wipLimit: zProjectColumnWipLimit.optional(),
});
export type ProjectColumnUpdateInput = z.infer<typeof zProjectColumnUpdateInput>;

export const zProjectColumnMutateResult = z.object({
  projectId: zId,
  column: zProjectColumn,
});
export type ProjectColumnMutateResult = z.infer<typeof zProjectColumnMutateResult>;

export const zProjectColumnReorderFields = z.strictObject({
  projectId: zId,
  columnId: zId,
  place: z.enum(['before', 'after']),
  anchorId: zId,
});
export const distinctColumnReorderTargets = (v: { columnId: string; anchorId: string }): boolean => v.columnId !== v.anchorId;
export const REORDER_SAME_COLUMN_ISSUE = { message: 'A column is not moved next to itself', path: ['anchorId'] };
export const zProjectColumnReorderInput = zProjectColumnReorderFields.refine(
  distinctColumnReorderTargets,
  REORDER_SAME_COLUMN_ISSUE,
);
export type ProjectColumnReorderInput = z.infer<typeof zProjectColumnReorderInput>;

export const zProjectColumnReorderResult = z.object({
  projectId: zId,
  columns: z.array(zProjectColumn),
});
export type ProjectColumnReorderResult = z.infer<typeof zProjectColumnReorderResult>;

export const zProjectColumnDeleteFields = z.strictObject({
  projectId: zId,
  columnId: zId,
  fallbackColumnId: zId,
});
export const distinctDeleteFallbackColumn = (v: { columnId: string; fallbackColumnId: string }): boolean =>
  v.columnId !== v.fallbackColumnId;
export const DELETE_SAME_FALLBACK_COLUMN_ISSUE = {
  message: 'Fallback column must be different from the deleted column',
  path: ['fallbackColumnId'],
};
export const zProjectColumnDeleteInput = zProjectColumnDeleteFields.refine(
  distinctDeleteFallbackColumn,
  DELETE_SAME_FALLBACK_COLUMN_ISSUE,
);
export type ProjectColumnDeleteInput = z.infer<typeof zProjectColumnDeleteInput>;

export const zProjectColumnDeleteResult = z.object({
  projectId: zId,
  deletedColumnId: zId,
  fallbackColumnId: zId,
  columns: z.array(zProjectColumn),
});
export type ProjectColumnDeleteResult = z.infer<typeof zProjectColumnDeleteResult>;

export const zProjectTaskMoveColumnFields = z.strictObject({
  projectId: zId,
  taskId: zId,
  columnId: zId,
  place: z.enum(['before', 'after']).optional(),
  anchorId: zId.optional(),
});
export const validTaskMoveColumnPlacement = (v: {
  taskId: string;
  place?: 'before' | 'after' | undefined;
  anchorId?: string | undefined;
}): boolean => {
  if ((v.place === undefined) !== (v.anchorId === undefined)) return false;
  if (v.anchorId !== undefined && v.anchorId === v.taskId) return false;
  return true;
};
export const TASK_MOVE_COLUMN_PLACEMENT_ISSUE = {
  message: 'Both place and anchorId are required when placing relative to another task, and anchorId must differ from taskId',
  path: ['anchorId'],
};
export const zProjectTaskMoveColumnInput = zProjectTaskMoveColumnFields.refine(
  validTaskMoveColumnPlacement,
  TASK_MOVE_COLUMN_PLACEMENT_ISSUE,
);
export type ProjectTaskMoveColumnInput = z.infer<typeof zProjectTaskMoveColumnInput>;

export const zProjectTaskMoveColumnResult = z.object({
  projectId: zId,
  taskId: zId,
  columnId: zId,
  status: zProjectColumnStatus,
});
export type ProjectTaskMoveColumnResult = z.infer<typeof zProjectTaskMoveColumnResult>;

export const zProjectName = z.string().trim().min(1).max(PROJECT_NAME_MAX);
export const zProjectDescription = z.string().trim().max(PROJECT_DESCRIPTION_MAX);

export const zProjectCreate = z.strictObject({
  name: zProjectName,
  description: zProjectDescription.nullable().optional(),
  ownerUserId: zId.optional(),
  memberUserIds: z.array(zId).max(200).optional(),
  visibility: zProjectVisibility.optional(),
  billingMode: zProjectBillingMode.nullable().optional(),
  budgetAmount: zProjectBudgetAmount.nullable().optional(),
  budgetCurrency: zProjectBudgetCurrency.optional(),
  budgetHours: zProjectBudgetHours.nullable().optional(),
  defaultHourlyCostRate: zProjectCostRate.nullable().optional(),
  clientPartyId: zId.nullable().optional(),
  startOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  healthStatus: zProjectHealthStatus.nullable().optional(),
  // Wave 27 Slice 1 (#9636): direct Company OKR (HR OKR) link, validated through hr.okr.alignment_options.
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});
export type ProjectCreateInput = z.infer<typeof zProjectCreate>;

export const zProjectCycleDurationWeeks = z.number().int().min(PROJECT_CYCLE_DURATION_WEEKS_MIN).max(PROJECT_CYCLE_DURATION_WEEKS_MAX);
export const zProjectStoryPoints = z.number().int().min(PROJECT_TASK_STORY_POINTS_MIN).max(PROJECT_TASK_STORY_POINTS_MAX);

export const zProjectUpdate = z.strictObject({
  projectId: zId,
  name: zProjectName.optional(),
  description: zProjectDescription.nullable().optional(),
  visibility: zProjectVisibility.optional(),
  cyclesEnabled: z.boolean().optional(),
  cycleDurationWeeks: zProjectCycleDurationWeeks.optional(),
  pointsEnabled: z.boolean().optional(),
  billingMode: zProjectBillingMode.nullable().optional(),
  budgetAmount: zProjectBudgetAmount.nullable().optional(),
  budgetCurrency: zProjectBudgetCurrency.optional(),
  budgetHours: zProjectBudgetHours.nullable().optional(),
  defaultHourlyCostRate: zProjectCostRate.nullable().optional(),
  clientPartyId: zId.nullable().optional(),
  startOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  healthStatus: zProjectHealthStatus.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
});
export type ProjectUpdateInput = z.infer<typeof zProjectUpdate>;

export const zProjectSetStatus = z.strictObject({
  projectId: zId,
  status: zProjectStatus,
});
export type ProjectSetStatusInput = z.infer<typeof zProjectSetStatus>;

export const zProjectArchive = z.strictObject({
  projectId: zId,
});

export const zProjectSetOwner = z.strictObject({
  projectId: zId,
  ownerUserId: zId,
});

export const zProjectMemberMutate = z.strictObject({
  projectId: zId,
  userId: zId,
});

export const zProjectTaskMutate = z.strictObject({
  projectId: zId,
  taskId: zId,
});

export const zProjectTaskReorderFields = z.strictObject({
  projectId: zId,
  taskId: zId,
  place: z.enum(['before', 'after']),
  anchorId: zId,
});
export const distinctReorderTargets = (v: { taskId: string; anchorId: string }): boolean => v.taskId !== v.anchorId;
export const REORDER_SAME_TASK_ISSUE = { message: 'A task is not moved next to itself', path: ['anchorId'] };

export const zProjectTaskReorder = zProjectTaskReorderFields.refine(distinctReorderTargets, REORDER_SAME_TASK_ISSUE);
export type ProjectTaskReorderInput = z.infer<typeof zProjectTaskReorder>;

export const zProjectTaskReorderResult = z.object({
  projectId: zId,
  taskId: zId,
});
export type ProjectTaskReorderResult = z.infer<typeof zProjectTaskReorderResult>;

export const zProjectTaskCreate = z.strictObject({
  projectId: zId,
  title: z.string().trim().min(1).max(300),
  description: z.string().max(10000).optional(),
  assigneePositionId: zId.nullable(),
  startOn: zLocalDate.nullable().optional(),
  due: z.iso.datetime().optional(),
  status: z.enum(BOARD_TASK_STATUSES).optional(),
  columnId: zId.optional(),
  checklist: zTaskChecklist.optional(),
  cycleId: zId.nullable().optional(),
  storyPoints: zProjectStoryPoints.nullable().optional(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable().optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: zId.nullable().optional(),
  labelIds: z.array(zId).max(PROJECT_TASK_LABELS_MAX).optional(),
  templateId: zId.optional(),
  customFields: z
    .array(zProjectBulkCustomFieldUpdateItem)
    .max(PROJECT_CUSTOM_FIELDS_MAX)
    .refine(
      (items) => new Set(items.map((item) => item.fieldId)).size === items.length,
      'Custom field IDs must be unique',
    )
    .optional(),
});
export type ProjectTaskCreateInput = z.infer<typeof zProjectTaskCreate>;

export const zProjectSummary = z.object({
  id: zId,
  name: z.string(),
  description: z.string().nullable(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  cyclesEnabled: z.boolean().optional(),
  cycleDurationWeeks: zProjectCycleDurationWeeks.optional(),
  pointsEnabled: z.boolean().optional(),
  billingMode: zProjectBillingMode.nullable().optional(),
  budgetAmount: z.string().nullable().optional(),
  budgetCurrency: zProjectBudgetCurrency.optional(),
  budgetHours: z.string().nullable().optional(),
  defaultHourlyCostRate: z.string().nullable().optional(),
  costAlertTier: zProjectCostAlertTier.optional(),
  clientPartyId: zId.nullable().optional(),
  crmQuoteId: zId.nullable().optional(),
  crmDealId: zId.nullable().optional(),
  crmSalesOrderId: zId.nullable().optional(),
  startOn: zLocalDate.nullable().optional(),
  targetOn: zLocalDate.nullable().optional(),
  healthStatus: zProjectHealthStatus.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
  hrAlignment: zProjectGoalHrAlignment.nullable().optional(),
  memberCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  canManage: z.boolean(),
  goals: z.array(zProjectGoalAlignmentBadge).optional(),
  metaFieldValues: z.array(zProjectMetaFieldValue).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectSummary = z.infer<typeof zProjectSummary>;

export const zProjectDetail = z.object({
  id: zId,
  name: z.string(),
  description: z.string().nullable(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  cyclesEnabled: z.boolean().optional(),
  cycleDurationWeeks: zProjectCycleDurationWeeks.optional(),
  pointsEnabled: z.boolean().optional(),
  githubEnabled: z.boolean().optional(),
  taskKeyPrefix: z.string().nullable().optional(),
  billingMode: zProjectBillingMode.nullable().optional(),
  budgetAmount: z.string().nullable().optional(),
  budgetCurrency: zProjectBudgetCurrency.optional(),
  budgetHours: z.string().nullable().optional(),
  defaultHourlyCostRate: z.string().nullable().optional(),
  costAlertTier: zProjectCostAlertTier.optional(),
  marginNegativeAlerted: z.boolean().optional(),
  clientPartyId: zId.nullable().optional(),
  crmQuoteId: zId.nullable().optional(),
  crmDealId: zId.nullable().optional(),
  crmSalesOrderId: zId.nullable().optional(),
  startOn: zLocalDate.nullable().optional(),
  targetOn: zLocalDate.nullable().optional(),
  healthStatus: zProjectHealthStatus.nullable().optional(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
  hrAlignment: zProjectGoalHrAlignment.nullable().optional(),
  budgetSummary: zProjectBudgetSummary.optional(),
  marginSummary: zProjectMarginSummary.optional(),
  milestoneBillingSummary: zProjectMilestoneBillingSummary.optional(),
  canManage: z.boolean(),
  canWrite: z.boolean(),
  goals: z.array(zProjectGoalAlignmentBadge).optional(),
  metaFields: z.array(zProjectMetaField).optional(),
  metaFieldValues: z.array(zProjectMetaFieldValue).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectDetail = z.infer<typeof zProjectDetail>;

export const zProjectMemberView = z.object({
  userId: zId,
  role: zRole,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  onProject: z.boolean(),
});
export type ProjectMemberView = z.infer<typeof zProjectMemberView>;

export const zProjectSeatHolder = z.union([
  z.object({ type: z.literal('user'), userId: zId, displayName: z.string().nullable(), email: z.string().nullable() }),
  z.object({ type: z.literal('agent'), agentId: zId, name: z.string().nullable() }),
]);
export type ProjectSeatHolder = z.infer<typeof zProjectSeatHolder>;

export const zProjectSeat = z.object({
  id: zId,
  title: z.string(),
  status: zPositionStatus,
  onProject: z.boolean(),
  holder: zProjectSeatHolder.nullable(),
});
export type ProjectSeat = z.infer<typeof zProjectSeat>;

export const zProjectTaskCard = z.object({
  id: zId,
  title: z.string(),
  description: z.string().nullable(),
  status: zTaskStatus,
  columnId: zId.nullable().optional(),
  assigneePositionId: zId.nullable(),
  startOn: zLocalDate.nullable().optional(),
  due: z.string().nullable(),
  checklist: z.array(zTaskChecklistStepView),
  revision: z.number().int().positive().optional(),
  tainted: z.boolean(),
  checkedOut: z.boolean(),
  commentCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  addedAt: z.string(),
  cycleId: zId.nullable().optional(),
  storyPoints: zProjectStoryPoints.nullable().optional(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable().optional(),
  recurrence: zProjectTaskRecurrence.nullable().optional(),
  recurrenceCount: z.number().int().nonnegative().optional(),
  recurrenceLastDue: zLocalDate.nullable().optional(),
  recurrenceNextAt: z.string().nullable().optional(),
  recurrenceSourceTaskId: zId.nullable().optional(),
  openBlockerCount: z.number().int().nonnegative().optional(),
  blockingCount: z.number().int().nonnegative().optional(),
  taskNumber: z.number().int().positive().nullable().optional(),
  taskKey: z.string().nullable().optional(),
  githubLinkCount: z.number().int().nonnegative().optional(),
  githubProvider: zGitProvider.nullable().optional(),
  githubReviewState: zGithubReviewState.nullable().optional(),
  githubCiState: zGithubCiState.nullable().optional(),
  githubCiDetailsUrl: z.string().nullable().optional(),
  githubBranchName: z.string().nullable().optional(),
  githubLatestCommitSha: z.string().nullable().optional(),
  githubLatestCommitMessage: z.string().nullable().optional(),
  projectTaskId: zId.optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: zId.nullable().optional(),
  milestoneName: z.string().nullable().optional(),
  labels: z.array(zProjectLabelSummary).optional(),
  parentProjectTaskId: zId.nullable().optional(),
  parentTaskId: zId.nullable().optional(),
  subIssueCount: z.number().int().nonnegative().optional(),
  subIssueDoneCount: z.number().int().nonnegative().optional(),
  attachmentCount: z.number().int().nonnegative().optional(),
  customFields: z.array(zProjectTaskCustomFieldValue).optional(),
  goals: z.array(zProjectGoalAlignmentBadge).optional(),
});
export type ProjectTaskCard = z.infer<typeof zProjectTaskCard>;

export const PROJECT_CYCLE_STATUSES = ['upcoming', 'active', 'completed'] as const;
export type ProjectCycleStatus = (typeof PROJECT_CYCLE_STATUSES)[number];
export const zProjectCycleStatus = z.enum(PROJECT_CYCLE_STATUSES);

export const zProjectCycle = z.object({
  id: zId,
  projectId: zId,
  number: z.number().int().positive(),
  name: z.string(),
  goal: z.string().nullable(),
  status: zProjectCycleStatus,
  startsOn: zLocalDate,
  endsOn: zLocalDate,
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  totalTasks: z.number().int().nonnegative(),
  openTasks: z.number().int().nonnegative(),
  doneTasks: z.number().int().nonnegative(),
  cancelledTasks: z.number().int().nonnegative(),
  totalPoints: z.number().int().nonnegative(),
  donePoints: z.number().int().nonnegative(),
});
export type ProjectCycle = z.infer<typeof zProjectCycle>;

export const zProjectCycleFilter = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('all') }),
  z.strictObject({ mode: z.literal('active') }),
  z.strictObject({ mode: z.literal('backlog') }),
  z.strictObject({ mode: z.literal('upcoming') }),
  z.strictObject({ mode: z.literal('cycle'), cycleId: zId }),
]);
export type ProjectCycleFilter = z.infer<typeof zProjectCycleFilter>;

export const zProjectListInput = z.strictObject({
  status: z.array(zProjectStatus).max(4).optional(),
  search: z.string().trim().min(1).max(120).optional(),
  goalId: zId.optional(),
  // Wave 27 Slice 1 (#9636): only projects directly linked to this Company OKR objective.
  hrOkrObjectiveId: zId.optional(),
  cursor: zId.optional(),
  limit: z.number().int().min(1).max(PROJECT_LIST_LIMIT).optional(),
});

export const zProjectListResult = z.object({
  projects: z.array(zProjectSummary),
  canWrite: z.boolean(),
  goalsEnabled: z.boolean().optional(),
  metaFields: z.array(zProjectMetaField).optional(),
  // Aggregated strictly over the returned caller-visible projects page (`limit <= 200`).
  metaFieldRollups: z.array(zProjectMetaFieldRollup).optional(),
  truncated: z.boolean(),
  nextCursor: zId.nullable().optional(),
});
export type ProjectListResult = z.infer<typeof zProjectListResult>;

export const zProjectBoardSnapshotsInput = z.strictObject({
  projectIds: z.array(zId).max(PROJECT_BOARD_SNAPSHOTS_MAX),
});
export type ProjectBoardSnapshotsInput = z.infer<typeof zProjectBoardSnapshotsInput>;

export const zProjectBoardSnapshotColumn = z.object({
  id: zId,
  name: z.string(),
  taskStatus: zTaskStatus,
});
export type ProjectBoardSnapshotColumn = z.infer<typeof zProjectBoardSnapshotColumn>;

export const zProjectBoardSnapshotTask = z.object({
  id: zId,
  title: z.string(),
  status: zTaskStatus,
  columnId: zId.nullable(),
});
export type ProjectBoardSnapshotTask = z.infer<typeof zProjectBoardSnapshotTask>;

export const zProjectBoardSnapshot = z.object({
  projectId: zId,
  name: z.string(),
  columns: z.array(zProjectBoardSnapshotColumn),
  tasks: z.array(zProjectBoardSnapshotTask),
  truncated: z.boolean(),
});
export type ProjectBoardSnapshot = z.infer<typeof zProjectBoardSnapshot>;

export const zProjectBoardSnapshotsResult = z.object({
  projects: z.array(zProjectBoardSnapshot),
});
export type ProjectBoardSnapshotsResult = z.infer<typeof zProjectBoardSnapshotsResult>;

export const zProjectBoardInput = z.strictObject({
  projectId: zId,
  positionId: z.union([zId, z.literal('root')]).optional(),
  status: z.array(zTaskStatus).max(6).optional(),
  includeCancelled: z.boolean().optional(),
  cycleFilter: zProjectCycleFilter.optional(),
  priority: z.array(zProjectTaskPriority).max(5).optional(),
  issueType: z.array(zProjectTaskIssueType).max(4).optional(),
  labelId: zId.optional(),
  labelIds: z.array(zId).max(PROJECT_BOARD_FILTER_LABELS_MAX).optional(),
  milestoneId: zId.optional(),
  goalId: zId.optional(),
  customFields: z.array(zProjectCustomFieldFilter).max(PROJECT_CUSTOM_FIELD_FILTER_MAX).optional(),
  filters: zFilterAstShape.optional(),
  sort: zSavedViewSortShape.nullable().optional(),
  sortByCustomFieldId: zId.optional(),
  sortDirection: zProjectCustomFieldSortDirection.optional(),
});
export type ProjectBoardInput = z.infer<typeof zProjectBoardInput>;

export const zProjectBoard = z.object({
  project: zProjectDetail,
  members: z.array(zProjectMemberView),
  seats: z.array(zProjectSeat),
  isTeamOrg: z.boolean(),
  viewerHasSeat: z.boolean(),
  goalsEnabled: z.boolean().optional(),
  columns: z.array(zProjectColumn).optional(),
  labels: z.array(zProjectLabel).optional(),
  milestones: z.array(zProjectMilestone).optional(),
  issueTemplates: z.array(zProjectIssueTemplate).optional(),
  customFields: z.array(zProjectCustomField).optional(),
  customFieldRollups: z.array(zProjectCustomFieldRollup).optional(),
  tasks: z.array(zProjectTaskCard),
  activeCycle: zProjectCycle.nullable().optional(),
  totalVisible: z.number().int().nonnegative(),
  hiddenByEntityCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ProjectBoard = z.infer<typeof zProjectBoard>;

export const zProjectCandidateTask = z.object({
  id: zId,
  title: z.string(),
  // The title is an AI coworker's text (a task made from an approved ask): the picker marks the invisible characters (#4421).
  tainted: z.boolean(),
  status: zTaskStatus,
  assigneePositionId: zId.nullable(),
  due: z.string().nullable(),
  createdAt: z.string(),
});
export type ProjectCandidateTask = z.infer<typeof zProjectCandidateTask>;

export const zProjectTaskRef = z.object({
  id: zId,
  name: z.string(),
});
export type ProjectTaskRef = z.infer<typeof zProjectTaskRef>;

export const zProjectTaskProjectsInput = z.strictObject({
  taskIds: z.array(zId).max(PROJECT_TASK_MAP_LIMIT),
});
export type ProjectTaskProjectsInput = z.infer<typeof zProjectTaskProjectsInput>;

export const zProjectTaskProjectEntry = z.object({
  taskId: zId,
  project: zProjectTaskRef,
});
export type ProjectTaskProjectEntry = z.infer<typeof zProjectTaskProjectEntry>;

// Vy's weekly status of one project (projects P6, #2597): deterministic counts and task lists read from
// ludy_kernel.task and ludy_kernel.task_comment only (never ludy_notes), plus 3 to 5 plain sentences from Vy when
// the model is on and passes every safety check. Ephemeral to the caller: nothing is stored or sent.
export const PROJECT_WEEKLY_STATUS_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
  'empty',
  'forbidden',
] as const;
export type ProjectWeeklyStatusState = (typeof PROJECT_WEEKLY_STATUS_STATES)[number];

export const PROJECT_WEEKLY_STATUS_BUCKET_LIMIT = 20;

export const PROJECT_WEEKLY_STATUS_AUDIENCES = ['executive', 'client'] as const;
export type ProjectWeeklyStatusAudience = (typeof PROJECT_WEEKLY_STATUS_AUDIENCES)[number];
export const zProjectWeeklyStatusAudience = z.enum(PROJECT_WEEKLY_STATUS_AUDIENCES);

export const zProjectWeeklyStatusInput = z.strictObject({
  projectId: zId,
  language: z.enum(['vi', 'en']).optional(),
  audience: zProjectWeeklyStatusAudience.optional(),
});
export type ProjectWeeklyStatusInput = z.infer<typeof zProjectWeeklyStatusInput>;

export const zProjectWeeklyStatusTask = z.strictObject({
  id: zId,
  title: z.string(),
  // The title is an AI coworker's text (a task made from an approved ask): the screen marks the invisible characters (#4421).
  tainted: z.boolean(),
  status: zTaskStatus,
  due: z.string().nullable(),
  commentCount: z.number().int().nonnegative(),
  latestComment: z.string().nullable(),
});
export type ProjectWeeklyStatusTask = z.infer<typeof zProjectWeeklyStatusTask>;

export const zProjectWeeklyStatusCounts = z.strictObject({
  totalVisible: z.number().int().nonnegative(),
  doneThisWeek: z.number().int().nonnegative(),
  overdue: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
  dueNextWeek: z.number().int().nonnegative(),
});
export type ProjectWeeklyStatusCounts = z.infer<typeof zProjectWeeklyStatusCounts>;

export const zProjectWeeklyStatusTasks = z.strictObject({
  doneThisWeek: z.array(zProjectWeeklyStatusTask),
  overdue: z.array(zProjectWeeklyStatusTask),
  waiting: z.array(zProjectWeeklyStatusTask),
  dueNextWeek: z.array(zProjectWeeklyStatusTask),
});
export type ProjectWeeklyStatusTasks = z.infer<typeof zProjectWeeklyStatusTasks>;

export const zProjectWeeklyStatusBottleneck = z.strictObject({
  id: zId,
  title: z.string(),
  // The title is an AI coworker's text (a task made from an approved ask): the screen marks the invisible characters (#4421, #4424).
  tainted: z.boolean(),
  status: zTaskStatus,
  due: z.string().nullable(),
  blockedCount: z.number().int().positive(),
});
export type ProjectWeeklyStatusBottleneck = z.infer<typeof zProjectWeeklyStatusBottleneck>;

export const zProjectWeeklyStatusColumn = z.strictObject({
  id: zId,
  name: z.string(),
  taskStatus: zProjectColumnStatus,
  color: zProjectColumnColor,
  wipLimit: zProjectColumnWipLimit,
  taskCount: z.number().int().nonnegative(),
});
export type ProjectWeeklyStatusColumn = z.infer<typeof zProjectWeeklyStatusColumn>;

export const zProjectWeeklyStatusTimeSummary = z.strictObject({
  entryCount: z.number().int().nonnegative(),
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
  billableAmount: z.string().regex(/^\d{1,24}\.\d{2}$/, 'non-negative decimal string formatted to 2 decimals'),
});
export type ProjectWeeklyStatusTimeSummary = z.infer<typeof zProjectWeeklyStatusTimeSummary>;

export const zProjectWeeklyStatusGoal = z.strictObject({
  id: zId,
  title: z.string(),
  quarter: zHrOkrQuarter.nullable(),
  status: zProjectGoalStatus,
  computedProgressPct: z.string(),
});
export type ProjectWeeklyStatusGoal = z.infer<typeof zProjectWeeklyStatusGoal>;

// Cumulative budget and optional executive-only cost/margin telemetry attached to weekly status (#9542).
// Internal cost/margin/expense/runway fields MUST be omitted server-side when audience === 'client' or !canManageProject.
export const zProjectWeeklyStatusBudgetHealth = z.strictObject({
  hasBudget: z.boolean(),
  billingMode: zProjectBillingMode.nullable(),
  currency: zProjectBudgetCurrency,
  budgetAmount: z.string().nullable(),
  spentAmount: z.string(),
  remainingAmount: z.string().nullable(),
  burnPct: z.string().nullable(),
  budgetHours: z.string().nullable(),
  hoursUsed: z.string(),
  remainingHours: z.string().nullable(),
  hoursBurnPct: z.string().nullable(),
  status: zProjectBudgetStatus,
  // Executive-only internal cost & margin telemetry (omitted for client audience and non-managers).
  laborCostAmount: zProjectExpenseNonNegMoney.optional(),
  expenseTotalAmount: zProjectExpenseNonNegMoney.optional(),
  totalActualCostAmount: zProjectExpenseNonNegMoney.optional(),
  grossMarginAmount: zProjectExpenseSignedMoney.nullable().optional(),
  grossMarginPct: z.string().nullable().optional(),
  costBurnPct: z.string().nullable().optional(),
  costAlertTier: zProjectCostAlertTier.optional(),
  marginStatus: zProjectMarginStatus.optional(),
  weeklyBurnRateAmount: zProjectExpenseNonNegMoney.optional(),
  estimatedRunwayWeeks: z.string().nullable().optional(),
  expenseCount: z.number().int().nonnegative().optional(),
  hasCostData: z.boolean().optional(),
});
export type ProjectWeeklyStatusBudgetHealth = z.infer<typeof zProjectWeeklyStatusBudgetHealth>;

export const PROJECT_WEEKLY_STATUS_SUMMARY_MAX = 4000;

export const zProjectWeeklyStatus = z.strictObject({
  ai: z.enum(PROJECT_WEEKLY_STATUS_STATES),
  audience: zProjectWeeklyStatusAudience.optional(),
  project: z.strictObject({
    id: zId,
    name: z.string(),
    status: zProjectStatus,
  }),
  window: z.strictObject({
    from: zLocalDate,
    to: zLocalDate,
    nextFrom: zLocalDate,
    nextTo: zLocalDate,
    timeZone: z.string(),
  }),
  counts: zProjectWeeklyStatusCounts,
  columns: z.array(zProjectWeeklyStatusColumn).optional(),
  tasks: zProjectWeeklyStatusTasks,
  bottlenecks: z.array(zProjectWeeklyStatusBottleneck).optional(),
  timeThisWeek: zProjectWeeklyStatusTimeSummary.optional(),
  goals: z.array(zProjectWeeklyStatusGoal).optional(),
  budgetHealth: zProjectWeeklyStatusBudgetHealth.optional(),
  hiddenByEntityCount: z.number().int().nonnegative(),
  // Vy's 3 to 5 plain sentences: empty unless `ai` is 'used'.
  sentences: z.array(z.string().max(400)).max(5),
  // Deterministic audience-safe summary covering delivery, aligned OKRs, and budget health (AI-off parity, #9542).
  deterministicSummary: z.string().max(PROJECT_WEEKLY_STATUS_SUMMARY_MAX).optional(),
  truncated: z.boolean(),
});
export type ProjectWeeklyStatus = z.infer<typeof zProjectWeeklyStatus>;

export const PROJECT_WEEKLY_STATUS_NOTE_TAG = 'bao-cao-tuan';
export const PROJECT_WEEKLY_STATUS_MAIL_SOURCE = 'projects.weekly_status.send_mail';
export const PROJECT_WEEKLY_STATUS_MAIL_TEMPLATE = 'projects.weekly_status';

const zOneLineText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v), 'one line');

// Share a project's weekly status as an org-visible note linked to the project (#2609).
export const zProjectWeeklyStatusShareNoteInput = z.strictObject({
  projectId: zId,
  title: zOneLineText(NOTE_TITLE_MAX),
  body: z.string().trim().min(1).max(PROJECT_WEEKLY_STATUS_SUMMARY_MAX),
  // True only when the body comes unedited from Vy's weekly status generator.
  tainted: z.boolean().default(false),
});
export type ProjectWeeklyStatusShareNoteInput = z.input<typeof zProjectWeeklyStatusShareNoteInput>;

// Email a project's weekly status to the project's other members on explicit confirmation (#2609).
export const zProjectWeeklyStatusSendMailInput = z.strictObject({
  projectId: zId,
  subject: zOneLineText(NOTE_TITLE_MAX),
  summary: z.string().trim().min(1).max(PROJECT_WEEKLY_STATUS_SUMMARY_MAX),
  language: z.enum(['vi', 'en']).default('vi'),
  audience: zProjectWeeklyStatusAudience.optional(),
  tainted: z.boolean().default(false),
  confirmed: z.literal(true),
});
export type ProjectWeeklyStatusSendMailInput = z.input<typeof zProjectWeeklyStatusSendMailInput>;

export const zProjectWeeklyStatusSendMailResult = z.strictObject({
  sentCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
});
export type ProjectWeeklyStatusSendMailResult = z.infer<typeof zProjectWeeklyStatusSendMailResult>;

const PROJECT_PATH_PATTERN = /^(?:\/o)?\/[a-z0-9][a-z0-9-]{0,62}\/projects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const zProjectWeeklyStatusMailPayload = z.strictObject({
  batchId: zId,
  projectId: zId,
  projectName: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  orgName: z.string().trim().min(1).max(200),
  projectPath: z.string().trim().regex(PROJECT_PATH_PATTERN),
  from: zLocalDate,
  to: zLocalDate,
  nextFrom: zLocalDate,
  nextTo: zLocalDate,
  counts: zProjectWeeklyStatusCounts,
  summary: z.string().trim().min(1).max(PROJECT_WEEKLY_STATUS_SUMMARY_MAX),
  language: z.enum(['vi', 'en']),
  audience: zProjectWeeklyStatusAudience.optional(),
  aiGenerated: z.boolean(),
});
export type ProjectWeeklyStatusMailPayload = z.infer<typeof zProjectWeeklyStatusMailPayload>;

export const zProjectTasksFromNoteStatus = z.strictObject({
  available: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget']).nullable(),
  resetOn: z.string().nullable(),
});
export type ProjectTasksFromNoteStatus = z.infer<typeof zProjectTasksFromNoteStatus>;

const REAL_CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isRealCalendarDate(iso: string): boolean {
  const m = REAL_CALENDAR_DATE_RE.exec(iso);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

export const zProjectProposedTask = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  assigneePositionId: zId.nullable(),
  dueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable(),
});
export type ProjectProposedTask = z.infer<typeof zProjectProposedTask>;

export const zProjectTasksFromNoteInput = z.strictObject({
  noteId: zId,
  projectId: zId,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
  today: zLocalDate.optional(),
});
export type ProjectTasksFromNoteInput = z.input<typeof zProjectTasksFromNoteInput>;

export const zProjectTasksFromNoteResult = z.strictObject({
  state: z.enum(['ready', 'failed']),
  runId: zId.nullable(),
  projectId: zId,
  projectName: z.string(),
  seats: z.array(zProjectSeat),
  proposals: z.array(zProjectProposedTask).max(PROJECT_NOTE_PROPOSAL_MAX),
  dropped: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  noteCanLink: z.boolean(),
});
export type ProjectTasksFromNoteResult = z.infer<typeof zProjectTasksFromNoteResult>;

export const zProjectTasksFromNoteConfirmInput = z.strictObject({
  noteId: zId,
  projectId: zId,
  confirmed: z.literal(true),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  items: z.array(zProjectProposedTask).min(1).max(PROJECT_NOTE_PROPOSAL_MAX),
});
export type ProjectTasksFromNoteConfirmInput = z.input<typeof zProjectTasksFromNoteConfirmInput>;

export const zProjectTasksFromNoteConfirmResult = z.strictObject({
  projectId: zId,
  noteId: zId,
  createdCount: z.number().int().nonnegative(),
  linkedCount: z.number().int().nonnegative(),
  taskIds: z.array(zId),
});
export type ProjectTasksFromNoteConfirmResult = z.infer<typeof zProjectTasksFromNoteConfirmResult>;

// Atomic project kickoff from note (Wave 21A Slice 2, #9089, Refs #9087, ADR-0049).
export const PROJECT_KICKOFF_MILESTONES_DRAFT_MAX = 15;
export const PROJECT_KICKOFF_MILESTONES_CONFIRM_MAX = 20;
export const PROJECT_KICKOFF_TASKS_MAX = 30;
export const PROJECT_KICKOFF_DESCRIPTION_DRAFT_MAX = 500;

export const PROJECT_KICKOFF_TASK_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type ProjectKickoffTaskPriority = (typeof PROJECT_KICKOFF_TASK_PRIORITIES)[number];
export const zProjectKickoffTaskPriority = z.enum(PROJECT_KICKOFF_TASK_PRIORITIES);

export type ProjectKickoffFromNoteStatus = ProjectTasksFromNoteStatus;

export const zProjectKickoffDraftMilestone = z.strictObject({
  tempId: z.string().min(1).max(64),
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable(),
});
export type ProjectKickoffDraftMilestone = z.infer<typeof zProjectKickoffDraftMilestone>;

export const zProjectKickoffDraftTask = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  milestoneTempId: z.string().min(1).max(64).nullable(),
  priority: zProjectKickoffTaskPriority.nullable(),
  dueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable(),
});
export type ProjectKickoffDraftTask = z.infer<typeof zProjectKickoffDraftTask>;

export const zProjectKickoffDraft = z.strictObject({
  name: zProjectName,
  description: z.string().trim().max(PROJECT_KICKOFF_DESCRIPTION_DRAFT_MAX).nullable(),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable(),
  milestones: z.array(zProjectKickoffDraftMilestone).max(PROJECT_KICKOFF_MILESTONES_DRAFT_MAX),
  tasks: z.array(zProjectKickoffDraftTask).max(PROJECT_KICKOFF_TASKS_MAX),
});
export type ProjectKickoffDraft = z.infer<typeof zProjectKickoffDraft>;

export const zProjectKickoffProposeInput = z.strictObject({
  noteId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectKickoffProposeInput = z.input<typeof zProjectKickoffProposeInput>;

export const zProjectKickoffProposeResult = z.strictObject({
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.string().nullable(),
  proposal: zProjectKickoffDraft,
});
export type ProjectKickoffProposeResult = z.infer<typeof zProjectKickoffProposeResult>;

export const zProjectKickoffConfirmMilestone = z.strictObject({
  tempId: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
});
export type ProjectKickoffConfirmMilestone = z.infer<typeof zProjectKickoffConfirmMilestone>;

export const zProjectKickoffConfirmTask = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  milestoneTempId: z.string().trim().min(1).max(64).nullable().optional(),
  priority: zProjectKickoffTaskPriority.nullable().optional(),
  due: z.iso.datetime().nullable().optional(),
});
export type ProjectKickoffConfirmTask = z.infer<typeof zProjectKickoffConfirmTask>;

export const zProjectKickoffConfirmInput = z.strictObject({
  noteId: zId,
  source: z.enum(['ai', 'deterministic']),
  name: zProjectName,
  description: zProjectDescription.nullable().optional(),
  visibility: zProjectVisibility.default('org'),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  milestones: z.array(zProjectKickoffConfirmMilestone).max(PROJECT_KICKOFF_MILESTONES_CONFIRM_MAX).default([]),
  tasks: z.array(zProjectKickoffConfirmTask).max(PROJECT_KICKOFF_TASKS_MAX).default([]),
  linkSourceNote: z.boolean().default(true),
});
export type ProjectKickoffConfirmInput = z.input<typeof zProjectKickoffConfirmInput>;

export const zProjectKickoffConfirmResult = z.strictObject({
  projectId: zId,
  projectName: z.string(),
  milestoneCount: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative(),
  linkedNote: z.boolean(),
});
export type ProjectKickoffConfirmResult = z.infer<typeof zProjectKickoffConfirmResult>;

// Multi-source task proposals (#2608): notes, meetings, and conversations on one project board.
export const PROJECT_TASK_SOURCE_TYPES = ['notes.note', 'meetings.meeting', 'kernel.conversation'] as const;
export type ProjectTaskSourceType = (typeof PROJECT_TASK_SOURCE_TYPES)[number];
export const zProjectTaskSourceType = z.enum(PROJECT_TASK_SOURCE_TYPES);

export type ProjectTasksFromSourceStatus = ProjectTasksFromNoteStatus;

export const zProjectTasksFromSourceInput = z.strictObject({
  projectId: zId,
  sourceType: zProjectTaskSourceType,
  sourceId: zId,
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
  today: zLocalDate.optional(),
});
export type ProjectTasksFromSourceInput = z.input<typeof zProjectTasksFromSourceInput>;

export const zProjectTasksFromSourceResult = z.strictObject({
  state: z.enum(['ready', 'failed']),
  runId: zId.nullable(),
  projectId: zId,
  projectName: z.string(),
  sourceType: zProjectTaskSourceType,
  sourceId: zId,
  sourceTitle: z.string(),
  seats: z.array(zProjectSeat),
  proposals: z.array(zProjectProposedTask).max(PROJECT_NOTE_PROPOSAL_MAX),
  dropped: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  sourceCanLink: z.boolean(),
});
export type ProjectTasksFromSourceResult = z.infer<typeof zProjectTasksFromSourceResult>;

export const zProjectTasksFromSourceConfirmInput = z.strictObject({
  projectId: zId,
  sourceType: zProjectTaskSourceType,
  sourceId: zId,
  confirmed: z.literal(true),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  items: z.array(zProjectProposedTask).min(1).max(PROJECT_NOTE_PROPOSAL_MAX),
});
export type ProjectTasksFromSourceConfirmInput = z.input<typeof zProjectTasksFromSourceConfirmInput>;

export const zProjectTasksFromSourceConfirmResult = z.strictObject({
  projectId: zId,
  sourceType: zProjectTaskSourceType,
  sourceId: zId,
  createdCount: z.number().int().nonnegative(),
  linkedCount: z.number().int().nonnegative(),
  taskIds: z.array(zId),
});
export type ProjectTasksFromSourceConfirmResult = z.infer<typeof zProjectTasksFromSourceConfirmResult>;

// Project templates and recurring project tasks (#2607, #4908, #8533).
export const zProjectTemplateColumnSpec = z.object({
  name: zProjectColumnName,
  taskStatus: zProjectColumnStatus,
  color: zProjectColumnColor,
});
export type ProjectTemplateColumnSpec = z.infer<typeof zProjectTemplateColumnSpec>;

export const zProjectTemplateMilestoneSpec = z.object({
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX),
  dueOffsetDays: z.number().int().min(0).max(PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX),
});
export type ProjectTemplateMilestoneSpec = z.infer<typeof zProjectTemplateMilestoneSpec>;

export const zProjectTemplateSopPreview = z.object({
  key: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX),
  summary: z.string().trim().min(1).max(300),
  tags: z.array(z.string().trim().min(1).max(40)).max(20),
});
export type ProjectTemplateSopPreview = z.infer<typeof zProjectTemplateSopPreview>;

export const zProjectTemplateTaskInputItem = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  description: z.string().trim().max(PROJECT_TEMPLATE_TASK_DESCRIPTION_MAX).nullable().optional(),
  dueOffsetDays: z.number().int().min(0).max(PROJECT_TEMPLATE_TASK_DUE_OFFSET_MAX).nullable().optional(),
});
export const zProjectTemplateTaskItem = zProjectTemplateTaskInputItem.extend({
  tainted: z.boolean().optional(),
});
export type ProjectTemplateTaskItem = z.infer<typeof zProjectTemplateTaskItem>;

export const zProjectTemplateSummary = z.object({
  id: z.string(),
  source: z.enum(['builtin', 'custom']),
  builtinKey: zBuiltinProjectTemplateKey.nullable(),
  category: zProjectTemplateCategory.optional(),
  name: z.string(),
  description: z.string().nullable(),
  status: zProjectStatus,
  tasks: z.array(zProjectTemplateTaskItem),
  taskCount: z.number().int().nonnegative(),
  defaultColumns: z.array(zProjectTemplateColumnSpec).optional(),
  defaultMilestones: z.array(zProjectTemplateMilestoneSpec).optional(),
  milestoneCount: z.number().int().nonnegative().optional(),
  starterSopCount: z.number().int().nonnegative().optional(),
  starterSopPreviews: z.array(zProjectTemplateSopPreview).optional(),
  canManage: z.boolean(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type ProjectTemplateSummary = z.infer<typeof zProjectTemplateSummary>;

export const zProjectTemplateListInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  includeArchived: z.boolean().optional(),
});
export type ProjectTemplateListInput = z.infer<typeof zProjectTemplateListInput>;

export const zProjectTemplateListResult = z.object({
  templates: z.array(zProjectTemplateSummary),
  canWrite: z.boolean(),
});
export type ProjectTemplateListResult = z.infer<typeof zProjectTemplateListResult>;

export const zProjectTemplateCreateFields = z.strictObject({
  name: zProjectName,
  description: zProjectDescription.nullable().optional(),
  sourceProjectId: zId.optional(),
  tasks: z.array(zProjectTemplateTaskInputItem).max(PROJECT_TEMPLATE_TASKS_MAX).optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export const validTemplateCreateSource = (v: {
  sourceProjectId?: string | undefined;
  tasks?: unknown[] | undefined;
}): boolean => (v.sourceProjectId !== undefined) !== (v.tasks !== undefined);
export const TEMPLATE_CREATE_SOURCE_ISSUE = {
  message: 'Provide either sourceProjectId or tasks, not both',
  path: ['tasks'],
};
export const zProjectTemplateCreateInput = zProjectTemplateCreateFields.refine(
  validTemplateCreateSource,
  TEMPLATE_CREATE_SOURCE_ISSUE,
);
export type ProjectTemplateCreateInput = z.input<typeof zProjectTemplateCreateInput>;

export const zProjectTemplateCreateResult = z.object({
  templateId: zId,
  taskCount: z.number().int().nonnegative(),
});
export type ProjectTemplateCreateResult = z.infer<typeof zProjectTemplateCreateResult>;

export const zProjectTemplateArchiveInput = z.strictObject({
  templateId: zId,
});
export type ProjectTemplateArchiveInput = z.infer<typeof zProjectTemplateArchiveInput>;

export const zProjectTemplateArchiveResult = z.object({
  templateId: zId,
  status: z.literal('archived'),
});
export type ProjectTemplateArchiveResult = z.infer<typeof zProjectTemplateArchiveResult>;

export const zProjectCreateFromTemplateFields = z.strictObject({
  templateId: zId.optional(),
  builtinKey: zBuiltinProjectTemplateKey.optional(),
  name: zProjectName.optional(),
  description: zProjectDescription.nullable().optional(),
  startDate: zLocalDate.optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
  ownerUserId: zId.optional(),
  memberUserIds: z.array(zId).max(200).optional(),
  visibility: zProjectVisibility.optional(),
  includeStarterSops: z.boolean().optional(),
});
export const validTemplateCreateFromSource = (v: {
  templateId?: string | undefined;
  builtinKey?: string | undefined;
}): boolean => (v.templateId !== undefined) !== (v.builtinKey !== undefined);
export const TEMPLATE_CREATE_FROM_SOURCE_ISSUE = {
  message: 'Provide either templateId or builtinKey, not both',
  path: ['templateId'],
};
export const zProjectCreateFromTemplateInput = zProjectCreateFromTemplateFields.refine(
  validTemplateCreateFromSource,
  TEMPLATE_CREATE_FROM_SOURCE_ISSUE,
);
export type ProjectCreateFromTemplateInput = z.input<typeof zProjectCreateFromTemplateInput>;

export const zProjectCreatedSopNote = z.object({
  id: zId,
  title: z.string(),
});
export type ProjectCreatedSopNote = z.infer<typeof zProjectCreatedSopNote>;

export const zProjectCreateFromTemplateResult = z.object({
  projectId: zId,
  taskIds: z.array(zId),
  createdMilestonesCount: z.number().int().nonnegative().optional(),
  createdSopNoteIds: z.array(zId).optional(),
  createdSopNotes: z.array(zProjectCreatedSopNote).optional(),
});
export type ProjectCreateFromTemplateResult = z.infer<typeof zProjectCreateFromTemplateResult>;

export const zProjectTaskRecurrenceSetInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  recurrence: zProjectTaskRecurrence,
});
export type ProjectTaskRecurrenceSetInput = z.input<typeof zProjectTaskRecurrenceSetInput>;

export const zProjectTaskRecurrenceClearInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectTaskRecurrenceClearInput = z.infer<typeof zProjectTaskRecurrenceClearInput>;

export const zProjectTaskRecurrenceGetInput = z.strictObject({
  taskId: zId,
});
export type ProjectTaskRecurrenceGetInput = z.infer<typeof zProjectTaskRecurrenceGetInput>;

export const zProjectTaskRecurrenceView = z.object({
  projectId: zId,
  taskId: zId,
  recurrence: zProjectTaskRecurrence.nullable(),
  recurrenceCount: z.number().int().nonnegative(),
  recurrenceLastDue: zLocalDate.nullable(),
  recurrenceNextAt: z.string().nullable(),
  recurrenceSourceTaskId: zId.nullable(),
});
export type ProjectTaskRecurrenceView = z.infer<typeof zProjectTaskRecurrenceView>;

export const zProjectTaskRecurrenceClearResult = z.object({
  projectId: zId,
  taskId: zId,
  cleared: z.boolean(),
});
export type ProjectTaskRecurrenceClearResult = z.infer<typeof zProjectTaskRecurrenceClearResult>;

export const PROJECT_DEPENDENCIES_MAX = 500;
export const TASK_DEPENDENCIES_MAX = 20;

export const zProjectDependencyTaskRef = z.object({
  id: zId,
  title: z.string(),
  status: zTaskStatus,
  due: z.string().nullable(),
});
export type ProjectDependencyTaskRef = z.infer<typeof zProjectDependencyTaskRef>;

export const zProjectDependencyEdge = z.object({
  id: zId,
  projectId: zId,
  blockerTaskId: zId,
  blockedTaskId: zId,
  createdBy: zId.nullable(),
  createdAt: z.string(),
  blocker: zProjectDependencyTaskRef,
  blocked: zProjectDependencyTaskRef,
});
export type ProjectDependencyEdge = z.infer<typeof zProjectDependencyEdge>;

export const zProjectDependencyAddInput = z.strictObject({
  projectId: zId,
  blockerTaskId: zId,
  blockedTaskId: zId,
});
export type ProjectDependencyAddInput = z.infer<typeof zProjectDependencyAddInput>;

export const zProjectDependencyAddResult = z.object({
  dependencyId: zId,
  projectId: zId,
  blockerTaskId: zId,
  blockedTaskId: zId,
  createdAt: z.string(),
});
export type ProjectDependencyAddResult = z.infer<typeof zProjectDependencyAddResult>;

export const zProjectDependencyRemoveInput = z
  .strictObject({
    projectId: zId,
    dependencyId: zId.optional(),
    blockerTaskId: zId.optional(),
    blockedTaskId: zId.optional(),
  })
  .refine(
    (v) => v.dependencyId !== undefined || (v.blockerTaskId !== undefined && v.blockedTaskId !== undefined),
    { message: 'Provide dependencyId or both blockerTaskId and blockedTaskId' },
  );
export type ProjectDependencyRemoveInput = z.infer<typeof zProjectDependencyRemoveInput>;

export const zProjectDependencyRemoveResult = z.object({
  removed: z.boolean(),
  dependencyId: zId.nullable(),
});
export type ProjectDependencyRemoveResult = z.infer<typeof zProjectDependencyRemoveResult>;

export const zProjectDependencyListInput = z.strictObject({
  projectId: zId,
  taskId: zId.optional(),
});
export type ProjectDependencyListInput = z.infer<typeof zProjectDependencyListInput>;

export const zProjectDependencyListResult = z.object({
  projectId: zId,
  edges: z.array(zProjectDependencyEdge),
  totalEdges: z.number().int().nonnegative(),
});
export type ProjectDependencyListResult = z.infer<typeof zProjectDependencyListResult>;

// Project Gantt / Timeline view (#2599, docs/plan/projects-v2.md section 5.1, ADR-0056 section 5).
export const PROJECT_TIMELINE_LIMIT = 200;

export const zProjectTaskSetDatesInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  startOn: zLocalDate.nullable().optional(),
  due: z.iso.datetime({ offset: true }).nullable().optional(),
});
export type ProjectTaskSetDatesInput = z.infer<typeof zProjectTaskSetDatesInput>;

export const zProjectTaskSetDatesResult = z.object({
  projectId: zId,
  taskId: zId,
  startOn: zLocalDate.nullable(),
  due: z.string().nullable(),
});
export type ProjectTaskSetDatesResult = z.infer<typeof zProjectTaskSetDatesResult>;

export const zProjectTimelineInput = z.strictObject({
  projectId: zId,
  positionId: z.union([zId, z.literal('root')]).optional(),
  includeCancelled: z.boolean().optional(),
});
export type ProjectTimelineInput = z.infer<typeof zProjectTimelineInput>;

export const zProjectTimelineTask = z.object({
  id: zId,
  title: z.string(),
  description: z.string().nullable(),
  status: zTaskStatus,
  startOn: zLocalDate.nullable(),
  due: z.string().nullable(),
  assigneePositionId: zId.nullable(),
  assigneeTitle: z.string().nullable(),
  tainted: z.boolean(),
  checkedOut: z.boolean(),
  commentCount: z.number().int().nonnegative(),
  openBlockerCount: z.number().int().nonnegative(),
  blockingCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectTimelineTask = z.infer<typeof zProjectTimelineTask>;

export const zProjectTimelineEdge = z.object({
  id: zId,
  blockerTaskId: zId,
  blockedTaskId: zId,
});
export type ProjectTimelineEdge = z.infer<typeof zProjectTimelineEdge>;

export const zProjectTimelineConflict = z.object({
  dependencyId: zId,
  blockerTaskId: zId,
  blockedTaskId: zId,
  blockerDueDate: zLocalDate,
  blockedTargetDate: zLocalDate,
  blockedField: z.enum(['start_on', 'due']),
});
export type ProjectTimelineConflict = z.infer<typeof zProjectTimelineConflict>;

export const zProjectTimelineCycle = z.object({
  id: zId,
  number: z.number().int().min(1),
  name: z.string(),
  status: z.enum(['upcoming', 'active', 'completed']),
  startsOn: zLocalDate,
  endsOn: zLocalDate,
});
export type ProjectTimelineCycle = z.infer<typeof zProjectTimelineCycle>;

export const zProjectTimeline = z.object({
  project: zProjectDetail,
  seats: z.array(zProjectSeat),
  tasks: z.array(zProjectTimelineTask),
  edges: z.array(zProjectTimelineEdge),
  conflicts: z.array(zProjectTimelineConflict),
  criticalPathTaskIds: z.array(zId),
  criticalPathLength: z.number().int().nonnegative(),
  criticalPathSpanDays: z.number().int().nonnegative(),
  cycles: z.array(zProjectTimelineCycle).optional(),
  totalVisible: z.number().int().nonnegative(),
  hiddenByEntityCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  today: zLocalDate,
});
export type ProjectTimeline = z.infer<typeof zProjectTimeline>;

// Opt-in Sprints / Cycles, Story points, deterministic burndown/velocity, and Vy cycle summary (#4361, docs/plan/projects-v2.md section 4.1).
export const zProjectCycleName = z.string().trim().min(1).max(PROJECT_CYCLE_NAME_MAX);
export const zProjectCycleGoal = z.string().trim().max(PROJECT_CYCLE_GOAL_MAX);

export const zProjectCycleCreateInput = z.strictObject({
  projectId: zId,
  name: zProjectCycleName,
  goal: zProjectCycleGoal.nullable().optional(),
  startsOn: zLocalDate.optional(),
  endsOn: zLocalDate.optional(),
});
export type ProjectCycleCreateInput = z.infer<typeof zProjectCycleCreateInput>;

export const zProjectCycleUpdateInput = z.strictObject({
  projectId: zId,
  cycleId: zId,
  name: zProjectCycleName.optional(),
  goal: zProjectCycleGoal.nullable().optional(),
  startsOn: zLocalDate.optional(),
  endsOn: zLocalDate.optional(),
});
export type ProjectCycleUpdateInput = z.infer<typeof zProjectCycleUpdateInput>;

export const zProjectCycleDeleteInput = z.strictObject({
  projectId: zId,
  cycleId: zId,
});
export type ProjectCycleDeleteInput = z.infer<typeof zProjectCycleDeleteInput>;

export const zProjectCycleStartInput = z.strictObject({
  projectId: zId,
  cycleId: zId,
});
export type ProjectCycleStartInput = z.infer<typeof zProjectCycleStartInput>;

export const zProjectCycleCarryover = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('none') }),
  z.strictObject({ mode: z.literal('backlog') }),
  z.strictObject({ mode: z.literal('cycle'), targetCycleId: zId }),
]);
export type ProjectCycleCarryover = z.infer<typeof zProjectCycleCarryover>;

export const zProjectCycleCompleteInput = z.strictObject({
  projectId: zId,
  cycleId: zId,
  carryover: zProjectCycleCarryover,
});
export type ProjectCycleCompleteInput = z.infer<typeof zProjectCycleCompleteInput>;

export const zProjectTaskSetCycleInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  cycleId: zId.nullable(),
});
export type ProjectTaskSetCycleInput = z.infer<typeof zProjectTaskSetCycleInput>;

export const zProjectTaskSetPointsInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  storyPoints: zProjectStoryPoints.nullable(),
});
export type ProjectTaskSetPointsInput = z.infer<typeof zProjectTaskSetPointsInput>;

export const zProjectCycleMutateResult = z.object({
  cycle: zProjectCycle,
});
export type ProjectCycleMutateResult = z.infer<typeof zProjectCycleMutateResult>;

export const zProjectCycleDeleteResult = z.object({
  projectId: zId,
  cycleId: zId,
  deleted: z.boolean(),
});
export type ProjectCycleDeleteResult = z.infer<typeof zProjectCycleDeleteResult>;

export const zProjectCycleCompleteResult = z.object({
  cycle: zProjectCycle,
  carriedOverCount: z.number().int().nonnegative(),
  targetCycleId: zId.nullable(),
});
export type ProjectCycleCompleteResult = z.infer<typeof zProjectCycleCompleteResult>;

export const zProjectTaskSetCycleResult = z.object({
  projectId: zId,
  taskId: zId,
  cycleId: zId.nullable(),
});
export type ProjectTaskSetCycleResult = z.infer<typeof zProjectTaskSetCycleResult>;

export const zProjectTaskSetPointsResult = z.object({
  projectId: zId,
  taskId: zId,
  storyPoints: zProjectStoryPoints.nullable(),
});
export type ProjectTaskSetPointsResult = z.infer<typeof zProjectTaskSetPointsResult>;

export const zProjectCycleListInput = z.strictObject({
  projectId: zId,
});
export type ProjectCycleListInput = z.infer<typeof zProjectCycleListInput>;

export const zProjectCycleListResult = z.object({
  cycles: z.array(zProjectCycle),
  backlogTaskCount: z.number().int().nonnegative(),
  backlogPoints: z.number().int().nonnegative(),
  hiddenByEntityCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ProjectCycleListResult = z.infer<typeof zProjectCycleListResult>;

export const zProjectCycleBurndownPoint = z.object({
  date: zLocalDate,
  idealRemainingTasks: z.number().nonnegative(),
  idealRemainingPoints: z.number().nonnegative(),
  remainingTasks: z.number().int().nonnegative().nullable(),
  remainingPoints: z.number().int().nonnegative().nullable(),
});
export type ProjectCycleBurndownPoint = z.infer<typeof zProjectCycleBurndownPoint>;

export const zProjectCycleVelocityPoint = z.object({
  cycleId: zId,
  number: z.number().int().positive(),
  name: z.string(),
  startsOn: zLocalDate,
  endsOn: zLocalDate,
  completedTasks: z.number().int().nonnegative(),
  totalTasks: z.number().int().nonnegative(),
  completedPoints: z.number().int().nonnegative(),
  committedPoints: z.number().int().nonnegative(),
});
export type ProjectCycleVelocityPoint = z.infer<typeof zProjectCycleVelocityPoint>;

export const zProjectCycleMetricsInput = z.strictObject({
  projectId: zId,
  cycleId: zId.optional(),
});
export type ProjectCycleMetricsInput = z.infer<typeof zProjectCycleMetricsInput>;

export const zProjectCycleMetrics = z.object({
  projectId: zId,
  selectedCycle: zProjectCycle.nullable(),
  burndown: z.array(zProjectCycleBurndownPoint),
  velocity: z.array(zProjectCycleVelocityPoint),
  averageVelocityTasks: z.number().nonnegative(),
  averageVelocityPoints: z.number().nonnegative(),
  hiddenByEntityCount: z.number().int().nonnegative(),
});
export type ProjectCycleMetrics = z.infer<typeof zProjectCycleMetrics>;

export const zProjectCycleSummaryInput = z.strictObject({
  projectId: zId,
  cycleId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectCycleSummaryInput = z.infer<typeof zProjectCycleSummaryInput>;

export const zProjectCycleSummary = z.strictObject({
  ai: z.enum(PROJECT_WEEKLY_STATUS_STATES),
  project: z.strictObject({
    id: zId,
    name: z.string(),
    status: zProjectStatus,
  }),
  cycle: zProjectCycle.nullable(),
  metrics: zProjectCycleMetrics,
  hiddenByEntityCount: z.number().int().nonnegative(),
  sentences: z.array(z.string().max(400)).max(5),
  truncated: z.boolean(),
});
export type ProjectCycleSummary = z.infer<typeof zProjectCycleSummary>;

// Lean time tracking and billable hours (#2600, docs/plan/projects-v2.md section 5.2).
export const PROJECT_TIME_NOTE_MAX = 500;
export const PROJECT_TIME_DURATION_MIN = 1;
export const PROJECT_TIME_DURATION_MAX = 14400;
export const PROJECT_TIME_ENTRIES_PAGE_LIMIT = 50;
export const PROJECT_TIME_EXPORT_LIMIT = 5000;
export const PROJECT_TIME_INVOICE_REF_MAX = 120;
export const PROJECT_TIME_BILLING_BATCH_MAX = 500;
export const PROJECT_TIME_REJECTION_NOTE_MAX = 500;
export const PROJECT_TIMESHEET_BATCH_MAX = 200;
export const PROJECT_TIMESHEET_GRID_MAX_ENTRIES = 1000;
export const PROJECT_TIME_APPROVAL_STATUSES = ['draft', 'submitted', 'approved'] as const;
export type ProjectTimeApprovalStatus = (typeof PROJECT_TIME_APPROVAL_STATUSES)[number];
export const zProjectTimeApprovalStatus = z.enum(PROJECT_TIME_APPROVAL_STATUSES);

export const zProjectTimeHourlyRate = z
  .string()
  .regex(/^\d{1,16}(\.\d{1,2})?$/, 'non-negative decimal string with up to 2 decimals');
export const zProjectTimeMoneyTotal = z
  .string()
  .regex(/^\d{1,24}\.\d{2}$/, 'non-negative decimal string formatted to 2 decimals');
const zProjectTimeIsoInstant = z.iso.datetime({ offset: true });
const zProjectTimeDurationMinutes = z.number().int().min(PROJECT_TIME_DURATION_MIN).max(PROJECT_TIME_DURATION_MAX);
const zProjectTimeNoteInput = z.string().trim().max(PROJECT_TIME_NOTE_MAX);

export const zProjectTimeEntry = z.object({
  id: zId,
  projectId: zId,
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  userId: zId.nullable(),
  userDisplayName: z.string().nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMinutes: z.number().int().min(PROJECT_TIME_DURATION_MIN).max(PROJECT_TIME_DURATION_MAX).nullable(),
  billable: z.boolean(),
  hourlyRate: zProjectTimeHourlyRate.nullable(),
  billableAmount: zProjectTimeMoneyTotal.nullable(),
  costRate: zProjectCostRate.nullable().optional(),
  laborCostAmount: zProjectExpenseNonNegMoney.nullable().optional(),
  note: z.string().nullable(),
  billedAt: z.string().nullable(),
  invoiceRef: z.string().nullable(),
  approvalStatus: zProjectTimeApprovalStatus.optional(),
  submittedAt: z.string().nullable().optional(),
  submittedBy: zId.nullable().optional(),
  approvedAt: z.string().nullable().optional(),
  approvedBy: zId.nullable().optional(),
  rejectionNote: z.string().nullable().optional(),
  financeDraftId: zId.nullable().optional(),
  financeHandoffAt: z.string().nullable().optional(),
  hrContractorPayoutId: zId.nullable().optional(),
  hrPayoutHandoffAt: z.string().nullable().optional(),
  running: z.boolean(),
  canManage: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectTimeEntry = z.infer<typeof zProjectTimeEntry>;

export const zProjectTimeTotals = z.object({
  entryCount: z.number().int().nonnegative(),
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  nonBillableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
  nonBillableHours: z.string(),
  billableAmount: zProjectTimeMoneyTotal,
  unbilledBillableMinutes: z.number().int().nonnegative(),
  unbilledBillableAmount: zProjectTimeMoneyTotal,
});
export type ProjectTimeTotals = z.infer<typeof zProjectTimeTotals>;

export const zProjectTimeTaskSummary = z.object({
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  totals: zProjectTimeTotals,
});
export type ProjectTimeTaskSummary = z.infer<typeof zProjectTimeTaskSummary>;

export const zProjectTimeMemberSummary = z.object({
  userId: zId.nullable(),
  displayName: z.string().nullable(),
  totals: zProjectTimeTotals,
});
export type ProjectTimeMemberSummary = z.infer<typeof zProjectTimeMemberSummary>;

export const zProjectTimeActiveTimer = z.object({
  entry: zProjectTimeEntry,
  projectName: z.string(),
});
export type ProjectTimeActiveTimer = z.infer<typeof zProjectTimeActiveTimer>;

export const zProjectTimeStartInput = z.strictObject({
  projectId: zId,
  taskId: zId.nullable().optional(),
  billable: z.boolean().default(false),
  hourlyRate: zProjectTimeHourlyRate.nullable().optional(),
  costRate: zProjectCostRate.nullable().optional(),
  note: zProjectTimeNoteInput.nullable().optional(),
  stopExisting: z.boolean().default(false),
});
export type ProjectTimeStartInput = z.input<typeof zProjectTimeStartInput>;

export const zProjectTimeStartResult = z.object({
  entry: zProjectTimeEntry,
  stoppedEntry: zProjectTimeEntry.nullable(),
});
export type ProjectTimeStartResult = z.infer<typeof zProjectTimeStartResult>;

export const zProjectTimeStopInput = z.strictObject({
  projectId: zId.optional(),
  entryId: zId.optional(),
  note: zProjectTimeNoteInput.nullable().optional(),
  billable: z.boolean().optional(),
  hourlyRate: zProjectTimeHourlyRate.nullable().optional(),
  costRate: zProjectCostRate.nullable().optional(),
});
export type ProjectTimeStopInput = z.infer<typeof zProjectTimeStopInput>;

export const zProjectTimeStopResult = z.object({
  entry: zProjectTimeEntry,
  clampedToMax: z.boolean(),
});
export type ProjectTimeStopResult = z.infer<typeof zProjectTimeStopResult>;

export function validTimeLogRange(v: {
  startedAt: string;
  endedAt?: string | undefined;
  durationMinutes?: number | undefined;
}): boolean {
  if (v.endedAt !== undefined && Date.parse(v.endedAt) < Date.parse(v.startedAt)) return false;
  return v.durationMinutes !== undefined || v.endedAt !== undefined;
}
export const PROJECT_TIME_LOG_RANGE_ISSUE = {
  message: 'Provide durationMinutes or an endedAt at or after startedAt',
  path: ['endedAt'],
};

export const zProjectTimeLogFields = z.strictObject({
  projectId: zId,
  taskId: zId.nullable().optional(),
  startedAt: zProjectTimeIsoInstant,
  endedAt: zProjectTimeIsoInstant.optional(),
  durationMinutes: zProjectTimeDurationMinutes.optional(),
  billable: z.boolean().default(false),
  hourlyRate: zProjectTimeHourlyRate.nullable().optional(),
  costRate: zProjectCostRate.nullable().optional(),
  note: zProjectTimeNoteInput.nullable().optional(),
});
export const zProjectTimeLogInput = zProjectTimeLogFields.refine(validTimeLogRange, PROJECT_TIME_LOG_RANGE_ISSUE);
export type ProjectTimeLogInput = z.input<typeof zProjectTimeLogInput>;

export function validTimeUpdateRange(v: {
  startedAt?: string | undefined;
  endedAt?: string | undefined;
}): boolean {
  if (v.startedAt !== undefined && v.endedAt !== undefined) {
    return Date.parse(v.endedAt) >= Date.parse(v.startedAt);
  }
  return true;
}
export const PROJECT_TIME_UPDATE_RANGE_ISSUE = {
  message: 'endedAt must be at or after startedAt',
  path: ['endedAt'],
};

export const zProjectTimeUpdateFields = z.strictObject({
  projectId: zId.optional(),
  entryId: zId,
  taskId: zId.nullable().optional(),
  startedAt: zProjectTimeIsoInstant.optional(),
  endedAt: zProjectTimeIsoInstant.optional(),
  durationMinutes: zProjectTimeDurationMinutes.optional(),
  billable: z.boolean().optional(),
  hourlyRate: zProjectTimeHourlyRate.nullable().optional(),
  costRate: zProjectCostRate.nullable().optional(),
  note: zProjectTimeNoteInput.nullable().optional(),
});
export const zProjectTimeUpdateInput = zProjectTimeUpdateFields.refine(validTimeUpdateRange, PROJECT_TIME_UPDATE_RANGE_ISSUE);
export type ProjectTimeUpdateInput = z.infer<typeof zProjectTimeUpdateInput>;

export const zProjectTimeMutateResult = z.object({
  entry: zProjectTimeEntry,
});
export type ProjectTimeMutateResult = z.infer<typeof zProjectTimeMutateResult>;

export const zProjectTimeDeleteInput = z.strictObject({
  projectId: zId.optional(),
  entryId: zId,
});
export type ProjectTimeDeleteInput = z.infer<typeof zProjectTimeDeleteInput>;

export const zProjectTimeDeleteResult = z.object({
  deleted: z.boolean(),
  entryId: zId,
  projectId: zId,
});
export type ProjectTimeDeleteResult = z.infer<typeof zProjectTimeDeleteResult>;

export const zProjectTimeSummaryInput = z
  .strictObject({
    projectId: zId,
    taskId: zId.optional(),
    userId: zId.optional(),
    from: zLocalDate.optional(),
    to: zLocalDate.optional(),
    billableOnly: z.boolean().optional(),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
    limit: z.number().int().min(1).max(PROJECT_TIME_ENTRIES_PAGE_LIMIT).default(PROJECT_TIME_ENTRIES_PAGE_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
    message: 'from must be on or before to',
    path: ['to'],
  });
export type ProjectTimeSummaryInput = z.input<typeof zProjectTimeSummaryInput>;

export const zProjectTimeSummaryResult = z.object({
  projectId: zId,
  timeZone: z.string(),
  canWrite: z.boolean(),
  canManageProject: z.boolean(),
  activeTimer: zProjectTimeActiveTimer.nullable(),
  totals: zProjectTimeTotals,
  byTask: z.array(zProjectTimeTaskSummary),
  byMember: z.array(zProjectTimeMemberSummary),
  entries: z.array(zProjectTimeEntry),
  totalEntries: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  defaultHourlyCostRate: z.string().nullable().optional(),
  projectCurrency: zProjectBudgetCurrency.optional(),
  budgetSummary: zProjectBudgetSummary.optional(),
  marginSummary: zProjectMarginSummary.optional(),
  milestoneBillingSummary: zProjectMilestoneBillingSummary.optional(),
});
export type ProjectTimeSummaryResult = z.infer<typeof zProjectTimeSummaryResult>;

export const zProjectTimeExportCsvInput = z
  .strictObject({
    projectId: zId,
    taskId: zId.optional(),
    userId: zId.optional(),
    from: zLocalDate.optional(),
    to: zLocalDate.optional(),
    billableOnly: z.boolean().optional(),
    timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
    message: 'from must be on or before to',
    path: ['to'],
  });
export type ProjectTimeExportCsvInput = z.input<typeof zProjectTimeExportCsvInput>;

export const zProjectTimeExportCsvResult = z.object({
  filename: z.string(),
  csv: z.string(),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ProjectTimeExportCsvResult = z.infer<typeof zProjectTimeExportCsvResult>;

// Wave 17B Slice 2 (Refs #8347, Refs #8338): 1-click unbilled time -> Finance draft sales invoice handoff.
export const zProjectTimeInvoiceHandoffInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIME_BILLING_BATCH_MAX).optional(),
});
export type ProjectTimeInvoiceHandoffInput = z.infer<typeof zProjectTimeInvoiceHandoffInput>;

export const zProjectTimeInvoiceHandoffResult = z.object({
  projectId: zId,
  projectName: z.string(),
  clientPartyId: zId.nullable(),
  budgetCurrency: zProjectBudgetCurrency,
  entryCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
  totalMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  totalAmount: zProjectTimeMoneyTotal,
  effectiveUnitPrice: zProjectTimeMoneyTotal,
  lineDescription: z.string(),
  suggestedRef: z.string(),
  truncated: z.boolean(),
});
export type ProjectTimeInvoiceHandoffResult = z.infer<typeof zProjectTimeInvoiceHandoffResult>;

export const zProjectTimeMarkBilledInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIME_BILLING_BATCH_MAX),
  invoiceRef: z.string().trim().min(1).max(PROJECT_TIME_INVOICE_REF_MAX),
});
export type ProjectTimeMarkBilledInput = z.infer<typeof zProjectTimeMarkBilledInput>;

export const zProjectTimeMarkBilledResult = z.object({
  projectId: zId,
  invoiceRef: z.string(),
  billedAt: z.string(),
  markedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
});
export type ProjectTimeMarkBilledResult = z.infer<typeof zProjectTimeMarkBilledResult>;

export const zProjectTimeUnmarkBilledInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIME_BILLING_BATCH_MAX),
});
export type ProjectTimeUnmarkBilledInput = z.infer<typeof zProjectTimeUnmarkBilledInput>;

export const zProjectTimeUnmarkBilledResult = z.object({
  projectId: zId,
  unmarkedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
});
export type ProjectTimeUnmarkBilledResult = z.infer<typeof zProjectTimeUnmarkBilledResult>;

// Wave 17B Slice 3 (Refs #8348, Refs #8338): Monthly Retainer Rollover & @Vy Budget/Scope-Creep Risk Brief.
export const PROJECT_RETAINER_ROLLOVER_MONTHS_MIN = 1;
export const PROJECT_RETAINER_ROLLOVER_MONTHS_MAX = 12;
export const PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT = 6;

export const PROJECT_BUDGET_HEALTH_RISK_STATUSES = ['healthy', 'watch', 'over_budget'] as const;
export type ProjectBudgetHealthRiskStatus = (typeof PROJECT_BUDGET_HEALTH_RISK_STATUSES)[number];

export const PROJECT_BUDGET_HEALTH_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'failed',
] as const;
export type ProjectBudgetHealthAiState = (typeof PROJECT_BUDGET_HEALTH_AI_STATES)[number];

export const PROJECT_BUDGET_SCOPE_CREEP_REASONS = [
  'non_billable_ratio_high',
  'budget_burn_high',
  'overdue_tasks',
  'retainer_overage',
] as const;
export type ProjectBudgetScopeCreepReason = (typeof PROJECT_BUDGET_SCOPE_CREEP_REASONS)[number];

export const zProjectRetainerRolloverInput = z.strictObject({
  projectId: zId,
  months: z
    .number()
    .int()
    .min(PROJECT_RETAINER_ROLLOVER_MONTHS_MIN)
    .max(PROJECT_RETAINER_ROLLOVER_MONTHS_MAX)
    .default(PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type ProjectRetainerRolloverInput = z.input<typeof zProjectRetainerRolloverInput>;

export const zProjectRetainerRolloverPeriod = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/),
  allocatedHours: z.string().nullable(),
  usedBillableHours: z.string(),
  usedNonBillableHours: z.string(),
  carryInHours: z.string().nullable(),
  netDeltaHours: z.string().nullable(),
  carryOutHours: z.string().nullable(),
  utilizationPercent: z.string().nullable(),
  allocatedAmount: zProjectTimeMoneyTotal.nullable(),
  usedAmount: zProjectTimeMoneyTotal,
  carryInAmount: z.string().nullable(),
  carryOutAmount: z.string().nullable(),
  unbilledAmount: zProjectTimeMoneyTotal,
  overage: z.boolean(),
});
export type ProjectRetainerRolloverPeriod = z.infer<typeof zProjectRetainerRolloverPeriod>;

export const zProjectRetainerRolloverResult = z.object({
  projectId: zId,
  projectName: z.string(),
  billingMode: zProjectBillingMode.nullable(),
  currency: zProjectBudgetCurrency,
  timeZone: z.string(),
  months: z.number().int().min(PROJECT_RETAINER_ROLLOVER_MONTHS_MIN).max(PROJECT_RETAINER_ROLLOVER_MONTHS_MAX),
  monthlyQuotaHours: z.string().nullable(),
  monthlyQuotaAmount: zProjectTimeMoneyTotal.nullable(),
  periods: z.array(zProjectRetainerRolloverPeriod),
  currentRolloverHours: z.string().nullable(),
  currentRolloverAmount: z.string().nullable(),
  overageWarning: z.boolean(),
});
export type ProjectRetainerRolloverResult = z.infer<typeof zProjectRetainerRolloverResult>;

export const zProjectBudgetHealthInputsQueryInput = z.strictObject({
  projectId: zId,
  months: z
    .number()
    .int()
    .min(PROJECT_RETAINER_ROLLOVER_MONTHS_MIN)
    .max(PROJECT_RETAINER_ROLLOVER_MONTHS_MAX)
    .default(PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type ProjectBudgetHealthInputsQueryInput = z.input<typeof zProjectBudgetHealthInputsQueryInput>;

export const zProjectBudgetHealthBriefInput = z.strictObject({
  projectId: zId,
  months: z
    .number()
    .int()
    .min(PROJECT_RETAINER_ROLLOVER_MONTHS_MIN)
    .max(PROJECT_RETAINER_ROLLOVER_MONTHS_MAX)
    .default(PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type ProjectBudgetHealthBriefInput = z.input<typeof zProjectBudgetHealthBriefInput>;

export const zProjectBudgetHealthMetrics = z.object({
  billingMode: zProjectBillingMode.nullable(),
  currency: zProjectBudgetCurrency,
  budgetAmount: z.string().nullable(),
  spentAmount: zProjectTimeMoneyTotal,
  invoicedAmount: zProjectTimeMoneyTotal,
  unbilledAmount: zProjectTimeMoneyTotal,
  burnPct: z.string().nullable(),
  budgetHours: z.string().nullable(),
  billableHours: z.string(),
  nonBillableHours: z.string(),
  totalHours: z.string(),
  hoursBurnPct: z.string().nullable(),
  nonBillableRatioPct: z.string(),
  currentRolloverHours: z.string().nullable(),
  currentRolloverAmount: z.string().nullable(),
  overageWarning: z.boolean(),
  overdueTaskCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
  scopeCreepSignal: z.boolean(),
  scopeCreepReasons: z.array(z.enum(PROJECT_BUDGET_SCOPE_CREEP_REASONS)),
  totalActualCostAmount: z.string().optional(),
  laborCostAmount: z.string().optional(),
  expenseTotalAmount: z.string().optional(),
  grossMarginAmount: z.string().nullable().optional(),
  grossMarginPct: z.string().nullable().optional(),
  weeklyBurnRateAmount: z.string().optional(),
  estimatedRunwayWeeks: z.string().nullable().optional(),
  marginStatus: zProjectMarginStatus.optional(),
});
export type ProjectBudgetHealthMetrics = z.infer<typeof zProjectBudgetHealthMetrics>;

export const zProjectBudgetHealthBriefResult = z.object({
  projectId: zId,
  projectName: z.string(),
  clientPartyId: zId.nullable(),
  riskStatus: z.enum(PROJECT_BUDGET_HEALTH_RISK_STATUSES),
  aiState: z.enum(PROJECT_BUDGET_HEALTH_AI_STATES),
  usedAi: z.boolean(),
  tainted: z.boolean(),
  metrics: zProjectBudgetHealthMetrics,
  summaryBullets: z.array(z.string().max(400)).min(3).max(3),
  narrative: z.string().max(1500),
  draftSuggestion: z.string().max(600).nullable(),
  suggestedInvoiceRef: z.string().nullable(),
  runMeta: z.object({
    periodCount: z.number().int().nonnegative(),
    overdueTaskCount: z.number().int().nonnegative(),
    milestoneCount: z.number().int().nonnegative(),
    usedAi: z.boolean(),
  }),
});
export type ProjectBudgetHealthBriefResult = z.infer<typeof zProjectBudgetHealthBriefResult>;


// Wave 8 resource planning, weekly team workload, and per-member capacity (#2602, #5461, ADR-0061, #8567).
export const PROJECT_WORKLOAD_OVERLOAD_REASONS = ['minutes', 'tasks'] as const;
export type ProjectWorkloadOverloadReason = (typeof PROJECT_WORKLOAD_OVERLOAD_REASONS)[number];
export const PROJECT_WORKLOAD_HR_SYNC_STATUSES = ['synced', 'self_only', 'hr_unavailable'] as const;
export type ProjectWorkloadHrSyncStatus = (typeof PROJECT_WORKLOAD_HR_SYNC_STATUSES)[number];

export const zProjectWorkloadHoliday = zHrWorkloadHoliday;
export type ProjectWorkloadHoliday = z.infer<typeof zProjectWorkloadHoliday>;

export const zProjectWorkloadSummaryInput = z.strictObject({
  horizon: zProjectWorkloadHorizon.default('2w'),
  weekStart: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  projectId: zId.optional(),
  projectStatus: z.array(zProjectStatus).max(4).optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type ProjectWorkloadSummaryInput = z.input<typeof zProjectWorkloadSummaryInput>;

export const zProjectWorkloadWeekBucket = z.object({
  weekStart: zLocalDate,
  weekEnd: zLocalDate,
  isoWeek: z.number().int().min(1).max(53),
  isoYear: z.number().int().min(2000).max(2100),
});
export type ProjectWorkloadWeekBucket = z.infer<typeof zProjectWorkloadWeekBucket>;

export const zProjectWorkloadTaskItem = z.object({
  id: zId,
  projectId: zId,
  projectName: z.string(),
  title: z.string(),
  tainted: z.boolean(),
  status: zTaskStatus,
  assigneePositionId: zId.nullable(),
  assigneeUserId: zId.nullable(),
  startOn: zLocalDate.nullable(),
  due: z.string().nullable(),
  dueDate: zLocalDate.nullable(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable(),
  storyPoints: zProjectStoryPoints.nullable(),
  openBlockerCount: z.number().int().nonnegative(),
  isBlocked: z.boolean(),
  isOverdue: z.boolean(),
  checkedOut: z.boolean(),
  revision: z.number().int().positive(),
  onLeaveConflict: z.boolean(),
  onHolidayConflict: z.boolean(),
});
export type ProjectWorkloadTaskItem = z.infer<typeof zProjectWorkloadTaskItem>;

export const zProjectWorkloadCellProjectBreakdown = z.object({
  projectId: zId,
  projectName: z.string(),
  openTasks: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
});
export type ProjectWorkloadCellProjectBreakdown = z.infer<typeof zProjectWorkloadCellProjectBreakdown>;

export const zProjectWorkloadCell = z.object({
  weekStart: zLocalDate,
  openTasks: z.number().int().nonnegative(),
  todoTasks: z.number().int().nonnegative(),
  inProgressTasks: z.number().int().nonnegative(),
  inReviewTasks: z.number().int().nonnegative(),
  waitingTasks: z.number().int().nonnegative(),
  blockedTasks: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  unestimatedTasks: z.number().int().nonnegative(),
  loggedMinutes: z.number().int().nonnegative(),
  storyPoints: z.number().int().nonnegative(),
  effectiveWeeklyMinutes: z.number().int().nonnegative(),
  utilizationPct: z.number().int().nonnegative(),
  heatBand: zProjectWorkloadHeatBand,
  holidayDays: z.number().int().nonnegative(),
  leaveDays: z.number().nonnegative(),
  leaveDates: z.array(zLocalDate),
  holidayDates: z.array(zLocalDate),
  hasLeaveConflict: z.boolean(),
  hasHolidayConflict: z.boolean(),
  overloaded: z.boolean(),
  overloadReasons: z.array(z.enum(PROJECT_WORKLOAD_OVERLOAD_REASONS)),
  projectBreakdown: z.array(zProjectWorkloadCellProjectBreakdown),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadCell = z.infer<typeof zProjectWorkloadCell>;

export const zProjectWorkloadMemberCapacity = z.object({
  weeklyMinutes: z.number().int().min(PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES).max(PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES),
  maxActiveTasks: z.number().int().min(PROJECT_WORKLOAD_MIN_ACTIVE_TASKS).max(PROJECT_WORKLOAD_MAX_ACTIVE_TASKS).nullable(),
  hasOverride: z.boolean(),
  canEdit: z.boolean(),
});
export type ProjectWorkloadMemberCapacity = z.infer<typeof zProjectWorkloadMemberCapacity>;

export const zProjectWorkloadMemberOverdue = z.object({
  openTasks: z.number().int().nonnegative(),
  blockedTasks: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  unestimatedTasks: z.number().int().nonnegative(),
  storyPoints: z.number().int().nonnegative(),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadMemberOverdue = z.infer<typeof zProjectWorkloadMemberOverdue>;

export const zProjectWorkloadMemberRow = z.object({
  userId: zId,
  role: zRole,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  positionIds: z.array(zId),
  positionTitles: z.array(z.string()),
  capacity: zProjectWorkloadMemberCapacity,
  weeks: z.array(zProjectWorkloadCell),
  overdue: zProjectWorkloadMemberOverdue,
  unscheduledCount: z.number().int().nonnegative(),
  unscheduledTasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadMemberRow = z.infer<typeof zProjectWorkloadMemberRow>;

export const zProjectWorkloadUnassignedWeekCell = z.object({
  weekStart: zLocalDate,
  openTasks: z.number().int().nonnegative(),
  blockedTasks: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  storyPoints: z.number().int().nonnegative(),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadUnassignedWeekCell = z.infer<typeof zProjectWorkloadUnassignedWeekCell>;

export const zProjectWorkloadUnassignedBucket = z.object({
  totalOpenTasks: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  unscheduledCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  storyPoints: z.number().int().nonnegative(),
  weeks: z.array(zProjectWorkloadUnassignedWeekCell),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadUnassignedBucket = z.infer<typeof zProjectWorkloadUnassignedBucket>;

export const zProjectWorkloadUnscheduledBucket = z.object({
  totalCount: z.number().int().nonnegative(),
  unassignedCount: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadUnscheduledBucket = z.infer<typeof zProjectWorkloadUnscheduledBucket>;

export const zProjectWorkloadAgentStripItem = z.object({
  positionId: zId,
  positionTitle: z.string(),
  agentId: zId,
  agentName: z.string().nullable(),
  openTasks: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  estimatedMinutes: z.number().int().nonnegative(),
  tasks: z.array(zProjectWorkloadTaskItem),
});
export type ProjectWorkloadAgentStripItem = z.infer<typeof zProjectWorkloadAgentStripItem>;

export const zProjectWorkloadProjectOption = z.object({
  id: zId,
  name: z.string(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
});
export type ProjectWorkloadProjectOption = z.infer<typeof zProjectWorkloadProjectOption>;

export const zProjectWorkloadTotals = z.object({
  membersCount: z.number().int().nonnegative(),
  overloadedMembersCount: z.number().int().nonnegative(),
  overloadedCellsCount: z.number().int().nonnegative(),
  openTasksInWindow: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
  blockedTasks: z.number().int().nonnegative(),
  unassignedTasks: z.number().int().nonnegative(),
  unscheduledTasks: z.number().int().nonnegative(),
  estimatedMinutesInWindow: z.number().int().nonnegative(),
  loggedMinutesInWindow: z.number().int().nonnegative(),
  hiddenByEntityCount: z.number().int().nonnegative(),
  leaveConflictTasks: z.number().int().nonnegative(),
  holidayConflictTasks: z.number().int().nonnegative(),
});
export type ProjectWorkloadTotals = z.infer<typeof zProjectWorkloadTotals>;

export const zProjectWorkloadSummary = z.object({
  timeZone: z.string(),
  today: zLocalDate,
  horizon: zProjectWorkloadHorizon,
  window: z.object({
    startDate: zLocalDate,
    endDate: zLocalDate,
    weeks: z.array(zProjectWorkloadWeekBucket),
    holidays: z.array(zProjectWorkloadHoliday),
  }),
  hrSyncStatus: z.enum(PROJECT_WORKLOAD_HR_SYNC_STATUSES),
  defaults: z.object({
    weeklyMinutes: z.number().int().positive(),
    maxActiveTasks: z.number().int().positive(),
  }),
  canEditAnyCapacity: z.boolean(),
  canEditOwnCapacity: z.boolean(),
  canWriteTasks: z.boolean(),
  viewerUserId: zId,
  projects: z.array(zProjectWorkloadProjectOption),
  seats: z.array(zProjectSeat),
  members: z.array(zProjectWorkloadMemberRow),
  unassigned: zProjectWorkloadUnassignedBucket,
  unscheduled: zProjectWorkloadUnscheduledBucket,
  aiAgents: z.array(zProjectWorkloadAgentStripItem),
  totals: zProjectWorkloadTotals,
  truncated: z.boolean(),
});
export type ProjectWorkloadSummary = z.infer<typeof zProjectWorkloadSummary>;

export const zProjectCapacityUpsertInput = z.strictObject({
  userId: zId,
  weeklyMinutes: z.number().int().min(PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES).max(PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES),
  maxActiveTasks: z.number().int().min(PROJECT_WORKLOAD_MIN_ACTIVE_TASKS).max(PROJECT_WORKLOAD_MAX_ACTIVE_TASKS).nullable(),
});
export type ProjectCapacityUpsertInput = z.infer<typeof zProjectCapacityUpsertInput>;

export const zProjectCapacityUpsertResult = z.object({
  userId: zId,
  weeklyMinutes: z.number().int().min(PROJECT_WORKLOAD_MIN_WEEKLY_MINUTES).max(PROJECT_WORKLOAD_MAX_WEEKLY_MINUTES),
  maxActiveTasks: z.number().int().min(PROJECT_WORKLOAD_MIN_ACTIVE_TASKS).max(PROJECT_WORKLOAD_MAX_ACTIVE_TASKS).nullable(),
  hasOverride: z.literal(true),
  updatedAt: z.string(),
});
export type ProjectCapacityUpsertResult = z.infer<typeof zProjectCapacityUpsertResult>;

export const zProjectTaskSetEstimateInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable(),
  expectedEstimatedMinutes: zProjectTaskEstimatedMinutes.nullable().optional(),
});
export type ProjectTaskSetEstimateInput = z.infer<typeof zProjectTaskSetEstimateInput>;

export const zProjectTaskSetEstimateResult = z.object({
  projectId: zId,
  taskId: zId,
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable(),
});
export type ProjectTaskSetEstimateResult = z.infer<typeof zProjectTaskSetEstimateResult>;

export const zProjectWorkloadRebalanceFields = z.strictObject({
  projectId: zId,
  taskId: zId,
  assigneePositionId: zId.nullable().optional(),
  due: z.iso.datetime({ offset: true }).nullable().optional(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable().optional(),
  expectedRevision: z.number().int().positive().optional(),
  expectedEstimatedMinutes: zProjectTaskEstimatedMinutes.nullable().optional(),
});
export const validWorkloadRebalanceInput = (v: {
  assigneePositionId?: string | null | undefined;
  due?: string | null | undefined;
  estimatedMinutes?: number | null | undefined;
}): boolean =>
  v.assigneePositionId !== undefined || v.due !== undefined || v.estimatedMinutes !== undefined;
export const PROJECT_WORKLOAD_REBALANCE_ISSUE = {
  message: 'Provide at least one field to rebalance (assigneePositionId, due, or estimatedMinutes)',
  path: ['assigneePositionId'],
};
export const zProjectWorkloadRebalanceInput = zProjectWorkloadRebalanceFields.refine(
  validWorkloadRebalanceInput,
  PROJECT_WORKLOAD_REBALANCE_ISSUE,
);
export type ProjectWorkloadRebalanceInput = z.infer<typeof zProjectWorkloadRebalanceInput>;

export const zProjectWorkloadRebalanceResult = z.object({
  projectId: zId,
  taskId: zId,
  revision: z.number().int().positive(),
  assigneePositionId: zId.nullable(),
  due: z.string().nullable(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable(),
});
export type ProjectWorkloadRebalanceResult = z.infer<typeof zProjectWorkloadRebalanceResult>;

// Wave 29C Slice 1 (#9777, epic #9776): atomic batch rebalance (1..10 distinct tasks in one DB transaction).
export const zProjectWorkloadRebalanceBatchInput = z.strictObject({
  moves: z
    .array(zProjectWorkloadRebalanceInput)
    .min(1)
    .max(PROJECT_WORKLOAD_REBALANCE_BATCH_MAX)
    .refine(
      (moves) => new Set(moves.map((m) => m.taskId.toLowerCase())).size === moves.length,
      'Each taskId in a rebalance batch must be distinct',
    ),
});
export type ProjectWorkloadRebalanceBatchInput = z.infer<typeof zProjectWorkloadRebalanceBatchInput>;

export const zProjectWorkloadRebalanceBatchResult = z.object({
  appliedCount: z.number().int().min(1).max(PROJECT_WORKLOAD_REBALANCE_BATCH_MAX),
  results: z.array(zProjectWorkloadRebalanceResult).min(1).max(PROJECT_WORKLOAD_REBALANCE_BATCH_MAX),
});
export type ProjectWorkloadRebalanceBatchResult = z.infer<typeof zProjectWorkloadRebalanceBatchResult>;

// Wave 8 Slice 2: Vy rebalance assist and formula-safe weekly CSV export (#2602, #5462, ADR-0061).
export const PROJECT_WORKLOAD_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
  'failed',
  'forbidden',
] as const;
export type ProjectWorkloadAiState = (typeof PROJECT_WORKLOAD_AI_STATES)[number];

export const PROJECT_WORKLOAD_ASSIST_MOVE_KINDS = ['move_assignee', 'shift_due', 'both'] as const;
export type ProjectWorkloadAssistMoveKind = (typeof PROJECT_WORKLOAD_ASSIST_MOVE_KINDS)[number];

export const zProjectWorkloadRebalanceAssistInput = z.strictObject({
  horizon: zProjectWorkloadHorizon.default('2w'),
  weekStart: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  projectId: zId.optional(),
  projectStatus: z.array(zProjectStatus).max(4).optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectWorkloadRebalanceAssistInput = z.input<typeof zProjectWorkloadRebalanceAssistInput>;

export const zProjectWorkloadRebalanceProposal = z.object({
  proposalId: z.string(),
  taskId: zId,
  projectId: zId,
  projectName: z.string(),
  taskTitle: z.string(),
  taskTainted: z.boolean(),
  revision: z.number().int().positive(),
  currentAssigneePositionId: zId.nullable(),
  currentDueDate: zLocalDate.nullable(),
  estimatedMinutes: zProjectTaskEstimatedMinutes.nullable(),
  moveKind: z.enum(PROJECT_WORKLOAD_ASSIST_MOVE_KINDS),
  targetAssigneePositionId: zId.nullable(),
  targetUserId: zId.nullable(),
  targetAssigneeLabel: z.string().nullable(),
  proposedDue: zLocalDate.nullable(),
  reason: z.string(),
  tainted: z.literal(true),
  source: z.enum(['ai', 'deterministic']).optional(),
  resolvesLeaveConflict: z.boolean().optional(),
  resolvesHolidayConflict: z.boolean().optional(),
});
export type ProjectWorkloadRebalanceProposal = z.infer<typeof zProjectWorkloadRebalanceProposal>;

export const zProjectWorkloadRebalanceAssistResult = z.object({
  ai: z.enum(PROJECT_WORKLOAD_AI_STATES),
  proposals: z.array(zProjectWorkloadRebalanceProposal).max(3),
});
export type ProjectWorkloadRebalanceAssistResult = z.infer<typeof zProjectWorkloadRebalanceAssistResult>;

export const zProjectWorkloadExportCsvInput = z.strictObject({
  horizon: zProjectWorkloadHorizon.default('2w'),
  weekStart: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  projectId: zId.optional(),
  projectStatus: z.array(zProjectStatus).max(4).optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type ProjectWorkloadExportCsvInput = z.input<typeof zProjectWorkloadExportCsvInput>;

export const zProjectWorkloadExportCsvResult = z.object({
  filename: z.string(),
  csv: z.string(),
  rowCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ProjectWorkloadExportCsvResult = z.infer<typeof zProjectWorkloadExportCsvResult>;

// Wave 11 Slice 1 (#6339, parent #6290, ADR-0064): Priority, Issue Type, Project Labels & Milestones.
export const zProjectLabelsListInput = z.strictObject({
  projectId: zId,
});
export type ProjectLabelsListInput = z.infer<typeof zProjectLabelsListInput>;

export const zProjectLabelsListResult = z.object({
  projectId: zId,
  labels: z.array(zProjectLabel),
});
export type ProjectLabelsListResult = z.infer<typeof zProjectLabelsListResult>;

export const zProjectLabelCreateInput = z.strictObject({
  projectId: zId,
  name: z.string().trim().min(1).max(PROJECT_LABEL_NAME_MAX),
  colorToken: zProjectLabelColorToken.default('neutral'),
  description: z.string().trim().max(PROJECT_LABEL_DESCRIPTION_MAX).nullable().optional(),
});
export type ProjectLabelCreateInput = z.input<typeof zProjectLabelCreateInput>;

export const zProjectLabelUpdateFields = z.strictObject({
  projectId: zId,
  labelId: zId,
  name: z.string().trim().min(1).max(PROJECT_LABEL_NAME_MAX).optional(),
  colorToken: zProjectLabelColorToken.optional(),
  description: z.string().trim().max(PROJECT_LABEL_DESCRIPTION_MAX).nullable().optional(),
});
export const validLabelUpdateInput = (v: {
  name?: string | undefined;
  colorToken?: ProjectLabelColorToken | undefined;
  description?: string | null | undefined;
}): boolean => v.name !== undefined || v.colorToken !== undefined || v.description !== undefined;
export const PROJECT_LABEL_UPDATE_ISSUE = {
  message: 'Provide at least one field to update (name, colorToken, or description)',
  path: ['name'],
};
export const zProjectLabelUpdateInput = zProjectLabelUpdateFields.refine(validLabelUpdateInput, PROJECT_LABEL_UPDATE_ISSUE);
export type ProjectLabelUpdateInput = z.infer<typeof zProjectLabelUpdateInput>;

export const zProjectLabelMutateResult = z.object({
  label: zProjectLabel,
});
export type ProjectLabelMutateResult = z.infer<typeof zProjectLabelMutateResult>;

export const zProjectLabelDeleteInput = z.strictObject({
  projectId: zId,
  labelId: zId,
});
export type ProjectLabelDeleteInput = z.infer<typeof zProjectLabelDeleteInput>;

export const zProjectLabelDeleteResult = z.object({
  projectId: zId,
  labelId: zId,
  deleted: z.boolean(),
});
export type ProjectLabelDeleteResult = z.infer<typeof zProjectLabelDeleteResult>;

export const zProjectMilestonesListInput = z.strictObject({
  projectId: zId,
  includeArchived: z.boolean().optional(),
});
export type ProjectMilestonesListInput = z.infer<typeof zProjectMilestonesListInput>;

export const zProjectMilestonesListResult = z.object({
  projectId: zId,
  milestones: z.array(zProjectMilestone),
  milestoneBillingSummary: zProjectMilestoneBillingSummary.optional(),
});
export type ProjectMilestonesListResult = z.infer<typeof zProjectMilestonesListResult>;

export const zProjectMilestoneCreateInput = z.strictObject({
  projectId: zId,
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX),
  description: z.string().trim().max(PROJECT_MILESTONE_DESCRIPTION_MAX).nullable().optional(),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  billableAmount: zProjectMilestoneBillableAmount.nullable().optional(),
  billingCurrency: zProjectBudgetCurrency.optional(),
  billingDueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
});
export type ProjectMilestoneCreateInput = z.input<typeof zProjectMilestoneCreateInput>;

export const zProjectMilestoneUpdateFields = z.strictObject({
  projectId: zId,
  milestoneId: zId,
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX).optional(),
  description: z.string().trim().max(PROJECT_MILESTONE_DESCRIPTION_MAX).nullable().optional(),
  targetOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  status: zProjectMilestoneStatus.optional(),
  billableAmount: zProjectMilestoneBillableAmount.nullable().optional(),
  billingCurrency: zProjectBudgetCurrency.optional(),
  billingDueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
});
export const validMilestoneUpdateInput = (v: {
  name?: string | undefined;
  description?: string | null | undefined;
  targetOn?: string | null | undefined;
  status?: ProjectMilestoneStatus | undefined;
  billableAmount?: string | null | undefined;
  billingCurrency?: ProjectBudgetCurrency | undefined;
  billingDueOn?: string | null | undefined;
}): boolean =>
  v.name !== undefined ||
  v.description !== undefined ||
  v.targetOn !== undefined ||
  v.status !== undefined ||
  v.billableAmount !== undefined ||
  v.billingCurrency !== undefined ||
  v.billingDueOn !== undefined;
export const PROJECT_MILESTONE_UPDATE_ISSUE = {
  message: 'Provide at least one field to update (name, description, targetOn, status, billableAmount, billingCurrency, or billingDueOn)',
  path: ['name'],
};
export const zProjectMilestoneUpdateInput = zProjectMilestoneUpdateFields.refine(
  validMilestoneUpdateInput,
  PROJECT_MILESTONE_UPDATE_ISSUE,
);
export type ProjectMilestoneUpdateInput = z.infer<typeof zProjectMilestoneUpdateInput>;

export const zProjectMilestoneUpdateBillingInput = z.strictObject({
  projectId: zId,
  milestoneId: zId,
  billingStatus: zProjectMilestoneStandaloneBillingStatus,
  invoiceRef: z.string().trim().max(PROJECT_MILESTONE_INVOICE_REF_MAX).nullable().optional(),
  billedAmount: zProjectMilestoneMoneyAmount.nullable().optional(),
  collectedAmount: zProjectMilestoneMoneyAmount.nullable().optional(),
  billingDueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
});
export type ProjectMilestoneUpdateBillingInput = z.infer<typeof zProjectMilestoneUpdateBillingInput>;

export const zProjectMilestoneMutateResult = z.object({
  milestone: zProjectMilestone,
  milestoneBillingSummary: zProjectMilestoneBillingSummary.optional(),
});
export type ProjectMilestoneMutateResult = z.infer<typeof zProjectMilestoneMutateResult>;

export const zProjectMilestoneDeleteInput = z.strictObject({
  projectId: zId,
  milestoneId: zId,
});
export type ProjectMilestoneDeleteInput = z.infer<typeof zProjectMilestoneDeleteInput>;

export const zProjectMilestoneDeleteResult = z.object({
  projectId: zId,
  milestoneId: zId,
  deleted: z.boolean(),
});
export type ProjectMilestoneDeleteResult = z.infer<typeof zProjectMilestoneDeleteResult>;

// Wave 28A Slice 2 (#9733, Refs #9731): eSign acceptance bridge, human-approved Finance draft proposal & live collection sync.
export const PROJECT_MILESTONE_VAT_RATES = ['8%', '10%', '0%', 'KCT'] as const;
export type ProjectMilestoneVatRate = (typeof PROJECT_MILESTONE_VAT_RATES)[number];
export const zProjectMilestoneVatRate = z.enum(PROJECT_MILESTONE_VAT_RATES);

export const zProjectMilestoneLinkAcceptanceEnvelopeInput = z.strictObject({
  projectId: zId,
  milestoneId: zId,
  envelopeId: zId,
});

export const zProjectMilestoneRequestBillingProposalInput = z.strictObject({
  projectId: zId,
  milestoneId: zId,
  vatRate: zProjectMilestoneVatRate.default('8%'),
  createPaymentIntent: z.boolean().default(false),
  clientPartyId: zId.nullable().optional(),
  acceptanceCertificateCode: z.string().trim().max(64).nullable().optional(),
  invoiceRef: z.string().trim().max(PROJECT_MILESTONE_INVOICE_REF_MAX).nullable().optional(),
});

export const zProjectMilestoneRequestBillingProposalResult = z.object({
  milestone: zProjectMilestone,
  proposalId: zId,
  proposalStatus: z.enum(['pending', 'approved', 'rejected', 'expired']),
  reused: z.boolean(),
  milestoneBillingSummary: zProjectMilestoneBillingSummary.optional(),
});
export type ProjectMilestoneRequestBillingProposalResult = z.infer<typeof zProjectMilestoneRequestBillingProposalResult>;

export const zProjectMilestoneLiveBillingStatusInput = z.strictObject({
  projectId: zId,
  milestoneIds: z.array(zId).min(1).max(50).optional(),
});

const zProjectMilestoneLiveBillingStatusItem = z.object({
  milestoneId: zId,
  acceptanceEnvelopeId: zId.nullable(),
  signStatus: z.string().nullable(),
  signSealStatus: z.string().nullable(),
  signCertificateCode: z.string().nullable(),
  financeDraftId: zId.nullable(),
  financeDraftState: z.string().nullable(),
  financeDraftTotal: z.string().nullable(),
  financeDraftInvoiceNumber: z.string().nullable(),
  paymentIntentId: zId.nullable(),
  paymentIntentStatus: z.string().nullable(),
  paymentIntentAmount: z.string().nullable(),
  paymentIntentPaidAmount: z.string().nullable(),
  pendingProposalId: zId.nullable(),
  pendingProposalPayload: z.record(z.string(), z.unknown()).nullable(),
});
export type ProjectMilestoneLiveBillingStatusItem = z.infer<typeof zProjectMilestoneLiveBillingStatusItem>;

export const zProjectMilestoneLiveBillingStatusResult = z.object({
  projectId: zId,
  signEnabled: z.boolean(),
  financeEnabled: z.boolean(),
  items: z.array(zProjectMilestoneLiveBillingStatusItem),
});
export type ProjectMilestoneLiveBillingStatusResult = z.infer<typeof zProjectMilestoneLiveBillingStatusResult>;

export const zProjectMilestoneSyncCollectionInput = z.strictObject({
  eventId: zId,
  intentId: zId,
  amount: zProjectMilestoneMoneyAmount,
  currency: zProjectBudgetCurrency.default('VND'),
  paidAt: z.string().datetime({ offset: true }).optional(),
  provider: z.string().trim().min(1).max(32).optional(),
});

export const zProjectMilestoneSyncCollectionResult = z.object({
  matched: z.boolean(),
  updated: z.boolean(),
  deduplicated: z.boolean(),
  projectId: zId.nullable(),
  milestoneId: zId.nullable(),
  billingStatus: zProjectMilestoneBillingStatus.nullable(),
  collectedAmount: z.string().nullable(),
  notified: z.number().int().nonnegative(),
});
export type ProjectMilestoneSyncCollectionResult = z.infer<typeof zProjectMilestoneSyncCollectionResult>;

export const zProjectTaskSetMetadataFields = z.strictObject({
  projectId: zId,
  taskId: zId,
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: zId.nullable().optional(),
  labelIds: z.array(zId).max(PROJECT_TASK_LABELS_MAX).optional(),
});
export const validTaskSetMetadataInput = (v: {
  priority?: ProjectTaskPriority | undefined;
  issueType?: ProjectTaskIssueType | undefined;
  milestoneId?: string | null | undefined;
  labelIds?: string[] | undefined;
}): boolean =>
  v.priority !== undefined ||
  v.issueType !== undefined ||
  v.milestoneId !== undefined ||
  v.labelIds !== undefined;
export const PROJECT_TASK_SET_METADATA_ISSUE = {
  message: 'Provide at least one task metadata field to update (priority, issueType, milestoneId, or labelIds)',
  path: ['priority'],
};
export const zProjectTaskSetMetadataInput = zProjectTaskSetMetadataFields.refine(
  validTaskSetMetadataInput,
  PROJECT_TASK_SET_METADATA_ISSUE,
);
export type ProjectTaskSetMetadataInput = z.infer<typeof zProjectTaskSetMetadataInput>;

export const zProjectTaskSetMetadataResult = z.object({
  projectId: zId,
  taskId: zId,
  priority: zProjectTaskPriority,
  issueType: zProjectTaskIssueType,
  milestoneId: zId.nullable(),
  milestoneName: z.string().nullable(),
  labels: z.array(zProjectLabelSummary),
});
export type ProjectTaskSetMetadataResult = z.infer<typeof zProjectTaskSetMetadataResult>;

// Wave 11 Slice 2 (#6340): Issue templates, 1-level sub-issues, and isolated task attachments.
export const zProjectIssueTemplatesListInput = z.strictObject({
  projectId: zId,
});
export type ProjectIssueTemplatesListInput = z.infer<typeof zProjectIssueTemplatesListInput>;

export const zProjectIssueTemplatesListResult = z.object({
  projectId: zId,
  templates: z.array(zProjectIssueTemplate),
});
export type ProjectIssueTemplatesListResult = z.infer<typeof zProjectIssueTemplatesListResult>;

export const zProjectIssueTemplateCreateInput = z.strictObject({
  projectId: zId,
  name: z.string().trim().min(1).max(PROJECT_ISSUE_TEMPLATE_NAME_MAX),
  issueType: zProjectTaskIssueType.optional(),
  defaultPriority: zProjectTaskPriority.optional(),
  defaultLabelIds: z.array(zId).max(PROJECT_TASK_LABELS_MAX).optional(),
  titlePrefix: z.string().trim().min(1).max(PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX).nullable().optional(),
  bodyTemplate: z.string().max(PROJECT_ISSUE_TEMPLATE_BODY_MAX).nullable().optional(),
});
export type ProjectIssueTemplateCreateInput = z.input<typeof zProjectIssueTemplateCreateInput>;

export const zProjectIssueTemplateUpdateFields = z.strictObject({
  projectId: zId,
  templateId: zId,
  name: z.string().trim().min(1).max(PROJECT_ISSUE_TEMPLATE_NAME_MAX).optional(),
  issueType: zProjectTaskIssueType.optional(),
  defaultPriority: zProjectTaskPriority.optional(),
  defaultLabelIds: z.array(zId).max(PROJECT_TASK_LABELS_MAX).optional(),
  titlePrefix: z.string().trim().min(1).max(PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX).nullable().optional(),
  bodyTemplate: z.string().max(PROJECT_ISSUE_TEMPLATE_BODY_MAX).nullable().optional(),
});
export const validIssueTemplateUpdateInput = (v: {
  name?: string | undefined;
  issueType?: ProjectTaskIssueType | undefined;
  defaultPriority?: ProjectTaskPriority | undefined;
  defaultLabelIds?: string[] | undefined;
  titlePrefix?: string | null | undefined;
  bodyTemplate?: string | null | undefined;
}): boolean =>
  v.name !== undefined ||
  v.issueType !== undefined ||
  v.defaultPriority !== undefined ||
  v.defaultLabelIds !== undefined ||
  v.titlePrefix !== undefined ||
  v.bodyTemplate !== undefined;
export const PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE = {
  message: 'Provide at least one field to update (name, issueType, defaultPriority, defaultLabelIds, titlePrefix, or bodyTemplate)',
  path: ['name'],
};
export const zProjectIssueTemplateUpdateInput = zProjectIssueTemplateUpdateFields.refine(
  validIssueTemplateUpdateInput,
  PROJECT_ISSUE_TEMPLATE_UPDATE_ISSUE,
);
export type ProjectIssueTemplateUpdateInput = z.infer<typeof zProjectIssueTemplateUpdateInput>;

export const zProjectIssueTemplateMutateResult = z.object({
  template: zProjectIssueTemplate,
});
export type ProjectIssueTemplateMutateResult = z.infer<typeof zProjectIssueTemplateMutateResult>;

export const zProjectIssueTemplateDeleteInput = z.strictObject({
  projectId: zId,
  templateId: zId,
});
export type ProjectIssueTemplateDeleteInput = z.infer<typeof zProjectIssueTemplateDeleteInput>;

export const zProjectIssueTemplateDeleteResult = z.object({
  projectId: zId,
  templateId: zId,
  deleted: z.boolean(),
});
export type ProjectIssueTemplateDeleteResult = z.infer<typeof zProjectIssueTemplateDeleteResult>;

export const zProjectSubIssue = z.object({
  projectTaskId: zId,
  taskId: zId,
  projectId: zId,
  parentProjectTaskId: zId,
  parentTaskId: zId,
  title: z.string(),
  tainted: z.boolean(),
  status: zTaskStatus,
  priority: zProjectTaskPriority,
  issueType: zProjectTaskIssueType,
  taskNumber: z.number().int().positive().nullable(),
  taskKey: z.string().nullable(),
  assigneePositionId: zId.nullable(),
  due: z.string().nullable(),
  checkedOut: z.boolean(),
  sortKey: z.string(),
  createdAt: z.string(),
});
export type ProjectSubIssue = z.infer<typeof zProjectSubIssue>;

export const zProjectSubIssueParentRef = z.object({
  projectTaskId: zId,
  taskId: zId,
  title: z.string(),
  status: zTaskStatus,
  taskNumber: z.number().int().positive().nullable(),
  taskKey: z.string().nullable(),
});
export type ProjectSubIssueParentRef = z.infer<typeof zProjectSubIssueParentRef>;

export const zProjectTaskListSubIssuesInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectTaskListSubIssuesInput = z.infer<typeof zProjectTaskListSubIssuesInput>;

export const zProjectTaskListSubIssuesResult = z.object({
  projectId: zId,
  projectTaskId: zId,
  taskId: zId,
  parent: zProjectSubIssueParentRef.nullable(),
  subIssues: z.array(zProjectSubIssue),
  subIssueCount: z.number().int().nonnegative(),
  subIssueDoneCount: z.number().int().nonnegative(),
});
export type ProjectTaskListSubIssuesResult = z.infer<typeof zProjectTaskListSubIssuesResult>;

export const zProjectTaskCreateSubIssueInput = z.strictObject({
  projectId: zId,
  parentTaskId: zId,
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  description: z.string().max(10000).optional(),
  assigneePositionId: zId.nullable().optional(),
  startOn: zLocalDate.nullable().optional(),
  due: z.iso.datetime().optional(),
  status: z.enum(BOARD_TASK_STATUSES).optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: zId.nullable().optional(),
  labelIds: z.array(zId).max(PROJECT_TASK_LABELS_MAX).optional(),
});
export type ProjectTaskCreateSubIssueInput = z.input<typeof zProjectTaskCreateSubIssueInput>;

export const zProjectTaskCreateSubIssueResult = z.object({
  projectId: zId,
  parentTaskId: zId,
  parentProjectTaskId: zId,
  taskId: zId,
  projectTaskId: zId,
});
export type ProjectTaskCreateSubIssueResult = z.infer<typeof zProjectTaskCreateSubIssueResult>;

export const zProjectTaskSetParentInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  parentTaskId: zId.nullable(),
});
export type ProjectTaskSetParentInput = z.infer<typeof zProjectTaskSetParentInput>;

export const zProjectTaskSetParentResult = z.object({
  projectId: zId,
  taskId: zId,
  projectTaskId: zId,
  parentTaskId: zId.nullable(),
  parentProjectTaskId: zId.nullable(),
});
export type ProjectTaskSetParentResult = z.infer<typeof zProjectTaskSetParentResult>;

export const zProjectTaskAttachment = z.object({
  id: zId,
  projectId: zId,
  projectTaskId: zId,
  taskId: zId,
  uploadedBy: zId.nullable(),
  filename: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int().positive().max(PROJECT_TASK_ATTACHMENT_MAX_BYTES),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  portalCurated: z.boolean().optional(),
  commentId: zId.nullable().optional(),
  createdAt: z.string(),
});
export type ProjectTaskAttachment = z.infer<typeof zProjectTaskAttachment>;

export const zProjectTaskAttachmentListInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectTaskAttachmentListInput = z.infer<typeof zProjectTaskAttachmentListInput>;

export const zProjectTaskAttachmentListResult = z.object({
  projectId: zId,
  projectTaskId: zId,
  taskId: zId,
  attachments: z.array(zProjectTaskAttachment),
});
export type ProjectTaskAttachmentListResult = z.infer<typeof zProjectTaskAttachmentListResult>;

export const zProjectTaskAttachmentDeleteInput = z.strictObject({
  projectId: zId,
  attachmentId: zId,
});
export type ProjectTaskAttachmentDeleteInput = z.infer<typeof zProjectTaskAttachmentDeleteInput>;

export const zProjectTaskAttachmentDeleteResult = z.object({
  projectId: zId,
  attachmentId: zId,
  deleted: z.boolean(),
});
export type ProjectTaskAttachmentDeleteResult = z.infer<typeof zProjectTaskAttachmentDeleteResult>;

export const zProjectAttachmentSetPortalCuratedInput = z.strictObject({
  projectId: zId,
  attachmentId: zId,
  portalCurated: z.boolean(),
});
export type ProjectAttachmentSetPortalCuratedInput = z.infer<typeof zProjectAttachmentSetPortalCuratedInput>;

export const zProjectAttachmentSetPortalCuratedResult = z.strictObject({
  attachment: zProjectTaskAttachment,
});
export type ProjectAttachmentSetPortalCuratedResult = z.infer<typeof zProjectAttachmentSetPortalCuratedResult>;

// --- Wave 11 Slice 3 (#6341): Metered Vy Issue Triage & Duplicate Suggestions ---

export const PROJECT_ISSUE_TRIAGE_TASKS_MAX = 30;
export const PROJECT_ISSUE_TRIAGE_LABELS_MAX = 5;
export const PROJECT_ISSUE_TRIAGE_DUPLICATES_MAX = 3;
export const PROJECT_ISSUE_TRIAGE_REASON_MAX = 400;
export const PROJECT_ISSUE_TRIAGE_DESCRIPTION_MAX = 4000;
export const PROJECT_ISSUE_TRIAGE_AI_STATES = ['used', 'off', 'paused', 'budget', 'busy', 'refused', 'empty', 'failed'] as const;
export type ProjectIssueTriageAiState = (typeof PROJECT_ISSUE_TRIAGE_AI_STATES)[number];

export const PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE = {
  message: 'Provide either taskId or draft title, never both',
} as const;

export const zProjectIssueTriageSuggestFields = z.strictObject({
  projectId: zId,
  taskId: zId.optional(),
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX).optional(),
  description: z.string().trim().max(PROJECT_ISSUE_TRIAGE_DESCRIPTION_MAX).nullable().optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export function validProjectIssueTriageSuggestInput(value: {
  taskId?: string | undefined;
  title?: string | undefined;
}): boolean {
  const hasTaskId = value.taskId !== undefined;
  const hasTitle = value.title !== undefined;
  return hasTaskId !== hasTitle;
}

export const zProjectIssueTriageSuggestInput = zProjectIssueTriageSuggestFields.refine(
  validProjectIssueTriageSuggestInput,
  PROJECT_ISSUE_TRIAGE_SUGGEST_SOURCE_ISSUE,
);
export type ProjectIssueTriageSuggestInput = z.infer<typeof zProjectIssueTriageSuggestInput>;

export const zProjectIssueTriageDuplicate = z.strictObject({
  taskId: zId,
  taskKey: z.string().nullable(),
  title: z.string(),
  status: zTaskStatus,
  tainted: z.boolean(),
});
export type ProjectIssueTriageDuplicate = z.infer<typeof zProjectIssueTriageDuplicate>;

export const zProjectIssueTriageProposal = z.strictObject({
  issueType: zProjectTaskIssueType.nullable(),
  priority: zProjectTaskPriority.nullable(),
  labels: z.array(zProjectLabelSummary).max(PROJECT_ISSUE_TRIAGE_LABELS_MAX),
  possibleDuplicates: z.array(zProjectIssueTriageDuplicate).max(PROJECT_ISSUE_TRIAGE_DUPLICATES_MAX),
  reason: z.string().nullable(),
});
export type ProjectIssueTriageProposal = z.infer<typeof zProjectIssueTriageProposal>;

export const zProjectIssueTriageSuggestResult = z.strictObject({
  ai: z.enum(PROJECT_ISSUE_TRIAGE_AI_STATES),
  proposal: zProjectIssueTriageProposal.nullable(),
});
export type ProjectIssueTriageSuggestResult = z.infer<typeof zProjectIssueTriageSuggestResult>;

// --- Wave 12 Slice 2 (#6487, ADR-0065 section D2): Delivery Pro Analytics & Vy Delivery Insights ---

export const PROJECT_DELIVERY_ANALYTICS_WINDOW_DEFAULT = 12;
export const PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX = 24;
export const PROJECT_DELIVERY_STALLED_PR_DAYS = 7;

export const PROJECT_DELIVERY_INSIGHTS_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'failed',
  'empty',
  'forbidden',
] as const;
export type ProjectDeliveryInsightsState = (typeof PROJECT_DELIVERY_INSIGHTS_STATES)[number];

export const PROJECT_DELIVERY_INSIGHTS_RISK_LIMIT = 5;
export const PROJECT_DELIVERY_INSIGHTS_BOTTLENECK_LIMIT = 5;
export const PROJECT_DELIVERY_INSIGHTS_TASK_SAMPLE_LIMIT = 15;
export const PROJECT_DELIVERY_INSIGHTS_PR_SAMPLE_LIMIT = 10;
export const PROJECT_DELIVERY_INSIGHTS_LINE_MAX = 400;
export const PROJECT_DELIVERY_INSIGHTS_SUMMARY_MAX = 1200;
export const PROJECT_DELIVERY_INSIGHTS_NOTE_TITLE_MAX = 200;
export const PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX = 8000;

export const zProjectDeliveryAnalyticsInput = z.strictObject({
  projectId: zId,
  cycleId: zId.optional(),
  windowCycles: z.number().int().min(1).max(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX).optional(),
});
export type ProjectDeliveryAnalyticsInput = z.infer<typeof zProjectDeliveryAnalyticsInput>;

export const zProjectDeliveryScopeCreep = z.strictObject({
  committedTasks: z.number().int().nonnegative(),
  committedPoints: z.number().int().nonnegative(),
  addedMidSprintTasks: z.number().int().nonnegative(),
  addedMidSprintPoints: z.number().int().nonnegative(),
  removedTasks: z.number().int().nonnegative(),
  removedPoints: z.number().int().nonnegative(),
  carriedOverTasks: z.number().int().nonnegative(),
  carriedOverPoints: z.number().int().nonnegative(),
});
export type ProjectDeliveryScopeCreep = z.infer<typeof zProjectDeliveryScopeCreep>;

export const zProjectDeliveryPredictabilityPoint = z.strictObject({
  cycleId: zId,
  number: z.number().int().positive(),
  name: z.string(),
  committedPoints: z.number().int().nonnegative(),
  completedPoints: z.number().int().nonnegative(),
  committedTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  ratioPct: z.number().nonnegative(),
});
export type ProjectDeliveryPredictabilityPoint = z.infer<typeof zProjectDeliveryPredictabilityPoint>;

export const zProjectDeliveryPredictability = z.strictObject({
  cycles: z.array(zProjectDeliveryPredictabilityPoint),
  averagePredictabilityPct: z.number().nonnegative(),
});
export type ProjectDeliveryPredictability = z.infer<typeof zProjectDeliveryPredictability>;

export const zProjectDeliveryLeadTime = z.strictObject({
  completedCount: z.number().int().nonnegative(),
  medianHours: z.number().nonnegative().nullable(),
  p75Hours: z.number().nonnegative().nullable(),
});
export type ProjectDeliveryLeadTime = z.infer<typeof zProjectDeliveryLeadTime>;

export const zProjectDeliveryPriorityBucket = z.strictObject({
  priority: zProjectTaskPriority,
  totalCount: z.number().int().nonnegative(),
  openCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
  totalPoints: z.number().int().nonnegative(),
});
export type ProjectDeliveryPriorityBucket = z.infer<typeof zProjectDeliveryPriorityBucket>;

export const zProjectDeliveryIssueTypeBucket = z.strictObject({
  issueType: zProjectTaskIssueType,
  totalCount: z.number().int().nonnegative(),
  openCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
  totalPoints: z.number().int().nonnegative(),
});
export type ProjectDeliveryIssueTypeBucket = z.infer<typeof zProjectDeliveryIssueTypeBucket>;

export const zProjectDeliveryMilestoneBucket = z.strictObject({
  milestoneId: zId.nullable(),
  name: z.string(),
  status: zProjectMilestoneStatus.nullable(),
  targetOn: zLocalDate.nullable(),
  totalCount: z.number().int().nonnegative(),
  openCount: z.number().int().nonnegative(),
  doneCount: z.number().int().nonnegative(),
  totalPoints: z.number().int().nonnegative(),
});
export type ProjectDeliveryMilestoneBucket = z.infer<typeof zProjectDeliveryMilestoneBucket>;

export const zProjectDeliveryDistribution = z.strictObject({
  byPriority: z.array(zProjectDeliveryPriorityBucket),
  byIssueType: z.array(zProjectDeliveryIssueTypeBucket),
  byMilestone: z.array(zProjectDeliveryMilestoneBucket),
  overdueCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
  stalledPrCount: z.number().int().nonnegative(),
});
export type ProjectDeliveryDistribution = z.infer<typeof zProjectDeliveryDistribution>;

export const zProjectDeliveryAnalytics = z.strictObject({
  projectId: zId,
  projectName: z.string(),
  projectStatus: zProjectStatus,
  cyclesEnabled: z.boolean(),
  pointsEnabled: z.boolean(),
  windowCycles: z.number().int().min(1).max(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX),
  selectedCycle: zProjectCycle.nullable(),
  burndown: z.array(zProjectCycleBurndownPoint),
  velocity: z.array(zProjectCycleVelocityPoint),
  averageVelocityTasks: z.number().nonnegative(),
  averageVelocityPoints: z.number().nonnegative(),
  scopeCreep: zProjectDeliveryScopeCreep,
  predictability: zProjectDeliveryPredictability,
  leadTime: zProjectDeliveryLeadTime,
  distribution: zProjectDeliveryDistribution,
  hiddenByEntityCount: z.number().int().nonnegative(),
});
export type ProjectDeliveryAnalytics = z.infer<typeof zProjectDeliveryAnalytics>;

export const zProjectDeliveryInsightsInput = z.strictObject({
  projectId: zId,
  cycleId: zId.optional(),
  windowCycles: z.number().int().min(1).max(PROJECT_DELIVERY_ANALYTICS_WINDOW_MAX).optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type ProjectDeliveryInsightsInput = z.infer<typeof zProjectDeliveryInsightsInput>;

export const zProjectDeliveryInsightsResult = z.strictObject({
  ai: z.enum(PROJECT_DELIVERY_INSIGHTS_STATES),
  status: z.enum(PROJECT_DELIVERY_INSIGHTS_STATES),
  summary: z.string().max(PROJECT_DELIVERY_INSIGHTS_SUMMARY_MAX).nullable(),
  risks: z.array(z.string().max(PROJECT_DELIVERY_INSIGHTS_LINE_MAX)).max(PROJECT_DELIVERY_INSIGHTS_RISK_LIMIT),
  bottlenecks: z.array(z.string().max(PROJECT_DELIVERY_INSIGHTS_LINE_MAX)).max(PROJECT_DELIVERY_INSIGHTS_BOTTLENECK_LIMIT),
  retroSummary: z.string().max(PROJECT_DELIVERY_INSIGHTS_SUMMARY_MAX).nullable(),
  suggestedNoteTitle: z.string().max(PROJECT_DELIVERY_INSIGHTS_NOTE_TITLE_MAX).nullable(),
  suggestedNoteBody: z.string().max(PROJECT_DELIVERY_INSIGHTS_NOTE_BODY_MAX).nullable(),
});
export type ProjectDeliveryInsightsResult = z.infer<typeof zProjectDeliveryInsightsResult>;

// --- Wave 12 Slice 1 (#6486, parent #6483, ADR-0065): Project-Scoped Saved Views & Atomic Bulk Actions ---

export type ProjectSavedViewMode = (typeof PROJECT_SAVED_VIEW_MODES)[number];
export const zProjectSavedViewMode = z.enum(PROJECT_SAVED_VIEW_MODES);

export type ProjectSortField = (typeof PROJECT_SORT_FIELDS)[number];
export const zProjectSortField = z.enum(PROJECT_SORT_FIELDS);

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export const zProjectSavedViewName = z.string().trim().min(1).max(PROJECT_SAVED_VIEW_NAME_MAX);

export const zProjectSavedViewSort = z
  .strictObject({
    field: zProjectSortField,
    dir: z.enum(['asc', 'desc']),
  })
  .refine((v) => utf8ByteLength(JSON.stringify(v)) <= PROJECT_SAVED_VIEW_SORT_MAX_BYTES, {
    message: 'Sort payload exceeds maximum byte length',
  });
export type ProjectSavedViewSort = z.infer<typeof zProjectSavedViewSort>;

export const zProjectSavedViewFilters = z
  .strictObject({
    priority: zProjectTaskPriority.optional(),
    priorities: z.array(zProjectTaskPriority).max(5).optional(),
    issueType: zProjectTaskIssueType.optional(),
    issueTypes: z.array(zProjectTaskIssueType).max(4).optional(),
    labelIds: z.array(zId).max(PROJECT_BOARD_FILTER_LABELS_MAX).optional(),
    milestoneId: zId.nullable().optional(),
    cycleFilter: zProjectCycleFilter.optional(),
    positionId: z.union([zId, z.literal('root')]).optional(),
    includeCancelled: z.boolean().optional(),
    customFields: z.array(zProjectCustomFieldFilter).max(PROJECT_CUSTOM_FIELD_FILTER_MAX).optional(),
    bar: zFilterAstShape.optional(),
  })
  .refine((v) => utf8ByteLength(JSON.stringify(v)) <= PROJECT_SAVED_VIEW_FILTERS_MAX_BYTES, {
    message: 'Filters payload exceeds maximum byte length',
  });
export type ProjectSavedViewFilters = z.infer<typeof zProjectSavedViewFilters>;

export const zProjectSavedView = z.strictObject({
  id: zId,
  projectId: zId,
  name: z.string(),
  viewMode: zProjectSavedViewMode,
  filters: zProjectSavedViewFilters,
  sort: zProjectSavedViewSort.nullable(),
  shared: z.boolean(),
  ownerId: zId,
  mine: z.boolean(),
  canChange: z.boolean(),
  updatedAt: z.string(),
});
export type ProjectSavedView = z.infer<typeof zProjectSavedView>;

export const zProjectSavedViewListInput = z.strictObject({
  projectId: zId,
});
export type ProjectSavedViewListInput = z.infer<typeof zProjectSavedViewListInput>;

export const zProjectSavedViewListResult = z.strictObject({
  views: z.array(zProjectSavedView),
});
export type ProjectSavedViewListResult = z.infer<typeof zProjectSavedViewListResult>;

export const zProjectSavedViewSaveNewInput = z.strictObject({
  projectId: zId,
  name: zProjectSavedViewName,
  viewMode: zProjectSavedViewMode.default('board'),
  filters: zProjectSavedViewFilters.default({}),
  sort: zProjectSavedViewSort.nullable().optional(),
  shared: z.boolean().default(false),
});
export type ProjectSavedViewSaveNewInput = z.input<typeof zProjectSavedViewSaveNewInput>;

export const zProjectSavedViewSaveUpdateInput = z.strictObject({
  viewId: zId,
  projectId: zId.optional(),
  viewMode: zProjectSavedViewMode.optional(),
  filters: zProjectSavedViewFilters,
  sort: zProjectSavedViewSort.nullable().optional(),
});
export type ProjectSavedViewSaveUpdateInput = z.input<typeof zProjectSavedViewSaveUpdateInput>;

export const zProjectSavedViewSaveInput = z.union([
  zProjectSavedViewSaveNewInput,
  zProjectSavedViewSaveUpdateInput,
]);
export type ProjectSavedViewSaveInput = z.input<typeof zProjectSavedViewSaveInput>;

export const zProjectSavedViewSaveResult = z.strictObject({
  viewId: zId,
  view: zProjectSavedView,
});
export type ProjectSavedViewSaveResult = z.infer<typeof zProjectSavedViewSaveResult>;

export const zProjectSavedViewRenameInput = z.strictObject({
  viewId: zId,
  name: zProjectSavedViewName,
});
export type ProjectSavedViewRenameInput = z.infer<typeof zProjectSavedViewRenameInput>;

export const zProjectSavedViewRenameResult = z.strictObject({
  viewId: zId,
  name: z.string(),
});
export type ProjectSavedViewRenameResult = z.infer<typeof zProjectSavedViewRenameResult>;

export const zProjectSavedViewSetSharedInput = z.strictObject({
  viewId: zId,
  shared: z.boolean(),
});
export type ProjectSavedViewSetSharedInput = z.infer<typeof zProjectSavedViewSetSharedInput>;

export const zProjectSavedViewSetSharedResult = z.strictObject({
  viewId: zId,
  shared: z.boolean(),
});
export type ProjectSavedViewSetSharedResult = z.infer<typeof zProjectSavedViewSetSharedResult>;

export const zProjectSavedViewDeleteInput = z.strictObject({
  viewId: zId,
});
export type ProjectSavedViewDeleteInput = z.infer<typeof zProjectSavedViewDeleteInput>;

export const zProjectSavedViewDeleteResult = z.strictObject({
  viewId: zId,
});
export type ProjectSavedViewDeleteResult = z.infer<typeof zProjectSavedViewDeleteResult>;

export const zProjectTaskBulkUpdateFields = z.strictObject({
  projectId: zId,
  taskIds: z.array(zId).min(1).max(PROJECT_BULK_UPDATE_MAX_TASKS),
  columnId: zId.optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: zId.nullable().optional(),
  cycleId: zId.nullable().optional(),
  assigneePositionId: zId.nullable().optional(),
  addLabelIds: z.array(zId).max(PROJECT_LABELS_MAX).optional(),
  removeLabelIds: z.array(zId).max(PROJECT_LABELS_MAX).optional(),
  customFieldUpdates: z.array(zProjectBulkCustomFieldUpdateItem).min(1).max(PROJECT_CUSTOM_FIELDS_MAX).optional(),
});

export function uniqueBulkTaskIds(v: { taskIds: readonly string[] }): boolean {
  return new Set(v.taskIds).size === v.taskIds.length;
}

export const PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE = {
  message: 'taskIds must contain unique task IDs',
  path: ['taskIds'],
};

export function uniqueBulkCustomFieldIds(v: {
  customFieldUpdates?: readonly ProjectBulkCustomFieldUpdateItem[] | undefined;
}): boolean {
  if (!v.customFieldUpdates) return true;
  return new Set(v.customFieldUpdates.map((item) => item.fieldId)).size === v.customFieldUpdates.length;
}

export const PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE = {
  message: 'customFieldUpdates must target unique fieldIds',
  path: ['customFieldUpdates'],
};

export function validProjectTaskBulkUpdateInput(v: {
  columnId?: string | undefined;
  priority?: ProjectTaskPriority | undefined;
  issueType?: ProjectTaskIssueType | undefined;
  milestoneId?: string | null | undefined;
  cycleId?: string | null | undefined;
  assigneePositionId?: string | null | undefined;
  addLabelIds?: readonly string[] | undefined;
  removeLabelIds?: readonly string[] | undefined;
  customFieldUpdates?: readonly ProjectBulkCustomFieldUpdateItem[] | undefined;
}): boolean {
  return (
    v.columnId !== undefined ||
    v.priority !== undefined ||
    v.issueType !== undefined ||
    v.milestoneId !== undefined ||
    v.cycleId !== undefined ||
    v.assigneePositionId !== undefined ||
    (v.addLabelIds !== undefined && v.addLabelIds.length > 0) ||
    (v.removeLabelIds !== undefined && v.removeLabelIds.length > 0) ||
    (v.customFieldUpdates !== undefined && v.customFieldUpdates.length > 0)
  );
}

export const PROJECT_TASK_BULK_UPDATE_ISSUE = {
  message: 'Provide at least one field to update in bulk',
  path: ['taskIds'],
};

export const zProjectTaskBulkUpdateInput = zProjectTaskBulkUpdateFields
  .refine(uniqueBulkTaskIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE)
  .refine(uniqueBulkCustomFieldIds, PROJECT_TASK_BULK_UPDATE_UNIQUE_CUSTOM_FIELDS_ISSUE)
  .refine(validProjectTaskBulkUpdateInput, PROJECT_TASK_BULK_UPDATE_ISSUE);
export type ProjectTaskBulkUpdateInput = z.infer<typeof zProjectTaskBulkUpdateInput>;

export const zProjectTaskBulkUpdateResult = z.strictObject({
  projectId: zId,
  updatedCount: z.number().int().positive(),
  taskIds: z.array(zId),
});
export type ProjectTaskBulkUpdateResult = z.infer<typeof zProjectTaskBulkUpdateResult>;

// Wave 17E Slice 1+2 (Refs #8341): Cross-Project Portfolio Overview & Multi-Project Roadmap Gantt.
export const zProjectPortfolioMilestone = z.object({
  id: zId,
  name: z.string(),
  dueOn: zLocalDate.nullable(),
  completedAt: z.string().nullable(),
  status: zProjectMilestoneStatus,
});
export type ProjectPortfolioMilestone = z.infer<typeof zProjectPortfolioMilestone>;

export const zProjectPortfolioOwnerOption = z.object({
  userId: zId,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
});
export type ProjectPortfolioOwnerOption = z.infer<typeof zProjectPortfolioOwnerOption>;

export const zProjectPortfolioOwnerWorkload = z.object({
  userId: zId,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  activeTaskCount: z.number().int().nonnegative(),
  overdueTaskCount: z.number().int().nonnegative(),
  projectCount: z.number().int().nonnegative(),
});
export type ProjectPortfolioOwnerWorkload = z.infer<typeof zProjectPortfolioOwnerWorkload>;

// Wave 29D Slice 1 & 3 (#9791, #9793, Refs #9790): Retainer enums & Portfolio row summary.
export const PROJECT_RETAINER_CADENCES = ['monthly', 'quarterly'] as const;
export type ProjectRetainerCadence = (typeof PROJECT_RETAINER_CADENCES)[number];
const zProjectRetainerCadence = z.enum(PROJECT_RETAINER_CADENCES);

export const PROJECT_RETAINER_ROLLOVER_MODES = ['none', 'carry_unused'] as const;
export type ProjectRetainerRolloverMode = (typeof PROJECT_RETAINER_ROLLOVER_MODES)[number];
const zProjectRetainerRolloverMode = z.enum(PROJECT_RETAINER_ROLLOVER_MODES);

const PROJECT_RETAINER_BURN_STATUSES = ['none', 'healthy', 'warning_80', 'over_100'] as const;
export type ProjectRetainerBurnStatus = (typeof PROJECT_RETAINER_BURN_STATUSES)[number];
const zProjectRetainerBurnStatus = z.enum(PROJECT_RETAINER_BURN_STATUSES);

const PROJECT_RETAINER_RENEWAL_STATUSES = ['none', 'upcoming_30', 'urgent_7', 'expired'] as const;
export type ProjectRetainerRenewalStatus = (typeof PROJECT_RETAINER_RENEWAL_STATUSES)[number];
const zProjectRetainerRenewalStatus = z.enum(PROJECT_RETAINER_RENEWAL_STATUSES);

export const zProjectPortfolioRetainerSummary = z.object({
  cadence: zProjectRetainerCadence,
  periodKey: z.string(),
  hoursCap: z.string().nullable(),
  carryInHours: z.string(),
  effectiveCapHours: z.string().nullable(),
  usedBillableHours: z.string(),
  overageHours: z.string(),
  burnPct: z.string().nullable(),
  burnStatus: zProjectRetainerBurnStatus,
  feeAmount: z.string().nullable(),
  feeCurrency: zProjectBudgetCurrency.nullable(),
  renewalOn: zLocalDate.nullable(),
  daysUntilRenewal: z.number().int().nullable(),
  renewalStatus: zProjectRetainerRenewalStatus,
  autoRollover: z.boolean(),
});
export type ProjectPortfolioRetainerSummary = z.infer<typeof zProjectPortfolioRetainerSummary>;

export const zProjectPortfolioItem = z.object({
  id: zId,
  name: z.string(),
  description: z.string().nullable(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  startOn: zLocalDate.nullable(),
  targetOn: zLocalDate.nullable(),
  derivedStartOn: zLocalDate.nullable(),
  derivedTargetOn: zLocalDate.nullable(),
  healthStatus: zProjectHealthStatus.nullable(),
  hrOkrObjectiveId: zId.nullable().optional(),
  hrOkrKeyResultId: zId.nullable().optional(),
  hrAlignment: zProjectGoalHrAlignment.nullable().optional(),
  totalTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  inProgressTasks: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
  completionPct: z.number().int().min(0).max(100),
  milestones: z.array(zProjectPortfolioMilestone),
  budgetSummary: zProjectBudgetSummary.nullable(),
  marginSummary: zProjectMarginSummary.nullable().optional(),
  milestoneBillingSummary: zProjectMilestoneBillingSummary.nullable().optional(),
  retainerSummary: zProjectPortfolioRetainerSummary.nullable().optional(),
  metaFieldValues: z.array(zProjectMetaFieldValue).optional(),
  canManage: z.boolean(),
  canWrite: z.boolean(),
  updatedAt: z.string(),
});
export type ProjectPortfolioItem = z.infer<typeof zProjectPortfolioItem>;

export const zProjectPortfolioOverviewInput = z.strictObject({
  status: z.array(zProjectStatus).max(4).optional(),
  includeArchived: z.boolean().optional(),
  healthStatus: z.union([zProjectHealthStatus, z.literal('unset')]).optional(),
  ownerUserId: zId.optional(),
  search: z.string().trim().min(1).max(120).optional(),
  // Wave 27 Slice 1 (#9636): only projects directly linked to this Company OKR objective.
  hrOkrObjectiveId: zId.optional(),
});
export type ProjectPortfolioOverviewInput = z.infer<typeof zProjectPortfolioOverviewInput>;

// Wave 27 Slice 1 (#9636, Refs #9635): caller-RLS reverse lookup of projects aligned to a Company OKR.
// Read strictly under the caller's ludy_tenant RLS (#2604 visibility + le_scope): a private project the
// caller cannot see is neither listed nor counted.
export const PROJECTS_OKR_LINKED_PROJECTS_LIMIT = 100;
export const PROJECTS_OKR_LINK_SOURCES = ['direct', 'goal'] as const;
export type ProjectsOkrLinkSource = (typeof PROJECTS_OKR_LINK_SOURCES)[number];

export const zProjectsOkrLinkedProjectsAsk = z
  .strictObject({
    objectiveIds: z.array(zId).max(PROJECTS_OKR_LINKED_PROJECTS_LIMIT).optional(),
    keyResultIds: z.array(zId).max(PROJECTS_OKR_LINKED_PROJECTS_LIMIT).optional(),
    includeArchived: z.boolean().optional(),
  })
  .refine(
    (v) => (v.objectiveIds?.length ?? 0) + (v.keyResultIds?.length ?? 0) > 0,
    { message: 'Provide at least one objective or key result id', path: ['objectiveIds'] },
  );
export type ProjectsOkrLinkedProjectsAsk = z.input<typeof zProjectsOkrLinkedProjectsAsk>;

export const zProjectsOkrLinkTarget = z.object({
  objectiveId: zId.nullable(),
  keyResultId: zId.nullable(),
  source: z.enum(PROJECTS_OKR_LINK_SOURCES),
});
export type ProjectsOkrLinkTarget = z.infer<typeof zProjectsOkrLinkTarget>;

export const zProjectsOkrLinkedProject = z.object({
  projectId: zId,
  name: z.string(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  healthStatus: zProjectHealthStatus.nullable(),
  hrOkrObjectiveId: zId.nullable(),
  hrOkrKeyResultId: zId.nullable(),
  sources: z.array(z.enum(PROJECTS_OKR_LINK_SOURCES)).min(1),
  links: z.array(zProjectsOkrLinkTarget).min(1).optional(),
  completedTasks: z.number().int().nonnegative(),
  totalTasks: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
  slippingMilestones: z.number().int().nonnegative(),
  completionPct: z.number().int().min(0).max(100),
  targetOn: zLocalDate.nullable(),
  budgetStatus: zProjectBudgetStatus,
  isSlipping: z.boolean(),
});
export type ProjectsOkrLinkedProject = z.infer<typeof zProjectsOkrLinkedProject>;

export const zProjectsOkrLinkedProjectsResult = z.object({
  asOfDate: zLocalDate,
  goalsEnabled: z.boolean(),
  projects: z.array(zProjectsOkrLinkedProject),
  truncated: z.boolean(),
});
export type ProjectsOkrLinkedProjectsResult = z.infer<typeof zProjectsOkrLinkedProjectsResult>;

export const zProjectPortfolioOverviewTotals = z.object({
  projectCount: z.number().int().nonnegative(),
  onTrackCount: z.number().int().nonnegative(),
  atRiskCount: z.number().int().nonnegative(),
  offTrackCount: z.number().int().nonnegative(),
  unsetHealthCount: z.number().int().nonnegative(),
  totalTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
});
export type ProjectPortfolioOverviewTotals = z.infer<typeof zProjectPortfolioOverviewTotals>;

export const zProjectPortfolioOverviewResult = z.object({
  asOfDate: zLocalDate,
  projects: z.array(zProjectPortfolioItem),
  owners: z.array(zProjectPortfolioOwnerOption),
  workload: z.array(zProjectPortfolioOwnerWorkload),
  totals: zProjectPortfolioOverviewTotals,
  metaFields: z.array(zProjectMetaField).optional(),
  // Aggregated strictly over the loaded caller-visible portfolio slice (`limit <= 200`).
  metaFieldRollups: z.array(zProjectMetaFieldRollup).optional(),
  // Manager-only per-currency milestone cash-loop rollup across manageable visible projects (never mixes currencies).
  cashLoopByCurrency: z.array(zProjectMilestoneBillingCurrencyBucket).optional(),
  canWrite: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectPortfolioOverviewResult = z.infer<typeof zProjectPortfolioOverviewResult>;

// Wave 17E Slice 3 (Refs #8341): @Vy Monday Portfolio Executive Brief.
export const PROJECT_PORTFOLIO_BRIEF_RISKY_LIMIT = 10;
export const PROJECT_PORTFOLIO_BRIEF_OVERLOADED_LIMIT = 5;
export const PROJECT_PORTFOLIO_BRIEF_OKR_LIMIT = 5;

export const PROJECT_PORTFOLIO_BRIEF_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
] as const;
export const zProjectPortfolioBriefState = z.enum(PROJECT_PORTFOLIO_BRIEF_STATES);
export type ProjectPortfolioBriefState = z.infer<typeof zProjectPortfolioBriefState>;

export const zProjectPortfolioBriefSlippingMilestone = z.object({
  id: zId,
  name: z.string(),
  dueOn: zLocalDate,
});
export type ProjectPortfolioBriefSlippingMilestone = z.infer<typeof zProjectPortfolioBriefSlippingMilestone>;

export const zProjectPortfolioBriefProjectSummary = z.object({
  projectId: zId,
  name: z.string(),
  healthStatus: zProjectHealthStatus.nullable(),
  overdueTasks: z.number().int().nonnegative(),
  completionPct: z.number().int().min(0).max(100),
  targetOn: zLocalDate.nullable(),
  effectiveTargetOn: zLocalDate.nullable(),
  nextSlippingMilestone: zProjectPortfolioBriefSlippingMilestone.nullable(),
  budgetBurnPct: z.string().nullable(),
});
export type ProjectPortfolioBriefProjectSummary = z.infer<typeof zProjectPortfolioBriefProjectSummary>;

export const zProjectPortfolioBriefOverloadedMember = z.object({
  userId: zId,
  displayName: z.string(),
  openTasks: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
});
export type ProjectPortfolioBriefOverloadedMember = z.infer<typeof zProjectPortfolioBriefOverloadedMember>;

export const zProjectPortfolioBriefAtRiskOkr = z.object({
  objectiveId: zId,
  title: z.string(),
  quarter: z.string(),
  slippingProjectCount: z.number().int().positive(),
  totalLinkedProjectCount: z.number().int().positive(),
  overdueTasks: z.number().int().nonnegative(),
  slippingMilestones: z.number().int().nonnegative(),
  avgDeliveryPct: z.number().int().min(0).max(100),
});
export type ProjectPortfolioBriefAtRiskOkr = z.infer<typeof zProjectPortfolioBriefAtRiskOkr>;

export const zProjectPortfolioBriefCounts = z.object({
  totalProjects: z.number().int().nonnegative(),
  onTrackCount: z.number().int().nonnegative(),
  atRiskCount: z.number().int().nonnegative(),
  offTrackCount: z.number().int().nonnegative(),
  unsetHealthCount: z.number().int().nonnegative(),
  totalOverdueTasks: z.number().int().nonnegative(),
  slippingMilestoneCount: z.number().int().nonnegative(),
});
export type ProjectPortfolioBriefCounts = z.infer<typeof zProjectPortfolioBriefCounts>;

export const zProjectPortfolioExecutiveBriefInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  includeArchived: z.boolean().optional(),
});
export type ProjectPortfolioExecutiveBriefInput = z.infer<typeof zProjectPortfolioExecutiveBriefInput>;

export const zProjectPortfolioExecutiveBriefResult = z.object({
  asOfDate: zLocalDate,
  language: z.enum(['vi', 'en']),
  aiState: zProjectPortfolioBriefState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zProjectPortfolioBriefCounts,
  attentionProjects: z.array(zProjectPortfolioBriefProjectSummary),
  overloadedMembers: z.array(zProjectPortfolioBriefOverloadedMember),
  atRiskOkrs: z.array(zProjectPortfolioBriefAtRiskOkr).optional(),
  includesPrivateProjects: z.boolean(),
  canWrite: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectPortfolioExecutiveBriefResult = z.infer<typeof zProjectPortfolioExecutiveBriefResult>;

// Wave 27 Slice 3 (#9638, Refs #9635): On-demand read-only @Vy Company OKR Delivery Risk Advisor.
export const PROJECT_OKR_RISK_BRIEF_OKRS_MAX = 10;
export const PROJECT_OKR_RISK_BRIEF_PROJECTS_PER_OKR_MAX = 5;

export const PROJECT_OKR_RISK_BRIEF_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
  'hr_off',
] as const;
export const zProjectOkrRiskBriefState = z.enum(PROJECT_OKR_RISK_BRIEF_STATES);
export type ProjectOkrRiskBriefState = z.infer<typeof zProjectOkrRiskBriefState>;

export const zProjectOkrRiskBriefProjectFact = z.object({
  projectId: zId,
  name: z.string(),
  healthStatus: zProjectHealthStatus.nullable(),
  completionPct: z.number().int().min(0).max(100),
  overdueTasks: z.number().int().nonnegative(),
  slippingMilestones: z.number().int().nonnegative(),
  budgetStatus: zProjectBudgetStatus,
  targetOn: zLocalDate.nullable(),
  isSlipping: z.boolean(),
});
export type ProjectOkrRiskBriefProjectFact = z.infer<typeof zProjectOkrRiskBriefProjectFact>;

export const zProjectOkrRiskBriefOkrFact = z.object({
  objectiveId: zId,
  title: z.string(),
  quarter: z.string(),
  scope: z.enum(['company', 'department', 'individual']),
  krProgressPct: z.string(),
  avgDeliveryPct: z.number().int().min(0).max(100),
  progressGapPct: z.string(),
  deliveryLaggingBehindKr: z.boolean(),
  linkedProjectCount: z.number().int().nonnegative(),
  slippingProjectCount: z.number().int().nonnegative(),
  overdueTaskCount: z.number().int().nonnegative(),
  slippingMilestoneCount: z.number().int().nonnegative(),
  budgetAlertCount: z.number().int().nonnegative(),
  slippingProjects: z.array(zProjectOkrRiskBriefProjectFact),
});
export type ProjectOkrRiskBriefOkrFact = z.infer<typeof zProjectOkrRiskBriefOkrFact>;

export const zProjectOkrRiskBriefCounts = z.object({
  totalObjectives: z.number().int().nonnegative(),
  atRiskObjectives: z.number().int().nonnegative(),
  linkedProjects: z.number().int().nonnegative(),
  slippingProjects: z.number().int().nonnegative(),
  overdueTasks: z.number().int().nonnegative(),
  slippingMilestones: z.number().int().nonnegative(),
  budgetAlertProjects: z.number().int().nonnegative(),
});
export type ProjectOkrRiskBriefCounts = z.infer<typeof zProjectOkrRiskBriefCounts>;

export const zProjectOkrRiskBriefInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  quarter: z.string().regex(/^\d{4}-Q[1-4]$/).optional(),
  objectiveId: zId.optional(),
});
export type ProjectOkrRiskBriefInput = z.infer<typeof zProjectOkrRiskBriefInput>;

export const zProjectOkrRiskBriefResult = z.object({
  asOfDate: zLocalDate,
  language: z.enum(['vi', 'en']),
  quarter: z.string().nullable(),
  hrAvailable: z.boolean(),
  aiState: zProjectOkrRiskBriefState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zProjectOkrRiskBriefCounts,
  atRiskOkrs: z.array(zProjectOkrRiskBriefOkrFact),
  includesPrivateProjects: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectOkrRiskBriefResult = z.infer<typeof zProjectOkrRiskBriefResult>;

// Wave 28A Slice 3 (#9734, Refs #9731): On-demand read-only @Vy Milestone Revenue-at-Risk & Cash-Gap Advisor.
export const PROJECT_CASH_GAP_BRIEF_PROJECTS_MAX = 10;
export const PROJECT_CASH_GAP_BRIEF_MILESTONES_MAX = 20;

const PROJECT_CASH_GAP_BRIEF_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
] as const;
const zProjectCashGapBriefState = z.enum(PROJECT_CASH_GAP_BRIEF_STATES);
export type ProjectCashGapBriefState = z.infer<typeof zProjectCashGapBriefState>;

const PROJECT_CASH_GAP_MILESTONE_RISK_KINDS = [
  'pending_acceptance',
  'accepted_unbilled_stale',
  'billing_overdue',
] as const;
const zProjectCashGapMilestoneRiskKind = z.enum(PROJECT_CASH_GAP_MILESTONE_RISK_KINDS);
export type ProjectCashGapMilestoneRiskKind = z.infer<typeof zProjectCashGapMilestoneRiskKind>;

const zProjectCashGapBriefMilestoneFact = z.object({
  milestoneId: zId,
  projectId: zId,
  projectName: z.string(),
  milestoneName: z.string(),
  status: zProjectMilestoneStatus,
  billingStatus: zProjectMilestoneBillingStatus,
  currency: zProjectBudgetCurrency,
  billableAmount: z.string(),
  billedAmount: z.string(),
  collectedAmount: z.string(),
  outstandingAmount: z.string(),
  billingDueOn: zLocalDate.nullable(),
  acceptedAt: z.string().nullable(),
  taskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  riskKinds: z.array(zProjectCashGapMilestoneRiskKind).min(1),
  daysOverdue: z.number().int().nonnegative().nullable(),
});
export type ProjectCashGapBriefMilestoneFact = z.infer<typeof zProjectCashGapBriefMilestoneFact>;

const zProjectCashGapBriefProjectFact = z.object({
  projectId: zId,
  name: z.string(),
  currencySummary: z.array(zProjectMilestoneBillingCurrencyBucket),
  pendingAcceptanceCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  acceptedStaleCount: z.number().int().nonnegative(),
  riskMilestoneCount: z.number().int().nonnegative(),
});
export type ProjectCashGapBriefProjectFact = z.infer<typeof zProjectCashGapBriefProjectFact>;

const zProjectCashGapBriefCounts = z.object({
  manageableProjectsWithBillable: z.number().int().nonnegative(),
  atRiskProjects: z.number().int().nonnegative(),
  totalBillableMilestones: z.number().int().nonnegative(),
  pendingAcceptanceMilestones: z.number().int().nonnegative(),
  billingOverdueMilestones: z.number().int().nonnegative(),
  acceptedStaleMilestones: z.number().int().nonnegative(),
});
export type ProjectCashGapBriefCounts = z.infer<typeof zProjectCashGapBriefCounts>;

export const zProjectCashGapBriefInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  includeArchived: z.boolean().optional(),
});
export type ProjectCashGapBriefInput = z.infer<typeof zProjectCashGapBriefInput>;

export const zProjectCashGapBriefResult = z.object({
  asOfDate: zLocalDate,
  language: z.enum(['vi', 'en']),
  aiState: zProjectCashGapBriefState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zProjectCashGapBriefCounts,
  cashLoopByCurrency: z.array(zProjectMilestoneBillingCurrencyBucket),
  atRiskProjects: z.array(zProjectCashGapBriefProjectFact),
  riskMilestones: z.array(zProjectCashGapBriefMilestoneFact),
  includesPrivateProjects: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectCashGapBriefResult = z.infer<typeof zProjectCashGapBriefResult>;

export * from './projects-calendar-feed.ts';
export * from './projects-goals.ts';
export * from './projects-portal.ts';
export * from './projects-custom-fields.ts';
export * from './projects-meta-fields.ts';

// Wave 25 Slice 1 (#9539, Refs #9538): Non-labor project expenses and project margin tracking.
export const zProjectExpense = z.object({
  id: zId,
  projectId: zId,
  budgetLineId: zId.nullable(),
  category: zProjectExpenseCategory,
  title: z.string(),
  vendorName: z.string().nullable(),
  incurredOn: zLocalDate,
  amount: z.string(),
  currency: zProjectBudgetCurrency,
  billable: z.boolean(),
  billedAt: z.string().nullable(),
  invoiceRef: z.string().nullable(),
  voucherHandoffStatus: zProjectExpenseVoucherHandoffStatus,
  financeVoucherProposalId: zId.nullable(),
  financeInvoiceDraftId: zId.nullable(),
  note: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByDisplayName: z.string().nullable(),
  canManage: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectExpense = z.infer<typeof zProjectExpense>;

export const zProjectExpenseListInput = z
  .strictObject({
    projectId: zId,
    budgetLineId: zId.optional(),
    category: zProjectExpenseCategory.optional(),
    from: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
    to: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
    billableOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(PROJECT_EXPENSE_LIST_LIMIT).default(PROJECT_EXPENSE_LIST_LIMIT),
    offset: z.number().int().min(0).default(0),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
    message: 'from must be on or before to',
    path: ['to'],
  });
export type ProjectExpenseListInput = z.input<typeof zProjectExpenseListInput>;

export const zProjectExpenseListResult = z.object({
  projectId: zId,
  projectCurrency: zProjectBudgetCurrency,
  defaultHourlyCostRate: z.string().nullable(),
  expenses: z.array(zProjectExpense),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  canManageProject: z.boolean(),
  canWrite: z.boolean(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseListResult = z.infer<typeof zProjectExpenseListResult>;

export const zProjectExpenseCreateInput = z.strictObject({
  projectId: zId,
  budgetLineId: zId.nullable().optional(),
  category: zProjectExpenseCategory,
  title: z.string().trim().min(1).max(PROJECT_EXPENSE_TITLE_MAX),
  vendorName: z.string().trim().max(PROJECT_EXPENSE_VENDOR_MAX).nullable().optional(),
  incurredOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date'),
  amount: zProjectExpenseAmount,
  currency: zProjectBudgetCurrency.optional(),
  billable: z.boolean().default(false),
  note: z.string().trim().max(PROJECT_EXPENSE_NOTE_MAX).nullable().optional(),
});
export type ProjectExpenseCreateInput = z.input<typeof zProjectExpenseCreateInput>;

export const zProjectExpenseUpdateFields = z.strictObject({
  projectId: zId,
  expenseId: zId,
  budgetLineId: zId.nullable().optional(),
  category: zProjectExpenseCategory.optional(),
  title: z.string().trim().min(1).max(PROJECT_EXPENSE_TITLE_MAX).optional(),
  vendorName: z.string().trim().max(PROJECT_EXPENSE_VENDOR_MAX).nullable().optional(),
  incurredOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  amount: zProjectExpenseAmount.optional(),
  currency: zProjectBudgetCurrency.optional(),
  billable: z.boolean().optional(),
  note: z.string().trim().max(PROJECT_EXPENSE_NOTE_MAX).nullable().optional(),
});

export const validProjectExpenseUpdateInput = (v: {
  budgetLineId?: string | null | undefined;
  category?: ProjectExpenseCategory | undefined;
  title?: string | undefined;
  vendorName?: string | null | undefined;
  incurredOn?: string | undefined;
  amount?: string | undefined;
  currency?: ProjectBudgetCurrency | undefined;
  billable?: boolean | undefined;
  note?: string | null | undefined;
}): boolean =>
  v.budgetLineId !== undefined ||
  v.category !== undefined ||
  v.title !== undefined ||
  v.vendorName !== undefined ||
  v.incurredOn !== undefined ||
  v.amount !== undefined ||
  v.currency !== undefined ||
  v.billable !== undefined ||
  v.note !== undefined;

export const PROJECT_EXPENSE_UPDATE_ISSUE = {
  message: 'Provide at least one field to update',
  path: ['title'],
};

export const zProjectExpenseUpdateInput = zProjectExpenseUpdateFields.refine(
  validProjectExpenseUpdateInput,
  PROJECT_EXPENSE_UPDATE_ISSUE,
);
export type ProjectExpenseUpdateInput = z.infer<typeof zProjectExpenseUpdateInput>;

export const zProjectExpenseMutateResult = z.object({
  expense: zProjectExpense,
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseMutateResult = z.infer<typeof zProjectExpenseMutateResult>;

export const zProjectExpenseDeleteInput = z.strictObject({
  projectId: zId,
  expenseId: zId,
});
export type ProjectExpenseDeleteInput = z.infer<typeof zProjectExpenseDeleteInput>;

export const zProjectExpenseDeleteResult = z.object({
  deleted: z.boolean(),
  expenseId: zId,
  projectId: zId,
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseDeleteResult = z.infer<typeof zProjectExpenseDeleteResult>;

// Wave 32C Slice 1 (#10251): Project Expense & Pass-through Cost to Finance Handoff Engine.
export const zProjectExpenseProposeFinanceVoucherInput = z.strictObject({
  projectId: zId,
  expenseId: zId,
  mode: zProjectExpenseVoucherMode.default('cash_voucher'),
  voucherType: zProjectExpenseCashVoucherType.optional(),
  cashAccount: zAccountCode.optional(),
  expenseAccount: zAccountCode.optional(),
  creditAccount: zAccountCode.optional(),
  partyId: zId.nullable().optional(),
  supplierPartyId: zId.nullable().optional(),
  personName: z.string().trim().max(200).nullable().optional(),
  voucherDate: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  description: z.string().trim().min(1).max(300).optional(),
  exchangeRate: zExchangeRate.nullable().optional(),
  legalEntityId: zId.nullable().optional(),
});
export type ProjectExpenseProposeFinanceVoucherInput = z.input<typeof zProjectExpenseProposeFinanceVoucherInput>;

export const zProjectExpenseProposeFinanceVoucherResult = z.object({
  expense: zProjectExpense,
  proposalId: zId,
  mode: zProjectExpenseVoucherMode,
  voucherCommand: z.enum(['finance.voucher.record', 'finance.journal_voucher.record']),
  originalAmount: z.string(),
  originalCurrency: zProjectBudgetCurrency,
  vndAmount: z.string(),
  exchangeRate: z.string().nullable(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseProposeFinanceVoucherResult = z.infer<typeof zProjectExpenseProposeFinanceVoucherResult>;

export const zProjectExpenseResetRejectedProposalInput = z.strictObject({
  projectId: zId,
  expenseId: zId,
});
export type ProjectExpenseResetRejectedProposalInput = z.infer<typeof zProjectExpenseResetRejectedProposalInput>;

export const zProjectExpenseResetRejectedProposalResult = z.object({
  expense: zProjectExpense,
  previousProposalId: zId,
  previousProposalStatus: z.string(),
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseResetRejectedProposalResult = z.infer<typeof zProjectExpenseResetRejectedProposalResult>;

export const zProjectExpensePassthroughHandoffInput = z.strictObject({
  projectId: zId,
  expenseIds: z.array(zId).min(1).max(PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX).optional(),
});
export type ProjectExpensePassthroughHandoffInput = z.infer<typeof zProjectExpensePassthroughHandoffInput>;

export const zProjectExpensePassthroughLine = z.object({
  expenseId: zId,
  category: zProjectExpenseCategory,
  title: z.string(),
  vendorName: z.string().nullable(),
  incurredOn: zLocalDate,
  amount: z.string(),
  currency: zProjectBudgetCurrency,
  suggestedDescription: z.string(),
});
export type ProjectExpensePassthroughLine = z.infer<typeof zProjectExpensePassthroughLine>;

export const zProjectExpensePassthroughHandoffResult = z.object({
  projectId: zId,
  projectName: z.string(),
  clientPartyId: zId.nullable(),
  projectCurrency: zProjectBudgetCurrency,
  financeEnabled: z.boolean(),
  requiresExchangeRate: z.boolean(),
  expenseCount: z.number().int().nonnegative(),
  expenseIds: z.array(zId),
  totalAmount: z.string(),
  lines: z.array(zProjectExpensePassthroughLine),
  suggestedRef: z.string(),
  truncated: z.boolean(),
});
export type ProjectExpensePassthroughHandoffResult = z.infer<typeof zProjectExpensePassthroughHandoffResult>;

export const zProjectExpenseCreatePassthroughInvoiceDraftInput = z.strictObject({
  projectId: zId,
  expenseIds: z.array(zId).min(1).max(PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX),
  vatRate: zProjectMilestoneVatRate.default('8%'),
  clientPartyId: zId.nullable().optional(),
  invoiceRef: z.string().trim().max(PROJECT_EXPENSE_INVOICE_REF_MAX).nullable().optional(),
  exchangeRate: zExchangeRate.nullable().optional(),
  invoiceDate: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  legalEntityId: zId.nullable().optional(),
});
export type ProjectExpenseCreatePassthroughInvoiceDraftInput = z.input<
  typeof zProjectExpenseCreatePassthroughInvoiceDraftInput
>;

export const zProjectExpenseCreatePassthroughInvoiceDraftResult = z.object({
  projectId: zId,
  mode: z.enum(['finance_draft', 'manual_ref']),
  financeEnabled: z.boolean(),
  financeInvoiceDraftId: zId.nullable(),
  financeDraftState: z.string().nullable(),
  financeDraftTotal: z.string().nullable(),
  invoiceRef: z.string(),
  billedAt: z.string(),
  expenseCount: z.number().int().positive(),
  expenseIds: z.array(zId),
  currency: zProjectBudgetCurrency,
  totalAmount: z.string(),
  appliedExchangeRate: z.string().nullable(),
  expenses: z.array(zProjectExpense),
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseCreatePassthroughInvoiceDraftResult = z.infer<
  typeof zProjectExpenseCreatePassthroughInvoiceDraftResult
>;

export const zProjectExpenseUnmarkBilledInput = z.strictObject({
  projectId: zId,
  expenseIds: z.array(zId).min(1).max(PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX),
});
export type ProjectExpenseUnmarkBilledInput = z.infer<typeof zProjectExpenseUnmarkBilledInput>;

export const zProjectExpenseUnmarkBilledResult = z.object({
  projectId: zId,
  unmarkedCount: z.number().int().nonnegative(),
  expenseIds: z.array(zId),
  expenses: z.array(zProjectExpense),
  marginSummary: zProjectMarginSummary,
});
export type ProjectExpenseUnmarkBilledResult = z.infer<typeof zProjectExpenseUnmarkBilledResult>;

export const zProjectExpenseLiveFinanceStatusInput = z.strictObject({
  projectId: zId,
  expenseIds: z.array(zId).min(1).max(PROJECT_EXPENSE_LIVE_STATUS_MAX).optional(),
});
export type ProjectExpenseLiveFinanceStatusInput = z.infer<typeof zProjectExpenseLiveFinanceStatusInput>;

export const zProjectExpenseLiveFinanceStatusItem = z.object({
  expenseId: zId,
  voucherHandoffStatus: zProjectExpenseVoucherHandoffStatus,
  effectiveVoucherStatus: z.enum([
    'none',
    'pending',
    'approved',
    'posted',
    'rejected',
    'expired',
    'failed',
    'unknown',
  ]),
  financeVoucherProposalId: zId.nullable(),
  proposalStatus: z.string().nullable(),
  proposalCommand: z.string().nullable(),
  proposalDecidedAt: z.string().nullable(),
  proposalDecisionNote: z.string().nullable(),
  voucherId: zId.nullable(),
  voucherCode: z.string().nullable(),
  journalEntryId: zId.nullable(),
  voucherVoided: z.boolean(),
  canResetProposal: z.boolean(),
  financeInvoiceDraftId: zId.nullable(),
  invoiceRef: z.string().nullable(),
  billedAt: z.string().nullable(),
  financeDraftState: z.string().nullable(),
  financeDraftTotal: z.string().nullable(),
  financeDraftInvoiceNumber: z.string().nullable(),
});
export type ProjectExpenseLiveFinanceStatusItem = z.infer<typeof zProjectExpenseLiveFinanceStatusItem>;

export const zProjectExpenseLiveFinanceStatusResult = z.object({
  projectId: zId,
  financeEnabled: z.boolean(),
  items: z.array(zProjectExpenseLiveFinanceStatusItem),
});
export type ProjectExpenseLiveFinanceStatusResult = z.infer<typeof zProjectExpenseLiveFinanceStatusResult>;

// Wave 29D Slice 1 (#9791, Refs #9790): Retainer configuration, cycle burn & history contracts.
export const PROJECT_RETAINER_TEMPLATE_IDS_MAX = 20;

const zProjectRetainerHoursCap = z
  .string()
  .trim()
  .regex(/^\d{1,8}(\.\d{1,2})?$/, 'positive decimal hours string (NUMERIC(10,2))')
  .refine((v) => /[1-9]/.test(v), 'hours cap must be greater than zero');

const zProjectRetainerRolloverCapHours = z
  .string()
  .trim()
  .regex(/^\d{1,8}(\.\d{1,2})?$/, 'non-negative decimal hours string (NUMERIC(10,2))');

const zProjectRetainerFeeAmount = z
  .string()
  .trim()
  .regex(/^\d{1,14}(\.\d{1,4})?$/, 'positive decimal fee amount string (NUMERIC(18,4))')
  .refine((v) => /[1-9]/.test(v), 'fee amount must be greater than zero');

const zRetainerLocalDate = zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date');

const zProjectRetainerConfig = z.object({
  cadence: zProjectRetainerCadence.nullable(),
  hoursCap: z.string().nullable(),
  feeAmount: z.string().nullable(),
  feeCurrency: zProjectBudgetCurrency.nullable(),
  rolloverMode: zProjectRetainerRolloverMode,
  rolloverCapHours: z.string().nullable(),
  autoRollover: z.boolean(),
  nextCycleOn: zLocalDate.nullable(),
  renewalOn: zLocalDate.nullable(),
  templateIds: z.array(zId),
});
export type ProjectRetainerConfig = z.infer<typeof zProjectRetainerConfig>;

export const zProjectRetainerUpdateConfigInput = z.strictObject({
  projectId: zId,
  cadence: zProjectRetainerCadence.nullable().optional(),
  hoursCap: zProjectRetainerHoursCap.nullable().optional(),
  feeAmount: zProjectRetainerFeeAmount.nullable().optional(),
  feeCurrency: zProjectBudgetCurrency.optional(),
  rolloverMode: zProjectRetainerRolloverMode.optional(),
  rolloverCapHours: zProjectRetainerRolloverCapHours.nullable().optional(),
  autoRollover: z.boolean().optional(),
  nextCycleOn: zRetainerLocalDate.nullable().optional(),
  renewalOn: zRetainerLocalDate.nullable().optional(),
  templateIds: z.array(zId).max(PROJECT_RETAINER_TEMPLATE_IDS_MAX).nullable().optional(),
});
export type ProjectRetainerUpdateConfigInput = z.input<typeof zProjectRetainerUpdateConfigInput>;

const zProjectRetainerCurrentCycle = z.object({
  periodKey: z.string(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  nextCycleOn: zLocalDate,
  milestoneId: zId.nullable(),
  hoursCap: z.string().nullable(),
  carryInHours: z.string(),
  effectiveCapHours: z.string().nullable(),
  billableMinutes: z.number().int().nonnegative(),
  nonBillableMinutes: z.number().int().nonnegative(),
  usedBillableHours: z.string(),
  usedNonBillableHours: z.string(),
  remainingHours: z.string().nullable(),
  overageHours: z.string(),
  burnPct: z.string().nullable(),
  burnStatus: zProjectRetainerBurnStatus,
  daysUntilRenewal: z.number().int().nullable(),
  renewalStatus: zProjectRetainerRenewalStatus,
});
export type ProjectRetainerCurrentCycle = z.infer<typeof zProjectRetainerCurrentCycle>;

const zProjectRetainerCycleHistoryItem = z.object({
  milestoneId: zId,
  name: z.string(),
  periodKey: z.string(),
  startOn: zLocalDate.nullable(),
  endOn: zLocalDate.nullable(),
  status: zProjectMilestoneStatus,
  hoursCapSnapshot: z.string().nullable(),
  carryInHours: z.string().nullable(),
  usedBillableHours: z.string(),
  taskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  billableAmount: z.string().nullable(),
  billingCurrency: zProjectBudgetCurrency.nullable(),
  billingStatus: zProjectMilestoneBillingStatus.nullable(),
  billingDueOn: zLocalDate.nullable(),
  billedAmount: z.string().nullable(),
  collectedAmount: z.string().nullable(),
  invoiceRef: z.string().nullable(),
});
export type ProjectRetainerCycleHistoryItem = z.infer<typeof zProjectRetainerCycleHistoryItem>;

export const zProjectRetainerStatusInput = z.strictObject({
  projectId: zId,
});
export type ProjectRetainerStatusInput = z.input<typeof zProjectRetainerStatusInput>;

export const zProjectRetainerStatusResult = z.object({
  projectId: zId,
  projectName: z.string(),
  billingMode: zProjectBillingMode.nullable(),
  canManage: z.boolean(),
  configured: z.boolean(),
  config: zProjectRetainerConfig,
  currentCycle: zProjectRetainerCurrentCycle.nullable(),
  cycles: z.array(zProjectRetainerCycleHistoryItem),
});
export type ProjectRetainerStatusResult = z.infer<typeof zProjectRetainerStatusResult>;

// Wave 29D Slice 2 (#9792, Refs #9790): Idempotent Retainer Cycle Rollover contract.
const PROJECT_RETAINER_ROLLOVER_REASONS = [
  'created',
  'already_exists',
  'overlaps_existing',
  'renewal_expired',
  'not_due',
  'auto_disabled',
  'project_inactive',
  'cadence_unset',
] as const;

export const zProjectRetainerRolloverCycleInput = z.strictObject({
  projectId: zId,
  targetDateOn: zRetainerLocalDate.optional(),
  spawnTasks: z.boolean().optional(),
});

export const zProjectRetainerRolloverCycleResult = z.object({
  projectId: zId,
  created: z.boolean(),
  reason: z.enum(PROJECT_RETAINER_ROLLOVER_REASONS),
  periodKey: z.string().nullable(),
  startOn: zLocalDate.nullable(),
  endOn: zLocalDate.nullable(),
  nextCycleOn: zLocalDate.nullable(),
  milestoneId: zId.nullable(),
  hoursCapSnapshot: z.string().nullable(),
  carryInHours: z.string().nullable(),
  billableAmount: z.string().nullable(),
  billingCurrency: zProjectBudgetCurrency.nullable(),
  tasksCreated: z.number().int().nonnegative(),
  notified: z.number().int().nonnegative(),
});
export type ProjectRetainerRolloverCycleResult = z.infer<typeof zProjectRetainerRolloverCycleResult>;

// Wave 29D Slice 3 (#9793, Refs #9790): On-demand read-only @Vy Retainer Health & Renewal Advisor.
export const PROJECT_RETAINER_ADVISOR_PROJECTS_MAX = 20;

const PROJECT_RETAINER_ADVISOR_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
] as const;
const zProjectRetainerAdvisorState = z.enum(PROJECT_RETAINER_ADVISOR_STATES);
export type ProjectRetainerAdvisorState = z.infer<typeof zProjectRetainerAdvisorState>;

const PROJECT_RETAINER_ADVISOR_RISK_KINDS = [
  'hours_cap_over',
  'hours_cap_warning',
  'renewal_expired',
  'renewal_urgent',
  'renewal_upcoming',
  'cycle_unmaterialized',
] as const;
const zProjectRetainerAdvisorRiskKind = z.enum(PROJECT_RETAINER_ADVISOR_RISK_KINDS);
export type ProjectRetainerAdvisorRiskKind = z.infer<typeof zProjectRetainerAdvisorRiskKind>;

const zProjectRetainerAdvisorProjectFact = z.object({
  projectId: zId,
  name: z.string(),
  canManage: z.boolean(),
  cadence: zProjectRetainerCadence,
  periodKey: z.string(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  milestoneMaterialized: z.boolean(),
  hoursCap: z.string().nullable(),
  carryInHours: z.string(),
  effectiveCapHours: z.string().nullable(),
  usedBillableHours: z.string(),
  remainingHours: z.string().nullable(),
  overageHours: z.string(),
  burnPct: z.string().nullable(),
  burnStatus: zProjectRetainerBurnStatus,
  feeAmount: z.string().nullable(),
  feeCurrency: zProjectBudgetCurrency.nullable(),
  rolloverMode: zProjectRetainerRolloverMode,
  autoRollover: z.boolean(),
  renewalOn: zLocalDate.nullable(),
  daysUntilRenewal: z.number().int().nullable(),
  renewalStatus: zProjectRetainerRenewalStatus,
  riskKinds: z.array(zProjectRetainerAdvisorRiskKind),
});
export type ProjectRetainerAdvisorProjectFact = z.infer<typeof zProjectRetainerAdvisorProjectFact>;

const zProjectRetainerAdvisorCounts = z.object({
  activeRetainerProjects: z.number().int().nonnegative(),
  flaggedProjects: z.number().int().nonnegative(),
  overCapCount: z.number().int().nonnegative(),
  warningCapCount: z.number().int().nonnegative(),
  renewalDueCount: z.number().int().nonnegative(),
  renewalExpiredCount: z.number().int().nonnegative(),
  unmaterializedCycleCount: z.number().int().nonnegative(),
});
export type ProjectRetainerAdvisorCounts = z.infer<typeof zProjectRetainerAdvisorCounts>;

export const zProjectRetainerAdvisorInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  projectId: zId.optional(),
});
export type ProjectRetainerAdvisorInput = z.infer<typeof zProjectRetainerAdvisorInput>;

export const zProjectRetainerAdvisorResult = z.object({
  asOfDate: zLocalDate,
  language: z.enum(['vi', 'en']),
  aiState: zProjectRetainerAdvisorState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zProjectRetainerAdvisorCounts,
  projects: z.array(zProjectRetainerAdvisorProjectFact),
  includesPrivateProjects: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectRetainerAdvisorResult = z.infer<typeof zProjectRetainerAdvisorResult>;

// Wave 31A Slice 3 (#10137): Metered @Vy Mobile Daily Brief for Teamwork with deterministic AI-off fallback.
const TEAMWORK_MOBILE_DAILY_BRIEF_PRIORITIES_MAX = 3;
const TEAMWORK_MOBILE_DAILY_BRIEF_RISKS_MAX = 6;

const TEAMWORK_MOBILE_DAILY_BRIEF_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
] as const;
const zTeamworkMobileDailyBriefState = z.enum(TEAMWORK_MOBILE_DAILY_BRIEF_STATES);
export type TeamworkMobileDailyBriefState = z.infer<typeof zTeamworkMobileDailyBriefState>;

const TEAMWORK_MOBILE_DAILY_BRIEF_PRIORITY_KINDS = ['todo', 'task'] as const;
const zTeamworkMobileDailyBriefPriorityKind = z.enum(TEAMWORK_MOBILE_DAILY_BRIEF_PRIORITY_KINDS);
export type TeamworkMobileDailyBriefPriorityKind = z.infer<typeof zTeamworkMobileDailyBriefPriorityKind>;

const TEAMWORK_MOBILE_DAILY_BRIEF_DUE_GROUPS = ['overdue', 'today', 'next7', 'later', 'none'] as const;
const zTeamworkMobileDailyBriefDueGroup = z.enum(TEAMWORK_MOBILE_DAILY_BRIEF_DUE_GROUPS);
export type TeamworkMobileDailyBriefDueGroup = z.infer<typeof zTeamworkMobileDailyBriefDueGroup>;

const TEAMWORK_MOBILE_DAILY_BRIEF_RISK_KINDS = [
  'overdue_work',
  'bottleneck',
  'waiting_stuck',
  'vacant_seat',
  'budget_alert',
  'cost_margin_alert',
  'retainer_alert',
  'milestone_billing',
  'okr_slip',
] as const;
const zTeamworkMobileDailyBriefRiskKind = z.enum(TEAMWORK_MOBILE_DAILY_BRIEF_RISK_KINDS);
export type TeamworkMobileDailyBriefRiskKind = z.infer<typeof zTeamworkMobileDailyBriefRiskKind>;

const TEAMWORK_MOBILE_DAILY_BRIEF_RISK_SEVERITIES = ['warn', 'block'] as const;
const zTeamworkMobileDailyBriefRiskSeverity = z.enum(TEAMWORK_MOBILE_DAILY_BRIEF_RISK_SEVERITIES);
export type TeamworkMobileDailyBriefRiskSeverity = z.infer<typeof zTeamworkMobileDailyBriefRiskSeverity>;

const zTeamworkMobileDailyBriefPriorityItem = z.object({
  id: z.string(),
  kind: zTeamworkMobileDailyBriefPriorityKind,
  title: z.string(),
  group: zTeamworkMobileDailyBriefDueGroup,
  overdue: z.boolean(),
  dueOn: zLocalDate.nullable(),
  projectName: z.string().nullable(),
});
export type TeamworkMobileDailyBriefPriorityItem = z.infer<typeof zTeamworkMobileDailyBriefPriorityItem>;

const zTeamworkMobileDailyBriefRiskBadge = z.object({
  kind: zTeamworkMobileDailyBriefRiskKind,
  severity: zTeamworkMobileDailyBriefRiskSeverity,
  count: z.number().int().positive(),
});
export type TeamworkMobileDailyBriefRiskBadge = z.infer<typeof zTeamworkMobileDailyBriefRiskBadge>;

const zTeamworkMobileDailyBriefCounts = z.object({
  overdueCount: z.number().int().nonnegative(),
  todayCount: z.number().int().nonnegative(),
  next7Count: z.number().int().nonnegative(),
  openTodoCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
  riskAlertCount: z.number().int().nonnegative(),
  blockingAlertCount: z.number().int().nonnegative(),
});
export type TeamworkMobileDailyBriefCounts = z.infer<typeof zTeamworkMobileDailyBriefCounts>;

export const zTeamworkMobileDailyBriefInput = z.strictObject({
  language: z.enum(['vi', 'en']).optional(),
  timeZone: zTimeZone.optional(),
});
export type TeamworkMobileDailyBriefInput = z.infer<typeof zTeamworkMobileDailyBriefInput>;

export const zTeamworkMobileDailyBriefResult = z.object({
  asOfDate: zLocalDate,
  timeZone: z.string(),
  language: z.enum(['vi', 'en']),
  aiState: zTeamworkMobileDailyBriefState,
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zTeamworkMobileDailyBriefCounts,
  topPriorities: z.array(zTeamworkMobileDailyBriefPriorityItem).max(TEAMWORK_MOBILE_DAILY_BRIEF_PRIORITIES_MAX),
  riskBadges: z.array(zTeamworkMobileDailyBriefRiskBadge).max(TEAMWORK_MOBILE_DAILY_BRIEF_RISKS_MAX),
  notesAvailable: z.boolean(),
  truncated: z.boolean(),
});
export type TeamworkMobileDailyBriefResult = z.infer<typeof zTeamworkMobileDailyBriefResult>;

// Wave 31C Slice 1 (#10093): Client Handover Pack & Project Retrospective contracts.
export const PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX = 20000;
export const PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX = 8000;
export const PROJECT_HANDOVER_PACK_ACTION_ITEMS_MAX = 50;
export const PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX = 300;
export const PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX = 120;
export const PROJECT_HANDOVER_PACK_LIST_LIMIT = 50;
export const PROJECT_HANDOVER_PACK_WIKI_TAG = 'project-retrospective';

export const zProjectHandoverPackKind = z.enum(['completion', 'retainer_end']);
export type ProjectHandoverPackKind = z.infer<typeof zProjectHandoverPackKind>;

export const zProjectHandoverPackStatus = z.enum(['draft', 'approved', 'published_to_portal']);
export type ProjectHandoverPackStatus = z.infer<typeof zProjectHandoverPackStatus>;

export const zProjectHandoverRetroActionItem = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_HANDOVER_PACK_ACTION_TITLE_MAX),
  owner: z.string().trim().max(PROJECT_HANDOVER_PACK_ACTION_OWNER_MAX).nullable().optional(),
  dueOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').nullable().optional(),
  createSop: z.boolean().optional(),
});
export type ProjectHandoverRetroActionItemInput = z.input<typeof zProjectHandoverRetroActionItem>;

export const zProjectHandoverRetroActionItemView = z.object({
  title: z.string(),
  owner: z.string().nullable(),
  dueOn: zLocalDate.nullable(),
  createSop: z.boolean(),
});
export type ProjectHandoverRetroActionItem = z.infer<typeof zProjectHandoverRetroActionItemView>;

export const zProjectHandoverSnapshotHours = z.object({
  totalLoggedHours: z.string(),
  billableHours: z.string(),
  nonBillableHours: z.string(),
  budgetHours: z.string().nullable(),
  hoursRemaining: z.string().nullable(),
  hoursUtilizationPct: z.string().nullable(),
});
export type ProjectHandoverSnapshotHours = z.infer<typeof zProjectHandoverSnapshotHours>;

export const zProjectHandoverSnapshotBudget = z.object({
  currency: zProjectBudgetCurrency,
  budgetAmount: z.string().nullable(),
  spentBillableAmount: z.string(),
  invoicedAmount: z.string(),
  remainingBudgetAmount: z.string().nullable(),
});
export type ProjectHandoverSnapshotBudget = z.infer<typeof zProjectHandoverSnapshotBudget>;

export const zProjectHandoverSnapshotRetainer = z.object({
  configured: z.boolean(),
  cadence: zProjectRetainerCadence.nullable(),
  periodKey: z.string().nullable(),
  startOn: zLocalDate.nullable(),
  endOn: zLocalDate.nullable(),
  hoursCap: z.string().nullable(),
  carryInHours: z.string(),
  effectiveCapHours: z.string().nullable(),
  usedBillableHours: z.string(),
  remainingHours: z.string().nullable(),
  overageHours: z.string(),
  burnPct: z.string().nullable(),
  burnStatus: zProjectRetainerBurnStatus.nullable(),
  renewalOn: zLocalDate.nullable(),
});
export type ProjectHandoverSnapshotRetainer = z.infer<typeof zProjectHandoverSnapshotRetainer>;

export const zProjectHandoverSnapshotMilestone = z.object({
  id: zId,
  name: z.string(),
  status: zProjectMilestoneStatus,
  dueOn: zLocalDate.nullable(),
  taskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  acceptedAt: z.string().nullable(),
  acceptanceCertificateCode: z.string().nullable(),
  acceptanceEnvelopeId: zId.nullable(),
});
export type ProjectHandoverSnapshotMilestone = z.infer<typeof zProjectHandoverSnapshotMilestone>;

export const zProjectHandoverSnapshotDeliverable = z.object({
  portalTaskId: zId,
  taskId: zId,
  title: z.string(),
  taskStatus: z.string().nullable(),
  approvalRequired: z.boolean(),
  latestVerdict: z.enum(['approved', 'changes_requested', 'comment']).nullable(),
});
export type ProjectHandoverSnapshotDeliverable = z.infer<typeof zProjectHandoverSnapshotDeliverable>;

export const zProjectHandoverSnapshotPortal = z.object({
  activeLinkId: zId.nullable(),
  activeLinkLabel: z.string().nullable(),
  deliverableCount: z.number().int().nonnegative(),
  approvalRequiredCount: z.number().int().nonnegative(),
  approvedDeliverableCount: z.number().int().nonnegative(),
  changesRequestedCount: z.number().int().nonnegative(),
  deliverables: z.array(zProjectHandoverSnapshotDeliverable),
});
export type ProjectHandoverSnapshotPortal = z.infer<typeof zProjectHandoverSnapshotPortal>;

export const zProjectHandoverSnapshotEsign = z.object({
  envelopeId: zId,
  linkedAt: z.string(),
  certificateCode: z.string().max(64).nullable(),
  signedAt: z.string().nullable(),
});
export type ProjectHandoverSnapshotEsign = z.infer<typeof zProjectHandoverSnapshotEsign>;

export const zProjectHandoverPackSnapshot = z.object({
  generatedAt: z.string(),
  kind: zProjectHandoverPackKind,
  project: z.object({
    id: zId,
    name: z.string(),
    status: zProjectStatus,
    billingMode: zProjectBillingMode.nullable(),
    startOn: zLocalDate.nullable(),
    targetOn: zLocalDate.nullable(),
  }),
  hours: zProjectHandoverSnapshotHours,
  budget: zProjectHandoverSnapshotBudget.nullable(),
  retainer: zProjectHandoverSnapshotRetainer.nullable(),
  milestones: z.array(zProjectHandoverSnapshotMilestone),
  portal: zProjectHandoverSnapshotPortal,
  internalMargin: zProjectMarginSummary.nullable(),
  esign: zProjectHandoverSnapshotEsign.nullable().optional(),
  snags: zProjectHandoverSnapshotSnags.optional(),
});
export type ProjectHandoverPackSnapshot = z.infer<typeof zProjectHandoverPackSnapshot>;

export const zProjectHandoverPack = z.object({
  id: zId,
  projectId: zId,
  kind: zProjectHandoverPackKind,
  status: zProjectHandoverPackStatus,
  snapshot: zProjectHandoverPackSnapshot,
  clientSummaryMd: z.string(),
  retroWhatWentWell: z.string(),
  retroWhatToImprove: z.string(),
  retroActionItems: z.array(zProjectHandoverRetroActionItemView),
  savedWikiNoteId: zId.nullable(),
  portalUpdateId: zId.nullable(),
  approvedBy: zId.nullable(),
  approvedByName: z.string().nullable(),
  approvedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectHandoverPack = z.infer<typeof zProjectHandoverPack>;

export const zProjectHandoverPackGenerateDraftInput = z.strictObject({
  projectId: zId,
  kind: zProjectHandoverPackKind.default('completion'),
  portalLinkId: zId.optional(),
});
export type ProjectHandoverPackGenerateDraftInput = z.input<typeof zProjectHandoverPackGenerateDraftInput>;

export const zProjectHandoverPackListInput = z.strictObject({
  projectId: zId,
  limit: z.number().int().min(1).max(PROJECT_HANDOVER_PACK_LIST_LIMIT).optional(),
});
export type ProjectHandoverPackListInput = z.input<typeof zProjectHandoverPackListInput>;

export const zProjectHandoverPackListResult = z.object({
  projectId: zId,
  canManage: z.boolean(),
  packs: z.array(zProjectHandoverPack),
});
export type ProjectHandoverPackListResult = z.infer<typeof zProjectHandoverPackListResult>;

export const zProjectHandoverPackGetInput = z.strictObject({
  projectId: zId,
  packId: zId,
});
export type ProjectHandoverPackGetInput = z.input<typeof zProjectHandoverPackGetInput>;

export const zProjectHandoverPackMutateResult = z.object({
  pack: zProjectHandoverPack,
  canManage: z.boolean(),
  openCriticalSnagCount: z.number().int().nonnegative().optional(),
});
export type ProjectHandoverPackMutateResult = z.infer<typeof zProjectHandoverPackMutateResult>;

export const zProjectHandoverPackUpdateFields = z.strictObject({
  projectId: zId,
  packId: zId,
  clientSummaryMd: z.string().max(PROJECT_HANDOVER_PACK_CLIENT_SUMMARY_MAX).optional(),
  retroWhatWentWell: z.string().max(PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX).optional(),
  retroWhatToImprove: z.string().max(PROJECT_HANDOVER_PACK_RETRO_TEXT_MAX).optional(),
  retroActionItems: z.array(zProjectHandoverRetroActionItem).max(PROJECT_HANDOVER_PACK_ACTION_ITEMS_MAX).optional(),
});

export const validProjectHandoverPackUpdateInput = (v: {
  clientSummaryMd?: string | undefined;
  retroWhatWentWell?: string | undefined;
  retroWhatToImprove?: string | undefined;
  retroActionItems?: readonly ProjectHandoverRetroActionItemInput[] | undefined;
}): boolean =>
  v.clientSummaryMd !== undefined ||
  v.retroWhatWentWell !== undefined ||
  v.retroWhatToImprove !== undefined ||
  v.retroActionItems !== undefined;

export const PROJECT_HANDOVER_PACK_UPDATE_ISSUE = {
  message: 'Provide at least one field to update',
  path: ['clientSummaryMd'],
};

export const zProjectHandoverPackUpdateInput = zProjectHandoverPackUpdateFields.refine(
  validProjectHandoverPackUpdateInput,
  PROJECT_HANDOVER_PACK_UPDATE_ISSUE,
);
export type ProjectHandoverPackUpdateInput = z.input<typeof zProjectHandoverPackUpdateInput>;

export const zProjectHandoverPackApproveInput = z.strictObject({
  projectId: zId,
  packId: zId,
});
export type ProjectHandoverPackApproveInput = z.input<typeof zProjectHandoverPackApproveInput>;

export const zProjectHandoverPackPublishToPortalInput = z.strictObject({
  projectId: zId,
  packId: zId,
  portalLinkId: zId.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  requireZeroCriticalSnags: z.boolean().optional(),
});
export type ProjectHandoverPackPublishToPortalInput = z.input<typeof zProjectHandoverPackPublishToPortalInput>;

export const zProjectHandoverPackPublishToPortalResult = z.object({
  pack: zProjectHandoverPack,
  portalUpdateId: zId,
  portalLinkId: zId,
  publishedAt: z.string(),
  openCriticalSnagCount: z.number().int().nonnegative().optional(),
});
export type ProjectHandoverPackPublishToPortalResult = z.infer<typeof zProjectHandoverPackPublishToPortalResult>;

export const zProjectHandoverPackSaveRetroToWikiInput = z.strictObject({
  projectId: zId,
  packId: zId,
  title: z.string().trim().min(1).max(NOTE_TITLE_MAX).optional(),
  docKind: z.enum(['note', 'sop']).optional(),
});
export type ProjectHandoverPackSaveRetroToWikiInput = z.input<typeof zProjectHandoverPackSaveRetroToWikiInput>;

export const zProjectHandoverPackSaveRetroToWikiResult = z.object({
  pack: zProjectHandoverPack,
  noteId: zId,
  revision: z.number().int().positive(),
  linkedToProject: z.boolean(),
});
export type ProjectHandoverPackSaveRetroToWikiResult = z.infer<typeof zProjectHandoverPackSaveRetroToWikiResult>;

// Wave 34A Slice 1 (#10620): Handover Pack <-> eSign Bridge contracts.
export const zProjectHandoverPackLinkEsignInput = z.strictObject({
  projectId: zId,
  packId: zId,
  envelopeId: zId,
});

export const zProjectHandoverPackLinkEsignResult = z.object({
  pack: zProjectHandoverPack,
  canManage: z.boolean(),
  envelopeId: zId,
  envelopeStatus: z.string().min(1).max(64),
});
export type ProjectHandoverPackLinkEsignResult = z.infer<typeof zProjectHandoverPackLinkEsignResult>;

export const zProjectHandoverPackSyncEsignInput = z.strictObject({
  projectId: zId,
  packId: zId,
});

export const zProjectHandoverPackSyncEsignResult = z.object({
  synced: z.boolean(),
  pack: zProjectHandoverPack,
  canManage: z.boolean(),
  envelopeId: zId,
  envelopeStatus: z.string().min(1).max(64),
  sealStatus: z.string().max(64).nullable(),
  certificateCode: z.string().max(64).nullable(),
  certificateVerifyPath: z.string().max(128).nullable(),
  signedAt: z.string().nullable(),
});
export type ProjectHandoverPackSyncEsignResult = z.infer<typeof zProjectHandoverPackSyncEsignResult>;

export const zProjectHandoverPackEsignStatusInput = z.strictObject({
  projectId: zId,
  packId: zId,
});

export const zProjectHandoverPackEsignStatusResult = z.object({
  projectId: zId,
  packId: zId,
  packStatus: zProjectHandoverPackStatus,
  signActive: z.boolean(),
  envelopeId: zId.nullable(),
  linkedAt: z.string().nullable(),
  envelopeStatus: z.string().max(64).nullable(),
  sealStatus: z.string().max(64).nullable(),
  certificateCode: z.string().max(64).nullable(),
  certificateVerifyPath: z.string().max(128).nullable(),
  signedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  declinedAt: z.string().nullable(),
  voidedAt: z.string().nullable(),
  expiredAt: z.string().nullable(),
  signedCount: z.number().int().min(0),
  totalSigners: z.number().int().min(0),
  canSync: z.boolean(),
  needsSync: z.boolean(),
  needsRelink: z.boolean(),
});
export type ProjectHandoverPackEsignStatusResult = z.infer<typeof zProjectHandoverPackEsignStatusResult>;

// Wave 31B Slice 1 (#10092): SOP Playbooks re-export.
export * from './projects-sop-playbooks.ts';

// Wave 31C Slice 3 (#10195): Metered @Vy Client Handover & Retrospective Drafter contracts.
export const zProjectHandoverVyFallbackReason = z.enum([
  'ai_off',
  'budget_exceeded',
  'unavailable',
  'leak_refused',
]);
export type ProjectHandoverVyFallbackReason = z.infer<typeof zProjectHandoverVyFallbackReason>;

export const zProjectHandoverVyAiState = z.enum([
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'failed',
  'leak_refused',
]);
export type ProjectHandoverVyAiState = z.infer<typeof zProjectHandoverVyAiState>;

export const zProjectHandoverPackVyDraftClientSummaryInput = z.strictObject({
  projectId: zId,
  packId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectHandoverPackVyDraftClientSummaryInput = z.input<typeof zProjectHandoverPackVyDraftClientSummaryInput>;

export const zProjectHandoverPackVyDraftClientSummaryResult = z.object({
  projectId: zId,
  packId: zId,
  locale: z.enum(['vi', 'en']),
  clientSummaryMd: z.string(),
  highlights: z.array(z.string()),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectHandoverVyAiState,
  fallbackReason: zProjectHandoverVyFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectHandoverPackVyDraftClientSummaryResult = z.infer<typeof zProjectHandoverPackVyDraftClientSummaryResult>;

export const zProjectHandoverPackVyDraftRetrospectiveInput = z.strictObject({
  projectId: zId,
  packId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectHandoverPackVyDraftRetrospectiveInput = z.input<typeof zProjectHandoverPackVyDraftRetrospectiveInput>;

export const zProjectHandoverPackVyRetroActionItemDraft = z.object({
  title: z.string(),
  owner: z.string().nullable(),
  dueDate: zLocalDate.nullable(),
  createSop: z.boolean(),
});
export type ProjectHandoverPackVyRetroActionItemDraft = z.infer<typeof zProjectHandoverPackVyRetroActionItemDraft>;

export const zProjectHandoverPackVyDraftRetrospectiveResult = z.object({
  projectId: zId,
  packId: zId,
  locale: z.enum(['vi', 'en']),
  retroWentWell: z.string(),
  retroImprove: z.string(),
  retroActionItems: z.array(zProjectHandoverPackVyRetroActionItemDraft),
  includedInternalMargin: z.boolean(),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectHandoverVyAiState,
  fallbackReason: zProjectHandoverVyFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectHandoverPackVyDraftRetrospectiveResult = z.infer<typeof zProjectHandoverPackVyDraftRetrospectiveResult>;

// Wave 32A Slice 1 (#10249, docs/plan/cross-app-deep-linking.md section 6 Wave 2A):
// CRM Quote/Deal -> Project Kickoff Engine contracts.
export const PROJECT_CRM_SOURCE_LOOKUP_MAX = 50;
export const PROJECT_CRM_QUOTE_SELECTED_LINES_MAX = 100;

export const zProjectCreateFromCrmQuoteFields = z.strictObject({
  quoteId: zId,
  salesOrderId: zId.optional(),
  name: zProjectName.optional(),
  description: zProjectDescription.nullable().optional(),
  ownerUserId: zId.optional(),
  memberUserIds: z.array(zId).max(200).optional(),
  visibility: zProjectVisibility.optional(),
  billingMode: zProjectBillingMode.optional(),
  templateId: zId.optional(),
  builtinKey: zBuiltinProjectTemplateKey.optional(),
  playbookId: zId.optional(),
  createMilestonesFromLines: z.boolean().optional(),
  createBudgetLinesFromQuote: z.boolean().optional(),
  selectedLineNos: z.array(z.number().int().min(1)).max(PROJECT_CRM_QUOTE_SELECTED_LINES_MAX).optional(),
  enableClientPortal: z.boolean().optional(),
  portalLabel: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine((s) => !s.includes('\u0000'), 'NUL is not allowed')
    .optional(),
  portalTokenHash: z.string().regex(/^[0-9a-f]{64}$/, 'SHA-256 hex token hash').optional(),
  startOn: zLocalDate.optional(),
  targetOn: zLocalDate.optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
  language: z.enum(['vi', 'en']).default('vi'),
  allowSentQuote: z.boolean().optional(),
});

export const zProjectCreateFromCrmQuoteInput = zProjectCreateFromCrmQuoteFields.superRefine((v, ctx) => {
  if (v.templateId !== undefined && v.builtinKey !== undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide at most one of templateId or builtinKey',
      path: ['templateId'],
    });
  }
  if (v.startOn !== undefined && v.targetOn !== undefined && v.startOn > v.targetOn) {
    ctx.addIssue({
      code: 'custom',
      message: 'startOn must be on or before targetOn',
      path: ['targetOn'],
    });
  }
  if (v.portalTokenHash !== undefined && v.enableClientPortal !== true) {
    ctx.addIssue({
      code: 'custom',
      message: 'portalTokenHash requires enableClientPortal = true',
      path: ['portalTokenHash'],
    });
  }
  if (v.enableClientPortal === true && v.portalTokenHash === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'enableClientPortal requires portalTokenHash generated at the RPC edge',
      path: ['portalTokenHash'],
    });
  }
});
export type ProjectCreateFromCrmQuoteInput = z.input<typeof zProjectCreateFromCrmQuoteInput>;

export const zProjectCreateFromCrmQuoteResult = z.object({
  projectId: zId,
  name: z.string(),
  crmQuoteId: zId,
  crmDealId: zId,
  crmSalesOrderId: zId.nullable(),
  clientPartyId: zId,
  budgetAmount: z.string().nullable(),
  budgetCurrency: zProjectBudgetCurrency,
  taskIds: z.array(zId),
  createdMilestonesCount: z.number().int().nonnegative(),
  createdBudgetLinesCount: z.number().int().nonnegative(),
  playbookRunId: zId.nullable(),
  playbookTasksCreatedCount: z.number().int().nonnegative(),
  portalLinkId: zId.nullable(),
});
export type ProjectCreateFromCrmQuoteResult = z.infer<typeof zProjectCreateFromCrmQuoteResult>;

export const zProjectByCrmSourceInput = z
  .strictObject({
    quoteIds: z.array(zId).max(PROJECT_CRM_SOURCE_LOOKUP_MAX).optional(),
    dealIds: z.array(zId).max(PROJECT_CRM_SOURCE_LOOKUP_MAX).optional(),
  })
  .superRefine((v, ctx) => {
    const total = (v.quoteIds?.length ?? 0) + (v.dealIds?.length ?? 0);
    if (total === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide at least one quoteId or dealId',
        path: ['quoteIds'],
      });
    } else if (total > PROJECT_CRM_SOURCE_LOOKUP_MAX) {
      ctx.addIssue({
        code: 'custom',
        message: `Provide at most ${PROJECT_CRM_SOURCE_LOOKUP_MAX} quoteIds and dealIds combined`,
        path: ['quoteIds'],
      });
    }
  });
export type ProjectByCrmSourceInput = z.input<typeof zProjectByCrmSourceInput>;

export const zProjectByCrmSourceItem = z.object({
  id: zId,
  name: z.string(),
  status: zProjectStatus,
  crmQuoteId: zId.nullable(),
  crmDealId: zId.nullable(),
  crmSalesOrderId: zId.nullable(),
  createdAt: z.string(),
});
export type ProjectByCrmSourceItem = z.infer<typeof zProjectByCrmSourceItem>;

export const zProjectByCrmSourceResult = z.object({
  projects: z.array(zProjectByCrmSourceItem),
});
export type ProjectByCrmSourceResult = z.infer<typeof zProjectByCrmSourceResult>;

// Wave 32D Slice 3 (#10296): Metered @Vy Bulk Triage Helper on Multi-Select Bar contracts.
export const PROJECT_BULK_TRIAGE_SUGGESTED_LABELS_MAX = 5;
export const PROJECT_BULK_TRIAGE_REASON_MAX = 400;
export const PROJECT_BULK_TRIAGE_MIXED_WARNING_MAX = 240;

export const PROJECT_BULK_TRIAGE_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'failed',
  'refused',
] as const;
export const zProjectBulkTriageAiState = z.enum(PROJECT_BULK_TRIAGE_AI_STATES);
export type ProjectBulkTriageAiState = z.infer<typeof zProjectBulkTriageAiState>;

export const PROJECT_BULK_TRIAGE_FALLBACK_REASONS = [
  'ai_off',
  'paused',
  'budget_exceeded',
  'busy',
  'refused',
  'unavailable',
] as const;
export const zProjectBulkTriageFallbackReason = z.enum(PROJECT_BULK_TRIAGE_FALLBACK_REASONS);
export type ProjectBulkTriageFallbackReason = z.infer<typeof zProjectBulkTriageFallbackReason>;

export const zProjectBulkTriageSuggestFields = z.strictObject({
  projectId: zId,
  taskIds: z.array(zId).min(1).max(PROJECT_BULK_UPDATE_MAX_TASKS),
  locale: z.enum(['vi', 'en']).optional(),
});

export const zProjectBulkTriageSuggestInput = zProjectBulkTriageSuggestFields.refine(
  uniqueBulkTaskIds,
  PROJECT_TASK_BULK_UPDATE_UNIQUE_IDS_ISSUE,
);
export type ProjectBulkTriageSuggestInput = z.input<typeof zProjectBulkTriageSuggestInput>;

export const zProjectBulkTriageProposal = z.strictObject({
  columnId: zId.nullable(),
  priority: zProjectTaskPriority.nullable(),
  issueType: zProjectTaskIssueType.nullable(),
  assigneePositionId: zId.nullable(),
  milestoneId: zId.nullable(),
  cycleId: zId.nullable(),
  addLabelIds: z.array(zId).max(PROJECT_BULK_TRIAGE_SUGGESTED_LABELS_MAX),
  reason: z.string().min(1).max(PROJECT_BULK_TRIAGE_REASON_MAX),
  mixedTaskWarning: z.string().max(PROJECT_BULK_TRIAGE_MIXED_WARNING_MAX).nullable(),
});
export type ProjectBulkTriageProposal = z.infer<typeof zProjectBulkTriageProposal>;

export const zProjectBulkTriageSuggestResult = z.strictObject({
  projectId: zId,
  taskCount: z.number().int().min(1).max(PROJECT_BULK_UPDATE_MAX_TASKS),
  checkedOutCount: z.number().int().min(0).max(PROJECT_BULK_UPDATE_MAX_TASKS),
  locale: z.enum(['vi', 'en']),
  proposal: zProjectBulkTriageProposal,
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectBulkTriageAiState,
  fallbackReason: zProjectBulkTriageFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectBulkTriageSuggestResult = z.infer<typeof zProjectBulkTriageSuggestResult>;

// Wave 32C Slice 3 (#10308): Metered @Vy Project Expense Cost & Receipt Auditor contracts.
export const EXPENSE_AUDIT_OVERDUE_DAYS = 7;
export const PROJECT_EXPENSE_COST_AUDIT_MAX_ROWS = 500;
export const PROJECT_EXPENSE_COST_AUDIT_FLAGGED_MAX = 25;

export const zProjectExpenseCostAuditFlagCode = z.enum([
  'OVERDUE_UNBOOKED_VOUCHER',
  'OVERDUE_UNBILLED_PASSTHROUGH',
  'REJECTED_OR_FAILED_VOUCHER',
  'UNBOOKED_EXPENSES_PENDING',
  'UNBILLED_PASSTHROUGH_PENDING',
  'BUDGET_OVER_100',
  'BUDGET_WARNING_80',
  'NEGATIVE_MARGIN',
  'MISSING_VENDOR_OR_NOTE',
  'UNCONFIGURED_COST_RATE',
]);
export type ProjectExpenseCostAuditFlagCode = z.infer<typeof zProjectExpenseCostAuditFlagCode>;

export const zProjectExpenseCostAuditSeverity = z.enum(['critical', 'warn', 'info']);
export type ProjectExpenseCostAuditSeverity = z.infer<typeof zProjectExpenseCostAuditSeverity>;

export const zProjectExpenseCostAuditRiskLevel = z.enum(['critical', 'warn', 'healthy']);
export type ProjectExpenseCostAuditRiskLevel = z.infer<typeof zProjectExpenseCostAuditRiskLevel>;

export const zProjectExpenseCostAuditActionKind = z.enum([
  'propose_finance_voucher',
  'reset_rejected_proposal',
  'create_passthrough_invoice',
  'review_budget_margin',
  'complete_expense_details',
  'configure_cost_rate',
  'keep_monitoring',
]);
export type ProjectExpenseCostAuditActionKind = z.infer<typeof zProjectExpenseCostAuditActionKind>;

export const zProjectExpenseCostAuditAiState = z.enum([
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'refused',
  'unavailable',
]);
export type ProjectExpenseCostAuditAiState = z.infer<typeof zProjectExpenseCostAuditAiState>;

export const zProjectExpenseCostAuditFallbackReason = z.enum([
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'refused',
  'unavailable',
]);
export type ProjectExpenseCostAuditFallbackReason = z.infer<typeof zProjectExpenseCostAuditFallbackReason>;

export const zProjectExpenseCostAuditInput = z.strictObject({
  projectId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectExpenseCostAuditInput = z.input<typeof zProjectExpenseCostAuditInput>;

export const zProjectExpenseCostAuditMetrics = z.object({
  currency: zProjectBudgetCurrency,
  totalExpenseCount: z.number().int().nonnegative(),
  scannedExpenseCount: z.number().int().nonnegative(),
  totalExpenseAmount: z.string(),
  unbookedCount: z.number().int().nonnegative(),
  unbookedAmount: z.string(),
  overdueUnbookedCount: z.number().int().nonnegative(),
  overdueUnbookedAmount: z.string(),
  pendingApprovalCount: z.number().int().nonnegative(),
  pendingApprovalAmount: z.string(),
  postedCount: z.number().int().nonnegative(),
  postedAmount: z.string(),
  rejectedOrFailedCount: z.number().int().nonnegative(),
  rejectedOrFailedAmount: z.string(),
  billableCount: z.number().int().nonnegative(),
  billableAmount: z.string(),
  unbilledPassthroughCount: z.number().int().nonnegative(),
  unbilledPassthroughAmount: z.string(),
  overdueUnbilledPassthroughCount: z.number().int().nonnegative(),
  overdueUnbilledPassthroughAmount: z.string(),
  billedPassthroughCount: z.number().int().nonnegative(),
  billedPassthroughAmount: z.string(),
  missingVendorOrNoteCount: z.number().int().nonnegative(),
  billingMode: zProjectBillingMode.nullable(),
  budgetAmount: z.string().nullable(),
  budgetHours: z.string().nullable(),
  budgetUsedPct: z.string().nullable(),
  laborCostAmount: z.string(),
  totalActualCostAmount: z.string(),
  netMarginAmount: z.string().nullable(),
  marginPct: z.string().nullable(),
  loggedHoursWithoutCostRate: z.string(),
  hasUnconfiguredCostRate: z.boolean(),
});
export type ProjectExpenseCostAuditMetrics = z.infer<typeof zProjectExpenseCostAuditMetrics>;

export const zProjectExpenseCostAuditFlag = z.object({
  code: zProjectExpenseCostAuditFlagCode,
  severity: zProjectExpenseCostAuditSeverity,
  count: z.number().int().nonnegative(),
  amount: z.string().nullable(),
});
export type ProjectExpenseCostAuditFlag = z.infer<typeof zProjectExpenseCostAuditFlag>;

export const zProjectExpenseCostAuditFlaggedItem = z.object({
  expenseId: zId,
  title: z.string(),
  category: zProjectExpenseCategory,
  amount: z.string(),
  currency: zProjectBudgetCurrency,
  incurredOn: zLocalDate,
  daysSinceIncurred: z.number().int().nonnegative(),
  vendorName: z.string().nullable(),
  hasNote: z.boolean(),
  billableToClient: z.boolean(),
  billedAt: z.string().nullable(),
  effectiveVoucherStatus: zProjectExpenseLiveFinanceStatusItem.shape.effectiveVoucherStatus,
  voucherVoided: z.boolean(),
  flagCodes: z.array(zProjectExpenseCostAuditFlagCode),
});
export type ProjectExpenseCostAuditFlaggedItem = z.infer<typeof zProjectExpenseCostAuditFlaggedItem>;

export const zProjectExpenseCostAuditRecommendedAction = z.object({
  kind: zProjectExpenseCostAuditActionKind,
  priority: z.enum(['high', 'medium', 'low']),
  flagCode: zProjectExpenseCostAuditFlagCode.nullable(),
  citedExpenseIds: z.array(zId),
  label: z.string(),
  rationale: z.string(),
});
export type ProjectExpenseCostAuditRecommendedAction = z.infer<typeof zProjectExpenseCostAuditRecommendedAction>;

export const zProjectExpenseCostAuditResult = z.object({
  projectId: zId,
  projectName: z.string(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  financeEnabled: z.boolean(),
  truncated: z.boolean(),
  overallRisk: zProjectExpenseCostAuditRiskLevel,
  metrics: zProjectExpenseCostAuditMetrics,
  flags: z.array(zProjectExpenseCostAuditFlag),
  flaggedItems: z.array(zProjectExpenseCostAuditFlaggedItem),
  summary: z.string(),
  highlights: z.array(z.string()),
  recommendedActions: z.array(zProjectExpenseCostAuditRecommendedAction),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectExpenseCostAuditAiState,
  fallbackReason: zProjectExpenseCostAuditFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectExpenseCostAuditResult = z.infer<typeof zProjectExpenseCostAuditResult>;

// Wave 32A Slice 3 (#10315, docs/plan/cross-app-deep-linking.md section 6 Wave 2A):
// Metered @Vy Scope-to-Plan Kickoff Advisor contracts.
export const PROJECT_CRM_KICKOFF_PLAN_LINES_MAX = 30;
export const PROJECT_CRM_KICKOFF_PLAN_MILESTONES_MAX = 12;
export const PROJECT_CRM_KICKOFF_PLAN_TASKS_PER_MILESTONE_MAX = 4;
export const PROJECT_CRM_KICKOFF_PLAN_TOTAL_TASKS_MAX = 36;
export const PROJECT_CRM_KICKOFF_PLAN_RISKS_MAX = 6;
export const PROJECT_CRM_KICKOFF_PLAN_ONBOARDING_MAX = 8;
export const PROJECT_CRM_KICKOFF_PLAN_EXISTING_MILESTONES_MAX = 50;

export const PROJECT_CRM_KICKOFF_PLAN_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
  'failed',
  'forbidden',
] as const;
export type ProjectCrmKickoffPlanAiState = (typeof PROJECT_CRM_KICKOFF_PLAN_AI_STATES)[number];
export const zProjectCrmKickoffPlanAiState = z.enum(PROJECT_CRM_KICKOFF_PLAN_AI_STATES);

export const PROJECT_CRM_KICKOFF_PLAN_FALLBACK_REASONS = [
  'ai_off',
  'paused',
  'budget',
  'busy',
  'refused',
  'empty',
  'failed',
  'forbidden',
] as const;
export type ProjectCrmKickoffPlanFallbackReason = (typeof PROJECT_CRM_KICKOFF_PLAN_FALLBACK_REASONS)[number];
export const zProjectCrmKickoffPlanFallbackReason = z.enum(PROJECT_CRM_KICKOFF_PLAN_FALLBACK_REASONS);

export const PROJECT_CRM_KICKOFF_PLAN_RISK_SEVERITIES = ['low', 'medium', 'high'] as const;
export type ProjectCrmKickoffPlanRiskSeverity = (typeof PROJECT_CRM_KICKOFF_PLAN_RISK_SEVERITIES)[number];
export const zProjectCrmKickoffPlanRiskSeverity = z.enum(PROJECT_CRM_KICKOFF_PLAN_RISK_SEVERITIES);

export const zProjectCrmKickoffPlanSourceInput = z
  .strictObject({
    projectId: zId.optional(),
    quoteId: zId.optional(),
    selectedLineNos: z.array(z.number().int().min(1)).max(PROJECT_CRM_QUOTE_SELECTED_LINES_MAX).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.projectId === undefined && v.quoteId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide at least one of projectId or quoteId',
        path: ['projectId'],
      });
    }
  });
export type ProjectCrmKickoffPlanSourceInput = z.input<typeof zProjectCrmKickoffPlanSourceInput>;

export const zProjectCrmKickoffPlanInput = z
  .strictObject({
    projectId: zId.optional(),
    quoteId: zId.optional(),
    selectedLineNos: z.array(z.number().int().min(1)).max(PROJECT_CRM_QUOTE_SELECTED_LINES_MAX).optional(),
    language: z.enum(['vi', 'en']).default('vi'),
  })
  .superRefine((v, ctx) => {
    if (v.projectId === undefined && v.quoteId === undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide at least one of projectId or quoteId',
        path: ['projectId'],
      });
    }
  });
export type ProjectCrmKickoffPlanInput = z.input<typeof zProjectCrmKickoffPlanInput>;

export const zProjectCrmKickoffPlanTask = z.object({
  title: z.string().trim().min(1).max(PROJECT_TASK_TITLE_MAX),
  description: z.string().trim().max(1000).nullable(),
  priority: zProjectTaskPriority,
  dueOffsetDays: z.number().int().min(0).max(365),
});
export type ProjectCrmKickoffPlanTask = z.infer<typeof zProjectCrmKickoffPlanTask>;

export const zProjectCrmKickoffPlanMilestone = z.object({
  name: z.string().trim().min(1).max(PROJECT_MILESTONE_NAME_MAX),
  description: z.string().trim().max(PROJECT_MILESTONE_DESCRIPTION_MAX).nullable(),
  targetOffsetDays: z.number().int().min(0).max(365),
  billableAmount: zProjectMilestoneBillableAmount.nullable(),
  billingCurrency: zProjectBudgetCurrency,
  sourceLineNos: z.array(z.number().int().min(1)).min(1).max(PROJECT_CRM_KICKOFF_PLAN_LINES_MAX),
  tasks: z.array(zProjectCrmKickoffPlanTask).min(1).max(PROJECT_CRM_KICKOFF_PLAN_TASKS_PER_MILESTONE_MAX),
});
export type ProjectCrmKickoffPlanMilestone = z.infer<typeof zProjectCrmKickoffPlanMilestone>;

export const zProjectCrmKickoffPlanRisk = z.object({
  title: z.string().trim().min(1).max(160),
  severity: zProjectCrmKickoffPlanRiskSeverity,
  mitigation: z.string().trim().min(1).max(360),
});
export type ProjectCrmKickoffPlanRisk = z.infer<typeof zProjectCrmKickoffPlanRisk>;

export const zProjectCrmKickoffPlanPlaybookRecommendation = z.object({
  playbookId: zId,
  name: z.string(),
  cadence: z.string(),
  stepCount: z.number().int().nonnegative(),
  reason: z.string().trim().min(1).max(280),
});
export type ProjectCrmKickoffPlanPlaybookRecommendation = z.infer<
  typeof zProjectCrmKickoffPlanPlaybookRecommendation
>;

export const zProjectCrmKickoffPlanResult = z.object({
  projectId: zId.nullable(),
  quoteId: zId,
  quoteNumber: z.string(),
  dealId: zId,
  clientName: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  language: z.enum(['vi', 'en']),
  asOfDate: zLocalDate,
  aiState: zProjectCrmKickoffPlanAiState,
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: zProjectCrmKickoffPlanFallbackReason.optional(),
  tainted: z.boolean(),
  humanApprovalRequired: z.literal(true),
  truncatedLinesCount: z.number().int().nonnegative(),
  existingMilestoneNames: z.array(z.string()).max(PROJECT_CRM_KICKOFF_PLAN_EXISTING_MILESTONES_MAX),
  summary: z.string(),
  milestones: z.array(zProjectCrmKickoffPlanMilestone).max(PROJECT_CRM_KICKOFF_PLAN_MILESTONES_MAX),
  kickoffRisks: z.array(zProjectCrmKickoffPlanRisk).max(PROJECT_CRM_KICKOFF_PLAN_RISKS_MAX),
  onboardingChecklist: z.array(z.string()).max(PROJECT_CRM_KICKOFF_PLAN_ONBOARDING_MAX),
  recommendedPlaybook: zProjectCrmKickoffPlanPlaybookRecommendation.nullable(),
});
export type ProjectCrmKickoffPlanResult = z.infer<typeof zProjectCrmKickoffPlanResult>;

// Wave 33D Slice 1 (#10397): Weekly Timesheet Matrix, Approval, Direct Finance Draft & HR CTV Payout Engine.
export const PROJECT_TIME_APPROVAL_DECISIONS = ['approve', 'reject_to_draft'] as const;
export type ProjectTimeApprovalDecision = (typeof PROJECT_TIME_APPROVAL_DECISIONS)[number];
export const zProjectTimeApprovalDecision = z.enum(PROJECT_TIME_APPROVAL_DECISIONS);

export const PROJECT_TIME_INVOICE_GROUP_MODES = ['task', 'entry'] as const;
export type ProjectTimeInvoiceGroupMode = (typeof PROJECT_TIME_INVOICE_GROUP_MODES)[number];
export const zProjectTimeInvoiceGroupMode = z.enum(PROJECT_TIME_INVOICE_GROUP_MODES);

export const PROJECT_TIME_HR_RATE_SOURCES = ['cost_rate', 'hourly_rate', 'override'] as const;
export type ProjectTimeHrRateSource = (typeof PROJECT_TIME_HR_RATE_SOURCES)[number];
export const zProjectTimeHrRateSource = z.enum(PROJECT_TIME_HR_RATE_SOURCES);

export const PROJECT_TIME_HR_COST_FUNCTIONS = ['admin', 'sales', 'production', 'overhead', 'construction'] as const;
export type ProjectTimeHrCostFunction = (typeof PROJECT_TIME_HR_COST_FUNCTIONS)[number];
export const zProjectTimeHrCostFunction = z.enum(PROJECT_TIME_HR_COST_FUNCTIONS);

export const PROJECT_TIME_HR_PAYMENT_METHODS = ['bank', 'cash'] as const;
export type ProjectTimeHrPaymentMethod = (typeof PROJECT_TIME_HR_PAYMENT_METHODS)[number];
export const zProjectTimeHrPaymentMethod = z.enum(PROJECT_TIME_HR_PAYMENT_METHODS);

export const zProjectTimeFinanceLiveStatus = z.object({
  draftId: zId,
  state: z.string(),
  total: z.string().nullable(),
  invoiceNumber: z.string().nullable(),
});
export type ProjectTimeFinanceLiveStatus = z.infer<typeof zProjectTimeFinanceLiveStatus>;

export const zProjectTimeHrPayoutLiveStatus = z.object({
  payoutId: zId,
  status: z.enum(['draft', 'approved', 'paid', 'void', 'unknown']),
});
export type ProjectTimeHrPayoutLiveStatus = z.infer<typeof zProjectTimeHrPayoutLiveStatus>;

export const zProjectTimeWeeklyGridInput = z.strictObject({
  weekStartOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date'),
  userId: zId.optional(),
  projectId: zId.optional(),
  approvalStatus: zProjectTimeApprovalStatus.optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});
export type ProjectTimeWeeklyGridInput = z.input<typeof zProjectTimeWeeklyGridInput>;

export const zProjectTimeWeeklyGridEntry = zProjectTimeEntry.extend({
  approvalStatus: zProjectTimeApprovalStatus,
  submittedAt: z.string().nullable(),
  submittedBy: zId.nullable(),
  approvedAt: z.string().nullable(),
  approvedBy: zId.nullable(),
  rejectionNote: z.string().nullable(),
  financeDraftId: zId.nullable(),
  financeHandoffAt: z.string().nullable(),
  hrContractorPayoutId: zId.nullable(),
  hrPayoutHandoffAt: z.string().nullable(),
  financeLiveStatus: zProjectTimeFinanceLiveStatus.nullable(),
  hrLiveStatus: zProjectTimeHrPayoutLiveStatus.nullable(),
});
export type ProjectTimeWeeklyGridEntry = z.infer<typeof zProjectTimeWeeklyGridEntry>;

export const zProjectTimeWeeklyGridCell = z.object({
  date: zLocalDate,
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  entries: z.array(zProjectTimeWeeklyGridEntry),
});
export type ProjectTimeWeeklyGridCell = z.infer<typeof zProjectTimeWeeklyGridCell>;

export const zProjectTimeWeeklyGridRow = z.object({
  projectId: zId,
  projectName: z.string(),
  projectCurrency: zProjectBudgetCurrency,
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  canManageProject: z.boolean(),
  days: z.array(zProjectTimeWeeklyGridCell).length(7),
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
  billableAmount: zProjectTimeMoneyTotal,
  laborCostAmount: zProjectExpenseNonNegMoney.nullable(),
});
export type ProjectTimeWeeklyGridRow = z.infer<typeof zProjectTimeWeeklyGridRow>;

export const zProjectTimeWeeklyGridDayTotal = z.object({
  date: zLocalDate,
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
  entryCount: z.number().int().nonnegative(),
});
export type ProjectTimeWeeklyGridDayTotal = z.infer<typeof zProjectTimeWeeklyGridDayTotal>;

export const zProjectTimeWeeklyGridTotals = z.object({
  entryCount: z.number().int().nonnegative(),
  draftCount: z.number().int().nonnegative(),
  submittedCount: z.number().int().nonnegative(),
  approvedCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  billedCount: z.number().int().nonnegative(),
  hrHandedOffCount: z.number().int().nonnegative(),
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  nonBillableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
  nonBillableHours: z.string(),
  currency: zProjectBudgetCurrency.nullable(),
  mixedCurrency: z.boolean(),
  billableAmount: zProjectTimeMoneyTotal.nullable(),
  laborCostAmount: zProjectExpenseNonNegMoney.nullable(),
});
export type ProjectTimeWeeklyGridTotals = z.infer<typeof zProjectTimeWeeklyGridTotals>;

export const zProjectTimeWeeklyGridResult = z.object({
  weekStartOn: zLocalDate,
  weekEndOn: zLocalDate,
  days: z.array(zLocalDate).length(7),
  timeZone: zTimeZone,
  userId: zId,
  userDisplayName: z.string().nullable(),
  projectId: zId.nullable(),
  financeEnabled: z.boolean(),
  hrEnabled: z.boolean(),
  truncated: z.boolean(),
  rows: z.array(zProjectTimeWeeklyGridRow),
  dayTotals: z.array(zProjectTimeWeeklyGridDayTotal).length(7),
  totals: zProjectTimeWeeklyGridTotals,
});
export type ProjectTimeWeeklyGridResult = z.infer<typeof zProjectTimeWeeklyGridResult>;

export function validProjectTimeBatchSubmitInput(v: {
  entryIds?: readonly string[] | undefined;
  weekStartOn?: string | undefined;
}): boolean {
  const hasIds = v.entryIds !== undefined;
  const hasWeek = v.weekStartOn !== undefined;
  return hasIds !== hasWeek;
}

export const PROJECT_TIME_BATCH_SUBMIT_ISSUE = {
  message: 'Provide exactly one of entryIds or weekStartOn',
} as const;

export const zProjectTimeBatchSubmitFields = z.strictObject({
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX).optional(),
  weekStartOn: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  projectId: zId.optional(),
  timeZone: zTimeZone.default(DEFAULT_TIME_ZONE),
});

export const zProjectTimeBatchSubmitInput = zProjectTimeBatchSubmitFields.refine(
  validProjectTimeBatchSubmitInput,
  PROJECT_TIME_BATCH_SUBMIT_ISSUE,
);
export type ProjectTimeBatchSubmitInput = z.input<typeof zProjectTimeBatchSubmitInput>;

export const zProjectTimeBatchSubmitResult = z.object({
  submittedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
  submittedAt: z.string().nullable(),
});
export type ProjectTimeBatchSubmitResult = z.infer<typeof zProjectTimeBatchSubmitResult>;

export const zProjectTimeBatchApproveInput = z.strictObject({
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX),
  decision: zProjectTimeApprovalDecision,
  note: z.string().trim().max(PROJECT_TIME_REJECTION_NOTE_MAX).nullable().optional(),
});
export type ProjectTimeBatchApproveInput = z.input<typeof zProjectTimeBatchApproveInput>;

export const zProjectTimeBatchApproveResult = z.object({
  decision: zProjectTimeApprovalDecision,
  updatedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
  decidedAt: z.string(),
});
export type ProjectTimeBatchApproveResult = z.infer<typeof zProjectTimeBatchApproveResult>;

export const zProjectTimeCreateFinanceInvoiceDraftInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX),
  vatRate: zProjectMilestoneVatRate.default('8%'),
  clientPartyId: zId.nullable().optional(),
  invoiceRef: z.string().trim().max(PROJECT_TIME_INVOICE_REF_MAX).nullable().optional(),
  exchangeRate: zExchangeRate.nullable().optional(),
  invoiceDate: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  legalEntityId: zId.nullable().optional(),
  groupBy: zProjectTimeInvoiceGroupMode.default('task'),
});
export type ProjectTimeCreateFinanceInvoiceDraftInput = z.input<
  typeof zProjectTimeCreateFinanceInvoiceDraftInput
>;

export const zProjectTimeCreateFinanceInvoiceDraftResult = z.object({
  projectId: zId,
  financeDraftId: zId,
  financeDraftState: z.string(),
  financeDraftTotal: z.string(),
  invoiceRef: z.string(),
  billedAt: z.string(),
  financeHandoffAt: z.string(),
  entryCount: z.number().int().positive(),
  entryIds: z.array(zId),
  totalMinutes: z.number().int().positive(),
  totalHours: z.string(),
  currency: zProjectBudgetCurrency,
  totalNativeAmount: zProjectTimeMoneyTotal,
  totalVndAmount: z.string(),
  appliedExchangeRate: z.string().nullable(),
  lineCount: z.number().int().positive(),
});
export type ProjectTimeCreateFinanceInvoiceDraftResult = z.infer<
  typeof zProjectTimeCreateFinanceInvoiceDraftResult
>;

export const zProjectTimeUnmarkFinanceDraftInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX),
});
export type ProjectTimeUnmarkFinanceDraftInput = z.infer<typeof zProjectTimeUnmarkFinanceDraftInput>;

export const zProjectTimeUnmarkFinanceDraftResult = z.object({
  projectId: zId,
  unmarkedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
  unlinkedDraftIds: z.array(zId),
});
export type ProjectTimeUnmarkFinanceDraftResult = z.infer<typeof zProjectTimeUnmarkFinanceDraftResult>;

export const zProjectTimeHandoffHrContractorPayoutInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX),
  contractorId: zId,
  payoutDate: zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date').optional(),
  costFunction: zProjectTimeHrCostFunction.default('production'),
  paymentMethod: zProjectTimeHrPaymentMethod.default('bank'),
  rateSource: zProjectTimeHrRateSource.default('cost_rate'),
  overrideHourlyRate: zProjectCostRate.nullable().optional(),
  exchangeRate: zExchangeRate.nullable().optional(),
  description: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((v) => !v.includes('\u0000'), 'Must not contain NUL bytes')
    .optional(),
  notes: z
    .string()
    .trim()
    .max(1000)
    .refine((v) => !v.includes('\u0000'), 'Must not contain NUL bytes')
    .nullable()
    .optional(),
});
export type ProjectTimeHandoffHrContractorPayoutInput = z.input<
  typeof zProjectTimeHandoffHrContractorPayoutInput
>;

export const zProjectTimeHandoffHrContractorPayoutResult = z.object({
  projectId: zId,
  contractorId: zId,
  userId: zId,
  hrContractorPayoutId: zId,
  payoutStatus: z.string(),
  payoutDate: zLocalDate,
  hrPayoutHandoffAt: z.string(),
  entryCount: z.number().int().positive(),
  entryIds: z.array(zId),
  totalMinutes: z.number().int().positive(),
  totalHours: z.string(),
  currency: zProjectBudgetCurrency,
  rateSource: zProjectTimeHrRateSource,
  totalNativeAmount: zProjectTimeMoneyTotal,
  grossAmount: z.string(),
  pitRate: z.string(),
  pitAmount: z.string(),
  netAmount: z.string(),
  exemptionCommitmentId: zId.nullable(),
  splitPaymentWarning: z.boolean(),
  appliedExchangeRate: z.string().nullable(),
});
export type ProjectTimeHandoffHrContractorPayoutResult = z.infer<
  typeof zProjectTimeHandoffHrContractorPayoutResult
>;

export const zProjectTimeUnmarkHrPayoutInput = z.strictObject({
  projectId: zId,
  entryIds: z.array(zId).min(1).max(PROJECT_TIMESHEET_BATCH_MAX),
});
export type ProjectTimeUnmarkHrPayoutInput = z.infer<typeof zProjectTimeUnmarkHrPayoutInput>;

export const zProjectTimeUnmarkHrPayoutResult = z.object({
  projectId: zId,
  unmarkedCount: z.number().int().nonnegative(),
  entryIds: z.array(zId),
  unlinkedPayoutIds: z.array(zId),
});
export type ProjectTimeUnmarkHrPayoutResult = z.infer<typeof zProjectTimeUnmarkHrPayoutResult>;

// Wave 33A Slice 1 (#10399, docs/plan/cross-app-deep-linking.md section 3 Gap 4 & section 6 Wave 2B):
// Customer 360 Projects summary (projects.project.by_party) and Post-Handover Email sequence enrollment options.
export const PROJECT_BY_PARTY_LIMIT_DEFAULT = 10;
export const PROJECT_BY_PARTY_LIMIT_MAX = 20;

export const PROJECT_PARTY_HANDOVER_STATUSES = [
  'none',
  'draft',
  'approved',
  'published_to_portal',
] as const;
export type ProjectPartyHandoverStatus = (typeof PROJECT_PARTY_HANDOVER_STATUSES)[number];
export const zProjectPartyHandoverStatus = z.enum(PROJECT_PARTY_HANDOVER_STATUSES);

export const zProjectByPartyInput = z.strictObject({
  partyId: zId,
  limit: z.number().int().min(1).max(PROJECT_BY_PARTY_LIMIT_MAX).default(PROJECT_BY_PARTY_LIMIT_DEFAULT),
  includeArchived: z.boolean().default(false),
});
export type ProjectByPartyInput = z.input<typeof zProjectByPartyInput>;

export const zProjectByPartyStatusCounts = z.strictObject({
  active: z.number().int().nonnegative(),
  onHold: z.number().int().nonnegative(),
  done: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
});
export type ProjectByPartyStatusCounts = z.infer<typeof zProjectByPartyStatusCounts>;

// Zero-leak compact project card for Customer 360 panels (CS Inbox, CRM Contact/Company):
// never includes budgetAmount, budgetHours, defaultHourlyCostRate, margin, description,
// internal notes, allowedEmails, portalTokenHash, retro fields, or client contact PII.
export const zProjectByPartyItem = z.strictObject({
  id: zId,
  name: z.string(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  healthStatus: zProjectHealthStatus.nullable(),
  startOn: zLocalDate.nullable(),
  targetOn: zLocalDate.nullable(),
  nextDueOn: zLocalDate.nullable(),
  isOverdue: z.boolean(),
  progressPct: z.number().int().min(0).max(100),
  taskCount: z.number().int().nonnegative(),
  openTaskCount: z.number().int().nonnegative(),
  doneTaskCount: z.number().int().nonnegative(),
  overdueTaskCount: z.number().int().nonnegative(),
  milestoneCount: z.number().int().nonnegative(),
  completedMilestoneCount: z.number().int().nonnegative(),
  hasLivePortal: z.boolean(),
  livePortalLinkCount: z.number().int().nonnegative(),
  pendingPortalDocCount: z.number().int().nonnegative(),
  awaitingReviewPortalDocCount: z.number().int().nonnegative(),
  overduePortalDocCount: z.number().int().nonnegative(),
  pendingDeliverableApprovalCount: z.number().int().nonnegative(),
  changesRequestedDeliverableCount: z.number().int().nonnegative(),
  handoverStatus: zProjectPartyHandoverStatus,
  handoverCompleted: z.boolean(),
  latestHandoverPackId: zId.nullable(),
  updatedAt: z.string(),
});
export type ProjectByPartyItem = z.infer<typeof zProjectByPartyItem>;

export const zProjectByPartyResult = z.strictObject({
  partyId: zId,
  totalVisible: z.number().int().nonnegative(),
  truncated: z.boolean(),
  counts: zProjectByPartyStatusCounts,
  projects: z.array(zProjectByPartyItem).max(PROJECT_BY_PARTY_LIMIT_MAX),
});
export type ProjectByPartyResult = z.infer<typeof zProjectByPartyResult>;

export const PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS = [
  'no_client_party',
  'erased',
  'no_email',
  'suppressed',
  'already_subscribed',
  'pending_double_opt_in',
] as const;
export type ProjectHandoverEmailIneligibleReason =
  (typeof PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS)[number];
export const zProjectHandoverEmailIneligibleReason = z.enum(PROJECT_HANDOVER_EMAIL_INELIGIBLE_REASONS);

export const zProjectHandoverEmailEnrollOptionsInput = z.strictObject({
  projectId: zId,
});
export type ProjectHandoverEmailEnrollOptionsInput = z.infer<typeof zProjectHandoverEmailEnrollOptionsInput>;

export const zProjectHandoverEmailContact = z.strictObject({
  partyId: zId,
  partyName: z.string().nullable(),
  contactPointId: zId.nullable(),
  email: z.string().nullable(),
  erased: z.boolean(),
  suppressed: z.boolean(),
  suppressionScope: z.enum(['all', 'marketing', 'followup']).nullable(),
  suppressionReason: z.string().nullable(),
});
export type ProjectHandoverEmailContact = z.infer<typeof zProjectHandoverEmailContact>;

export const zProjectHandoverEmailDoiAction = z.strictObject({
  command: z.literal('email.contact.invite'),
  rpcProcedure: z.literal('email.contactInvite'),
  mode: z.literal('double_opt_in'),
  params: z.strictObject({
    partyId: zId,
    topicId: zId,
  }),
});
export type ProjectHandoverEmailDoiAction = z.infer<typeof zProjectHandoverEmailDoiAction>;

export const zProjectHandoverEmailAttestedOptInAction = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('email.subscription.change'),
    rpcProcedure: z.literal('email.changeSubscription'),
    mode: z.literal('human_attested_opt_in'),
    params: z.strictObject({
      contactPointId: zId,
      topicId: zId,
      action: z.literal('opt_in'),
      basis: z.literal('in_person'),
    }),
  }),
  z.strictObject({
    command: z.literal('email.contact.create'),
    rpcProcedure: z.literal('email.createContact'),
    mode: z.literal('human_attested_opt_in'),
    params: z.strictObject({
      partyId: zId,
      email: z.string(),
      topicIds: z.array(zId).length(1),
      consentBasis: z.literal('in_person'),
    }),
  }),
]);
export type ProjectHandoverEmailAttestedOptInAction = z.infer<
  typeof zProjectHandoverEmailAttestedOptInAction
>;

export const zProjectHandoverEmailSequenceOption = z.strictObject({
  sequenceId: zId,
  sequenceName: z.string(),
  topicId: zId,
  topicName: z.string(),
  stepCount: z.number().int().nonnegative(),
  stopOnReply: z.boolean(),
  stopOnUnsubscribe: z.boolean(),
  subscriptionStatus: z.enum(EMAIL_SUBSCRIPTION_STATUSES).nullable(),
  eligible: z.boolean(),
  ineligibleReason: zProjectHandoverEmailIneligibleReason.nullable(),
  recommendedAction: zProjectHandoverEmailDoiAction.nullable(),
  attestedOptInAction: zProjectHandoverEmailAttestedOptInAction.nullable(),
});
export type ProjectHandoverEmailSequenceOption = z.infer<typeof zProjectHandoverEmailSequenceOption>;

export const zProjectHandoverEmailEnrollOptionsResult = z.strictObject({
  projectId: zId,
  emailEnabled: z.boolean(),
  contact: zProjectHandoverEmailContact.nullable(),
  sequences: z.array(zProjectHandoverEmailSequenceOption),
});
export type ProjectHandoverEmailEnrollOptionsResult = z.infer<
  typeof zProjectHandoverEmailEnrollOptionsResult
>;

// Wave 33D Slice 3 (#10494): Metered @Vy Unbilled Time & Timesheet Auditor contracts.
export const PROJECT_TIME_BILLING_AUDIT_MAX_ROWS = 500;
export const PROJECT_TIME_BILLING_AUDIT_FLAGGED_MAX = 25;
export const PROJECT_TIME_PENDING_APPROVAL_STALE_DAYS = 3;
export const PROJECT_TIME_UNBILLED_STALE_DAYS = 7;
export const PROJECT_TIME_HR_PAYOUT_BOTTLENECK_DAYS = 7;

export const zProjectTimeBillingAuditFlagCode = z.enum([
  'MISSING_TIMESHEET_DAYS',
  'STALE_UNSUBMITTED_DRAFTS',
  'STALE_PENDING_APPROVAL',
  'STALE_UNBILLED_BILLABLE_HOURS',
  'APPROVED_BILLABLE_MISSING_RATE',
  'HR_CTV_PAYOUT_BOTTLENECK',
  'ORPHANED_FINANCE_DRAFT',
]);
export type ProjectTimeBillingAuditFlagCode = z.infer<typeof zProjectTimeBillingAuditFlagCode>;

export const zProjectTimeBillingAuditSeverity = z.enum(['critical', 'warn', 'info']);
export type ProjectTimeBillingAuditSeverity = z.infer<typeof zProjectTimeBillingAuditSeverity>;

export const zProjectTimeBillingAuditRiskLevel = z.enum(['critical', 'warn', 'healthy']);
export type ProjectTimeBillingAuditRiskLevel = z.infer<typeof zProjectTimeBillingAuditRiskLevel>;

export const zProjectTimeBillingAuditActionKind = z.enum([
  'remind_missing_timesheet',
  'nudge_unsubmitted_drafts',
  'approve_pending_timesheets',
  'create_finance_invoice_draft',
  'configure_hourly_rates',
  'follow_up_hr_payout',
  'unmark_orphaned_finance_draft',
  'keep_monitoring',
]);
export type ProjectTimeBillingAuditActionKind = z.infer<typeof zProjectTimeBillingAuditActionKind>;

export const zProjectTimeBillingAuditAiState = z.enum([
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'refused',
  'unavailable',
]);
export type ProjectTimeBillingAuditAiState = z.infer<typeof zProjectTimeBillingAuditAiState>;

export const zProjectTimeBillingAuditFallbackReason = z.enum([
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'refused',
  'unavailable',
]);
export type ProjectTimeBillingAuditFallbackReason = z.infer<
  typeof zProjectTimeBillingAuditFallbackReason
>;

export const zProjectTimeBillingAuditInput = z.strictObject({
  projectId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectTimeBillingAuditInput = z.input<typeof zProjectTimeBillingAuditInput>;

export const zProjectTimeBillingAuditMetrics = z.object({
  currency: zProjectBudgetCurrency,
  totalEntryCount: z.number().int().nonnegative(),
  scannedEntryCount: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  priorWorkweekStart: zLocalDate,
  priorWorkweekEnd: zLocalDate,
  priorWorkweekExpectedDays: z.number().int().nonnegative(),
  missingTimesheetMemberCount: z.number().int().nonnegative(),
  missingTimesheetDayCount: z.number().int().nonnegative(),
  staleUnsubmittedDraftCount: z.number().int().nonnegative(),
  staleUnsubmittedDraftHours: z.string(),
  stalePendingApprovalCount: z.number().int().nonnegative(),
  stalePendingApprovalHours: z.string(),
  unbilledBillableCount: z.number().int().nonnegative(),
  unbilledBillableHours: z.string(),
  unbilledBillableAmount: z.string(),
  staleUnbilledBillableCount: z.number().int().nonnegative(),
  staleUnbilledBillableHours: z.string(),
  staleUnbilledBillableAmount: z.string(),
  approvedBillableMissingRateCount: z.number().int().nonnegative(),
  approvedBillableMissingRateHours: z.string(),
  hrPayoutBottleneckCount: z.number().int().nonnegative(),
  hrPayoutBottleneckHours: z.string(),
  orphanedFinanceDraftCount: z.number().int().nonnegative(),
  orphanedFinanceDraftHours: z.string(),
  orphanedFinanceDraftAmount: z.string(),
});
export type ProjectTimeBillingAuditMetrics = z.infer<typeof zProjectTimeBillingAuditMetrics>;

export const zProjectTimeBillingAuditFlag = z.object({
  code: zProjectTimeBillingAuditFlagCode,
  severity: zProjectTimeBillingAuditSeverity,
  count: z.number().int().nonnegative(),
  hours: z.string().nullable(),
  amount: z.string().nullable(),
});
export type ProjectTimeBillingAuditFlag = z.infer<typeof zProjectTimeBillingAuditFlag>;

export const zProjectTimeBillingAuditFlaggedItem = z.object({
  entryId: zId,
  userId: zId,
  userDisplayName: z.string().nullable(),
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  workDate: zLocalDate,
  durationMinutes: z.number().int().positive(),
  hours: z.string(),
  billable: z.boolean(),
  approvalStatus: zProjectTimeApprovalStatus,
  hourlyRate: z.string().nullable(),
  billableAmount: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  daysPending: z.number().int().nonnegative(),
  financeDraftId: zId.nullable(),
  financeDraftState: z.string().nullable(),
  hrContractorPayoutId: zId.nullable(),
  hrPayoutStatus: zProjectTimeHrPayoutLiveStatus.shape.status.nullable(),
  flagCodes: z.array(zProjectTimeBillingAuditFlagCode),
});
export type ProjectTimeBillingAuditFlaggedItem = z.infer<typeof zProjectTimeBillingAuditFlaggedItem>;

export const zProjectTimeBillingAuditRecommendedAction = z.object({
  kind: zProjectTimeBillingAuditActionKind,
  priority: z.enum(['high', 'medium', 'low']),
  flagCode: zProjectTimeBillingAuditFlagCode.nullable(),
  citedEntryIds: z.array(zId),
  label: z.string(),
  rationale: z.string(),
});
export type ProjectTimeBillingAuditRecommendedAction = z.infer<
  typeof zProjectTimeBillingAuditRecommendedAction
>;

export const zProjectTimeBillingAuditResult = z.object({
  projectId: zId,
  projectName: z.string(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  financeEnabled: z.boolean(),
  hrEnabled: z.boolean(),
  truncated: z.boolean(),
  overallRisk: zProjectTimeBillingAuditRiskLevel,
  metrics: zProjectTimeBillingAuditMetrics,
  flags: z.array(zProjectTimeBillingAuditFlag),
  flaggedItems: z.array(zProjectTimeBillingAuditFlaggedItem),
  summary: z.string(),
  highlights: z.array(z.string()),
  recommendedActions: z.array(zProjectTimeBillingAuditRecommendedAction),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectTimeBillingAuditAiState,
  fallbackReason: zProjectTimeBillingAuditFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectTimeBillingAuditResult = z.infer<typeof zProjectTimeBillingAuditResult>;

// Wave 34B Slice 1 (#10621): Cross-Project Profitability, Client Margin & Team Utilization Engine.
const PROJECT_PORTFOLIO_PROFITABILITY_MAX_DAYS = 366;
export const PROJECT_PORTFOLIO_UTILIZATION_MAX_DAYS = 90;
export const PROJECT_PORTFOLIO_UTILIZATION_MEMBER_LIMIT = 500;
export const PROJECT_PORTFOLIO_UTILIZATION_BUCKET_LIMIT = 5000;

const PROJECT_PORTFOLIO_PROFITABILITY_SORT_OPTIONS = [
  'revenue_desc',
  'profit_desc',
  'margin_asc',
  'margin_desc',
  'name_asc',
] as const;

const PROJECT_PORTFOLIO_UTILIZATION_STATUSES = [
  'no_capacity',
  'underutilized',
  'optimal',
  'high',
  'overloaded',
] as const;

const PROJECT_PORTFOLIO_UTILIZATION_SCOPES = [
  'org',
  'managed_and_self',
  'self_only',
  'none',
] as const;
export type ProjectPortfolioUtilizationScope = (typeof PROJECT_PORTFOLIO_UTILIZATION_SCOPES)[number];

const zCalendarDate = zLocalDate.refine(isRealCalendarDate, 'Invalid calendar date');

export const zProjectPortfolioProfitabilityInput = z
  .strictObject({
    fromOn: zCalendarDate.optional(),
    toOn: zCalendarDate.optional(),
    status: z.array(zProjectStatus).max(4).optional(),
    includeArchived: z.boolean().optional(),
    billingMode: zProjectBillingMode.optional(),
    currency: zProjectBudgetCurrency.optional(),
    clientPartyId: zId.optional(),
    ownerUserId: zId.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    sortBy: z.enum(PROJECT_PORTFOLIO_PROFITABILITY_SORT_OPTIONS).optional(),
  })
  .refine((v) => (v.fromOn === undefined) === (v.toOn === undefined), {
    message: 'Provide both fromOn and toOn together, or omit both',
    path: ['toOn'],
  })
  .refine((v) => v.fromOn === undefined || v.toOn === undefined || v.toOn >= v.fromOn, {
    message: 'toOn must be on or after fromOn',
    path: ['toOn'],
  })
  .refine(
    (v) => {
      if (v.fromOn === undefined || v.toOn === undefined) return true;
      const calendarDays =
        Math.round(
          (Date.parse(`${v.toOn}T00:00:00Z`) - Date.parse(`${v.fromOn}T00:00:00Z`)) / 86_400_000,
        ) + 1;
      return calendarDays <= PROJECT_PORTFOLIO_PROFITABILITY_MAX_DAYS;
    },
    {
      message: `date range must be at most ${PROJECT_PORTFOLIO_PROFITABILITY_MAX_DAYS} calendar days`,
      path: ['toOn'],
    },
  );
export type ProjectPortfolioProfitabilityInput = z.input<typeof zProjectPortfolioProfitabilityInput>;

const zProjectPortfolioProfitabilityRow = z.object({
  projectId: zId,
  projectName: z.string(),
  status: zProjectStatus,
  visibility: zProjectVisibility,
  billingMode: zProjectBillingMode.nullable(),
  currency: zProjectBudgetCurrency,
  contractBudgetAmount: z.string().nullable(),
  retainerHoursCap: z.string().nullable(),
  retainerHoursUsedRatio: z.string().nullable(),
  clientPartyId: zId.nullable(),
  clientPartyName: z.string().nullable(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  hasBillableMilestones: z.boolean(),
  billedMilestonesAmount: z.string(),
  unbilledMilestonesAmount: z.string(),
  billedTimeAmount: z.string(),
  unbilledTimeAmount: z.string(),
  billedExpenseAmount: z.string(),
  unbilledExpenseAmount: z.string(),
  billedRevenueAmount: z.string(),
  unbilledWipAmount: z.string(),
  recognizedRevenueAmount: z.string(),
  laborCostAmount: z.string(),
  directExpenseAmount: z.string(),
  materialCostAmount: z.string().optional(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  totalLoggedMinutes: z.number().int().nonnegative(),
  billableLoggedMinutes: z.number().int().nonnegative(),
  nonBillableLoggedMinutes: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});

const zProjectPortfolioProfitabilityCurrencyBucket = z.object({
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  healthyCount: z.number().int().nonnegative(),
  thinCount: z.number().int().nonnegative(),
  negativeCount: z.number().int().nonnegative(),
  noneCount: z.number().int().nonnegative(),
  billedRevenueAmount: z.string(),
  unbilledWipAmount: z.string(),
  recognizedRevenueAmount: z.string(),
  laborCostAmount: z.string(),
  directExpenseAmount: z.string(),
  materialCostAmount: z.string().optional(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  totalLoggedMinutes: z.number().int().nonnegative(),
  billableLoggedMinutes: z.number().int().nonnegative(),
  nonBillableLoggedMinutes: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});

const zProjectPortfolioProfitabilityClientRollup = z.object({
  clientPartyId: zId.nullable(),
  clientPartyName: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  billedRevenueAmount: z.string(),
  unbilledWipAmount: z.string(),
  recognizedRevenueAmount: z.string(),
  laborCostAmount: z.string(),
  directExpenseAmount: z.string(),
  materialCostAmount: z.string().optional(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  totalLoggedMinutes: z.number().int().nonnegative(),
  billableLoggedMinutes: z.number().int().nonnegative(),
  nonBillableLoggedMinutes: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});

export const zProjectPortfolioProfitabilityResult = z.object({
  asOfDate: zLocalDate,
  fromOn: zLocalDate.nullable(),
  toOn: zLocalDate.nullable(),
  canViewFinancials: z.boolean(),
  totalsByCurrency: z.array(zProjectPortfolioProfitabilityCurrencyBucket),
  clients: z.array(zProjectPortfolioProfitabilityClientRollup),
  projects: z.array(zProjectPortfolioProfitabilityRow),
  truncated: z.boolean(),
});
export type ProjectPortfolioProfitabilityResult = z.infer<typeof zProjectPortfolioProfitabilityResult>;

export const zProjectPortfolioUtilizationInput = z
  .strictObject({
    fromOn: zCalendarDate.optional(),
    toOn: zCalendarDate.optional(),
    projectId: zId.optional(),
    status: z.array(zProjectStatus).max(4).optional(),
    includeArchived: z.boolean().optional(),
  })
  .refine((v) => (v.fromOn === undefined) === (v.toOn === undefined), {
    message: 'Provide both fromOn and toOn together, or omit both',
    path: ['toOn'],
  })
  .refine((v) => v.fromOn === undefined || v.toOn === undefined || v.toOn >= v.fromOn, {
    message: 'toOn must be on or after fromOn',
    path: ['toOn'],
  })
  .refine(
    (v) => {
      if (v.fromOn === undefined || v.toOn === undefined) return true;
      const calendarDays =
        Math.round(
          (Date.parse(`${v.toOn}T00:00:00Z`) - Date.parse(`${v.fromOn}T00:00:00Z`)) / 86_400_000,
        ) + 1;
      return calendarDays <= PROJECT_PORTFOLIO_UTILIZATION_MAX_DAYS;
    },
    {
      message: `date range must be at most ${PROJECT_PORTFOLIO_UTILIZATION_MAX_DAYS} calendar days`,
      path: ['toOn'],
    },
  );

const zProjectPortfolioUtilizationProjectBreakdown = z.object({
  projectId: zId,
  projectName: z.string(),
  totalMinutes: z.number().int().nonnegative(),
  billableMinutes: z.number().int().nonnegative(),
  nonBillableMinutes: z.number().int().nonnegative(),
  totalHours: z.string(),
  billableHours: z.string(),
});

const zProjectPortfolioUtilizationMemberRow = z.object({
  userId: zId,
  role: zRole,
  displayName: z.string().nullable(),
  email: z.string().nullable(),
  weeklyCapacityMinutes: z.number().int().nonnegative(),
  hasCapacityOverride: z.boolean(),
  workingDaysInRange: z.number().int().nonnegative(),
  leaveDays: z.string(),
  leaveDates: z.array(zLocalDate),
  availableWorkingDays: z.string(),
  grossCapacityMinutes: z.number().int().nonnegative(),
  availableCapacityMinutes: z.number().int().nonnegative(),
  grossCapacityHours: z.string(),
  availableCapacityHours: z.string(),
  totalLoggedMinutes: z.number().int().nonnegative(),
  billableLoggedMinutes: z.number().int().nonnegative(),
  nonBillableLoggedMinutes: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  billableUtilizationPct: z.string().nullable(),
  totalUtilizationPct: z.string().nullable(),
  billableRatioPct: z.string().nullable(),
  status: z.enum(PROJECT_PORTFOLIO_UTILIZATION_STATUSES),
  projectBreakdown: z.array(zProjectPortfolioUtilizationProjectBreakdown),
});

const zProjectPortfolioUtilizationTeamTotals = z.object({
  memberCount: z.number().int().nonnegative(),
  grossCapacityMinutes: z.number().int().nonnegative(),
  availableCapacityMinutes: z.number().int().nonnegative(),
  grossCapacityHours: z.string(),
  availableCapacityHours: z.string(),
  totalLoggedMinutes: z.number().int().nonnegative(),
  billableLoggedMinutes: z.number().int().nonnegative(),
  nonBillableLoggedMinutes: z.number().int().nonnegative(),
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  billableUtilizationPct: z.string().nullable(),
  totalUtilizationPct: z.string().nullable(),
  billableRatioPct: z.string().nullable(),
  status: z.enum(PROJECT_PORTFOLIO_UTILIZATION_STATUSES),
  overloadedCount: z.number().int().nonnegative(),
  highCount: z.number().int().nonnegative(),
  optimalCount: z.number().int().nonnegative(),
  underutilizedCount: z.number().int().nonnegative(),
  noCapacityCount: z.number().int().nonnegative(),
});

export const zProjectPortfolioUtilizationResult = z.object({
  asOfDate: zLocalDate,
  fromOn: zLocalDate,
  toOn: zLocalDate,
  canViewUtilization: z.boolean(),
  scope: z.enum(PROJECT_PORTFOLIO_UTILIZATION_SCOPES),
  hrSyncStatus: z.enum(PROJECT_WORKLOAD_HR_SYNC_STATUSES),
  workingDaysInRange: z.number().int().nonnegative(),
  holidayDays: z.number().int().nonnegative(),
  holidays: z.array(zProjectWorkloadHoliday),
  teamTotals: zProjectPortfolioUtilizationTeamTotals,
  members: z.array(zProjectPortfolioUtilizationMemberRow),
  truncated: z.boolean(),
});
export type ProjectPortfolioUtilizationResult = z.infer<typeof zProjectPortfolioUtilizationResult>;

// Wave 34B Slice 3 (#10694): On-demand, manager-only, metered @Vy Margin Leak & Rate-Card Advisor.
export const PROJECT_PORTFOLIO_MARGIN_AUDIT_CURRENCIES_MAX = 3;
export const PROJECT_PORTFOLIO_MARGIN_AUDIT_RETAINERS_MAX = 8;
export const PROJECT_PORTFOLIO_MARGIN_AUDIT_WIP_MAX = 8;
export const PROJECT_PORTFOLIO_MARGIN_AUDIT_LOW_RATE_MAX = 8;
export const PROJECT_PORTFOLIO_MARGIN_AUDIT_UTIL_HOTSPOTS_MAX = 6;

const PROJECT_PORTFOLIO_MARGIN_AUDIT_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'unavailable',
  'empty',
] as const;
export type ProjectPortfolioMarginAuditState = (typeof PROJECT_PORTFOLIO_MARGIN_AUDIT_STATES)[number];

const refineMarginAuditWindow = <
  T extends { fromOn?: string | undefined; toOn?: string | undefined },
>(
  schema: z.ZodType<T, T>,
) =>
  schema
    .refine((v) => (v.fromOn === undefined) === (v.toOn === undefined), {
      message: 'Provide both fromOn and toOn together, or omit both',
      path: ['toOn'],
    })
    .refine((v) => v.fromOn === undefined || v.toOn === undefined || v.toOn >= v.fromOn, {
      message: 'toOn must be on or after fromOn',
      path: ['toOn'],
    })
    .refine(
      (v) => {
        if (v.fromOn === undefined || v.toOn === undefined) return true;
        const calendarDays =
          Math.round(
            (Date.parse(`${v.toOn}T00:00:00Z`) - Date.parse(`${v.fromOn}T00:00:00Z`)) / 86_400_000,
          ) + 1;
        return calendarDays <= PROJECT_PORTFOLIO_PROFITABILITY_MAX_DAYS;
      },
      {
        message: `date range must be at most ${PROJECT_PORTFOLIO_PROFITABILITY_MAX_DAYS} calendar days`,
        path: ['toOn'],
      },
    );

export const zProjectPortfolioMarginAuditInputsQueryInput = refineMarginAuditWindow(
  z.strictObject({
    fromOn: zCalendarDate.optional(),
    toOn: zCalendarDate.optional(),
    includeArchived: z.boolean().optional(),
    currency: zProjectBudgetCurrency.optional(),
  }),
);
export type ProjectPortfolioMarginAuditInputsQueryInput = z.input<
  typeof zProjectPortfolioMarginAuditInputsQueryInput
>;

export const zProjectPortfolioMarginAuditInput = refineMarginAuditWindow(
  z.strictObject({
    fromOn: zCalendarDate.optional(),
    toOn: zCalendarDate.optional(),
    includeArchived: z.boolean().optional(),
    currency: zProjectBudgetCurrency.optional(),
    language: z.enum(['vi', 'en']).optional(),
  }),
);
export type ProjectPortfolioMarginAuditInput = z.input<typeof zProjectPortfolioMarginAuditInput>;

const zProjectPortfolioMarginAuditCounts = z.object({
  managedProjectCount: z.number().int().nonnegative(),
  negativeMarginProjectCount: z.number().int().nonnegative(),
  thinMarginProjectCount: z.number().int().nonnegative(),
  overServicedRetainerCount: z.number().int().nonnegative(),
  unbilledWipProjectCount: z.number().int().nonnegative(),
  overloadedMemberCount: z.number().int().nonnegative(),
  underutilizedMemberCount: z.number().int().nonnegative(),
  teamBillableUtilizationPct: z.string().nullable(),
});
export type ProjectPortfolioMarginAuditCounts = z.infer<typeof zProjectPortfolioMarginAuditCounts>;

const zProjectPortfolioMarginAuditCurrencyTotal = z.object({
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  healthyCount: z.number().int().nonnegative(),
  thinCount: z.number().int().nonnegative(),
  negativeCount: z.number().int().nonnegative(),
  noneCount: z.number().int().nonnegative(),
  billedRevenueAmount: z.string(),
  unbilledWipAmount: z.string(),
  recognizedRevenueAmount: z.string(),
  laborCostAmount: z.string(),
  directExpenseAmount: z.string(),
  materialCostAmount: z.string().optional(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});
export type ProjectPortfolioMarginAuditCurrencyTotal = z.infer<
  typeof zProjectPortfolioMarginAuditCurrencyTotal
>;

const zProjectPortfolioMarginAuditOverServicedRetainer = z.object({
  projectName: z.string(),
  clientLabel: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  retainerHoursCap: z.string().nullable(),
  billableLoggedHours: z.string(),
  totalLoggedHours: z.string(),
  retainerHoursUsedPct: z.string().nullable(),
  recognizedRevenueAmount: z.string(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  effectiveHourlyRate: z.string().nullable(),
});
export type ProjectPortfolioMarginAuditOverServicedRetainer = z.infer<
  typeof zProjectPortfolioMarginAuditOverServicedRetainer
>;

const zProjectPortfolioMarginAuditUnbilledWipDrain = z.object({
  projectName: z.string(),
  clientLabel: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  unbilledWipAmount: z.string(),
  unbilledTimeAmount: z.string(),
  unbilledExpenseAmount: z.string(),
  unbilledMilestonesAmount: z.string(),
  billedRevenueAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
});
export type ProjectPortfolioMarginAuditUnbilledWipDrain = z.infer<
  typeof zProjectPortfolioMarginAuditUnbilledWipDrain
>;

const zProjectPortfolioMarginAuditLowRateClient = z.object({
  clientLabel: z.string().nullable(),
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  recognizedRevenueAmount: z.string(),
  unbilledWipAmount: z.string(),
  totalCostAmount: z.string(),
  netProfitAmount: z.string(),
  netMarginPct: z.string().nullable(),
  marginHealth: zProjectMarginStatus,
  totalLoggedHours: z.string(),
  billableLoggedHours: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});
export type ProjectPortfolioMarginAuditLowRateClient = z.infer<
  typeof zProjectPortfolioMarginAuditLowRateClient
>;

const zProjectPortfolioMarginAuditUtilizationHotspot = z.object({
  memberLabel: z.string(),
  status: z.enum(PROJECT_PORTFOLIO_UTILIZATION_STATUSES),
  availableCapacityHours: z.string(),
  billableLoggedHours: z.string(),
  nonBillableLoggedHours: z.string(),
  totalLoggedHours: z.string(),
  billableUtilizationPct: z.string().nullable(),
  totalUtilizationPct: z.string().nullable(),
  billableRatioPct: z.string().nullable(),
});
export type ProjectPortfolioMarginAuditUtilizationHotspot = z.infer<
  typeof zProjectPortfolioMarginAuditUtilizationHotspot
>;

export const zProjectPortfolioMarginAuditResult = z.object({
  asOfDate: zLocalDate,
  fromOn: zLocalDate.nullable(),
  toOn: zLocalDate.nullable(),
  utilizationFromOn: zLocalDate,
  utilizationToOn: zLocalDate,
  language: z.enum(['vi', 'en']),
  aiState: z.enum(PROJECT_PORTFOLIO_MARGIN_AUDIT_STATES),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  title: z.string(),
  bullets: z.array(z.string()),
  markdown: z.string(),
  counts: zProjectPortfolioMarginAuditCounts,
  currencyTotals: z.array(zProjectPortfolioMarginAuditCurrencyTotal).max(
    PROJECT_PORTFOLIO_MARGIN_AUDIT_CURRENCIES_MAX,
  ),
  overServicedRetainers: z
    .array(zProjectPortfolioMarginAuditOverServicedRetainer)
    .max(PROJECT_PORTFOLIO_MARGIN_AUDIT_RETAINERS_MAX),
  unbilledWipDrains: z
    .array(zProjectPortfolioMarginAuditUnbilledWipDrain)
    .max(PROJECT_PORTFOLIO_MARGIN_AUDIT_WIP_MAX),
  lowRateClients: z
    .array(zProjectPortfolioMarginAuditLowRateClient)
    .max(PROJECT_PORTFOLIO_MARGIN_AUDIT_LOW_RATE_MAX),
  utilizationHotspots: z
    .array(zProjectPortfolioMarginAuditUtilizationHotspot)
    .max(PROJECT_PORTFOLIO_MARGIN_AUDIT_UTIL_HOTSPOTS_MAX),
  includesPrivateProjects: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectPortfolioMarginAuditResult = z.infer<typeof zProjectPortfolioMarginAuditResult>;

// Wave 35D Slice 1 (#10802): Org-Wide Retainer Month-End Ops Console & Idempotent 1-Click Batch Actions.
export const PROJECT_RETAINER_OPS_BATCH_MAX = 50;

export const PROJECT_RETAINER_MONTH_END_HEALTH_STATUSES = [
  'over_serviced',
  'near_cap',
  'under_utilized_churn_risk',
  'healthy',
  'unmaterialized',
] as const;
export type ProjectRetainerMonthEndHealthStatus =
  (typeof PROJECT_RETAINER_MONTH_END_HEALTH_STATUSES)[number];
export const zProjectRetainerMonthEndHealthStatus = z.enum(PROJECT_RETAINER_MONTH_END_HEALTH_STATUSES);

export const PROJECT_RETAINER_OPS_FILTERS = [
  'all',
  'over_serviced',
  'under_utilized',
  'billing_pending',
  'sop_pending',
] as const;
export type ProjectRetainerOpsFilter = (typeof PROJECT_RETAINER_OPS_FILTERS)[number];
export const zProjectRetainerOpsFilter = z.enum(PROJECT_RETAINER_OPS_FILTERS);

export const PROJECT_RETAINER_NEXT_MONTH_SOP_STATUSES = ['none', 'pending', 'partial', 'ready'] as const;
export type ProjectRetainerNextMonthSopStatus =
  (typeof PROJECT_RETAINER_NEXT_MONTH_SOP_STATUSES)[number];
export const zProjectRetainerNextMonthSopStatus = z.enum(PROJECT_RETAINER_NEXT_MONTH_SOP_STATUSES);

const zRetainerBillingMonth = z
  .string()
  .trim()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'billingMonth must use YYYY-MM format');

export const zProjectRetainerMonthEndConsoleInput = z.strictObject({
  billingMonth: zRetainerBillingMonth.optional(),
  search: z.string().trim().max(120).optional(),
});
export type ProjectRetainerMonthEndConsoleInput = z.input<typeof zProjectRetainerMonthEndConsoleInput>;

export const zProjectRetainerMonthEndCurrencyKpi = z.object({
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  totalFeeAmount: z.string(),
  totalCostAmount: z.string(),
  totalNetMarginAmount: z.string(),
  netMarginPct: z.string().nullable(),
  billedAmount: z.string(),
  unbilledFeeAmount: z.string(),
  effectiveHourlyRate: z.string().nullable(),
});
export type ProjectRetainerMonthEndCurrencyKpi = z.infer<typeof zProjectRetainerMonthEndCurrencyKpi>;

export const zProjectRetainerMonthEndCounts = z.object({
  totalProjects: z.number().int().nonnegative(),
  manageableProjects: z.number().int().nonnegative(),
  overServicedCount: z.number().int().nonnegative(),
  nearCapCount: z.number().int().nonnegative(),
  underUtilizedCount: z.number().int().nonnegative(),
  healthyCount: z.number().int().nonnegative(),
  unmaterializedCount: z.number().int().nonnegative(),
  billingPendingCount: z.number().int().nonnegative(),
  billingReadyToProposeCount: z.number().int().nonnegative(),
  sopPendingCount: z.number().int().nonnegative(),
  nextMonthUnrolledCount: z.number().int().nonnegative(),
  totalContractedHours: z.string(),
  totalLoggedHours: z.string(),
  totalOverageHours: z.string(),
  totalProjectedCarryOutHours: z.string(),
});
export type ProjectRetainerMonthEndCounts = z.infer<typeof zProjectRetainerMonthEndCounts>;

export const zProjectRetainerMonthEndRow = z.object({
  projectId: zId,
  projectName: z.string(),
  projectStatus: z.enum(['active', 'on_hold']),
  visibility: zProjectVisibility,
  canManage: z.boolean(),
  clientPartyId: zId.nullable(),
  clientPartyName: z.string().nullable(),
  ownerUserId: zId.nullable(),
  ownerName: z.string().nullable(),
  cadence: zProjectRetainerCadence,
  cadenceConfigured: z.boolean(),
  periodKey: z.string(),
  startOn: zLocalDate,
  endOn: zLocalDate,
  nextPeriodKey: z.string(),
  nextCycleStartOn: zLocalDate,
  rolloverMode: zProjectRetainerRolloverMode,
  rolloverCapHours: z.string().nullable(),
  autoRollover: z.boolean(),
  renewalOn: zLocalDate.nullable(),
  daysUntilRenewal: z.number().int().nullable(),
  renewalStatus: zProjectRetainerRenewalStatus,
  milestoneId: zId.nullable(),
  milestoneName: z.string().nullable(),
  milestoneMaterialized: z.boolean(),
  nextMilestoneId: zId.nullable(),
  nextMilestoneMaterialized: z.boolean(),
  hoursCap: z.string().nullable(),
  carryInHours: z.string(),
  effectiveCapHours: z.string().nullable(),
  billableMinutes: z.number().int().nonnegative(),
  nonBillableMinutes: z.number().int().nonnegative(),
  usedBillableHours: z.string(),
  usedNonBillableHours: z.string(),
  totalLoggedHours: z.string(),
  unusedHours: z.string(),
  overageHours: z.string(),
  projectedCarryOutHours: z.string(),
  burnPct: z.string().nullable(),
  healthStatus: zProjectRetainerMonthEndHealthStatus,
  // Manager-only financial and billing fields (strictly null / false for non-managers).
  feeAmount: z.string().nullable(),
  feeCurrency: zProjectBudgetCurrency.nullable(),
  laborCostAmount: z.string().nullable(),
  directExpenseAmount: z.string().nullable(),
  totalCostAmount: z.string().nullable(),
  netMarginAmount: z.string().nullable(),
  netMarginPct: z.string().nullable(),
  effectiveHourlyRate: z.string().nullable(),
  billingStatus: zProjectMilestoneBillingStatus.nullable(),
  billingProposalId: zId.nullable(),
  financeDraftId: zId.nullable(),
  billedAmount: z.string().nullable(),
  collectedAmount: z.string().nullable(),
  billingDueOn: zLocalDate.nullable(),
  invoiceRef: z.string().nullable(),
  billingPending: z.boolean(),
  billingReadyToPropose: z.boolean(),
  // Next-month SOP playbook & retainer template spawn readiness.
  activePlaybookCount: z.number().int().nonnegative(),
  spawnedPlaybookCount: z.number().int().nonnegative(),
  pendingPlaybookCount: z.number().int().nonnegative(),
  configuredTemplateCount: z.number().int().nonnegative(),
  spawnedTemplateCount: z.number().int().nonnegative(),
  pendingTemplateCount: z.number().int().nonnegative(),
  nextMonthSopStatus: zProjectRetainerNextMonthSopStatus,
});
export type ProjectRetainerMonthEndRow = z.infer<typeof zProjectRetainerMonthEndRow>;

export const zProjectRetainerMonthEndConsoleResult = z.object({
  asOfDate: zLocalDate,
  billingMonth: zRetainerBillingMonth,
  startOn: zLocalDate,
  endOn: zLocalDate,
  nextBillingMonth: zRetainerBillingMonth,
  elapsedMonthRatio: z.string(),
  elapsedMonthPct: z.string(),
  canManageAny: z.boolean(),
  counts: zProjectRetainerMonthEndCounts,
  totalsByCurrency: z.array(zProjectRetainerMonthEndCurrencyKpi),
  rows: z.array(zProjectRetainerMonthEndRow),
  truncated: z.boolean(),
});
export type ProjectRetainerMonthEndConsoleResult = z.infer<typeof zProjectRetainerMonthEndConsoleResult>;

export const PROJECT_RETAINER_BATCH_ROLLOVER_TARGETS = ['current_month', 'next_month'] as const;
export type ProjectRetainerBatchRolloverTarget = (typeof PROJECT_RETAINER_BATCH_ROLLOVER_TARGETS)[number];
export const zProjectRetainerBatchRolloverTarget = z.enum(PROJECT_RETAINER_BATCH_ROLLOVER_TARGETS);

export const PROJECT_RETAINER_BATCH_ROLLOVER_ITEM_STATUSES = [
  'created',
  'already_materialized',
  'overlaps_existing',
  'renewal_expired',
  'skipped_not_retainer',
  'skipped_cadence_unset',
  'skipped_inactive',
] as const;
export type ProjectRetainerBatchRolloverItemStatus =
  (typeof PROJECT_RETAINER_BATCH_ROLLOVER_ITEM_STATUSES)[number];

export const zProjectRetainerBatchMonthEndRolloverInput = z.strictObject({
  billingMonth: zRetainerBillingMonth,
  projectIds: z.array(zId).min(1).max(PROJECT_RETAINER_OPS_BATCH_MAX),
  target: z.enum(PROJECT_RETAINER_BATCH_ROLLOVER_TARGETS).optional(),
  spawnTasks: z.boolean().optional(),
});
export type ProjectRetainerBatchMonthEndRolloverInput = z.input<
  typeof zProjectRetainerBatchMonthEndRolloverInput
>;

export const zProjectRetainerBatchMonthEndRolloverItem = z.object({
  projectId: zId,
  status: z.enum(PROJECT_RETAINER_BATCH_ROLLOVER_ITEM_STATUSES),
  periodKey: z.string().nullable(),
  milestoneId: zId.nullable(),
  carryInHours: z.string().nullable(),
  tasksCreated: z.number().int().nonnegative(),
});
export type ProjectRetainerBatchMonthEndRolloverItem = z.infer<
  typeof zProjectRetainerBatchMonthEndRolloverItem
>;

export const zProjectRetainerBatchMonthEndRolloverResult = z.object({
  billingMonth: zRetainerBillingMonth,
  target: z.enum(PROJECT_RETAINER_BATCH_ROLLOVER_TARGETS),
  targetDateOn: zLocalDate,
  createdCount: z.number().int().nonnegative(),
  alreadyMaterializedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  items: z.array(zProjectRetainerBatchMonthEndRolloverItem),
});
export type ProjectRetainerBatchMonthEndRolloverResult = z.infer<
  typeof zProjectRetainerBatchMonthEndRolloverResult
>;

export const PROJECT_RETAINER_BATCH_SPAWN_ITEM_STATUSES = [
  'spawned',
  'already_spawned',
  'no_sources',
  'skipped_not_retainer',
  'skipped_cadence_unset',
  'renewal_expired',
] as const;
export type ProjectRetainerBatchSpawnItemStatus =
  (typeof PROJECT_RETAINER_BATCH_SPAWN_ITEM_STATUSES)[number];

export const zProjectRetainerBatchSpawnNextMonthTasksInput = z.strictObject({
  billingMonth: zRetainerBillingMonth,
  projectIds: z.array(zId).min(1).max(PROJECT_RETAINER_OPS_BATCH_MAX),
});
export type ProjectRetainerBatchSpawnNextMonthTasksInput = z.input<
  typeof zProjectRetainerBatchSpawnNextMonthTasksInput
>;

export const zProjectRetainerBatchSpawnNextMonthTasksItem = z.object({
  projectId: zId,
  nextPeriodKey: z.string(),
  runKey: z.string(),
  status: z.enum(PROJECT_RETAINER_BATCH_SPAWN_ITEM_STATUSES),
  playbooksRun: z.number().int().nonnegative(),
  playbooksSkipped: z.number().int().nonnegative(),
  templatesSpawned: z.number().int().nonnegative(),
  templatesSkipped: z.number().int().nonnegative(),
  tasksCreated: z.number().int().nonnegative(),
});
export type ProjectRetainerBatchSpawnNextMonthTasksItem = z.infer<
  typeof zProjectRetainerBatchSpawnNextMonthTasksItem
>;

export const zProjectRetainerBatchSpawnNextMonthTasksResult = z.object({
  billingMonth: zRetainerBillingMonth,
  spawnedProjectCount: z.number().int().nonnegative(),
  alreadySpawnedProjectCount: z.number().int().nonnegative(),
  noSourceProjectCount: z.number().int().nonnegative(),
  skippedProjectCount: z.number().int().nonnegative(),
  totalPlaybooksRun: z.number().int().nonnegative(),
  totalTemplatesSpawned: z.number().int().nonnegative(),
  totalTasksCreated: z.number().int().nonnegative(),
  items: z.array(zProjectRetainerBatchSpawnNextMonthTasksItem),
});
export type ProjectRetainerBatchSpawnNextMonthTasksResult = z.infer<
  typeof zProjectRetainerBatchSpawnNextMonthTasksResult
>;

export const PROJECT_RETAINER_BATCH_BILLING_ITEM_STATUSES = [
  'created',
  'already_proposed',
  'already_invoiced',
  'skipped_not_billable',
  'skipped_archived',
] as const;
export type ProjectRetainerBatchBillingItemStatus =
  (typeof PROJECT_RETAINER_BATCH_BILLING_ITEM_STATUSES)[number];

export const zProjectRetainerBatchRequestBillingProposalsInput = z.strictObject({
  milestoneIds: z.array(zId).min(1).max(PROJECT_RETAINER_OPS_BATCH_MAX),
  vatRate: zProjectMilestoneVatRate.optional(),
  createPaymentIntent: z.boolean().optional(),
});
export type ProjectRetainerBatchRequestBillingProposalsInput = z.input<
  typeof zProjectRetainerBatchRequestBillingProposalsInput
>;

export const zProjectRetainerBatchRequestBillingProposalsItem = z.object({
  milestoneId: zId,
  projectId: zId,
  status: z.enum(PROJECT_RETAINER_BATCH_BILLING_ITEM_STATUSES),
  proposalId: zId.nullable(),
});
export type ProjectRetainerBatchRequestBillingProposalsItem = z.infer<
  typeof zProjectRetainerBatchRequestBillingProposalsItem
>;

export const zProjectRetainerBatchRequestBillingProposalsResult = z.object({
  createdCount: z.number().int().nonnegative(),
  alreadyProposedCount: z.number().int().nonnegative(),
  alreadyInvoicedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  items: z.array(zProjectRetainerBatchRequestBillingProposalsItem),
});
export type ProjectRetainerBatchRequestBillingProposalsResult = z.infer<
  typeof zProjectRetainerBatchRequestBillingProposalsResult
>;

// Wave 35D Slice 2 (#10863): Read-only Milestone & Retainer Cash Inflow Bridge contract.
export const PROJECT_CASH_INFLOW_HORIZONS = [30, 60, 90] as const;
export const zProjectCashForecastHorizonDays = z.union([z.literal(30), z.literal(60), z.literal(90)]);
export type ProjectCashForecastHorizonDays = z.infer<typeof zProjectCashForecastHorizonDays>;

export const PROJECT_CASH_INFLOW_CONFIDENCE_TIERS = ['high', 'medium', 'projected'] as const;
export const zProjectCashForecastConfidence = z.enum(PROJECT_CASH_INFLOW_CONFIDENCE_TIERS);
export type ProjectCashForecastConfidence = z.infer<typeof zProjectCashForecastConfidence>;

export const PROJECT_CASH_INFLOW_SOURCE_KINDS = [
  'accepted_unbilled',
  'invoice_proposed',
  'ready_for_acceptance',
  'acceptance_sent',
  'scheduled_milestone',
  'projected_retainer',
] as const;
export const zProjectCashForecastSourceKind = z.enum(PROJECT_CASH_INFLOW_SOURCE_KINDS);
export type ProjectCashForecastSourceKind = z.infer<typeof zProjectCashForecastSourceKind>;

export const PROJECT_CASH_INFLOW_ITEMS_MAX = 200;

export const zProjectCashForecastUpcomingInflowsInput = z.strictObject({
  asOf: zLocalDate.optional(),
  horizonDays: zProjectCashForecastHorizonDays.optional(),
  currency: zProjectBudgetCurrency.optional(),
  summaryOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(PROJECT_CASH_INFLOW_ITEMS_MAX).optional(),
});
export type ProjectCashForecastUpcomingInflowsInput = z.input<
  typeof zProjectCashForecastUpcomingInflowsInput
>;

export const zProjectCashForecastInflowItem = z.object({
  id: z.string().min(1).max(160),
  expectedDate: zLocalDate,
  amount: zMoney,
  currency: zProjectBudgetCurrency,
  confidence: zProjectCashForecastConfidence,
  sourceKind: zProjectCashForecastSourceKind,
  periodKey: z.string().max(32).nullable(),
  // Strictly omitted when summaryOnly: true so Finance consumes zero project/milestone/client names (PII-free).
  projectId: zId.optional(),
  milestoneId: zId.nullable().optional(),
  projectName: z.string().optional(),
  milestoneName: z.string().nullable().optional(),
  clientName: z.string().nullable().optional(),
});
export type ProjectCashForecastInflowItem = z.infer<typeof zProjectCashForecastInflowItem>;

export const zProjectCashForecastHorizonBucket = z.object({
  total: zMoney,
  high: zMoney,
  medium: zMoney,
  projected: zMoney,
  itemCount: z.number().int().nonnegative(),
});
export type ProjectCashForecastHorizonBucket = z.infer<typeof zProjectCashForecastHorizonBucket>;

export const zProjectCashForecastCurrencyBuckets = z.object({
  currency: zProjectBudgetCurrency,
  d30: zProjectCashForecastHorizonBucket,
  d60: zProjectCashForecastHorizonBucket,
  d90: zProjectCashForecastHorizonBucket,
});
export type ProjectCashForecastCurrencyBuckets = z.infer<typeof zProjectCashForecastCurrencyBuckets>;

export const zProjectCashForecastExcludedCurrencyTotal = z.object({
  currency: zProjectBudgetCurrency,
  count: z.number().int().nonnegative(),
  amount: zMoney,
});
export type ProjectCashForecastExcludedCurrencyTotal = z.infer<
  typeof zProjectCashForecastExcludedCurrencyTotal
>;

export const zProjectCashForecastUpcomingInflowsResult = z.object({
  asOf: zLocalDate,
  horizonDays: zProjectCashForecastHorizonDays,
  currency: zProjectBudgetCurrency.nullable(),
  canManageAny: z.boolean(),
  buckets: z.array(zProjectCashForecastCurrencyBuckets),
  items: z.array(zProjectCashForecastInflowItem).max(PROJECT_CASH_INFLOW_ITEMS_MAX),
  excludedAlreadyInvoicedCount: z.number().int().nonnegative(),
  excludedAlreadyInvoicedAmount: zMoney.nullable(),
  excludedAlreadyInvoicedByCurrency: z.array(zProjectCashForecastExcludedCurrencyTotal),
  otherCurrenciesCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type ProjectCashForecastUpcomingInflowsResult = z.infer<
  typeof zProjectCashForecastUpcomingInflowsResult
>;

// Wave 35D Slice 3 (#10898): Metered @Vy Month-End Retainer Health & Collection Risk Brief.
export const PROJECT_RETAINER_MONTH_END_BRIEF_OVER_SERVICED_MAX = 8;
export const PROJECT_RETAINER_MONTH_END_BRIEF_CHURN_RISK_MAX = 8;
export const PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECKS_MAX = 8;
export const PROJECT_RETAINER_MONTH_END_BRIEF_CURRENCIES_MAX = 12;
export const PROJECT_RETAINER_MONTH_END_BRIEF_RISK_CATEGORIES_MAX = 3;
export const PROJECT_RETAINER_MONTH_END_BRIEF_ACTIONS_MAX = 6;

export const PROJECT_RETAINER_MONTH_END_BRIEF_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget_exhausted',
  'busy',
  'failed',
  'empty',
] as const;
export type ProjectRetainerMonthEndBriefAiState =
  (typeof PROJECT_RETAINER_MONTH_END_BRIEF_AI_STATES)[number];

export const PROJECT_RETAINER_MONTH_END_BRIEF_RISK_CATEGORIES = [
  'over_serviced',
  'under_utilized_churn',
  'collection_bottleneck',
] as const;
export type ProjectRetainerMonthEndBriefRiskCategoryKind =
  (typeof PROJECT_RETAINER_MONTH_END_BRIEF_RISK_CATEGORIES)[number];

export const PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECK_KINDS = [
  'billing_overdue',
  'accepted_unbilled',
  'unmaterialized_cycle',
  'high_30d_unbilled',
] as const;
export type ProjectRetainerMonthEndBriefBottleneckKind =
  (typeof PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECK_KINDS)[number];

export const PROJECT_RETAINER_MONTH_END_BRIEF_ACTION_KINDS = [
  'propose_billing',
  'rollover_cycle',
  'spawn_sop',
  'review_approval_queue',
  'review_project',
] as const;
export type ProjectRetainerMonthEndBriefActionKind =
  (typeof PROJECT_RETAINER_MONTH_END_BRIEF_ACTION_KINDS)[number];

export const zProjectRetainerMonthEndBriefInputsQueryInput = z.strictObject({
  billingMonth: zRetainerBillingMonth.optional(),
});
export type ProjectRetainerMonthEndBriefInputsQueryInput = z.input<
  typeof zProjectRetainerMonthEndBriefInputsQueryInput
>;

export const zProjectRetainerMonthEndBriefInput = z.strictObject({
  billingMonth: zRetainerBillingMonth.optional(),
  language: z.enum(['vi', 'en']).optional(),
  refresh: z.boolean().optional(),
});
export type ProjectRetainerMonthEndBriefInput = z.input<typeof zProjectRetainerMonthEndBriefInput>;

export const zProjectRetainerBriefOverServicedItem = z.object({
  projectId: zId,
  label: z.string(),
  currency: zProjectBudgetCurrency.nullable(),
  burnPct: z.string(),
  contractedHours: z.string(),
  loggedHours: z.string(),
  overageHours: z.string(),
  effectiveRate: z.string().nullable(),
  marginPct: z.string().nullable(),
  netMarginAmount: zMoney.nullable(),
  canManage: z.boolean(),
});
export type ProjectRetainerBriefOverServicedItem = z.infer<
  typeof zProjectRetainerBriefOverServicedItem
>;

export const zProjectRetainerBriefChurnRiskItem = z.object({
  projectId: zId,
  label: z.string(),
  currency: zProjectBudgetCurrency.nullable(),
  burnPct: z.string(),
  contractedHours: z.string(),
  loggedHours: z.string(),
  unusedHours: z.string(),
  renewalOn: zLocalDate.nullable(),
  renewalDaysLeft: z.number().int().nullable(),
  canManage: z.boolean(),
});
export type ProjectRetainerBriefChurnRiskItem = z.infer<typeof zProjectRetainerBriefChurnRiskItem>;

export const zProjectRetainerBriefCollectionBottleneckItem = z.object({
  projectId: zId,
  milestoneId: zId.nullable(),
  label: z.string(),
  milestoneLabel: z.string().nullable(),
  kind: z.enum(PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECK_KINDS),
  currency: zProjectBudgetCurrency,
  amount: zMoney,
  dueOn: zLocalDate.nullable(),
  billingStatus: zProjectMilestoneBillingStatus.nullable(),
  billingProposalId: zId.nullable(),
  billingReadyToPropose: z.boolean(),
  milestoneMaterialized: z.boolean(),
  nextMilestoneMaterialized: z.boolean(),
  sopPendingCount: z.number().int().nonnegative(),
  canManage: z.boolean(),
  rolloverTarget: zProjectRetainerBatchRolloverTarget.nullable().optional(),
  defaultVatRate: zProjectMilestoneVatRate.nullable().optional(),
});
export type ProjectRetainerBriefCollectionBottleneckItem = z.infer<
  typeof zProjectRetainerBriefCollectionBottleneckItem
>;

export const zProjectRetainerBriefCounts = z.object({
  totalProjects: z.number().int().nonnegative(),
  manageableProjects: z.number().int().nonnegative(),
  overServicedCount: z.number().int().nonnegative(),
  nearCapCount: z.number().int().nonnegative(),
  underUtilizedCount: z.number().int().nonnegative(),
  healthyCount: z.number().int().nonnegative(),
  unmaterializedCount: z.number().int().nonnegative(),
  billingPendingCount: z.number().int().nonnegative(),
  billingReadyToProposeCount: z.number().int().nonnegative(),
  sopPendingCount: z.number().int().nonnegative(),
  nextMonthUnrolledCount: z.number().int().nonnegative(),
  upcomingInflow30dItemCount: z.number().int().nonnegative(),
  excludedAlreadyInvoicedCount: z.number().int().nonnegative(),
  totalContractedHours: z.string(),
  totalLoggedHours: z.string(),
  totalOverageHours: z.string(),
});
export type ProjectRetainerBriefCounts = z.infer<typeof zProjectRetainerBriefCounts>;

export const zProjectRetainerBriefCurrencyTotal = z.object({
  currency: zProjectBudgetCurrency,
  projectCount: z.number().int().nonnegative(),
  totalFeeAmount: zMoney,
  totalCostAmount: zMoney,
  totalNetMarginAmount: zMoney,
  netMarginPct: z.string().nullable(),
  billedAmount: zMoney,
  unbilledFeeAmount: zMoney,
  inflow30dTotal: zMoney,
  inflow30dHigh: zMoney,
  inflow30dMedium: zMoney,
  inflow30dProjected: zMoney,
  inflow60dTotal: zMoney,
  inflow90dTotal: zMoney,
});
export type ProjectRetainerBriefCurrencyTotal = z.infer<typeof zProjectRetainerBriefCurrencyTotal>;

export const zProjectRetainerBriefRiskCategory = z.object({
  category: z.enum(PROJECT_RETAINER_MONTH_END_BRIEF_RISK_CATEGORIES),
  headline: z.string(),
  detail: z.string(),
  affectedCount: z.number().int().nonnegative(),
});
export type ProjectRetainerBriefRiskCategory = z.infer<typeof zProjectRetainerBriefRiskCategory>;

export const zProjectRetainerBriefRecommendedAction = z.object({
  kind: z.enum(PROJECT_RETAINER_MONTH_END_BRIEF_ACTION_KINDS),
  projectId: zId,
  milestoneId: zId.nullable(),
  projectLabel: z.string(),
  label: z.string(),
  reason: z.string(),
  canExecute: z.boolean(),
  rolloverTarget: zProjectRetainerBatchRolloverTarget.nullable().optional(),
  defaultVatRate: zProjectMilestoneVatRate.nullable().optional(),
});
export type ProjectRetainerBriefRecommendedAction = z.infer<
  typeof zProjectRetainerBriefRecommendedAction
>;

export const zProjectRetainerMonthEndBriefResult = z.object({
  asOfDate: zLocalDate,
  billingMonth: zRetainerBillingMonth,
  language: z.enum(['vi', 'en']),
  aiState: z.enum(PROJECT_RETAINER_MONTH_END_BRIEF_AI_STATES),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.boolean(),
  cached: z.boolean(),
  summary: z.string(),
  riskCategories: z
    .array(zProjectRetainerBriefRiskCategory)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_RISK_CATEGORIES_MAX),
  recommendedActions: z
    .array(zProjectRetainerBriefRecommendedAction)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_ACTIONS_MAX),
  counts: zProjectRetainerBriefCounts,
  currencyTotals: z
    .array(zProjectRetainerBriefCurrencyTotal)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_CURRENCIES_MAX),
  overServicedRetainers: z
    .array(zProjectRetainerBriefOverServicedItem)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_OVER_SERVICED_MAX),
  underUtilizedChurnRisks: z
    .array(zProjectRetainerBriefChurnRiskItem)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_CHURN_RISK_MAX),
  collectionBottlenecks: z
    .array(zProjectRetainerBriefCollectionBottleneckItem)
    .max(PROJECT_RETAINER_MONTH_END_BRIEF_BOTTLENECKS_MAX),
  rolloverTargetByProject: z.record(zId, zProjectRetainerBatchRolloverTarget).optional(),
  includesPrivateProjects: z.boolean(),
  truncated: z.boolean(),
});
export type ProjectRetainerMonthEndBriefResult = z.infer<
  typeof zProjectRetainerMonthEndBriefResult
>;
