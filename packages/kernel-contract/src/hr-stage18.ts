// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 18 S18-1 (#7864): Smart Shifts weekly copy & publish roster workflow,
// draft/published visibility statuses, and Stage 18 open-shift status enums.
import { z } from 'zod';
import { zHrOtCapWarning } from './hr-overtime.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_SHIFT_PUBLISH_STATUSES = ['draft', 'published'] as const;
export type HrShiftPublishStatus = (typeof HR_SHIFT_PUBLISH_STATUSES)[number];

export const HR_SHIFT_OPEN_SLOT_STATUSES = ['open', 'filled', 'closed', 'cancelled'] as const;
export type HrShiftOpenSlotStatus = (typeof HR_SHIFT_OPEN_SLOT_STATUSES)[number];

export const HR_SHIFT_OPEN_CLAIM_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrShiftOpenClaimStatus = (typeof HR_SHIFT_OPEN_CLAIM_STATUSES)[number];

export const HR_SHIFT_OPEN_INELIGIBLE_REASONS = [
  'already_assigned',
  'approved_leave',
  'approved_trip',
  'public_holiday',
  'short_rest',
  'already_claimed',
  'slot_unavailable',
  'cross_branch_disallowed',
] as const;
export type HrShiftOpenIneligibleReason = (typeof HR_SHIFT_OPEN_INELIGIBLE_REASONS)[number];

export const HR_SHIFT_OPEN_NOTE_MAX = 500;

export const zHrShiftRosterCopyWeek = z
  .strictObject({
    legalEntityId: zId.optional(),
    sourceWeekStart: zLocalDate,
    targetWeekStart: zLocalDate,
    repeatWeeks: z.number().int().min(1).max(4).default(1),
    departmentId: zId.optional(),
    workLocationId: zId.optional(),
    publishStatus: z.enum(HR_SHIFT_PUBLISH_STATUSES).default('draft'),
  })
  .refine((v) => v.sourceWeekStart !== v.targetWeekStart, {
    message: 'targetWeekStart must differ from sourceWeekStart',
    path: ['targetWeekStart'],
  });
export type HrShiftRosterCopyWeek = z.input<typeof zHrShiftRosterCopyWeek>;

export const zHrShiftCopySkippedReasons = z.object({
  existingAssignment: z.number().int().min(0),
  inactiveEmployee: z.number().int().min(0),
  archivedTemplate: z.number().int().min(0),
  approvedLeave: z.number().int().min(0),
  approvedTrip: z.number().int().min(0),
  publicHoliday: z.number().int().min(0),
});
export type HrShiftCopySkippedReasons = z.infer<typeof zHrShiftCopySkippedReasons>;

export const zHrShiftRosterCopyWeekResult = z.object({
  legalEntityId: zId,
  sourceWeekStart: zLocalDate,
  createdWeeks: z.array(zLocalDate),
  createdCount: z.number().int().min(0),
  skippedCount: z.number().int().min(0),
  skippedReasons: zHrShiftCopySkippedReasons,
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrShiftRosterCopyWeekResult = z.infer<typeof zHrShiftRosterCopyWeekResult>;

export const zHrShiftRosterPublish = z.strictObject({
  legalEntityId: zId.optional(),
  weekStart: zLocalDate,
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  notifyChat: z.boolean().default(false),
});
export type HrShiftRosterPublish = z.input<typeof zHrShiftRosterPublish>;

export const zHrShiftRosterPublishResult = z.object({
  legalEntityId: zId,
  weekStart: zLocalDate,
  weekEnd: zLocalDate,
  publishedCount: z.number().int().min(0),
  alreadyPublishedCount: z.number().int().min(0),
  queuedChatCount: z.number().int().min(0),
  deduplicatedChatCount: z.number().int().min(0),
  skippedNoOptInCount: z.number().int().min(0),
});
export type HrShiftRosterPublishResult = z.infer<typeof zHrShiftRosterPublishResult>;

// ---------------------------------------------------------------------------
// S18-2 (#7865): Open Shifts & Self-Pickup Bidding
// ---------------------------------------------------------------------------

export const zHrShiftOpenSlotView = z.object({
  id: zId,
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable().optional(),
  workLocationCode: z.string().nullable().optional(),
  workLocationName: z.string().nullable().optional(),
  crossBranchAllowed: z.boolean().optional(),
  shiftTemplateId: zId,
  shiftCode: z.string(),
  shiftName: z.string(),
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1439),
  breakMinutes: z.number().int().min(0).max(480),
  crossesMidnight: z.boolean(),
  workDate: zLocalDate,
  slotsNeeded: z.number().int().min(1).max(50),
  approvedCount: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  remainingSlots: z.number().int().min(0),
  status: z.enum(HR_SHIFT_OPEN_SLOT_STATUSES),
  note: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrShiftOpenSlotView = z.infer<typeof zHrShiftOpenSlotView>;

export const zHrShiftOpenSlotList = z.strictObject({
  legalEntityId: zId.optional(),
  weekStart: zLocalDate.optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  status: z.enum(HR_SHIFT_OPEN_SLOT_STATUSES).optional(),
});
export type HrShiftOpenSlotList = z.input<typeof zHrShiftOpenSlotList>;

export const zHrShiftOpenSlotListResult = z.object({
  legalEntityId: zId,
  slots: z.array(zHrShiftOpenSlotView),
});
export type HrShiftOpenSlotListResult = z.infer<typeof zHrShiftOpenSlotListResult>;

export const zHrShiftOpenSlotCreate = z.strictObject({
  legalEntityId: zId.optional(),
  shiftTemplateId: zId,
  workDate: zLocalDate,
  departmentId: zId.nullable().optional(),
  workLocationId: zId.nullable().optional(),
  crossBranchAllowed: z.boolean().default(false),
  broadcastToFloaters: z.boolean().default(true),
  slotsNeeded: z.number().int().min(1).max(50).default(1),
  note: z.string().trim().max(HR_SHIFT_OPEN_NOTE_MAX).nullable().optional(),
});
export type HrShiftOpenSlotCreate = z.input<typeof zHrShiftOpenSlotCreate>;

export const zHrShiftOpenSlotClose = z.strictObject({
  id: zId,
});
export type HrShiftOpenSlotClose = z.input<typeof zHrShiftOpenSlotClose>;

export const zHrShiftOpenClaimView = z.object({
  id: zId,
  legalEntityId: zId,
  openSlotId: zId,
  workDate: zLocalDate,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable().optional(),
  workLocationCode: z.string().nullable().optional(),
  workLocationName: z.string().nullable().optional(),
  crossBranchAllowed: z.boolean().optional(),
  shiftTemplateId: zId,
  shiftCode: z.string(),
  shiftName: z.string(),
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1439),
  crossesMidnight: z.boolean(),
  slotStatus: z.enum(HR_SHIFT_OPEN_SLOT_STATUSES),
  slotsNeeded: z.number().int().min(1).max(50),
  employeeId: zId,
  employeeName: z.string(),
  employeeDepartmentId: zId.nullable(),
  employeeDepartmentName: z.string().nullable(),
  status: z.enum(HR_SHIFT_OPEN_CLAIM_STATUSES),
  note: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  reviewNote: z.string().nullable(),
  hasRestConflict: z.boolean(),
  hasLeaveConflict: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrShiftOpenClaimView = z.infer<typeof zHrShiftOpenClaimView>;

export const zHrShiftOpenClaimList = z.strictObject({
  legalEntityId: zId.optional(),
  openSlotId: zId.optional(),
  weekStart: zLocalDate.optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  status: z.enum(HR_SHIFT_OPEN_CLAIM_STATUSES).optional(),
});
export type HrShiftOpenClaimList = z.input<typeof zHrShiftOpenClaimList>;

export const zHrShiftOpenClaimListResult = z.object({
  legalEntityId: zId,
  claims: z.array(zHrShiftOpenClaimView),
});
export type HrShiftOpenClaimListResult = z.infer<typeof zHrShiftOpenClaimListResult>;

export const zHrShiftOpenClaimDecide = z.strictObject({
  claimId: zId,
  reviewNote: z.string().trim().max(HR_SHIFT_OPEN_NOTE_MAX).nullable().optional(),
  notifyChat: z.boolean().default(false),
});
export type HrShiftOpenClaimDecide = z.input<typeof zHrShiftOpenClaimDecide>;

export const zHrShiftOpenClaimDecisionResult = z.object({
  claim: zHrShiftOpenClaimView,
  slot: zHrShiftOpenSlotView,
  assignmentId: zId.nullable(),
  autoRejectedCount: z.number().int().min(0),
  queuedChatCount: z.number().int().min(0),
  deduplicatedChatCount: z.number().int().min(0),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrShiftOpenClaimDecisionResult = z.infer<typeof zHrShiftOpenClaimDecisionResult>;

export const zHrSelfShiftOpenSlotView = z.object({
  id: zId,
  legalEntityId: zId,
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  workLocationId: zId.nullable().optional(),
  workLocationCode: z.string().nullable().optional(),
  workLocationName: z.string().nullable().optional(),
  crossBranchAllowed: z.boolean().optional(),
  isCrossBranch: z.boolean().optional(),
  shiftTemplateId: zId,
  shiftCode: z.string(),
  shiftName: z.string(),
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1439),
  breakMinutes: z.number().int().min(0).max(480),
  crossesMidnight: z.boolean(),
  workDate: zLocalDate,
  slotsNeeded: z.number().int().min(1).max(50),
  remainingSlots: z.number().int().min(0),
  status: z.enum(HR_SHIFT_OPEN_SLOT_STATUSES),
  note: z.string().nullable(),
  claimId: zId.nullable(),
  claimStatus: z.enum(HR_SHIFT_OPEN_CLAIM_STATUSES).nullable(),
  claimNote: z.string().nullable(),
  eligible: z.boolean(),
  ineligibleReason: z.enum(HR_SHIFT_OPEN_INELIGIBLE_REASONS).nullable(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrSelfShiftOpenSlotView = z.infer<typeof zHrSelfShiftOpenSlotView>;

export const zHrSelfShiftOpenSlotList = z.strictObject({
  weekStart: zLocalDate.optional(),
  workLocationId: zId.optional(),
});
export type HrSelfShiftOpenSlotList = z.input<typeof zHrSelfShiftOpenSlotList>;

export const zHrSelfShiftOpenSlotListResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  departmentId: zId.nullable(),
  weekStart: zLocalDate,
  weekEnd: zLocalDate,
  slots: z.array(zHrSelfShiftOpenSlotView),
});
export type HrSelfShiftOpenSlotListResult = z.infer<typeof zHrSelfShiftOpenSlotListResult>;

export const zHrSelfShiftOpenClaimSubmit = z.strictObject({
  openSlotId: zId,
  note: z.string().trim().max(HR_SHIFT_OPEN_NOTE_MAX).nullable().optional(),
});
export type HrSelfShiftOpenClaimSubmit = z.input<typeof zHrSelfShiftOpenClaimSubmit>;

export const zHrSelfShiftOpenClaimCancel = z.strictObject({
  claimId: zId,
});
export type HrSelfShiftOpenClaimCancel = z.input<typeof zHrSelfShiftOpenClaimCancel>;

export const zHrSelfShiftOpenClaimResult = z.object({
  id: zId,
  legalEntityId: zId,
  openSlotId: zId,
  employeeId: zId,
  status: z.enum(HR_SHIFT_OPEN_CLAIM_STATUSES),
  note: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  reviewNote: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  otCapWarnings: z.array(zHrOtCapWarning).optional(),
});
export type HrSelfShiftOpenClaimResult = z.infer<typeof zHrSelfShiftOpenClaimResult>;

// ---------------------------------------------------------------------------
// S18-3 (#7866): Pseudonymized Ly Weekly Shift Schedule Check (`hr.shift.schedule_ai`)
// ---------------------------------------------------------------------------

export const HR_SHIFT_SCHEDULE_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed', 'no_data'] as const;
export type HrShiftScheduleAiState = (typeof HR_SHIFT_SCHEDULE_AI_STATES)[number];

export const zHrShiftScheduleAiAsk = z.strictObject({
  legalEntityId: zId.optional(),
  weekStart: zLocalDate.optional(),
  departmentId: zId.optional(),
  workLocationId: zId.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrShiftScheduleAiAsk = z.input<typeof zHrShiftScheduleAiAsk>;

export const zHrShiftScheduleAiCounts = z.strictObject({
  weekStart: zLocalDate,
  weekEnd: zLocalDate,
  totalEmployees: z.number().int().min(0),
  totalMatchingEmployees: z.number().int().min(0),
  truncated: z.boolean().optional(),
  totalAssignments: z.number().int().min(0),
  draftCount: z.number().int().min(0),
  publishedCount: z.number().int().min(0),
  openSlotsCount: z.number().int().min(0),
  unfilledSlotsCount: z.number().int().min(0),
  pendingOpenClaimsCount: z.number().int().min(0),
  restConflictCount: z.number().int().min(0),
  nightShiftCount: z.number().int().min(0),
  nightImbalanceCount: z.number().int().min(0),
  nearOtCapCount: z.number().int().min(0),
  exceedsOtCapCount: z.number().int().min(0),
  understaffedGapsCount: z.number().int().min(0).optional(),
  criticalUnderstaffedGapsCount: z.number().int().min(0).optional(),
  crossBranchFloaterCount: z.number().int().min(0).optional(),
});
export type HrShiftScheduleAiCounts = z.infer<typeof zHrShiftScheduleAiCounts>;

export const zHrShiftScheduleAiEmployeeItem = z.strictObject({
  alias: z.string().regex(/^E\d+$/),
  employeeId: zId,
  displayName: z.string().nullable(),
  departmentName: z.string().nullable(),
  shiftCount: z.number().int().min(0),
  draftCount: z.number().int().min(0),
  nightShiftCount: z.number().int().min(0),
  restConflictCount: z.number().int().min(0),
  annualOtHoursUsed: z.number().min(0),
  annualOtLimitHours: z.number().int().min(1),
  otCapPercent: z.number().min(0),
  nearOtCap: z.boolean(),
  exceedsOtCap: z.boolean(),
  shiftCodes: z.array(z.string()),
  dates: z.array(zLocalDate),
  isCrossBranchFloater: z.boolean().optional(),
});
export type HrShiftScheduleAiEmployeeItem = z.infer<typeof zHrShiftScheduleAiEmployeeItem>;

export const zHrShiftScheduleAiOpenSlotItem = z.strictObject({
  workDate: zLocalDate,
  shiftCode: z.string(),
  slotsNeeded: z.number().int().min(1),
  remainingSlots: z.number().int().min(0),
  pendingClaimsCount: z.number().int().min(0),
  crossBranchAllowed: z.boolean().optional(),
});
export type HrShiftScheduleAiOpenSlotItem = z.infer<typeof zHrShiftScheduleAiOpenSlotItem>;

export const zHrShiftScheduleAiResult = z.strictObject({
  status: z.enum(HR_SHIFT_SCHEDULE_AI_STATES),
  usedAi: z.boolean(),
  tainted: z.literal(true),
  legalEntityId: zId,
  weekStart: zLocalDate,
  weekEnd: zLocalDate,
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
  counts: zHrShiftScheduleAiCounts,
  employees: z.array(zHrShiftScheduleAiEmployeeItem),
  openSlots: z.array(zHrShiftScheduleAiOpenSlotItem),
  totalCount: z.number().int().min(0),
  truncated: z.boolean().optional(),
  promptTruncated: z.boolean().optional(),
});
export type HrShiftScheduleAiResult = z.infer<typeof zHrShiftScheduleAiResult>;

export const zHrShiftScheduleAiAudit = z.strictObject({
  aiStatus: z.enum(HR_SHIFT_SCHEDULE_AI_STATES),
  totalAssignments: z.number().int().min(0),
  draftCount: z.number().int().min(0),
  unfilledSlotsCount: z.number().int().min(0),
  pendingOpenClaimsCount: z.number().int().min(0),
  restConflictCount: z.number().int().min(0),
  nightImbalanceCount: z.number().int().min(0),
  nearOtCapCount: z.number().int().min(0),
});
export type HrShiftScheduleAiAudit = z.infer<typeof zHrShiftScheduleAiAudit>;
