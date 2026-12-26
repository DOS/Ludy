// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 45B Slice 1 (#13145): Project RFI & Submittal Register,
// Ball-in-Court Tracking, Append-Only Activity Log, and Client Portal Decision contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_RFI_SUBMITTAL_CODE_MAX = 64;
export const PROJECT_RFI_SUBMITTAL_CODE_PATTERN = /^[A-Za-z0-9+-][A-Za-z0-9_.:/+=,-]*$/;
export const PROJECT_RFI_SUBMITTAL_TITLE_MAX = 200;
export const PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX = 8000;
export const PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX = 120;
export const PROJECT_RFI_SUBMITTAL_LOCATION_MAX = 200;
export const PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX = 120;
export const PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX = 4000;
export const PROJECT_RFI_SUBMITTAL_LIST_LIMIT_MAX = 200;
export const PROJECT_RFI_SUBMITTAL_ENTRIES_MAX = 200;
export const PROJECT_RFI_SUBMITTAL_PORTAL_LIST_MAX = 200;
export const PROJECT_RFI_SUBMITTAL_PORTAL_ENTRIES_MAX = 100;
export const PROJECT_RFI_SUBMITTAL_SCHEDULE_IMPACT_DAYS_MAX = 3650;

export const PROJECT_RFI_SUBMITTAL_KINDS_CONTRACT = ['rfi', 'submittal'] as const;
export type ProjectRfiSubmittalKindContract =
  (typeof PROJECT_RFI_SUBMITTAL_KINDS_CONTRACT)[number];
export const zProjectRfiSubmittalKind = z.enum(PROJECT_RFI_SUBMITTAL_KINDS_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_DISCIPLINES_CONTRACT = [
  'architectural',
  'structural',
  'mep',
  'interior',
  'civil',
  'landscape',
  'shop_drawing',
  'other',
] as const;
export type ProjectRfiSubmittalDisciplineContract =
  (typeof PROJECT_RFI_SUBMITTAL_DISCIPLINES_CONTRACT)[number];
export const zProjectRfiSubmittalDiscipline = z.enum(PROJECT_RFI_SUBMITTAL_DISCIPLINES_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_BALL_IN_COURT_CONTRACT = [
  'internal',
  'design',
  'consultant',
  'subcontractor',
  'client',
  'closed',
] as const;
export type ProjectRfiSubmittalBallInCourtContract =
  (typeof PROJECT_RFI_SUBMITTAL_BALL_IN_COURT_CONTRACT)[number];
export const zProjectRfiSubmittalBallInCourt = z.enum(PROJECT_RFI_SUBMITTAL_BALL_IN_COURT_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_ACTIVE_BALL_IN_COURT_CONTRACT = [
  'internal',
  'design',
  'consultant',
  'subcontractor',
  'client',
] as const;
export type ProjectRfiSubmittalActiveBallInCourtContract =
  (typeof PROJECT_RFI_SUBMITTAL_ACTIVE_BALL_IN_COURT_CONTRACT)[number];
export const zProjectRfiSubmittalActiveBallInCourt = z.enum(
  PROJECT_RFI_SUBMITTAL_ACTIVE_BALL_IN_COURT_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_STATUSES_CONTRACT = [
  'draft',
  'open',
  'in_review',
  'answered',
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
  'closed',
  'void',
] as const;
export type ProjectRfiSubmittalStatusContract =
  (typeof PROJECT_RFI_SUBMITTAL_STATUSES_CONTRACT)[number];
export const zProjectRfiSubmittalStatus = z.enum(PROJECT_RFI_SUBMITTAL_STATUSES_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_CREATE_STATUSES_CONTRACT = ['draft', 'open'] as const;
export type ProjectRfiSubmittalCreateStatusContract =
  (typeof PROJECT_RFI_SUBMITTAL_CREATE_STATUSES_CONTRACT)[number];
export const zProjectRfiSubmittalCreateStatus = z.enum(
  PROJECT_RFI_SUBMITTAL_CREATE_STATUSES_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_EDITABLE_STATUSES_CONTRACT = [
  'draft',
  'open',
  'in_review',
  'answered',
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
] as const;
export type ProjectRfiSubmittalEditableStatusContract =
  (typeof PROJECT_RFI_SUBMITTAL_EDITABLE_STATUSES_CONTRACT)[number];
export const zProjectRfiSubmittalEditableStatus = z.enum(
  PROJECT_RFI_SUBMITTAL_EDITABLE_STATUSES_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_HANDOFF_STATUSES_CONTRACT = [
  'open',
  'in_review',
  'answered',
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
] as const;
export type ProjectRfiSubmittalHandoffStatusContract =
  (typeof PROJECT_RFI_SUBMITTAL_HANDOFF_STATUSES_CONTRACT)[number];
export const zProjectRfiSubmittalHandoffStatus = z.enum(
  PROJECT_RFI_SUBMITTAL_HANDOFF_STATUSES_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_PRIORITIES_CONTRACT = [
  'low',
  'normal',
  'high',
  'urgent',
] as const;
export type ProjectRfiSubmittalPriorityContract =
  (typeof PROJECT_RFI_SUBMITTAL_PRIORITIES_CONTRACT)[number];
export const zProjectRfiSubmittalPriority = z.enum(PROJECT_RFI_SUBMITTAL_PRIORITIES_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_COST_CURRENCIES_CONTRACT = [
  'VND',
  'USD',
  'EUR',
  'SGD',
  'JPY',
] as const;
export type ProjectRfiSubmittalCostCurrencyContract =
  (typeof PROJECT_RFI_SUBMITTAL_COST_CURRENCIES_CONTRACT)[number];
export const zProjectRfiSubmittalCostCurrency = z.enum(
  PROJECT_RFI_SUBMITTAL_COST_CURRENCIES_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_ENTRY_KINDS_CONTRACT = [
  'question',
  'clarification',
  'response',
  'handoff',
  'internal_note',
  'portal_decision',
  'status_change',
] as const;
export type ProjectRfiSubmittalEntryKindContract =
  (typeof PROJECT_RFI_SUBMITTAL_ENTRY_KINDS_CONTRACT)[number];
export const zProjectRfiSubmittalEntryKind = z.enum(PROJECT_RFI_SUBMITTAL_ENTRY_KINDS_CONTRACT);

export const PROJECT_RFI_SUBMITTAL_STAFF_ENTRY_KINDS_CONTRACT = [
  'question',
  'clarification',
  'response',
  'internal_note',
] as const;
export type ProjectRfiSubmittalStaffEntryKindContract =
  (typeof PROJECT_RFI_SUBMITTAL_STAFF_ENTRY_KINDS_CONTRACT)[number];
export const zProjectRfiSubmittalStaffEntryKind = z.enum(
  PROJECT_RFI_SUBMITTAL_STAFF_ENTRY_KINDS_CONTRACT,
);

export const PROJECT_RFI_SUBMITTAL_DECISIONS_CONTRACT = [
  'approved',
  'approved_with_comments',
  'revise_resubmit',
  'rejected',
] as const;
export type ProjectRfiSubmittalDecisionContract =
  (typeof PROJECT_RFI_SUBMITTAL_DECISIONS_CONTRACT)[number];
export const zProjectRfiSubmittalDecision = z.enum(PROJECT_RFI_SUBMITTAL_DECISIONS_CONTRACT);

const NON_NEGATIVE_DECIMAL_PATTERN = /^\d{1,16}(?:\.\d{1,4})?$/;

const zCostImpactAmount = z
  .string()
  .trim()
  .regex(NON_NEGATIVE_DECIMAL_PATTERN, 'Cost impact amount must be a non-negative decimal string');

const zRfiCode = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_RFI_SUBMITTAL_CODE_MAX)
  .regex(
    PROJECT_RFI_SUBMITTAL_CODE_PATTERN,
    'Code must contain ASCII characters only with no spaces',
  );

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// Internal Authenticated DTOs
// ---------------------------------------------------------------------------

export interface ProjectRfiSubmittalEntryItem {
  id: string;
  projectId: string;
  rfiSubmittalId: string;
  entryKind: ProjectRfiSubmittalEntryKindContract;
  body: string;
  fromBallInCourt: ProjectRfiSubmittalBallInCourtContract | null;
  toBallInCourt: ProjectRfiSubmittalBallInCourtContract | null;
  decision: ProjectRfiSubmittalDecisionContract | null;
  portalVisible: boolean;
  tainted: boolean;
  actorUserId: string | null;
  actorName: string | null;
  externalActorName: string | null;
  createdAt: string;
}

export const zProjectRfiSubmittalEntryItem: z.ZodType<
  ProjectRfiSubmittalEntryItem,
  ProjectRfiSubmittalEntryItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  rfiSubmittalId: zId,
  entryKind: zProjectRfiSubmittalEntryKind,
  body: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX),
  fromBallInCourt: zProjectRfiSubmittalBallInCourt.nullable(),
  toBallInCourt: zProjectRfiSubmittalBallInCourt.nullable(),
  decision: zProjectRfiSubmittalDecision.nullable(),
  portalVisible: z.boolean(),
  tainted: z.boolean(),
  actorUserId: zId.nullable(),
  actorName: z.string().nullable(),
  externalActorName: z.string().max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX).nullable(),
  createdAt: z.string(),
});

export interface ProjectRfiSubmittalView {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  kind: ProjectRfiSubmittalKindContract;
  title: string;
  description: string;
  discipline: ProjectRfiSubmittalDisciplineContract;
  ballInCourt: ProjectRfiSubmittalBallInCourtContract;
  status: ProjectRfiSubmittalStatusContract;
  priority: ProjectRfiSubmittalPriorityContract;
  dueOn: string | null;
  isOverdue: boolean;
  costImpact: boolean;
  costImpactAmount: string | null;
  costImpactCurrency: ProjectRfiSubmittalCostCurrencyContract | null;
  scheduleImpactDays: number | null;
  specSection: string;
  location: string;
  assigneeUserId: string | null;
  assigneeName: string | null;
  drawingId: string | null;
  drawingNumber: string | null;
  drawingTitle: string | null;
  milestoneId: string | null;
  milestoneName: string | null;
  taskId: string | null;
  taskTitle: string | null;
  portalVisible: boolean;
  portalDecisionAllowed: boolean;
  decidedByName: string | null;
  decidedByUserId: string | null;
  decidedByUserName: string | null;
  decidedAt: string | null;
  closedBy: string | null;
  closedByName: string | null;
  closedAt: string | null;
  voidedBy: string | null;
  voidedByName: string | null;
  voidedAt: string | null;
  entryCount: number;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectRfiSubmittalView: z.ZodType<
  ProjectRfiSubmittalView,
  ProjectRfiSubmittalView
> = z.strictObject({
  id: zId,
  projectId: zId,
  seqNo: z.number().int().positive(),
  code: zRfiCode,
  kind: zProjectRfiSubmittalKind,
  title: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_TITLE_MAX),
  description: z.string().max(PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX),
  discipline: zProjectRfiSubmittalDiscipline,
  ballInCourt: zProjectRfiSubmittalBallInCourt,
  status: zProjectRfiSubmittalStatus,
  priority: zProjectRfiSubmittalPriority,
  dueOn: zLocalDate.nullable(),
  isOverdue: z.boolean(),
  costImpact: z.boolean(),
  costImpactAmount: z.string().nullable(),
  costImpactCurrency: zProjectRfiSubmittalCostCurrency.nullable(),
  scheduleImpactDays: z.number().int().nonnegative().nullable(),
  specSection: z.string().max(PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX),
  location: z.string().max(PROJECT_RFI_SUBMITTAL_LOCATION_MAX),
  assigneeUserId: zId.nullable(),
  assigneeName: z.string().nullable(),
  drawingId: zId.nullable(),
  drawingNumber: z.string().nullable(),
  drawingTitle: z.string().nullable(),
  milestoneId: zId.nullable(),
  milestoneName: z.string().nullable(),
  taskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  portalVisible: z.boolean(),
  portalDecisionAllowed: z.boolean(),
  decidedByName: z.string().max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX).nullable(),
  decidedByUserId: zId.nullable(),
  decidedByUserName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  closedBy: zId.nullable(),
  closedByName: z.string().nullable(),
  closedAt: z.string().nullable(),
  voidedBy: zId.nullable(),
  voidedByName: z.string().nullable(),
  voidedAt: z.string().nullable(),
  entryCount: z.number().int().nonnegative(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectRfiSubmittalSummary {
  totalItems: number;
  openRfis: number;
  openSubmittals: number;
  awaitingClient: number;
  awaitingExternal: number;
  awaitingInternal: number;
  overdueCount: number;
  portalVisibleCount: number;
  closedCount: number;
  voidCount: number;
}

export const zProjectRfiSubmittalSummary: z.ZodType<
  ProjectRfiSubmittalSummary,
  ProjectRfiSubmittalSummary
> = z.strictObject({
  totalItems: z.number().int().nonnegative(),
  openRfis: z.number().int().nonnegative(),
  openSubmittals: z.number().int().nonnegative(),
  awaitingClient: z.number().int().nonnegative(),
  awaitingExternal: z.number().int().nonnegative(),
  awaitingInternal: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  portalVisibleCount: z.number().int().nonnegative(),
  closedCount: z.number().int().nonnegative(),
  voidCount: z.number().int().nonnegative(),
});

export interface ProjectRfiSubmittalListResult {
  items: ProjectRfiSubmittalView[];
  summary: ProjectRfiSubmittalSummary;
  canWrite: boolean;
}

export const zProjectRfiSubmittalListResult: z.ZodType<
  ProjectRfiSubmittalListResult,
  ProjectRfiSubmittalListResult
> = z.strictObject({
  items: z.array(zProjectRfiSubmittalView),
  summary: zProjectRfiSubmittalSummary,
  canWrite: z.boolean(),
});

export interface ProjectRfiSubmittalDetail {
  item: ProjectRfiSubmittalView;
  entries: ProjectRfiSubmittalEntryItem[];
  canWrite: boolean;
}

export const zProjectRfiSubmittalDetail: z.ZodType<
  ProjectRfiSubmittalDetail,
  ProjectRfiSubmittalDetail
> = z.strictObject({
  item: zProjectRfiSubmittalView,
  entries: z.array(zProjectRfiSubmittalEntryItem),
  canWrite: z.boolean(),
});

export interface ProjectRfiSubmittalMutateResult {
  item: ProjectRfiSubmittalView;
  summary: ProjectRfiSubmittalSummary;
}

export const zProjectRfiSubmittalMutateResult: z.ZodType<
  ProjectRfiSubmittalMutateResult,
  ProjectRfiSubmittalMutateResult
> = z.strictObject({
  item: zProjectRfiSubmittalView,
  summary: zProjectRfiSubmittalSummary,
});

export interface ProjectRfiSubmittalEntryMutateResult {
  item: ProjectRfiSubmittalView;
  entry: ProjectRfiSubmittalEntryItem;
  summary: ProjectRfiSubmittalSummary;
}

export const zProjectRfiSubmittalEntryMutateResult: z.ZodType<
  ProjectRfiSubmittalEntryMutateResult,
  ProjectRfiSubmittalEntryMutateResult
> = z.strictObject({
  item: zProjectRfiSubmittalView,
  entry: zProjectRfiSubmittalEntryItem,
  summary: zProjectRfiSubmittalSummary,
});

// ---------------------------------------------------------------------------
// Client Portal Public DTOs
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicRfiSubmittalEntry {
  id: string;
  entryKind: ProjectRfiSubmittalEntryKindContract;
  body: string;
  fromBallInCourt: ProjectRfiSubmittalBallInCourtContract | null;
  toBallInCourt: ProjectRfiSubmittalBallInCourtContract | null;
  decision: ProjectRfiSubmittalDecisionContract | null;
  tainted: boolean;
  externalActorName: string | null;
  createdAt: string;
}

export const zProjectPortalPublicRfiSubmittalEntry: z.ZodType<
  ProjectPortalPublicRfiSubmittalEntry,
  ProjectPortalPublicRfiSubmittalEntry
> = z.strictObject({
  id: zId,
  entryKind: zProjectRfiSubmittalEntryKind,
  body: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX),
  fromBallInCourt: zProjectRfiSubmittalBallInCourt.nullable(),
  toBallInCourt: zProjectRfiSubmittalBallInCourt.nullable(),
  decision: zProjectRfiSubmittalDecision.nullable(),
  tainted: z.boolean(),
  externalActorName: z.string().max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX).nullable(),
  createdAt: z.string(),
});

export interface ProjectPortalPublicRfiSubmittal {
  id: string;
  seqNo: number;
  code: string;
  kind: ProjectRfiSubmittalKindContract;
  title: string;
  description: string;
  discipline: ProjectRfiSubmittalDisciplineContract;
  ballInCourt: ProjectRfiSubmittalBallInCourtContract;
  status: ProjectRfiSubmittalStatusContract;
  priority: ProjectRfiSubmittalPriorityContract;
  dueOn: string | null;
  costImpact: boolean;
  scheduleImpactDays: number | null;
  specSection: string;
  location: string;
  portalDecisionAllowed: boolean;
  canDecide: boolean;
  decidedByName: string | null;
  decidedAt: string | null;
  createdAt: string;
  updatedAt: string;
  entries: ProjectPortalPublicRfiSubmittalEntry[];
}

export const zProjectPortalPublicRfiSubmittal: z.ZodType<
  ProjectPortalPublicRfiSubmittal,
  ProjectPortalPublicRfiSubmittal
> = z.strictObject({
  id: zId,
  seqNo: z.number().int().positive(),
  code: zRfiCode,
  kind: zProjectRfiSubmittalKind,
  title: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_TITLE_MAX),
  description: z.string().max(PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX),
  discipline: zProjectRfiSubmittalDiscipline,
  ballInCourt: zProjectRfiSubmittalBallInCourt,
  status: zProjectRfiSubmittalStatus,
  priority: zProjectRfiSubmittalPriority,
  dueOn: zLocalDate.nullable(),
  costImpact: z.boolean(),
  scheduleImpactDays: z.number().int().nonnegative().nullable(),
  specSection: z.string().max(PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX),
  location: z.string().max(PROJECT_RFI_SUBMITTAL_LOCATION_MAX),
  portalDecisionAllowed: z.boolean(),
  canDecide: z.boolean(),
  decidedByName: z.string().max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX).nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  entries: z.array(zProjectPortalPublicRfiSubmittalEntry).max(PROJECT_RFI_SUBMITTAL_PORTAL_ENTRIES_MAX),
});

export const zProjectPortalRfiSubmittalDecideInput = z.strictObject({
  rfiSubmittalId: zId,
  decision: zProjectRfiSubmittalDecision,
  externalActorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  note: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPortalRfiSubmittalDecideInput = z.infer<
  typeof zProjectPortalRfiSubmittalDecideInput
>;

export interface ProjectPortalRfiSubmittalDecideItem {
  id: string;
  seqNo: number;
  code: string;
  kind: ProjectRfiSubmittalKindContract;
  title: string;
  status: ProjectRfiSubmittalDecisionContract;
  ballInCourt: 'internal';
  decidedByName: string;
  decidedAt: string;
  updatedAt: string;
}

export interface ProjectPortalRfiSubmittalDecideResult {
  rfiSubmittal: ProjectPortalRfiSubmittalDecideItem;
  entry: ProjectPortalPublicRfiSubmittalEntry;
}

export const zProjectPortalRfiSubmittalDecideResult: z.ZodType<
  ProjectPortalRfiSubmittalDecideResult,
  ProjectPortalRfiSubmittalDecideResult
> = z.strictObject({
  rfiSubmittal: z.strictObject({
    id: zId,
    seqNo: z.number().int().positive(),
    code: zRfiCode,
    kind: zProjectRfiSubmittalKind,
    title: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_TITLE_MAX),
    status: zProjectRfiSubmittalDecision,
    ballInCourt: z.literal('internal'),
    decidedByName: z.string().min(1).max(PROJECT_RFI_SUBMITTAL_DECIDED_BY_NAME_MAX),
    decidedAt: z.string(),
    updatedAt: z.string(),
  }),
  entry: zProjectPortalPublicRfiSubmittalEntry,
});

// ---------------------------------------------------------------------------
// Command & Query Inputs
// ---------------------------------------------------------------------------

export const zProjectRfiSubmittalListInput = z.strictObject({
  projectId: zId,
  kind: zProjectRfiSubmittalKind.optional(),
  status: zProjectRfiSubmittalStatus.optional(),
  ballInCourt: zProjectRfiSubmittalBallInCourt.optional(),
  discipline: zProjectRfiSubmittalDiscipline.optional(),
  overdueOnly: z.boolean().optional(),
  portalVisible: z.boolean().optional(),
  linkedDrawingId: zId.optional(),
  search: z.string().trim().max(120).refine(noNul, 'NUL is not allowed').optional(),
  limit: z.number().int().min(1).max(PROJECT_RFI_SUBMITTAL_LIST_LIMIT_MAX).default(100),
});
export type ProjectRfiSubmittalListInput = z.infer<typeof zProjectRfiSubmittalListInput>;

export const zProjectRfiSubmittalGetInput = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
});
export type ProjectRfiSubmittalGetInput = z.infer<typeof zProjectRfiSubmittalGetInput>;

const zProjectRfiSubmittalCreateShape = z.strictObject({
  projectId: zId,
  kind: zProjectRfiSubmittalKind,
  code: zRfiCode.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  description: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  discipline: zProjectRfiSubmittalDiscipline.default('other'),
  ballInCourt: zProjectRfiSubmittalActiveBallInCourt.default('internal'),
  status: zProjectRfiSubmittalCreateStatus.default('open'),
  priority: zProjectRfiSubmittalPriority.default('normal'),
  dueOn: zLocalDate.nullable().optional(),
  costImpact: z.boolean().default(false),
  costImpactAmount: zCostImpactAmount.nullable().optional(),
  costImpactCurrency: zProjectRfiSubmittalCostCurrency.nullable().optional(),
  scheduleImpactDays: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_RFI_SUBMITTAL_SCHEDULE_IMPACT_DAYS_MAX)
    .nullable()
    .optional(),
  specSection: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  location: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_LOCATION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  assigneeUserId: zId.nullable().optional(),
  drawingId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  portalVisible: z.boolean().default(false),
  portalDecisionAllowed: z.boolean().default(false),
  initialQuestionBody: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});

function validateRfiSubmittalCreate(
  val: z.infer<typeof zProjectRfiSubmittalCreateShape>,
  ctx: z.RefinementCtx,
): void {
  if (val.portalDecisionAllowed && !val.portalVisible) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['portalDecisionAllowed'],
      message: 'portalDecisionAllowed requires portalVisible to be true',
    });
  }
  if (val.portalDecisionAllowed && val.status === 'draft') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['portalDecisionAllowed'],
      message: 'Draft items cannot enable Client Portal decisions',
    });
  }
  if (val.costImpactAmount != null && val.costImpactCurrency == null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['costImpactCurrency'],
      message: 'costImpactCurrency is required when costImpactAmount is set',
    });
  }
}

export const zProjectRfiSubmittalCreateInput =
  zProjectRfiSubmittalCreateShape.superRefine(validateRfiSubmittalCreate);
export const zProjectRfiSubmittalCreateRpcInput = zProjectRfiSubmittalCreateShape
  .extend({ idempotencyKey: zId })
  .superRefine(validateRfiSubmittalCreate);
export type ProjectRfiSubmittalCreateInput = z.infer<typeof zProjectRfiSubmittalCreateInput>;

export const zProjectRfiSubmittalUpdateInput = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
  code: zRfiCode.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  description: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  discipline: zProjectRfiSubmittalDiscipline.optional(),
  status: zProjectRfiSubmittalEditableStatus.optional(),
  priority: zProjectRfiSubmittalPriority.optional(),
  dueOn: zLocalDate.nullable().optional(),
  costImpact: z.boolean().optional(),
  costImpactAmount: zCostImpactAmount.nullable().optional(),
  costImpactCurrency: zProjectRfiSubmittalCostCurrency.nullable().optional(),
  scheduleImpactDays: z
    .number()
    .int()
    .min(0)
    .max(PROJECT_RFI_SUBMITTAL_SCHEDULE_IMPACT_DAYS_MAX)
    .nullable()
    .optional(),
  specSection: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_SPEC_SECTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  location: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_LOCATION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  assigneeUserId: zId.nullable().optional(),
  drawingId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  portalVisible: z.boolean().optional(),
  portalDecisionAllowed: z.boolean().optional(),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectRfiSubmittalUpdateInput = z.infer<typeof zProjectRfiSubmittalUpdateInput>;

export const zProjectRfiSubmittalHandoffInput = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
  toBallInCourt: zProjectRfiSubmittalActiveBallInCourt,
  status: zProjectRfiSubmittalHandoffStatus.optional(),
  assigneeUserId: zId.nullable().optional(),
  dueOn: zLocalDate.nullable().optional(),
  portalVisible: z.boolean().optional(),
  portalDecisionAllowed: z.boolean().optional(),
  note: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed'),
  portalVisibleEntry: z.boolean().default(true),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectRfiSubmittalHandoffInput = z.infer<typeof zProjectRfiSubmittalHandoffInput>;

const zProjectRfiSubmittalEntryAddShape = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
  entryKind: zProjectRfiSubmittalStaffEntryKind,
  body: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed'),
  portalVisible: z.boolean().default(false),
  decision: zProjectRfiSubmittalDecision.optional(),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});

function validateRfiSubmittalEntryAdd(
  val: z.infer<typeof zProjectRfiSubmittalEntryAddShape>,
  ctx: z.RefinementCtx,
): void {
  if (val.entryKind === 'internal_note' && val.portalVisible) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['portalVisible'],
      message: 'Internal notes cannot be marked portalVisible',
    });
  }
  if (val.decision !== undefined && val.entryKind !== 'response') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['decision'],
      message: 'Decision may only be attached to response entries',
    });
  }
}

export const zProjectRfiSubmittalEntryAddInput =
  zProjectRfiSubmittalEntryAddShape.superRefine(validateRfiSubmittalEntryAdd);
export const zProjectRfiSubmittalEntryAddRpcInput = zProjectRfiSubmittalEntryAddShape
  .extend({ idempotencyKey: zId })
  .superRefine(validateRfiSubmittalEntryAdd);
export type ProjectRfiSubmittalEntryAddInput = z.infer<typeof zProjectRfiSubmittalEntryAddInput>;

export const zProjectRfiSubmittalCloseInput = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
  note: z
    .string()
    .trim()
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  portalVisibleEntry: z.boolean().default(true),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectRfiSubmittalCloseInput = z.infer<typeof zProjectRfiSubmittalCloseInput>;

export const zProjectRfiSubmittalVoidInput = z.strictObject({
  projectId: zId,
  rfiSubmittalId: zId,
  reason: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_RFI_SUBMITTAL_ENTRY_BODY_MAX)
    .refine(noNul, 'NUL is not allowed'),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectRfiSubmittalVoidInput = z.infer<typeof zProjectRfiSubmittalVoidInput>;
