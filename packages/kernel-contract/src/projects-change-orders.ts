// SPDX-License-Identifier: AGPL-3.0-only
// Projects Scope Change Orders contract (#10401, Wave 33B Slice 1).
// Structured budget, hours, and schedule amendments with Client Portal / eSign / internal
// approval tracking and an explicit human-approved apply step into project budget and
// billable milestones (Wave 28A).
import { z } from 'zod';
import { zId, zLocalDate, zMoney } from './schemas.ts';

const CHANGE_ORDER_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
type ChangeOrderCurrency = (typeof CHANGE_ORDER_CURRENCIES)[number];
const zChangeOrderCurrency = z.enum(CHANGE_ORDER_CURRENCIES);
const CHANGE_ORDER_MILESTONE_NAME_MAX = 120;
const CHANGE_ORDER_BUDGET_LINE_CATEGORIES = [
  'materials',
  'subcontractor',
  'labor',
  'equipment',
  'travel',
  'software',
  'overhead',
  'other',
] as const;
const zChangeOrderBudgetLineCategory = z.enum(CHANGE_ORDER_BUDGET_LINE_CATEGORIES);

export const PROJECT_CHANGE_ORDERS_MAX = 100;
export const PROJECT_CHANGE_ORDER_TITLE_MAX = 200;
export const PROJECT_CHANGE_ORDER_DESCRIPTION_MAX = 4000;
export const PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX = 2000;
export const PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX = 120;
export const PROJECT_CHANGE_ORDER_PORTAL_LIMIT = 50;
export const PROJECT_CHANGE_ORDER_AMOUNT_DELTA_MAX_ABS = '999999999999.99';
export const PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN = -600_000;
export const PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX = 600_000;
export const PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN = -3650;
export const PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX = 3650;

export const PROJECT_CHANGE_ORDER_STATUSES = [
  'draft',
  'sent',
  'approved',
  'declined',
  'applied',
  'cancelled',
] as const;
export type ProjectChangeOrderStatus = (typeof PROJECT_CHANGE_ORDER_STATUSES)[number];
export const zProjectChangeOrderStatus = z.enum(PROJECT_CHANGE_ORDER_STATUSES);

export const PROJECT_CHANGE_ORDER_PORTAL_STATUSES = [
  'sent',
  'approved',
  'declined',
  'applied',
] as const;
export type ProjectChangeOrderPortalStatus = (typeof PROJECT_CHANGE_ORDER_PORTAL_STATUSES)[number];
export const zProjectChangeOrderPortalStatus = z.enum(PROJECT_CHANGE_ORDER_PORTAL_STATUSES);

export const PROJECT_CHANGE_ORDER_APPROVED_VIAS = ['portal', 'esign', 'internal'] as const;
export type ProjectChangeOrderApprovedVia = (typeof PROJECT_CHANGE_ORDER_APPROVED_VIAS)[number];
export const zProjectChangeOrderApprovedVia = z.enum(PROJECT_CHANGE_ORDER_APPROVED_VIAS);

export const PROJECT_CHANGE_ORDER_INTERNAL_APPROVED_VIAS = ['internal', 'esign'] as const;
export type ProjectChangeOrderInternalApprovedVia =
  (typeof PROJECT_CHANGE_ORDER_INTERNAL_APPROVED_VIAS)[number];
export const zProjectChangeOrderInternalApprovedVia = z.enum(PROJECT_CHANGE_ORDER_INTERNAL_APPROVED_VIAS);

export const PROJECT_CHANGE_ORDER_DECISIONS = ['approved', 'declined'] as const;
export type ProjectChangeOrderDecision = (typeof PROJECT_CHANGE_ORDER_DECISIONS)[number];
export const zProjectChangeOrderDecision = z.enum(PROJECT_CHANGE_ORDER_DECISIONS);

const noNul = (s: string) => !s.includes('\u0000');

export const zProjectChangeOrderTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_CHANGE_ORDER_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectChangeOrderDescription = z
  .string()
  .trim()
  .max(PROJECT_CHANGE_ORDER_DESCRIPTION_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectChangeOrderDecisionNote = z
  .string()
  .trim()
  .max(PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectChangeOrderDecidedByName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectChangeOrderHoursDeltaMinutes = z
  .number()
  .int()
  .min(PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MIN)
  .max(PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX);

export const zProjectChangeOrderScheduleDeltaDays = z
  .number()
  .int()
  .min(PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MIN)
  .max(PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX);

export interface ProjectPortalPublicChangeOrder {
  id: string;
  code: string;
  seqNo: number;
  title: string;
  description: string | null;
  amountDelta: string;
  currency: ChangeOrderCurrency;
  hoursDeltaMinutes: number;
  scheduleDeltaDays: number;
  status: ProjectChangeOrderPortalStatus;
  approvedVia: ProjectChangeOrderApprovedVia | null;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  tainted: boolean;
  createdAt: string;
}

export const zProjectPortalPublicChangeOrder: z.ZodType<
  ProjectPortalPublicChangeOrder,
  ProjectPortalPublicChangeOrder
> = z.strictObject({
  id: zId,
  code: z.string().max(32),
  seqNo: z.number().int().min(1),
  title: z.string().max(PROJECT_CHANGE_ORDER_TITLE_MAX),
  description: z.string().max(PROJECT_CHANGE_ORDER_DESCRIPTION_MAX).nullable(),
  amountDelta: zMoney,
  currency: zChangeOrderCurrency,
  hoursDeltaMinutes: z.number().int(),
  scheduleDeltaDays: z.number().int(),
  status: zProjectChangeOrderPortalStatus,
  approvedVia: zProjectChangeOrderApprovedVia.nullable(),
  decisionNote: z.string().max(PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX).nullable(),
  decidedByName: z.string().max(PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX).nullable(),
  decidedAt: z.string().nullable(),
  tainted: z.boolean(),
  createdAt: z.string(),
});

export const zProjectPortalChangeOrderDecideInput = z.strictObject({
  changeOrderId: zId,
  decision: zProjectChangeOrderDecision,
  decidedByName: zProjectChangeOrderDecidedByName,
  decisionNote: zProjectChangeOrderDecisionNote.nullable().optional(),
});
export type ProjectPortalChangeOrderDecideInput = z.infer<typeof zProjectPortalChangeOrderDecideInput>;

export interface ProjectPortalChangeOrderDecideResult {
  changeOrder: ProjectPortalPublicChangeOrder;
}

export const zProjectPortalChangeOrderDecideResult: z.ZodType<
  ProjectPortalChangeOrderDecideResult,
  ProjectPortalChangeOrderDecideResult
> = z.strictObject({
  changeOrder: zProjectPortalPublicChangeOrder,
});

export interface ProjectChangeOrderItem {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  title: string;
  description: string | null;
  amountDelta: string | null;
  currency: ChangeOrderCurrency;
  hoursDeltaMinutes: number;
  scheduleDeltaDays: number;
  status: ProjectChangeOrderStatus;
  portalLinkId: string | null;
  approvedVia: ProjectChangeOrderApprovedVia | null;
  esignEnvelopeId: string | null;
  decisionNote: string | null;
  decidedByName: string | null;
  decidedByUserId: string | null;
  decidedAt: string | null;
  appliedMilestoneId: string | null;
  appliedBy: string | null;
  appliedAt: string | null;
  tainted: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectChangeOrderItem: z.ZodType<ProjectChangeOrderItem, ProjectChangeOrderItem> =
  z.strictObject({
    id: zId,
    projectId: zId,
    seqNo: z.number().int().min(1),
    code: z.string().max(32),
    title: z.string().max(PROJECT_CHANGE_ORDER_TITLE_MAX),
    description: z.string().max(PROJECT_CHANGE_ORDER_DESCRIPTION_MAX).nullable(),
    amountDelta: zMoney.nullable(),
    currency: zChangeOrderCurrency,
    hoursDeltaMinutes: z.number().int(),
    scheduleDeltaDays: z.number().int(),
    status: zProjectChangeOrderStatus,
    portalLinkId: zId.nullable(),
    approvedVia: zProjectChangeOrderApprovedVia.nullable(),
    esignEnvelopeId: zId.nullable(),
    decisionNote: z.string().max(PROJECT_CHANGE_ORDER_DECISION_NOTE_MAX).nullable(),
    decidedByName: z.string().max(PROJECT_CHANGE_ORDER_DECIDED_BY_NAME_MAX).nullable(),
    decidedByUserId: zId.nullable(),
    decidedAt: z.string().nullable(),
    appliedMilestoneId: zId.nullable(),
    appliedBy: zId.nullable(),
    appliedAt: z.string().nullable(),
    tainted: z.boolean(),
    createdBy: zId.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  });

export interface ProjectChangeOrderTotals {
  totalCount: number;
  draftCount: number;
  sentCount: number;
  approvedCount: number;
  declinedCount: number;
  appliedCount: number;
  cancelledCount: number;
  pendingAmountDelta: string | null;
  approvedAmountDelta: string | null;
  appliedAmountDelta: string | null;
  netApprovedAmountDelta: string | null;
  appliedHoursDeltaMinutes: number;
  appliedScheduleDeltaDays: number;
}

export const zProjectChangeOrderTotals: z.ZodType<ProjectChangeOrderTotals, ProjectChangeOrderTotals> =
  z.strictObject({
    totalCount: z.number().int().min(0),
    draftCount: z.number().int().min(0),
    sentCount: z.number().int().min(0),
    approvedCount: z.number().int().min(0),
    declinedCount: z.number().int().min(0),
    appliedCount: z.number().int().min(0),
    cancelledCount: z.number().int().min(0),
    pendingAmountDelta: zMoney.nullable(),
    approvedAmountDelta: zMoney.nullable(),
    appliedAmountDelta: zMoney.nullable(),
    netApprovedAmountDelta: zMoney.nullable(),
    appliedHoursDeltaMinutes: z.number().int(),
    appliedScheduleDeltaDays: z.number().int(),
  });

export const zProjectChangeOrderListInput = z.strictObject({
  projectId: zId,
  status: zProjectChangeOrderStatus.optional(),
});
export type ProjectChangeOrderListInput = z.infer<typeof zProjectChangeOrderListInput>;

export interface ProjectChangeOrderListResult {
  items: ProjectChangeOrderItem[];
  totals: ProjectChangeOrderTotals;
  currency: ChangeOrderCurrency;
  moneyVisible: boolean;
}

export const zProjectChangeOrderListResult: z.ZodType<
  ProjectChangeOrderListResult,
  ProjectChangeOrderListResult
> = z.strictObject({
  items: z.array(zProjectChangeOrderItem),
  totals: zProjectChangeOrderTotals,
  currency: zChangeOrderCurrency,
  moneyVisible: z.boolean(),
});

export const zProjectChangeOrderGetInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
});
export type ProjectChangeOrderGetInput = z.infer<typeof zProjectChangeOrderGetInput>;

export interface ProjectChangeOrderGetResult {
  changeOrder: ProjectChangeOrderItem;
  currency: ChangeOrderCurrency;
  moneyVisible: boolean;
}

export const zProjectChangeOrderGetResult: z.ZodType<
  ProjectChangeOrderGetResult,
  ProjectChangeOrderGetResult
> = z.strictObject({
  changeOrder: zProjectChangeOrderItem,
  currency: zChangeOrderCurrency,
  moneyVisible: z.boolean(),
});

export const zProjectChangeOrderCreateInput = z.strictObject({
  projectId: zId,
  title: zProjectChangeOrderTitle,
  description: zProjectChangeOrderDescription.nullable().optional(),
  amountDelta: zMoney.optional(),
  hoursDeltaMinutes: zProjectChangeOrderHoursDeltaMinutes.optional(),
  scheduleDeltaDays: zProjectChangeOrderScheduleDeltaDays.optional(),
  portalLinkId: zId.nullable().optional(),
});
export type ProjectChangeOrderCreateInput = z.infer<typeof zProjectChangeOrderCreateInput>;

export const zProjectChangeOrderUpdateInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  title: zProjectChangeOrderTitle.optional(),
  description: zProjectChangeOrderDescription.nullable().optional(),
  amountDelta: zMoney.optional(),
  hoursDeltaMinutes: zProjectChangeOrderHoursDeltaMinutes.optional(),
  scheduleDeltaDays: zProjectChangeOrderScheduleDeltaDays.optional(),
  portalLinkId: zId.nullable().optional(),
});
export type ProjectChangeOrderUpdateInput = z.infer<typeof zProjectChangeOrderUpdateInput>;

export const zProjectChangeOrderSendToPortalInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  portalLinkId: zId.optional(),
});
export type ProjectChangeOrderSendToPortalInput = z.infer<typeof zProjectChangeOrderSendToPortalInput>;

export const zProjectChangeOrderRecordInternalDecisionInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  decision: zProjectChangeOrderDecision,
  approvedVia: zProjectChangeOrderInternalApprovedVia.optional(),
  esignEnvelopeId: zId.nullable().optional(),
  decidedByName: zProjectChangeOrderDecidedByName.nullable().optional(),
  decisionNote: zProjectChangeOrderDecisionNote.nullable().optional(),
});
export type ProjectChangeOrderRecordInternalDecisionInput = z.infer<
  typeof zProjectChangeOrderRecordInternalDecisionInput
>;

export const zProjectChangeOrderBudgetLineAction = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('create_new'),
    code: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .refine(noNul, 'NUL is not allowed')
      .optional(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine(noNul, 'NUL is not allowed')
      .optional(),
    category: zChangeOrderBudgetLineCategory.default('other'),
    unit: z
      .string()
      .trim()
      .max(40)
      .refine(noNul, 'NUL is not allowed')
      .nullable()
      .optional(),
    alertThresholdPct: z.number().int().min(1).max(200).optional(),
    note: z
      .string()
      .trim()
      .max(2000)
      .refine(noNul, 'NUL is not allowed')
      .nullable()
      .optional(),
  }),
  z.strictObject({
    mode: z.literal('adjust_existing'),
    budgetLineId: zId,
  }),
]);
export type ProjectChangeOrderBudgetLineAction = z.infer<
  typeof zProjectChangeOrderBudgetLineAction
>;

export const zProjectChangeOrderApplyInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  applyScheduleDelta: z.boolean().optional(),
  targetOn: zLocalDate.nullable().optional(),
  createMilestone: z.boolean().optional(),
  milestoneName: z
    .string()
    .trim()
    .min(1)
    .max(CHANGE_ORDER_MILESTONE_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  milestoneTargetOn: zLocalDate.nullable().optional(),
  milestoneBillingDueOn: zLocalDate.nullable().optional(),
  budgetLineAction: zProjectChangeOrderBudgetLineAction.optional(),
});
export type ProjectChangeOrderApplyInput = z.infer<typeof zProjectChangeOrderApplyInput>;

export interface ProjectChangeOrderApplyResult {
  changeOrder: ProjectChangeOrderItem;
  projectBudgetAmount: string | null;
  projectBudgetHours: string | null;
  projectTargetOn: string | null;
  appliedMilestoneId: string | null;
  appliedBudgetLineId: string | null;
}

export const zProjectChangeOrderApplyResult: z.ZodType<
  ProjectChangeOrderApplyResult,
  ProjectChangeOrderApplyResult
> = z.strictObject({
  changeOrder: zProjectChangeOrderItem,
  projectBudgetAmount: zMoney.nullable(),
  projectBudgetHours: zMoney.nullable(),
  projectTargetOn: zLocalDate.nullable(),
  appliedMilestoneId: zId.nullable(),
  appliedBudgetLineId: zId.nullable(),
});

export const zProjectChangeOrderCancelInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  reason: zProjectChangeOrderDecisionNote.nullable().optional(),
});
export type ProjectChangeOrderCancelInput = z.infer<typeof zProjectChangeOrderCancelInput>;

export interface ProjectChangeOrderMutateResult {
  changeOrder: ProjectChangeOrderItem;
}

export const zProjectChangeOrderMutateResult: z.ZodType<
  ProjectChangeOrderMutateResult,
  ProjectChangeOrderMutateResult
> = z.strictObject({
  changeOrder: zProjectChangeOrderItem,
});

// ---------------------------------------------------------------------------
// Wave 33B Slice 3 (#10549): Metered @Vy Scope Creep Detector & Change-Order Drafter
// ---------------------------------------------------------------------------

export const PROJECT_CHANGE_ORDER_DRAFT_TASKS_MAX = 30;
export const PROJECT_CHANGE_ORDER_DRAFT_MILESTONES_MAX = 20;
export const PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_MAX = 20;
export const PROJECT_CHANGE_ORDER_DRAFT_EXISTING_COS_MAX = 20;
export const PROJECT_CHANGE_ORDER_DRAFT_SIGNALS_MAX = 4;
export const PROJECT_CHANGE_ORDER_DRAFT_SUMMARY_MAX = 500;
export const PROJECT_CHANGE_ORDER_DRAFT_RATIONALE_MAX = 600;
export const PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_SNIPPET_MAX = 240;

export const PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_CODES = [
  'HOURS_OVERRUN',
  'UNESTIMATED_SCOPE_TASKS',
  'MILESTONE_SLIP',
  'PORTAL_CHANGE_REQUESTS',
] as const;
export type ProjectChangeOrderDraftSignalCode =
  (typeof PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_CODES)[number];
export const zProjectChangeOrderDraftSignalCode = z.enum(PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_CODES);

export const PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectChangeOrderDraftSignalSeverity =
  (typeof PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_SEVERITIES)[number];
export const zProjectChangeOrderDraftSignalSeverity = z.enum(
  PROJECT_CHANGE_ORDER_DRAFT_SIGNAL_SEVERITIES,
);

export const PROJECT_CHANGE_ORDER_DRAFT_AI_STATES = [
  'used',
  'empty',
  'forbidden',
  'paused',
  'budget',
  'off',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectChangeOrderDraftAiState = (typeof PROJECT_CHANGE_ORDER_DRAFT_AI_STATES)[number];
export const zProjectChangeOrderDraftAiState = z.enum(PROJECT_CHANGE_ORDER_DRAFT_AI_STATES);

export const PROJECT_CHANGE_ORDER_DRAFT_FALLBACK_REASONS = [
  'empty',
  'forbidden',
  'paused',
  'budget',
  'off',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectChangeOrderDraftFallbackReason =
  (typeof PROJECT_CHANGE_ORDER_DRAFT_FALLBACK_REASONS)[number];
export const zProjectChangeOrderDraftFallbackReason = z.enum(
  PROJECT_CHANGE_ORDER_DRAFT_FALLBACK_REASONS,
);

export const zProjectChangeOrderVyDraftInput = z.strictObject({
  projectId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectChangeOrderVyDraftInput = z.infer<typeof zProjectChangeOrderVyDraftInput>;

export interface ProjectChangeOrderDraftSignal {
  code: ProjectChangeOrderDraftSignalCode;
  severity: ProjectChangeOrderDraftSignalSeverity;
  count: number;
  overrunMinutes: number | null;
  maxSlipDays: number | null;
}

export const zProjectChangeOrderDraftSignal: z.ZodType<
  ProjectChangeOrderDraftSignal,
  ProjectChangeOrderDraftSignal
> = z.strictObject({
  code: zProjectChangeOrderDraftSignalCode,
  severity: zProjectChangeOrderDraftSignalSeverity,
  count: z.number().int().min(1),
  overrunMinutes: z.number().int().min(0).nullable(),
  maxSlipDays: z.number().int().min(0).nullable(),
});

export interface ProjectChangeOrderDraftTaskEvidence {
  taskId: string;
  title: string;
  status: string;
  estimatedMinutes: number | null;
  loggedMinutes: number;
  overrunMinutes: number;
  unestimated: boolean;
  tainted: true;
}

export const zProjectChangeOrderDraftTaskEvidence: z.ZodType<
  ProjectChangeOrderDraftTaskEvidence,
  ProjectChangeOrderDraftTaskEvidence
> = z.strictObject({
  taskId: zId,
  title: z.string().max(240),
  status: z.string().max(64),
  estimatedMinutes: z.number().int().min(0).nullable(),
  loggedMinutes: z.number().int().min(0),
  overrunMinutes: z.number().int().min(0),
  unestimated: z.boolean(),
  tainted: z.literal(true),
});

export interface ProjectChangeOrderDraftMilestoneEvidence {
  milestoneId: string;
  name: string;
  targetOn: string;
  slipDays: number;
  billableAmount: string | null;
  tainted: true;
}

export const zProjectChangeOrderDraftMilestoneEvidence: z.ZodType<
  ProjectChangeOrderDraftMilestoneEvidence,
  ProjectChangeOrderDraftMilestoneEvidence
> = z.strictObject({
  milestoneId: zId,
  name: z.string().max(CHANGE_ORDER_MILESTONE_NAME_MAX),
  targetOn: zLocalDate,
  slipDays: z.number().int().min(1),
  billableAmount: zMoney.nullable(),
  tainted: z.literal(true),
});

export interface ProjectChangeOrderDraftFeedbackEvidence {
  feedbackId: string;
  taskTitle: string | null;
  snippet: string;
  createdAt: string;
  tainted: true;
}

export const zProjectChangeOrderDraftFeedbackEvidence: z.ZodType<
  ProjectChangeOrderDraftFeedbackEvidence,
  ProjectChangeOrderDraftFeedbackEvidence
> = z.strictObject({
  feedbackId: zId,
  taskTitle: z.string().max(240).nullable(),
  snippet: z.string().max(PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_SNIPPET_MAX),
  createdAt: z.string(),
  tainted: z.literal(true),
});

export interface ProjectChangeOrderDraftExistingOrder {
  id: string;
  code: string;
  title: string;
  amountDelta: string;
  hoursDeltaMinutes: number;
  scheduleDeltaDays: number;
  status: ProjectChangeOrderStatus;
  createdAt: string;
  tainted: true;
}

export const zProjectChangeOrderDraftExistingOrder: z.ZodType<
  ProjectChangeOrderDraftExistingOrder,
  ProjectChangeOrderDraftExistingOrder
> = z.strictObject({
  id: zId,
  code: z.string().max(32),
  title: z.string().max(PROJECT_CHANGE_ORDER_TITLE_MAX),
  amountDelta: zMoney,
  hoursDeltaMinutes: z.number().int(),
  scheduleDeltaDays: z.number().int(),
  status: zProjectChangeOrderStatus,
  createdAt: z.string(),
  tainted: z.literal(true),
});

export interface ProjectChangeOrderDraftMetrics {
  currency: ChangeOrderCurrency;
  budgetAmount: string | null;
  budgetHours: string | null;
  spentAmount: string;
  marginPercent: string | null;
  loggedBillableMinutes: number;
  loggedTotalMinutes: number;
  overrunTaskCount: number;
  unestimatedTaskCount: number;
  taskOverrunMinutes: number;
  unestimatedLoggedMinutes: number;
  projectHoursOverrunMinutes: number;
  overdueMilestoneCount: number;
  maxMilestoneSlipDays: number;
  openChangesRequestedCount: number;
  existingChangeOrderCount: number;
  groundedHourlyRate: string | null;
  groundedOverrunMinutes: number;
  groundedSuggestedHoursDeltaMinutes: number;
  groundedSuggestedScheduleDeltaDays: number;
  groundedSuggestedAmountDelta: string | null;
  groundedMaxAmountDelta: string | null;
}

export const zProjectChangeOrderDraftMetrics: z.ZodType<
  ProjectChangeOrderDraftMetrics,
  ProjectChangeOrderDraftMetrics
> = z.strictObject({
  currency: zChangeOrderCurrency,
  budgetAmount: zMoney.nullable(),
  budgetHours: zMoney.nullable(),
  spentAmount: zMoney,
  marginPercent: zMoney.nullable(),
  loggedBillableMinutes: z.number().int().min(0),
  loggedTotalMinutes: z.number().int().min(0),
  overrunTaskCount: z.number().int().min(0),
  unestimatedTaskCount: z.number().int().min(0),
  taskOverrunMinutes: z.number().int().min(0),
  unestimatedLoggedMinutes: z.number().int().min(0),
  projectHoursOverrunMinutes: z.number().int().min(0),
  overdueMilestoneCount: z.number().int().min(0),
  maxMilestoneSlipDays: z.number().int().min(0),
  openChangesRequestedCount: z.number().int().min(0),
  existingChangeOrderCount: z.number().int().min(0),
  groundedHourlyRate: zMoney.nullable(),
  groundedOverrunMinutes: z.number().int().min(0),
  groundedSuggestedHoursDeltaMinutes: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX),
  groundedSuggestedScheduleDeltaDays: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX),
  groundedSuggestedAmountDelta: zMoney.nullable(),
  groundedMaxAmountDelta: zMoney.nullable(),
});

export interface ProjectChangeOrderVyDraftPayload {
  title: string;
  description: string;
  suggestedAmountDelta: string | null;
  suggestedHoursDeltaMinutes: number;
  suggestedScheduleDeltaDays: number;
  rationale: string;
  citedTaskIds: string[];
  citedMilestoneIds: string[];
  citedFeedbackIds: string[];
}

export const zProjectChangeOrderVyDraftPayload: z.ZodType<
  ProjectChangeOrderVyDraftPayload,
  ProjectChangeOrderVyDraftPayload
> = z.strictObject({
  title: z.string().min(1).max(PROJECT_CHANGE_ORDER_TITLE_MAX),
  description: z.string().max(PROJECT_CHANGE_ORDER_DESCRIPTION_MAX),
  suggestedAmountDelta: zMoney.nullable(),
  suggestedHoursDeltaMinutes: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_CHANGE_ORDER_HOURS_DELTA_MINUTES_MAX),
  suggestedScheduleDeltaDays: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_CHANGE_ORDER_SCHEDULE_DELTA_DAYS_MAX),
  rationale: z.string().min(1).max(PROJECT_CHANGE_ORDER_DRAFT_RATIONALE_MAX),
  citedTaskIds: z.array(zId).max(PROJECT_CHANGE_ORDER_DRAFT_TASKS_MAX),
  citedMilestoneIds: z.array(zId).max(PROJECT_CHANGE_ORDER_DRAFT_MILESTONES_MAX),
  citedFeedbackIds: z.array(zId).max(PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_MAX),
});

export interface ProjectChangeOrderVyDraftResult {
  projectId: string;
  projectName: string;
  asOfDate: string;
  locale: 'vi' | 'en';
  currency: ChangeOrderCurrency;
  metrics: ProjectChangeOrderDraftMetrics;
  signals: ProjectChangeOrderDraftSignal[];
  overrunTasks: ProjectChangeOrderDraftTaskEvidence[];
  overdueMilestones: ProjectChangeOrderDraftMilestoneEvidence[];
  portalFeedback: ProjectChangeOrderDraftFeedbackEvidence[];
  existingChangeOrders: ProjectChangeOrderDraftExistingOrder[];
  summary: string;
  draft: ProjectChangeOrderVyDraftPayload | null;
  source: 'ai' | 'deterministic';
  aiState: ProjectChangeOrderDraftAiState;
  fallbackReason?: ProjectChangeOrderDraftFallbackReason | undefined;
  tainted: true;
  humanApprovalRequired: true;
}

export const zProjectChangeOrderVyDraftResult: z.ZodType<
  ProjectChangeOrderVyDraftResult,
  ProjectChangeOrderVyDraftResult
> = z.strictObject({
  projectId: zId,
  projectName: z.string().max(240),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  currency: zChangeOrderCurrency,
  metrics: zProjectChangeOrderDraftMetrics,
  signals: z.array(zProjectChangeOrderDraftSignal).max(PROJECT_CHANGE_ORDER_DRAFT_SIGNALS_MAX),
  overrunTasks: z.array(zProjectChangeOrderDraftTaskEvidence).max(PROJECT_CHANGE_ORDER_DRAFT_TASKS_MAX),
  overdueMilestones: z
    .array(zProjectChangeOrderDraftMilestoneEvidence)
    .max(PROJECT_CHANGE_ORDER_DRAFT_MILESTONES_MAX),
  portalFeedback: z
    .array(zProjectChangeOrderDraftFeedbackEvidence)
    .max(PROJECT_CHANGE_ORDER_DRAFT_FEEDBACK_MAX),
  existingChangeOrders: z
    .array(zProjectChangeOrderDraftExistingOrder)
    .max(PROJECT_CHANGE_ORDER_DRAFT_EXISTING_COS_MAX),
  summary: z.string().min(1).max(PROJECT_CHANGE_ORDER_DRAFT_SUMMARY_MAX),
  draft: zProjectChangeOrderVyDraftPayload.nullable(),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectChangeOrderDraftAiState,
  fallbackReason: zProjectChangeOrderDraftFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});

// ---------------------------------------------------------------------------
// Wave 34A Slice 1 (#10620): Change Order <-> eSign Bridge
// ---------------------------------------------------------------------------

export const zProjectChangeOrderLinkEsignInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
  envelopeId: zId,
  markSent: z.boolean().optional(),
});

export interface ProjectChangeOrderLinkEsignResult {
  changeOrder: ProjectChangeOrderItem;
  envelopeId: string;
  envelopeStatus: string;
}

export const zProjectChangeOrderLinkEsignResult: z.ZodType<
  ProjectChangeOrderLinkEsignResult,
  ProjectChangeOrderLinkEsignResult
> = z.strictObject({
  changeOrder: zProjectChangeOrderItem,
  envelopeId: zId,
  envelopeStatus: z.string().min(1).max(64),
});

export const zProjectChangeOrderSyncEsignInput = z.strictObject({
  projectId: zId,
  changeOrderId: zId,
});

export interface ProjectChangeOrderSyncEsignResult {
  synced: boolean;
  changeOrder: ProjectChangeOrderItem;
  envelopeId: string;
  envelopeStatus: string;
  sealStatus: string | null;
  certificateCode: string | null;
  certificateVerifyPath: string | null;
}

export const zProjectChangeOrderSyncEsignResult: z.ZodType<
  ProjectChangeOrderSyncEsignResult,
  ProjectChangeOrderSyncEsignResult
> = z.strictObject({
  synced: z.boolean(),
  changeOrder: zProjectChangeOrderItem,
  envelopeId: zId,
  envelopeStatus: z.string().min(1).max(64),
  sealStatus: z.string().max(64).nullable(),
  certificateCode: z.string().max(64).nullable(),
  certificateVerifyPath: z.string().max(128).nullable(),
});

export const zProjectChangeOrderEsignStatusInput = z.strictObject({
  projectId: zId,
  changeOrderIds: z.array(zId).max(PROJECT_CHANGE_ORDERS_MAX).optional(),
});

export interface ProjectChangeOrderEsignStatusItem {
  changeOrderId: string;
  code: string;
  changeOrderStatus: ProjectChangeOrderStatus;
  envelopeId: string;
  envelopeStatus: string | null;
  sealStatus: string | null;
  certificateCode: string | null;
  certificateVerifyPath: string | null;
  completedAt: string | null;
  declinedAt: string | null;
  voidedAt: string | null;
  expiredAt: string | null;
  signedCount: number;
  totalSigners: number;
  canSync: boolean;
  needsSync: boolean;
  needsRelink: boolean;
}

export const zProjectChangeOrderEsignStatusItem: z.ZodType<
  ProjectChangeOrderEsignStatusItem,
  ProjectChangeOrderEsignStatusItem
> = z.strictObject({
  changeOrderId: zId,
  code: z.string().max(32),
  changeOrderStatus: zProjectChangeOrderStatus,
  envelopeId: zId,
  envelopeStatus: z.string().max(64).nullable(),
  sealStatus: z.string().max(64).nullable(),
  certificateCode: z.string().max(64).nullable(),
  certificateVerifyPath: z.string().max(128).nullable(),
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

export interface ProjectChangeOrderEsignStatusResult {
  projectId: string;
  signActive: boolean;
  items: ProjectChangeOrderEsignStatusItem[];
}

export const zProjectChangeOrderEsignStatusResult: z.ZodType<
  ProjectChangeOrderEsignStatusResult,
  ProjectChangeOrderEsignStatusResult
> = z.strictObject({
  projectId: zId,
  signActive: z.boolean(),
  items: z.array(zProjectChangeOrderEsignStatusItem),
});
