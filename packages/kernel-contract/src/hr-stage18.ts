// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 18 S18-1 (#7864): Smart Shifts weekly copy & publish roster workflow,
// draft/published visibility statuses, and Stage 18 open-shift status enums.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_SHIFT_PUBLISH_STATUSES = ['draft', 'published'] as const;
export type HrShiftPublishStatus = (typeof HR_SHIFT_PUBLISH_STATUSES)[number];

export const HR_SHIFT_OPEN_SLOT_STATUSES = ['open', 'filled', 'closed', 'cancelled'] as const;
export type HrShiftOpenSlotStatus = (typeof HR_SHIFT_OPEN_SLOT_STATUSES)[number];

export const HR_SHIFT_OPEN_CLAIM_STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;
export type HrShiftOpenClaimStatus = (typeof HR_SHIFT_OPEN_CLAIM_STATUSES)[number];

export const zHrShiftRosterCopyWeek = z
  .strictObject({
    legalEntityId: zId.optional(),
    sourceWeekStart: zLocalDate,
    targetWeekStart: zLocalDate,
    repeatWeeks: z.number().int().min(1).max(4).default(1),
    departmentId: zId.optional(),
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
});
export type HrShiftRosterCopyWeekResult = z.infer<typeof zHrShiftRosterCopyWeekResult>;

export const zHrShiftRosterPublish = z.strictObject({
  legalEntityId: zId.optional(),
  weekStart: zLocalDate,
  departmentId: zId.optional(),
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
