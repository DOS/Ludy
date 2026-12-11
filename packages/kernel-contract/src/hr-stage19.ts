// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 19 S19-1 (#8005): Monthly timesheet period, deterministic rollup snapshot,
// lock/reopen lifecycle, dispute resolution, and PDPL-safe link-only Chat/Zalo OA notifications.
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId } from './schemas.ts';

export const HR_TIMESHEET_PERIOD_STATUSES = ['draft', 'published', 'locked'] as const;
export type HrTimesheetPeriodStatus = (typeof HR_TIMESHEET_PERIOD_STATUSES)[number];

export const HR_TIMESHEET_CONFIRMATION_STATUSES = ['pending', 'confirmed', 'disputed', 'resolved'] as const;
export type HrTimesheetConfirmationStatus = (typeof HR_TIMESHEET_CONFIRMATION_STATUSES)[number];

export const HR_TIMESHEET_NOTE_MAX = 500;

export const zHrTimesheetPeriodCounts = z.object({
  total: z.number().int().min(0),
  pending: z.number().int().min(0),
  confirmed: z.number().int().min(0),
  disputed: z.number().int().min(0),
  resolved: z.number().int().min(0),
});
export type HrTimesheetPeriodCounts = z.infer<typeof zHrTimesheetPeriodCounts>;

export const zHrTimesheetPeriodView = z.object({
  id: zId,
  legalEntityId: zId,
  month: zHrMonth,
  status: z.enum(HR_TIMESHEET_PERIOD_STATUSES),
  deadlineAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  publishedBy: zId.nullable(),
  lockedAt: z.string().nullable(),
  lockedBy: zId.nullable(),
  lockNote: z.string().nullable(),
  reopenedAt: z.string().nullable(),
  reopenedBy: zId.nullable(),
  reopenReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrTimesheetPeriodView = z.infer<typeof zHrTimesheetPeriodView>;

export const zHrTimesheetConfirmationView = z.object({
  id: zId,
  legalEntityId: zId,
  periodId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  standardDays: z.string(),
  workedDays: z.string(),
  workedHours: z.string(),
  paidLeaveDays: z.string(),
  unpaidDays: z.string(),
  otWeekdayHours: z.string(),
  otWeekendHours: z.string(),
  otHolidayHours: z.string(),
  nightHours: z.string(),
  lateCount: z.number().int().min(0),
  earlyLeaveCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  status: z.enum(HR_TIMESHEET_CONFIRMATION_STATUSES),
  confirmedAt: z.string().nullable(),
  confirmedBy: zId.nullable(),
  disputedAt: z.string().nullable(),
  disputeReason: z.string().nullable(),
  correctionId: zId.nullable(),
  resolvedAt: z.string().nullable(),
  resolvedBy: zId.nullable(),
  resolutionNote: z.string().nullable(),
  snapshotAt: z.string(),
  updatedAt: z.string(),
});
export type HrTimesheetConfirmationView = z.infer<typeof zHrTimesheetConfirmationView>;

export const zHrTimesheetPeriodGet = z.strictObject({
  legalEntityId: zId.optional(),
  month: zHrMonth,
  departmentId: zId.optional(),
  status: z.enum(HR_TIMESHEET_CONFIRMATION_STATUSES).optional(),
});
export type HrTimesheetPeriodGet = z.input<typeof zHrTimesheetPeriodGet>;

export const zHrTimesheetPeriodGetResult = z.object({
  legalEntityId: zId,
  month: zHrMonth,
  period: zHrTimesheetPeriodView.nullable(),
  rows: z.array(zHrTimesheetConfirmationView),
  counts: zHrTimesheetPeriodCounts,
});
export type HrTimesheetPeriodGetResult = z.infer<typeof zHrTimesheetPeriodGetResult>;

export const zHrTimesheetPeriodPublish = z.strictObject({
  legalEntityId: zId.optional(),
  month: zHrMonth,
  deadlineAt: z.iso.datetime({ offset: true }).nullable().optional(),
  notifyEmployees: z.boolean().default(false),
});
export type HrTimesheetPeriodPublish = z.input<typeof zHrTimesheetPeriodPublish>;

export const zHrTimesheetPeriodPublishResult = z.object({
  period: zHrTimesheetPeriodView,
  counts: zHrTimesheetPeriodCounts,
  snapshotCreatedCount: z.number().int().min(0),
  snapshotUpdatedCount: z.number().int().min(0),
  snapshotUnchangedCount: z.number().int().min(0),
  reconfirmedResetCount: z.number().int().min(0),
  queuedChatCount: z.number().int().min(0),
  deduplicatedChatCount: z.number().int().min(0),
  skippedNoOptInCount: z.number().int().min(0),
});
export type HrTimesheetPeriodPublishResult = z.infer<typeof zHrTimesheetPeriodPublishResult>;

export const zHrTimesheetPeriodLock = z.strictObject({
  periodId: zId,
  forceLock: z.boolean().default(false),
  lockNote: z.string().trim().max(HR_TIMESHEET_NOTE_MAX).nullable().optional(),
});
export type HrTimesheetPeriodLock = z.input<typeof zHrTimesheetPeriodLock>;

export const zHrTimesheetPeriodLockResult = z.object({
  period: zHrTimesheetPeriodView,
  counts: zHrTimesheetPeriodCounts,
});
export type HrTimesheetPeriodLockResult = z.infer<typeof zHrTimesheetPeriodLockResult>;

export const zHrTimesheetPeriodReopen = z.strictObject({
  periodId: zId,
  reopenReason: z.string().trim().min(3).max(HR_TIMESHEET_NOTE_MAX),
});
export type HrTimesheetPeriodReopen = z.input<typeof zHrTimesheetPeriodReopen>;

export const zHrTimesheetPeriodReopenResult = z.object({
  period: zHrTimesheetPeriodView,
  counts: zHrTimesheetPeriodCounts,
});
export type HrTimesheetPeriodReopenResult = z.infer<typeof zHrTimesheetPeriodReopenResult>;

export const zHrTimesheetConfirmationResolveDispute = z.strictObject({
  confirmationId: zId,
  expectedDisputedAt: z.iso.datetime({ offset: true }).optional(),
  requireReconfirm: z.boolean().default(false),
  resolutionNote: z.string().trim().min(1).max(HR_TIMESHEET_NOTE_MAX),
  notifyEmployee: z.boolean().default(false),
});
export type HrTimesheetConfirmationResolveDispute = z.input<typeof zHrTimesheetConfirmationResolveDispute>;

export const zHrTimesheetConfirmationResolveDisputeResult = z.object({
  confirmation: zHrTimesheetConfirmationView,
  queuedChatCount: z.number().int().min(0),
  deduplicatedChatCount: z.number().int().min(0),
  skippedNoOptInCount: z.number().int().min(0),
});
export type HrTimesheetConfirmationResolveDisputeResult = z.infer<typeof zHrTimesheetConfirmationResolveDisputeResult>;

export const zHrSelfTimesheetItem = z.object({
  period: zHrTimesheetPeriodView,
  confirmation: zHrTimesheetConfirmationView,
});
export type HrSelfTimesheetItem = z.infer<typeof zHrSelfTimesheetItem>;

export const zHrSelfTimesheetList = z.strictObject({
  limit: z.number().int().min(1).max(50).default(12),
  month: zHrMonth.optional(),
});
export type HrSelfTimesheetList = z.input<typeof zHrSelfTimesheetList>;

export const zHrSelfTimesheetListResult = z.object({
  employeeId: zId.nullable(),
  items: z.array(zHrSelfTimesheetItem),
});
export type HrSelfTimesheetListResult = z.infer<typeof zHrSelfTimesheetListResult>;

export const zHrSelfTimesheetGet = z
  .strictObject({
    periodId: zId.optional(),
    confirmationId: zId.optional(),
    month: zHrMonth.optional(),
  })
  .refine((v) => Boolean(v.periodId || v.confirmationId || v.month), {
    message: 'periodId, confirmationId, or month is required',
  });
export type HrSelfTimesheetGet = z.input<typeof zHrSelfTimesheetGet>;

export const zHrSelfTimesheetConfirm = z.strictObject({
  confirmationId: zId,
  expectedSnapshotAt: z.iso.datetime({ offset: true }).optional(),
});
export type HrSelfTimesheetConfirm = z.input<typeof zHrSelfTimesheetConfirm>;

export const zHrSelfTimesheetDispute = z.strictObject({
  confirmationId: zId,
  reason: z.string().trim().min(1).max(HR_TIMESHEET_NOTE_MAX),
  correctionId: zId.nullable().optional(),
});
export type HrSelfTimesheetDispute = z.input<typeof zHrSelfTimesheetDispute>;

// ---------------------------------------------------------------------------
// S19-3 (#8007): Pseudonymized Ly Monthly Timesheet Freeze Check (`hr.timesheet_freeze_check`)
// ---------------------------------------------------------------------------

export const HR_TIMESHEET_FREEZE_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed', 'no_data'] as const;
export type HrTimesheetFreezeAiState = (typeof HR_TIMESHEET_FREEZE_AI_STATES)[number];

export const HR_TIMESHEET_FREEZE_PERIOD_STATES = ['unopened', ...HR_TIMESHEET_PERIOD_STATUSES] as const;
export type HrTimesheetFreezePeriodState = (typeof HR_TIMESHEET_FREEZE_PERIOD_STATES)[number];

export const zHrTimesheetFreezeAiAsk = z.strictObject({
  legalEntityId: zId.optional(),
  month: zHrMonth,
  departmentId: zId.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrTimesheetFreezeAiAsk = z.input<typeof zHrTimesheetFreezeAiAsk>;

export const zHrTimesheetFreezeAiCounts = z.strictObject({
  month: zHrMonth,
  periodStatus: z.enum(HR_TIMESHEET_FREEZE_PERIOD_STATES),
  deadlinePassed: z.boolean(),
  totalEmployees: z.number().int().min(0),
  totalMatchingEmployees: z.number().int().min(0),
  truncated: z.boolean().optional(),
  pendingCount: z.number().int().min(0),
  confirmedCount: z.number().int().min(0),
  disputedCount: z.number().int().min(0),
  resolvedCount: z.number().int().min(0),
  missingCheckoutEmployees: z.number().int().min(0),
  pendingCorrectionsCount: z.number().int().min(0),
  highLateOrEarlyCount: z.number().int().min(0),
  highOtCount: z.number().int().min(0),
  zeroWorkedDaysCount: z.number().int().min(0),
  lockReady: z.boolean(),
});
export type HrTimesheetFreezeAiCounts = z.infer<typeof zHrTimesheetFreezeAiCounts>;

export const zHrTimesheetFreezeAiEmployeeItem = z.strictObject({
  alias: z.string().regex(/^E\d+$/),
  employeeId: zId,
  displayName: z.string().nullable(),
  departmentName: z.string().nullable(),
  confirmationStatus: z.enum(HR_TIMESHEET_CONFIRMATION_STATUSES),
  standardDays: z.string(),
  workedDays: z.string(),
  workedHours: z.string(),
  paidLeaveDays: z.string(),
  unpaidDays: z.string(),
  otWeekdayHours: z.string(),
  otWeekendHours: z.string(),
  otHolidayHours: z.string(),
  nightHours: z.string(),
  lateCount: z.number().int().min(0),
  earlyLeaveCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  hasLinkedCorrection: z.boolean(),
  hasDisputeReason: z.boolean(),
  hasResolutionNote: z.boolean(),
});
export type HrTimesheetFreezeAiEmployeeItem = z.infer<typeof zHrTimesheetFreezeAiEmployeeItem>;

export const zHrTimesheetFreezeAiResult = z.strictObject({
  status: z.enum(HR_TIMESHEET_FREEZE_AI_STATES),
  usedAi: z.boolean(),
  tainted: z.literal(true),
  legalEntityId: zId,
  month: zHrMonth,
  periodStatus: z.enum(HR_TIMESHEET_FREEZE_PERIOD_STATES),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
  counts: zHrTimesheetFreezeAiCounts,
  employees: z.array(zHrTimesheetFreezeAiEmployeeItem),
  totalCount: z.number().int().min(0),
  truncated: z.boolean().optional(),
  promptTruncated: z.boolean().optional(),
});
export type HrTimesheetFreezeAiResult = z.infer<typeof zHrTimesheetFreezeAiResult>;

export const zHrTimesheetFreezeAiAudit = z.strictObject({
  aiStatus: z.enum(HR_TIMESHEET_FREEZE_AI_STATES),
  month: zHrMonth,
  periodStatus: z.enum(HR_TIMESHEET_FREEZE_PERIOD_STATES),
  totalEmployees: z.number().int().min(0),
  pendingCount: z.number().int().min(0),
  disputedCount: z.number().int().min(0),
  missingCheckoutEmployees: z.number().int().min(0),
  pendingCorrectionsCount: z.number().int().min(0),
  lockReady: z.boolean(),
});
export type HrTimesheetFreezeAiAudit = z.infer<typeof zHrTimesheetFreezeAiAudit>;
