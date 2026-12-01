// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 5C (#4447) & Stage 8B (#5423): Web/PWA 1-click attendance check-in/out, office QR stamp,
// opt-in workplace GPS & WiFi geofence verification at tap time only, deterministic anomaly detection,
// metered Ly narration, human exception approval, and monthly payroll rollup.
// Zero biometric, FaceID, photo, or continuous location tracking stored (Vietnam PDPL 91/2025/QH15).
import { z } from 'zod';
import { zHrMonth } from './hr-payroll.ts';
import { zId, zLocalDate } from './schemas.ts';

export const HR_ATTENDANCE_METHODS = ['web', 'qr', 'manual'] as const;
export type HrAttendanceMethod = (typeof HR_ATTENDANCE_METHODS)[number];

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

export const zHrAttendanceRollupResult = z.object({
  runId: zId,
  month: zHrMonth,
  updatedCount: z.number().int().min(0),
  skippedEmployeeCount: z.number().int().min(0),
  missingCheckoutCount: z.number().int().min(0),
  rows: z.array(zHrAttendanceRollupRow),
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

export const zHrAttendanceAnomaliesSnapshot = z.object({
  month: zHrMonth,
  today: zLocalDate,
  legalEntityId: zId,
  lang: z.enum(['vi', 'en']),
  anomalies: z.array(zHrAttendanceAnomaly),
});
export type HrAttendanceAnomaliesSnapshot = z.infer<typeof zHrAttendanceAnomaliesSnapshot>;

export const zHrAttendanceAnomaliesBrief = z.object({
  month: zHrMonth,
  legalEntityId: zId,
  anomalies: z.array(zHrAttendanceAnomaly),
  summary: z.string().nullable(),
  highlights: z.array(z.string()),
  ai: z.object({
    ok: z.boolean(),
    reason: z.enum(ATTENDANCE_ANOMALY_AI_REASONS),
  }),
});
export type HrAttendanceAnomaliesBrief = z.infer<typeof zHrAttendanceAnomaliesBrief>;
