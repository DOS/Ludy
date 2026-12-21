// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 5C (#4447) & Stage 8B (#5423): Web/PWA 1-click attendance check-in/out, office QR stamp,
// opt-in workplace GPS & WiFi geofence verification at tap time only, deterministic anomaly detection,
// metered Ly narration, human exception approval, and monthly payroll rollup.
// Zero biometric, FaceID, photo, or continuous location tracking stored (Vietnam PDPL 91/2025/QH15).
import { z } from 'zod';
import { HR_HOLIDAY_OVERRIDE_KINDS } from './holidays.ts';
import { zHrOvertimeAnnualCapHours } from './hr-overtime.ts';
import { zHrMonth } from './hr-payroll.ts';
import { HR_TIMESHEET_PERIOD_STATUSES } from './hr-stage19.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_ATTENDANCE_METHODS = ['web', 'qr', 'manual', 'kiosk_pin'] as const;
export type HrAttendanceMethod = (typeof HR_ATTENDANCE_METHODS)[number];

export const HR_ATTENDANCE_QR_MODES = ['static', 'rotating'] as const;
export type HrAttendanceQrMode = (typeof HR_ATTENDANCE_QR_MODES)[number];

export const HR_ATTENDANCE_SELF_CHECKIN_METHODS = ['web', 'qr'] as const;
export type HrAttendanceSelfCheckinMethod = (typeof HR_ATTENDANCE_SELF_CHECKIN_METHODS)[number];

export const HR_ATTENDANCE_STATUSES = ['present', 'half_day', 'missing_checkout', 'adjusted'] as const;
export type HrAttendanceStatus = (typeof HR_ATTENDANCE_STATUSES)[number];

export const HR_GEOFENCE_ENFORCEMENT_MODES = ['advisory', 'strict'] as const;
export type HrGeofenceEnforcementMode = (typeof HR_GEOFENCE_ENFORCEMENT_MODES)[number];

export const HR_ATTENDANCE_GEOFENCE_STATUSES = ['not_configured', 'verified', 'out_of_zone', 'unverified'] as const;
export type HrAttendanceGeofenceStatus = (typeof HR_ATTENDANCE_GEOFENCE_STATUSES)[number];

export const HR_ATTENDANCE_EXCEPTION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type HrAttendanceExceptionStatus = (typeof HR_ATTENDANCE_EXCEPTION_STATUSES)[number];

export const HR_ATTENDANCE_ANOMALY_KINDS = [
  'missing_checkout',
  'short_day',
  'long_day',
  'weekend_work',
  'holiday_work',
  'out_of_zone',
] as const;
export type HrAttendanceAnomalyKind = (typeof HR_ATTENDANCE_ANOMALY_KINDS)[number];

export const HR_ATTENDANCE_NOTE_MAX = 500;
export const HR_ATTENDANCE_QR_TOKEN_MAX = 512;
export const HR_GEOFENCE_NAME_MAX = 160;
export const HR_GEOFENCE_SSID_MAX = 64;
export const HR_GEOFENCE_BSSID_MAX = 64;
export const HR_GEOFENCE_RADIUS_MIN = 20;
export const HR_GEOFENCE_RADIUS_MAX = 10_000;

export const zHrSelfAttendanceCheckIn = z
  .strictObject({
    method: z.enum(HR_ATTENDANCE_SELF_CHECKIN_METHODS).default('web'),
    qrToken: z.string().trim().min(1).max(HR_ATTENDANCE_QR_TOKEN_MAX).optional(),
    note: z.string().trim().min(1).max(HR_ATTENDANCE_NOTE_MAX).optional(),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
    wifiBssid: z.string().trim().min(1).max(HR_GEOFENCE_BSSID_MAX).optional(),
    wifiSsid: z.string().trim().min(1).max(HR_GEOFENCE_SSID_MAX).optional(),
  })
  .refine((v) => v.method !== 'qr' || (typeof v.qrToken === 'string' && v.qrToken.length > 0), {
    message: 'qrToken is required when check-in method is qr',
    path: ['qrToken'],
  })
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), {
    message: 'latitude and longitude must be provided together',
    path: ['latitude'],
  });
export type HrSelfAttendanceCheckIn = z.input<typeof zHrSelfAttendanceCheckIn>;

export const zHrSelfAttendanceCheckOut = z
  .strictObject({
    workDate: zLocalDate.optional(),
    qrToken: z.string().trim().min(1).max(HR_ATTENDANCE_QR_TOKEN_MAX).optional(),
    note: z.string().trim().min(1).max(HR_ATTENDANCE_NOTE_MAX).optional(),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
    wifiBssid: z.string().trim().min(1).max(HR_GEOFENCE_BSSID_MAX).optional(),
    wifiSsid: z.string().trim().min(1).max(HR_GEOFENCE_SSID_MAX).optional(),
  })
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), {
    message: 'latitude and longitude must be provided together',
    path: ['latitude'],
  });
export type HrSelfAttendanceCheckOut = z.input<typeof zHrSelfAttendanceCheckOut>;

export const zHrSelfAttendanceList = z.strictObject({
  month: zHrMonth.optional(),
});
export type HrSelfAttendanceList = z.input<typeof zHrSelfAttendanceList>;

export const zHrAttendanceLogView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  workDate: zLocalDate,
  checkedInAt: z.string().nullable(),
  checkedOutAt: z.string().nullable(),
  checkInMethod: z.enum(HR_ATTENDANCE_METHODS),
  workedMinutes: z.number().int().min(0).max(1440).nullable(),
  status: z.enum(HR_ATTENDANCE_STATUSES),
  note: z.string().nullable(),
  anomalies: z.array(z.enum(HR_ATTENDANCE_ANOMALY_KINDS)),
  shiftTemplateCode: z.string().nullable().optional(),
  shiftTemplateName: z.string().nullable().optional(),
  lateMinutes: z.number().int().min(0).optional(),
  earlyLeaveMinutes: z.number().int().min(0).optional(),
  nightMinutes: z.number().int().min(0).optional(),
  geofenceId: zId.nullable().optional(),
  geofenceName: z.string().nullable().optional(),
  geofenceStatus: z.enum(HR_ATTENDANCE_GEOFENCE_STATUSES).optional(),
  geofenceDistanceMeters: z.number().int().min(0).nullable().optional(),
  wifiVerified: z.boolean().nullable().optional(),
  checkoutGeofenceStatus: z.enum(HR_ATTENDANCE_GEOFENCE_STATUSES).nullable().optional(),
  checkoutDistanceMeters: z.number().int().min(0).nullable().optional(),
  checkoutWifiVerified: z.boolean().nullable().optional(),
  exceptionStatus: z.enum(HR_ATTENDANCE_EXCEPTION_STATUSES).nullable().optional(),
  exceptionDecidedAt: z.string().nullable().optional(),
  workLocationId: zId.nullable().optional(),
  kioskDeviceId: zId.nullable().optional(),
  offlineQueued: z.boolean().optional(),
  qrMode: z.enum(HR_ATTENDANCE_QR_MODES).nullable().optional(),
  updatedAt: z.string(),
});
export type HrAttendanceLogView = z.infer<typeof zHrAttendanceLogView>;

export const zHrAttendanceSummary = z.object({
  presentDays: z.number().int().min(0),
  halfDays: z.number().int().min(0),
  missingCheckoutDays: z.number().int().min(0),
  adjustedDays: z.number().int().min(0),
  totalWorkedMinutes: z.number().int().min(0),
  totalLateMinutes: z.number().int().min(0).optional(),
  totalEarlyLeaveMinutes: z.number().int().min(0).optional(),
  totalNightMinutes: z.number().int().min(0).optional(),
  outOfZoneDays: z.number().int().min(0).optional(),
});
export type HrAttendanceSummary = z.infer<typeof zHrAttendanceSummary>;

export const zHrSelfGeofenceWorkplacePrompt = z.object({
  id: zId,
  name: z.string(),
  radiusMeters: z.number().int().min(HR_GEOFENCE_RADIUS_MIN).max(HR_GEOFENCE_RADIUS_MAX),
  requiresCoordinates: z.boolean(),
  requiresWifi: z.boolean(),
  wifiSsid: z.string().nullable(),
  enforcementMode: z.enum(HR_GEOFENCE_ENFORCEMENT_MODES),
  requireOnCheckout: z.boolean(),
});
export type HrSelfGeofenceWorkplacePrompt = z.infer<typeof zHrSelfGeofenceWorkplacePrompt>;

export const zHrSelfGeofencePolicy = z.object({
  enabledCount: z.number().int().min(0),
  requiresCoordinates: z.boolean(),
  requiresWifi: z.boolean(),
  wifiSsids: z.array(z.string()),
  enforcementMode: z.enum(HR_GEOFENCE_ENFORCEMENT_MODES).nullable(),
  requireOnCheckout: z.boolean(),
  workplaces: z.array(zHrSelfGeofenceWorkplacePrompt),
});
export type HrSelfGeofencePolicy = z.infer<typeof zHrSelfGeofencePolicy>;

export const zHrSelfAttendanceListResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  month: zHrMonth,
  today: zLocalDate,
  todayLog: zHrAttendanceLogView.nullable(),
  openLog: zHrAttendanceLogView.nullable(),
  logs: z.array(zHrAttendanceLogView),
  summary: zHrAttendanceSummary,
  geofencePolicy: zHrSelfGeofencePolicy.optional(),
});
export type HrSelfAttendanceListResult = z.infer<typeof zHrSelfAttendanceListResult>;

export const zHrWorkplaceGeofenceView = z.object({
  id: zId,
  legalEntityId: zId,
  workLocationId: zId.nullable().optional(),
  name: z.string(),
  latitude: z.string().nullable(),
  longitude: z.string().nullable(),
  radiusMeters: z.number().int().min(HR_GEOFENCE_RADIUS_MIN).max(HR_GEOFENCE_RADIUS_MAX),
  wifiBssid: z.string().nullable(),
  wifiSsid: z.string().nullable(),
  enforcementMode: z.enum(HR_GEOFENCE_ENFORCEMENT_MODES),
  requireOnCheckout: z.boolean(),
  enabled: z.boolean(),
  updatedAt: z.string(),
});
export type HrWorkplaceGeofenceView = z.infer<typeof zHrWorkplaceGeofenceView>;

export const zHrWorkplaceGeofenceList = z.strictObject({
  legalEntityId: zId.optional(),
});
export type HrWorkplaceGeofenceList = z.input<typeof zHrWorkplaceGeofenceList>;

export const zHrWorkplaceGeofenceListResult = z.object({
  legalEntityId: zId,
  geofences: z.array(zHrWorkplaceGeofenceView),
});
export type HrWorkplaceGeofenceListResult = z.infer<typeof zHrWorkplaceGeofenceListResult>;

export const zHrWorkplaceGeofenceCreate = z
  .strictObject({
    legalEntityId: zId.optional(),
    workLocationId: zId.nullable().optional(),
    name: z.string().trim().min(1).max(HR_GEOFENCE_NAME_MAX),
    latitude: z.number().finite().min(-90).max(90).nullable().optional(),
    longitude: z.number().finite().min(-180).max(180).nullable().optional(),
    radiusMeters: z.number().int().min(HR_GEOFENCE_RADIUS_MIN).max(HR_GEOFENCE_RADIUS_MAX).default(100),
    wifiBssid: z.string().trim().min(1).max(HR_GEOFENCE_BSSID_MAX).nullable().optional(),
    wifiSsid: z.string().trim().min(1).max(HR_GEOFENCE_SSID_MAX).nullable().optional(),
    enforcementMode: z.enum(HR_GEOFENCE_ENFORCEMENT_MODES).default('advisory'),
    requireOnCheckout: z.boolean().default(false),
    enabled: z.boolean().default(false),
  })
  .refine((v) => ((v.latitude ?? null) === null) === ((v.longitude ?? null) === null), {
    message: 'latitude and longitude must both be set or both be null',
    path: ['latitude'],
  });
export type HrWorkplaceGeofenceCreate = z.input<typeof zHrWorkplaceGeofenceCreate>;

export const zHrWorkplaceGeofenceUpdate = z
  .strictObject({
    geofenceId: zId,
    workLocationId: zId.nullable().optional(),
    name: z.string().trim().min(1).max(HR_GEOFENCE_NAME_MAX),
    latitude: z.number().finite().min(-90).max(90).nullable().optional(),
    longitude: z.number().finite().min(-180).max(180).nullable().optional(),
    radiusMeters: z.number().int().min(HR_GEOFENCE_RADIUS_MIN).max(HR_GEOFENCE_RADIUS_MAX).default(100),
    wifiBssid: z.string().trim().min(1).max(HR_GEOFENCE_BSSID_MAX).nullable().optional(),
    wifiSsid: z.string().trim().min(1).max(HR_GEOFENCE_SSID_MAX).nullable().optional(),
    enforcementMode: z.enum(HR_GEOFENCE_ENFORCEMENT_MODES).default('advisory'),
    requireOnCheckout: z.boolean().default(false),
    enabled: z.boolean().default(false),
  })
  .refine((v) => ((v.latitude ?? null) === null) === ((v.longitude ?? null) === null), {
    message: 'latitude and longitude must both be set or both be null',
    path: ['latitude'],
  });
export type HrWorkplaceGeofenceUpdate = z.input<typeof zHrWorkplaceGeofenceUpdate>;

export const zHrWorkplaceGeofenceToggle = z.strictObject({
  geofenceId: zId,
  enabled: z.boolean(),
});
export type HrWorkplaceGeofenceToggle = z.input<typeof zHrWorkplaceGeofenceToggle>;

export const zHrAttendanceExceptionDecide = z.strictObject({
  logId: zId,
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().min(1).max(HR_ATTENDANCE_NOTE_MAX).nullable().optional(),
});
export type HrAttendanceExceptionDecide = z.input<typeof zHrAttendanceExceptionDecide>;

export const zHrAttendanceList = z.strictObject({
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  anomaliesOnly: z.boolean().default(false),
});
export type HrAttendanceList = z.input<typeof zHrAttendanceList>;

export const zHrAdminAttendanceRow = zHrAttendanceLogView.extend({
  employeeName: z.string(),
  payBasis: z.enum(['monthly', 'hourly', 'piece_rate']),
});
export type HrAdminAttendanceRow = z.infer<typeof zHrAdminAttendanceRow>;

export const zHrAttendanceAnomaly = z.object({
  logId: zId,
  employeeId: zId,
  employeeName: z.string(),
  workDate: zLocalDate,
  kind: z.enum(HR_ATTENDANCE_ANOMALY_KINDS),
  workedMinutes: z.number().int().min(0).max(1440).nullable(),
  status: z.enum(HR_ATTENDANCE_STATUSES),
  distanceMeters: z.number().int().min(0).nullable().optional(),
  exceptionStatus: z.enum(HR_ATTENDANCE_EXCEPTION_STATUSES).nullable().optional(),
});
export type HrAttendanceAnomaly = z.infer<typeof zHrAttendanceAnomaly>;

export const zHrAttendanceQrStatus = z.object({
  configured: z.boolean(),
  activeConfigId: zId.nullable(),
  legalEntityId: zId,
  rotatedAt: z.string().nullable(),
});
export type HrAttendanceQrStatus = z.infer<typeof zHrAttendanceQrStatus>;

export const zHrAttendanceListResult = z.object({
  month: zHrMonth,
  today: zLocalDate,
  legalEntityId: zId,
  logs: z.array(zHrAdminAttendanceRow),
  anomalies: z.array(zHrAttendanceAnomaly),
  qrConfig: zHrAttendanceQrStatus,
  geofences: z.array(zHrWorkplaceGeofenceView).optional(),
});
export type HrAttendanceListResult = z.infer<typeof zHrAttendanceListResult>;

export const zHrAttendanceAdjust = z
  .strictObject({
    employeeId: zId,
    workDate: zLocalDate,
    checkedInAt: z.string().datetime({ offset: true }).nullable().optional(),
    checkedOutAt: z.string().datetime({ offset: true }).nullable().optional(),
    checkInMethod: z.enum(HR_ATTENDANCE_METHODS).default('manual'),
    workedMinutes: z.number().int().min(0).max(1440).nullable().optional(),
    status: z.enum(['present', 'half_day', 'adjusted']).default('adjusted'),
    note: z.string().trim().min(1).max(HR_ATTENDANCE_NOTE_MAX).nullable().optional(),
    expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine(
    (v) => {
      if (!v.checkedInAt || !v.checkedOutAt) return true;
      return Date.parse(v.checkedOutAt) >= Date.parse(v.checkedInAt);
    },
    { message: 'checkedOutAt cannot be earlier than checkedInAt', path: ['checkedOutAt'] },
  );
export type HrAttendanceAdjust = z.input<typeof zHrAttendanceAdjust>;

export const zHrAttendanceQrRotate = z.strictObject({
  legalEntityId: zId.optional(),
});
export type HrAttendanceQrRotate = z.input<typeof zHrAttendanceQrRotate>;

export const zHrAttendanceQrRotateResult = z.object({
  configId: zId,
  legalEntityId: zId,
  secret: z.string(),
  rotatedAt: z.string(),
});
export type HrAttendanceQrRotateResult = z.infer<typeof zHrAttendanceQrRotateResult>;

export const zHrAttendanceRollupToPayroll = z.strictObject({
  runId: zId,
  allowIncomplete: z.boolean().default(false),
});
export type HrAttendanceRollupToPayroll = z.input<typeof zHrAttendanceRollupToPayroll>;

export const zHrAttendanceRollupRow = z.object({
  lineId: zId,
  employeeId: zId,
  employeeName: z.string(),
  workedDays: z.string(),
  paidLeaveDays: z.string(),
  unpaidLeaveDays: z.string(),
  workedHours: z.string().nullable(),
  overtimeHours: z.string(),
  nightHours: z.string(),
});
export type HrAttendanceRollupRow = z.infer<typeof zHrAttendanceRollupRow>;

export const zHrAttendanceRollupTimesheetPeriod = z.object({
  periodId: zId.nullable(),
  status: z.enum(HR_TIMESHEET_PERIOD_STATUSES).nullable(),
  deadlineAt: z.string().nullable(),
  unconfirmedCount: z.number().int().min(0),
  disputedCount: z.number().int().min(0),
  warningMessage: z.string().nullable(),
});
export type HrAttendanceRollupTimesheetPeriod = z.infer<typeof zHrAttendanceRollupTimesheetPeriod>;

export const zHrAttendanceRollupResult = z.object({
  runId: zId,
  month: zHrMonth,
  updatedCount: z.number().int().min(0),
  skippedEmployeeCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  rows: z.array(zHrAttendanceRollupRow),
  timesheetPeriod: zHrAttendanceRollupTimesheetPeriod.optional(),
});
export type HrAttendanceRollupResult = z.infer<typeof zHrAttendanceRollupResult>;

export const ATTENDANCE_ANOMALY_AI_REASONS = ['ok', 'off', 'budget', 'rate_limited', 'unavailable', 'refused'] as const;
export type AttendanceAnomalyAiReason = (typeof ATTENDANCE_ANOMALY_AI_REASONS)[number];

export const zHrAttendanceAnomaliesAudit = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId,
  aiReason: z.enum(ATTENDANCE_ANOMALY_AI_REASONS),
});
export type HrAttendanceAnomaliesAudit = z.infer<typeof zHrAttendanceAnomaliesAudit>;

export const zHrAttendanceAnomaliesAsk = z.strictObject({
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrAttendanceAnomaliesAsk = z.input<typeof zHrAttendanceAnomaliesAsk>;

export const zHrAttendanceYtdOvertimeAlert = z.object({
  employeeId: zId,
  employeeName: z.string(),
  ytdHours: z.string(),
  annualCapHours: zHrOvertimeAnnualCapHours,
  percentOfCap: z.number().nonnegative(),
  level: z.enum(['near_cap', 'exceeded']),
});
export type HrAttendanceYtdOvertimeAlert = z.infer<typeof zHrAttendanceYtdOvertimeAlert>;

export const zHrAttendanceCompensatoryOverlap = z.object({
  employeeId: zId,
  employeeName: z.string(),
  workDate: zLocalDate,
  label: z.string(),
  source: z.enum(['leave_request', 'shift_assignment', 'overtime_request']),
});
export type HrAttendanceCompensatoryOverlap = z.infer<typeof zHrAttendanceCompensatoryOverlap>;

export const HR_KIOSK_ANOMALY_KINDS = [
  'kiosk_burst_punch',
  'kiosk_off_shift',
  'kiosk_pin_failed_burst',
  'kiosk_offline_skew',
] as const;
export type HrKioskAnomalyKind = (typeof HR_KIOSK_ANOMALY_KINDS)[number];

export const zHrKioskAnomalyItem = z.object({
  kind: z.enum(HR_KIOSK_ANOMALY_KINDS),
  severity: z.enum(['high', 'medium']),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  deviceId: zId.nullable(),
  deviceName: z.string().nullable(),
  workDate: zLocalDate.nullable(),
  count: z.number().int().positive(),
  clockSkewSeconds: z.number().int().nullable(),
  detail: z.string().max(240),
});
export type HrKioskAnomalyItem = z.infer<typeof zHrKioskAnomalyItem>;

export const zHrAttendanceAnomaliesSnapshot = z.object({
  month: zHrMonth,
  today: zLocalDate,
  legalEntityId: zId,
  lang: z.enum(['vi', 'en']),
  anomalies: z.array(zHrAttendanceAnomaly),
  pendingCorrections: z
    .array(
      z.object({
        requestId: zId,
        employeeId: zId,
        employeeName: z.string(),
        attendanceDate: zLocalDate,
        kind: z.enum(['missed_checkin', 'missed_checkout', 'client_visit', 'time_adjustment']),
        status: z.enum(['pending', 'pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled']),
        matchesApprovedShift: z.boolean(),
        matchesApprovedTrip: z.boolean(),
        cleanMatch: z.boolean(),
      }),
    )
    .optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  ytdOvertimeAlerts: z.array(zHrAttendanceYtdOvertimeAlert).optional(),
  compensatoryWorkdayOverlaps: z.array(zHrAttendanceCompensatoryOverlap).optional(),
  kioskAnomalies: z.array(zHrKioskAnomalyItem).optional(),
});
export type HrAttendanceAnomaliesSnapshot = z.infer<typeof zHrAttendanceAnomaliesSnapshot>;

export const zHrAttendanceAnomaliesBrief = z.object({
  month: zHrMonth,
  legalEntityId: zId,
  anomalies: z.array(zHrAttendanceAnomaly),
  pendingCorrections: z
    .array(
      z.object({
        requestId: zId,
        employeeId: zId,
        employeeName: z.string(),
        attendanceDate: zLocalDate,
        kind: z.enum(['missed_checkin', 'missed_checkout', 'client_visit', 'time_adjustment']),
        status: z.enum(['pending', 'pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled']),
        matchesApprovedShift: z.boolean(),
        matchesApprovedTrip: z.boolean(),
        cleanMatch: z.boolean(),
      }),
    )
    .optional(),
  cleanCorrectionCount: z.number().int().nonnegative().optional(),
  annualCapHours: zHrOvertimeAnnualCapHours.optional(),
  ytdOvertimeAlerts: z.array(zHrAttendanceYtdOvertimeAlert).optional(),
  compensatoryWorkdayOverlaps: z.array(zHrAttendanceCompensatoryOverlap).optional(),
  kioskAnomalies: z.array(zHrKioskAnomalyItem).optional(),
  summary: z.string().nullable(),
  highlights: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(ATTENDANCE_ANOMALY_AI_REASONS),
  }),
});
export type HrAttendanceAnomaliesBrief = z.infer<typeof zHrAttendanceAnomaliesBrief>;

// ============================================================================
// Stage 9A (S9-1): Self-service attendance correction requests & OT comp-off ledger
// ============================================================================

export const HR_ATTENDANCE_CORRECTION_KINDS = [
  'missed_checkin',
  'missed_checkout',
  'client_visit',
  'time_adjustment',
] as const;
export type HrAttendanceCorrectionKind = (typeof HR_ATTENDANCE_CORRECTION_KINDS)[number];

export const HR_ATTENDANCE_CORRECTION_STATUSES = [
  'pending',
  'pending_l1',
  'pending_final',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type HrAttendanceCorrectionStatus = (typeof HR_ATTENDANCE_CORRECTION_STATUSES)[number];

export const HR_COMP_OFF_SOURCE_KINDS = [
  'overtime_credit',
  'leave_debit',
  'manual_adjustment',
  'expiry_debit',
  'reversal',
] as const;
export type HrCompOffSourceKind = (typeof HR_COMP_OFF_SOURCE_KINDS)[number];

export const HR_COMP_OFF_STATUSES = ['active', 'voided'] as const;
export type HrCompOffStatus = (typeof HR_COMP_OFF_STATUSES)[number];

const noNul = (value: string): boolean => !value.includes('\u0000');

export const zHrAttendanceCorrectionNote = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(noNul, 'no NUL character');

export const zHrSelfAttendanceCorrectionSubmit = z
  .strictObject({
    attendanceDate: zLocalDate,
    kind: z.enum(HR_ATTENDANCE_CORRECTION_KINDS),
    requestedCheckIn: z.string().datetime({ offset: true }).nullable().optional(),
    requestedCheckOut: z.string().datetime({ offset: true }).nullable().optional(),
    reason: zHrAttendanceCorrectionNote,
  })
  .refine((v) => Boolean(v.requestedCheckIn) || Boolean(v.requestedCheckOut), {
    message: 'at least one of requestedCheckIn or requestedCheckOut is required',
    path: ['requestedCheckIn'],
  })
  .refine(
    (v) => {
      if (!v.requestedCheckIn || !v.requestedCheckOut) return true;
      const inMs = Date.parse(v.requestedCheckIn);
      const outMs = Date.parse(v.requestedCheckOut);
      return outMs >= inMs && outMs - inMs <= 24 * 3_600_000;
    },
    { message: 'requestedCheckOut must be within 24 hours of requestedCheckIn', path: ['requestedCheckOut'] },
  )
  .refine(
    (v) => {
      const vnDate = (isoTs: string) => new Date(Date.parse(isoTs) + 7 * 3_600_000).toISOString().slice(0, 10);
      const nextDay = new Date(Date.parse(`${v.attendanceDate}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      if (v.requestedCheckIn && vnDate(v.requestedCheckIn) !== v.attendanceDate) return false;
      if (v.requestedCheckOut) {
        const outDate = vnDate(v.requestedCheckOut);
        if (outDate !== v.attendanceDate && outDate !== nextDay) return false;
      }
      return true;
    },
    { message: 'requested timestamps must align with attendanceDate in Asia/Ho_Chi_Minh', path: ['attendanceDate'] },
  );
export type HrSelfAttendanceCorrectionSubmit = z.input<typeof zHrSelfAttendanceCorrectionSubmit>;

export const zHrAttendanceCorrectionRef = z.strictObject({
  requestId: zId,
});
export type HrAttendanceCorrectionRef = z.input<typeof zHrAttendanceCorrectionRef>;

export const zHrAttendanceCorrectionDecide = z.strictObject({
  requestId: zId,
  note: zHrAttendanceCorrectionNote.optional(),
});
export type HrAttendanceCorrectionDecide = z.input<typeof zHrAttendanceCorrectionDecide>;

export const zHrAttendanceCorrectionView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  attendanceLogId: zId.nullable(),
  kind: z.enum(HR_ATTENDANCE_CORRECTION_KINDS),
  attendanceDate: zLocalDate,
  requestedCheckIn: z.string().nullable(),
  requestedCheckOut: z.string().nullable(),
  reason: z.string().nullable(),
  status: z.enum(HR_ATTENDANCE_CORRECTION_STATUSES),
  l1ApproverUserId: zId.nullable(),
  l1ActedAt: z.string().nullable(),
  finalActedBy: zId.nullable(),
  finalActedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  matchesApprovedShift: z.boolean(),
  matchesApprovedTrip: z.boolean(),
  cleanMatch: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrAttendanceCorrectionView = z.infer<typeof zHrAttendanceCorrectionView>;

export const zHrSelfAttendanceCorrectionList = z.strictObject({
  month: zHrMonth.optional(),
  scope: z.enum(['mine', 'team', 'all']).default('all'),
  status: z.enum(HR_ATTENDANCE_CORRECTION_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrSelfAttendanceCorrectionList = z.input<typeof zHrSelfAttendanceCorrectionList>;

export const zHrSelfAttendanceCorrectionListResult = z.object({
  requests: z.array(zHrAttendanceCorrectionView),
  teamPending: z.array(zHrAttendanceCorrectionView),
});
export type HrSelfAttendanceCorrectionListResult = z.infer<typeof zHrSelfAttendanceCorrectionListResult>;

export const zHrAttendanceCorrectionList = z.strictObject({
  month: zHrMonth.optional(),
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  status: z.enum(HR_ATTENDANCE_CORRECTION_STATUSES).optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrAttendanceCorrectionList = z.input<typeof zHrAttendanceCorrectionList>;

export const zHrAttendanceCorrectionActionResult = z.object({
  requestId: zId,
  status: z.enum(HR_ATTENDANCE_CORRECTION_STATUSES),
  attendanceLogId: zId.nullable(),
});
export type HrAttendanceCorrectionActionResult = z.infer<typeof zHrAttendanceCorrectionActionResult>;

export const zHrCompOffEntryView = z.object({
  id: zId,
  legalEntityId: zId,
  employeeId: zId,
  employeeName: z.string(),
  hoursDelta: z.string(),
  sourceKind: z.enum(HR_COMP_OFF_SOURCE_KINDS),
  overtimeRequestId: zId.nullable(),
  leaveRequestId: zId.nullable(),
  workDate: zLocalDate.nullable(),
  expiresOn: zLocalDate.nullable(),
  status: z.enum(HR_COMP_OFF_STATUSES),
  note: z.string().nullable(),
  createdAt: z.string(),
});
export type HrCompOffEntryView = z.infer<typeof zHrCompOffEntryView>;

export const zHrSelfCompOffBalanceAsk = z.strictObject({
  limit: z.number().int().min(1).max(100).default(50),
});
export type HrSelfCompOffBalanceAsk = z.input<typeof zHrSelfCompOffBalanceAsk>;

export const zHrSelfCompOffBalanceResult = z.object({
  linked: z.boolean(),
  employeeId: zId.nullable(),
  balanceHours: z.string(),
  totalCreditedHours: z.string(),
  totalDebitedHours: z.string(),
  scheduledHoursPerDay: z.string(),
  availableLeaveDays: z.string(),
  entries: z.array(zHrCompOffEntryView),
});
export type HrSelfCompOffBalanceResult = z.infer<typeof zHrSelfCompOffBalanceResult>;

export const zHrCompOffList = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId.optional(),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrCompOffList = z.input<typeof zHrCompOffList>;

export const zHrCompOffBalanceSummary = z.object({
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  balanceHours: z.string(),
  totalCreditedHours: z.string(),
  totalDebitedHours: z.string(),
  scheduledHoursPerDay: z.string(),
  availableLeaveDays: z.string(),
});
export type HrCompOffBalanceSummary = z.infer<typeof zHrCompOffBalanceSummary>;

export const zHrCompOffListResult = z.object({
  legalEntityId: zId,
  balances: z.array(zHrCompOffBalanceSummary),
  entries: z.array(zHrCompOffEntryView),
});
export type HrCompOffListResult = z.infer<typeof zHrCompOffListResult>;

export const zHrCompOffHoursDelta = z
  .string()
  .trim()
  .regex(/^-?(?:0(?:\.\d{1,2})?|[1-9]\d{0,2}(?:\.\d{1,2})?)$/, 'non-zero decimal hours -744..744')
  .refine((v) => {
    const neg = v.startsWith('-');
    const abs = neg ? v.slice(1) : v;
    const [w = '0', f = ''] = abs.split('.');
    const centi = Number.parseInt(w, 10) * 100 + Number.parseInt(f.padEnd(2, '0'), 10);
    return centi > 0 && centi <= 74400;
  }, 'hoursDelta must be non-zero and within [-744, 744]');

export const zHrCompOffAdjust = z.strictObject({
  employeeId: zId,
  hoursDelta: zHrCompOffHoursDelta,
  workDate: zLocalDate.optional(),
  note: z.string().trim().min(1).max(500).refine(noNul, 'no NUL character').optional(),
});
export type HrCompOffAdjust = z.input<typeof zHrCompOffAdjust>;

// ============================================================================
// Stage 11A (S11-1, #6513): Org holiday & compensatory workday calendar overrides
// ============================================================================

export const HR_HOLIDAY_LABEL_MAX = 160;
export const HR_HOLIDAY_NOTE_MAX = 500;

export const zHrOrgHolidayOverrideView = z.object({
  id: zId,
  legalEntityId: zId,
  overrideDate: zLocalDate,
  kind: z.enum(HR_HOLIDAY_OVERRIDE_KINDS),
  label: z.string(),
  note: z.string().nullable(),
  updatedAt: z.string(),
});
export type HrOrgHolidayOverrideView = z.infer<typeof zHrOrgHolidayOverrideView>;

export const zHrEffectiveHolidayItem = z.object({
  date: zLocalDate,
  name: z.string(),
  kind: z.enum(HR_HOLIDAY_OVERRIDE_KINDS),
  source: z.enum(['statutory', 'org_holiday', 'org_compensatory_workday']),
  overrideId: zId.nullable(),
  note: z.string().nullable(),
});
export type HrEffectiveHolidayItem = z.infer<typeof zHrEffectiveHolidayItem>;

export const zHrOrgHolidayListAsk = z.strictObject({
  year: z.number().int().min(2020).max(2100).optional(),
  legalEntityId: zId.optional(),
});
export type HrOrgHolidayListAsk = z.input<typeof zHrOrgHolidayListAsk>;

export const zHrOrgHolidayListResult = z.object({
  year: z.number().int(),
  legalEntityId: zId,
  holidays: z.array(zHrEffectiveHolidayItem),
  overrides: z.array(zHrOrgHolidayOverrideView),
});
export type HrOrgHolidayListResult = z.infer<typeof zHrOrgHolidayListResult>;

export const zHrSelfHolidayListAsk = z.strictObject({
  year: z.number().int().min(2020).max(2100).optional(),
});
export type HrSelfHolidayListAsk = z.input<typeof zHrSelfHolidayListAsk>;

export const zHrSelfHolidayListResult = z.object({
  year: z.number().int(),
  legalEntityId: zId.nullable(),
  holidays: z.array(zHrEffectiveHolidayItem),
  overrides: z.array(zHrOrgHolidayOverrideView),
});
export type HrSelfHolidayListResult = z.infer<typeof zHrSelfHolidayListResult>;

export const zHrOrgHolidayUpsert = z.strictObject({
  legalEntityId: zId.optional(),
  overrideDate: zLocalDate,
  kind: z.enum(HR_HOLIDAY_OVERRIDE_KINDS),
  label: z.string().trim().min(1).max(HR_HOLIDAY_LABEL_MAX).refine(noNul, 'no NUL character'),
  note: z.string().trim().min(1).max(HR_HOLIDAY_NOTE_MAX).refine(noNul, 'no NUL character').nullable().optional(),
});
export type HrOrgHolidayUpsert = z.input<typeof zHrOrgHolidayUpsert>;

export const zHrOrgHolidayDelete = z.strictObject({
  overrideId: zId,
});
export type HrOrgHolidayDelete = z.input<typeof zHrOrgHolidayDelete>;

export const zHrOrgHolidayDeleteResult = z.object({
  overrideId: zId,
  deleted: z.boolean(),
});
export type HrOrgHolidayDeleteResult = z.infer<typeof zHrOrgHolidayDeleteResult>;

// ============================================================================
// Stage 12D (S12-4, #6673): Attendance machine Excel/CSV punch import & reconcile
// ============================================================================

export const HR_ATTENDANCE_IMPORT_VENDOR_FORMATS = ['ronald_jack', 'zkteco', 'misa', 'generic'] as const;
export type HrAttendanceImportVendorFormat = (typeof HR_ATTENDANCE_IMPORT_VENDOR_FORMATS)[number];

export const HR_ATTENDANCE_IMPORT_VENDOR_INPUTS = ['auto', ...HR_ATTENDANCE_IMPORT_VENDOR_FORMATS] as const;
export type HrAttendanceImportVendorInput = (typeof HR_ATTENDANCE_IMPORT_VENDOR_INPUTS)[number];

export const HR_ATTENDANCE_IMPORT_BATCH_STATUSES = ['preview', 'committed', 'rejected'] as const;
export type HrAttendanceImportBatchStatus = (typeof HR_ATTENDANCE_IMPORT_BATCH_STATUSES)[number];

export const HR_ATTENDANCE_IMPORT_ISSUE_KINDS = [
  'missing_checkin',
  'missing_checkout',
  'unmatched_code',
  'exceeds_24h',
  'locked_period',
  'invalid_time_range',
  'invalid_date',
  'duplicate_in_file',
  'duplicate_existing_log',
] as const;
export type HrAttendanceImportIssueKind = (typeof HR_ATTENDANCE_IMPORT_ISSUE_KINDS)[number];

export const HR_ATTENDANCE_IMPORT_MAX_ROWS = 2000;
export const HR_ATTENDANCE_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
export const HR_ATTENDANCE_IMPORT_MAX_CSV_CHARS = 2_000_000;

export const zHrAttendanceImportSheetRow = z.strictObject({
  rowNumber: z.number().int().min(1).max(HR_ATTENDANCE_IMPORT_MAX_ROWS + 50),
  cells: z.array(z.string().max(500)).max(60),
});
export type HrAttendanceImportSheetRow = z.infer<typeof zHrAttendanceImportSheetRow>;

export const zHrAttendanceImportPreviewInput = z
  .strictObject({
    legalEntityId: zId.optional(),
    fileType: z.enum(['csv', 'xlsx']),
    vendorFormat: z.enum(HR_ATTENDANCE_IMPORT_VENDOR_INPUTS).default('auto'),
    fileName: z.string().trim().min(1).max(255),
    fileSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    csvText: z.string().max(HR_ATTENDANCE_IMPORT_MAX_CSV_CHARS).optional(),
    headers: z.array(z.string().max(200)).max(60).optional(),
    rows: z.array(zHrAttendanceImportSheetRow).max(HR_ATTENDANCE_IMPORT_MAX_ROWS).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.fileType === 'csv') {
      if (value.csvText === undefined || value.csvText.trim().length === 0) {
        ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText is required for CSV attendance import' });
      }
      if (value.rows !== undefined || value.headers !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['rows'], message: 'headers/rows must not be passed with csvText' });
      }
    } else {
      if (!value.headers || value.headers.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['headers'], message: 'headers parsed client-side are required for XLSX attendance import' });
      }
      if (!value.rows || value.rows.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['rows'], message: 'rows parsed client-side are required for XLSX attendance import' });
      }
      if (value.csvText !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['csvText'], message: 'csvText must not be passed for XLSX attendance import' });
      }
    }
  });
export type HrAttendanceImportPreviewInput = z.input<typeof zHrAttendanceImportPreviewInput>;

export const zHrAttendanceImportCommitRow = z
  .strictObject({
    rowNumber: z.number().int().min(1).max(HR_ATTENDANCE_IMPORT_MAX_ROWS + 50),
    employeeId: zId,
    workDate: zLocalDate,
    checkedInAt: z.string().datetime({ offset: true }),
    checkedOutAt: z.string().datetime({ offset: true }).nullable(),
    workedMinutes: z.number().int().min(0).max(1440).nullable(),
    status: z.enum(['present', 'half_day', 'missing_checkout']),
    note: z.string().trim().min(1).max(HR_ATTENDANCE_NOTE_MAX).nullable().optional(),
  })
  .refine(
    (v) => {
      if (!v.checkedOutAt) return v.status === 'missing_checkout' && v.workedMinutes === null;
      const inMs = Date.parse(v.checkedInAt);
      const outMs = Date.parse(v.checkedOutAt);
      return outMs >= inMs && outMs - inMs <= 24 * 3_600_000;
    },
    { message: 'checkedOutAt must be within 24 hours after checkedInAt', path: ['checkedOutAt'] },
  );
export type HrAttendanceImportCommitRow = z.infer<typeof zHrAttendanceImportCommitRow>;

export const zHrAttendanceImportPreviewRow = z.object({
  rowNumber: z.number().int().min(1),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  rawCode: z.string().max(120).nullable(),
  rawName: z.string().max(200).nullable(),
  workDate: z.string().max(20).nullable(),
  checkedInAt: z.string().nullable(),
  checkedOutAt: z.string().nullable(),
  workedMinutes: z.number().int().min(0).max(1440).nullable(),
  attendanceStatus: z.enum(['present', 'half_day', 'missing_checkout']).nullable(),
  disposition: z.enum(['ready', 'duplicate_skip', 'error']),
  issues: z.array(z.enum(HR_ATTENDANCE_IMPORT_ISSUE_KINDS)),
  anomalies: z.array(z.enum(HR_ATTENDANCE_ANOMALY_KINDS)),
  message: z.string().max(300).nullable(),
});
export type HrAttendanceImportPreviewRow = z.infer<typeof zHrAttendanceImportPreviewRow>;

export const zHrAttendanceImportAnomalyClusterItem = z.object({
  rowNumber: z.number().int().min(1),
  employeeId: zId.nullable(),
  employeeName: z.string().nullable(),
  workDate: z.string().max(20).nullable(),
  kind: z.enum(['missing_checkout', 'unmatched_code', 'exceeds_24h', 'locked_period']),
});
export type HrAttendanceImportAnomalyClusterItem = z.infer<typeof zHrAttendanceImportAnomalyClusterItem>;

export const zHrAttendanceImportPreviewResult = z.object({
  legalEntityId: zId,
  detectedVendorFormat: z.enum(HR_ATTENDANCE_IMPORT_VENDOR_FORMATS),
  sourceFilename: z.string().max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  periodMonth: zHrMonth.nullable(),
  duplicateBatch: z.boolean(),
  existingBatchId: zId.nullable(),
  lockedMonths: z.array(zHrMonth),
  totalRows: z.number().int().min(0),
  matchedEmployees: z.number().int().min(0),
  readyCount: z.number().int().min(0),
  skippedDuplicates: z.number().int().min(0),
  anomalyCount: z.number().int().min(0),
  errorCount: z.number().int().min(0),
  deterministicSummary: z.string(),
  previewRows: z.array(zHrAttendanceImportPreviewRow),
  commitRows: z.array(zHrAttendanceImportCommitRow),
  importAnomalies: z.array(zHrAttendanceImportAnomalyClusterItem),
});
export type HrAttendanceImportPreviewResult = z.infer<typeof zHrAttendanceImportPreviewResult>;

export const zHrAttendanceImportCommitInput = z.strictObject({
  legalEntityId: zId.optional(),
  vendorFormat: z.enum(HR_ATTENDANCE_IMPORT_VENDOR_FORMATS),
  sourceFilename: z.string().trim().min(1).max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  periodMonth: zHrMonth.nullable().optional(),
  totalRows: z.number().int().min(0).max(HR_ATTENDANCE_IMPORT_MAX_ROWS),
  skippedDuplicates: z.number().int().min(0).max(HR_ATTENDANCE_IMPORT_MAX_ROWS).default(0),
  anomalyCount: z.number().int().min(0).max(HR_ATTENDANCE_IMPORT_MAX_ROWS).default(0),
  errorCount: z.number().int().min(0).max(HR_ATTENDANCE_IMPORT_MAX_ROWS).default(0),
  rows: z.array(zHrAttendanceImportCommitRow).min(1).max(HR_ATTENDANCE_IMPORT_MAX_ROWS),
});
export type HrAttendanceImportCommitInput = z.input<typeof zHrAttendanceImportCommitInput>;

export const zHrAttendanceImportBatchView = z.object({
  id: zId,
  legalEntityId: zId,
  vendorFormat: z.enum(HR_ATTENDANCE_IMPORT_VENDOR_FORMATS),
  sourceFilename: z.string().max(255),
  fileSha256: z.string().regex(/^[0-9a-f]{64}$/),
  periodMonth: zHrMonth.nullable(),
  totalRows: z.number().int().min(0),
  matchedEmployees: z.number().int().min(0),
  importedLogs: z.number().int().min(0),
  skippedDuplicates: z.number().int().min(0),
  anomalyCount: z.number().int().min(0),
  errorCount: z.number().int().min(0),
  status: z.enum(HR_ATTENDANCE_IMPORT_BATCH_STATUSES),
  importedBy: zId.nullable(),
  committedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type HrAttendanceImportBatchView = z.infer<typeof zHrAttendanceImportBatchView>;

export const zHrAttendanceImportCommitResult = z.object({
  batch: zHrAttendanceImportBatchView,
  importedLogs: z.number().int().min(0),
  skippedDuplicates: z.number().int().min(0),
});
export type HrAttendanceImportCommitResult = z.infer<typeof zHrAttendanceImportCommitResult>;

export const zHrAttendanceImportBatchesAsk = z.strictObject({
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type HrAttendanceImportBatchesAsk = z.input<typeof zHrAttendanceImportBatchesAsk>;

export const zHrAttendanceImportBatchesResult = z.object({
  legalEntityId: zId,
  batches: z.array(zHrAttendanceImportBatchView),
});
export type HrAttendanceImportBatchesResult = z.infer<typeof zHrAttendanceImportBatchesResult>;

export const zHrAttendanceImportAnomaliesBriefAsk = z.strictObject({
  month: zHrMonth,
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  importAnomalies: z.array(zHrAttendanceImportAnomalyClusterItem).max(200),
});
export type HrAttendanceImportAnomaliesBriefAsk = z.input<typeof zHrAttendanceImportAnomaliesBriefAsk>;

export const zHrAttendanceImportAnomaliesBriefResult = z.object({
  summary: z.string().nullable(),
  highlights: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(ATTENDANCE_ANOMALY_AI_REASONS),
  }),
});
export type HrAttendanceImportAnomaliesBriefResult = z.infer<typeof zHrAttendanceImportAnomaliesBriefResult>;
