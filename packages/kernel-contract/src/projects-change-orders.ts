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
});
export type ProjectChangeOrderApplyInput = z.infer<typeof zProjectChangeOrderApplyInput>;

export interface ProjectChangeOrderApplyResult {
  changeOrder: ProjectChangeOrderItem;
  projectBudgetAmount: string | null;
  projectBudgetHours: string | null;
  projectTargetOn: string | null;
  appliedMilestoneId: string | null;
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
