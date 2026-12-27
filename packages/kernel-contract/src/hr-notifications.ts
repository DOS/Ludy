// SPDX-License-Identifier: AGPL-3.0-only
// Stage 37 S37-1 (#9727): Strictly content-free, PDPL-safe native HR notification kinds and outbox events.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_APPROVAL_WAITING_KIND = 'hr.approval_waiting';
export const HR_ATTENDANCE_REMINDER_KIND = 'hr.attendance_reminder';
export const HR_TIMESHEET_PUBLISHED_KIND = 'hr.timesheet_published';
export const HR_SHIFT_PUBLISHED_KIND = 'hr.shift_published';
export const HR_PAYSLIP_PUBLISHED_KIND = 'hr.payslip_published';
export const HR_CERTIFICATE_RENEWAL_DUE_KIND = 'hr.certificate_renewal_due';

export const HR_NOTIFICATION_KINDS = [
  HR_APPROVAL_WAITING_KIND,
  HR_ATTENDANCE_REMINDER_KIND,
  HR_TIMESHEET_PUBLISHED_KIND,
  HR_SHIFT_PUBLISHED_KIND,
  HR_PAYSLIP_PUBLISHED_KIND,
] as const;

export type HrNotificationKind = (typeof HR_NOTIFICATION_KINDS)[number];

export const HR_APPROVAL_WAITING_EVENT = 'hr.approval.waiting';
export const HR_ATTENDANCE_REMINDER_EVENT = 'hr.attendance.reminder_due';
export const HR_TIMESHEET_PUBLISHED_EVENT = 'hr.timesheet.published';
export const HR_SHIFT_PUBLISHED_EVENT = 'hr.shift.published';
export const HR_PAYSLIP_PUBLISHED_EVENT = 'hr.payslip.published';

export const HR_NOTIFYING_EVENTS = [
  HR_APPROVAL_WAITING_EVENT,
  HR_ATTENDANCE_REMINDER_EVENT,
  HR_TIMESHEET_PUBLISHED_EVENT,
  HR_SHIFT_PUBLISHED_EVENT,
  HR_PAYSLIP_PUBLISHED_EVENT,
] as const;

export type HrNotifyingEvent = (typeof HR_NOTIFYING_EVENTS)[number];

export const HR_APPROVAL_REQUEST_KINDS = [
  'leave',
  'overtime',
  'correction',
  'business_trip',
  'salary_advance',
  'staff_expense',
  'commission_statement',
  'payroll_budget_overrun',
  'hiring_budget_alert',
] as const;

export type HrApprovalRequestKind = (typeof HR_APPROVAL_REQUEST_KINDS)[number];

export const zHrNotificationDispatchInput = z.strictObject({
  eventId: zId,
});

export const zHrNotificationRemindersSweepInput = z.strictObject({
  atIso: z.string().datetime({ offset: true }).optional(),
  workweek: z.enum(['mon_fri', 'mon_sat', 'all_days']).optional(),
});

export type HrNotificationRemindersSweepInput = z.infer<typeof zHrNotificationRemindersSweepInput>;

export const zHrNotificationRemindersSweepResult = z.strictObject({
  evaluatedAt: z.string(),
  dateVn: z.string(),
  quietHours: z.boolean(),
  workday: z.boolean(),
  candidates: z.number().int().nonnegative(),
  notified: z.number().int().nonnegative(),
  deduplicated: z.number().int().nonnegative(),
});

export type HrNotificationRemindersSweepResult = z.infer<typeof zHrNotificationRemindersSweepResult>;

export const zHrApprovalWaitingEventPayload = z.strictObject({
  requestKind: z.enum(HR_APPROVAL_REQUEST_KINDS),
  requestId: zId,
  legalEntityId: zId,
  branchManagerUserId: zId.nullable().optional(),
  departmentManagerUserId: zId.nullable().optional(),
});

export const zHrTimesheetPublishedEventPayload = z.strictObject({
  periodId: zId,
  legalEntityId: zId,
});

export const zHrShiftPublishedEventPayload = z.strictObject({
  legalEntityId: zId,
  weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  departmentId: zId.nullable().optional(),
});

export const zHrPayslipPublishedEventPayload = z.strictObject({
  runId: zId,
  legalEntityId: zId,
});

export const zHrAttendanceReminderEventPayload = z.strictObject({
  dateVn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const zHrCertificateRenewalSweepInput = z.strictObject({
  atIso: z.string().datetime({ offset: true }).optional(),
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export type HrCertificateRenewalSweepInput = z.infer<typeof zHrCertificateRenewalSweepInput>;

export const zHrCertificateRenewalSweepResult = z.strictObject({
  evaluatedAt: z.string(),
  asOfDate: z.string(),
  orgTimezone: z.string(),
  dueCertificates: z.number().int().nonnegative(),
  candidates: z.number().int().nonnegative(),
  notified: z.number().int().nonnegative(),
  deduplicated: z.number().int().nonnegative(),
});

export type HrCertificateRenewalSweepResult = z.infer<typeof zHrCertificateRenewalSweepResult>;
