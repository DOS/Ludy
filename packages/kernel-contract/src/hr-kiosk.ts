// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38B S38B-1 (#10094): Rotating anti-buddy-punch branch QR, paired shared-device kiosk
// management, and salted-scrypt employee kiosk PIN contracts.
// Zero biometric, FaceID, photo, or plaintext PIN storage (Vietnam PDPL 91/2025/QH15).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const HR_ROTATING_QR_INTERVALS = [30, 45, 60] as const;
export type HrRotatingQrInterval = (typeof HR_ROTATING_QR_INTERVALS)[number];

export const HR_KIOSK_DEVICE_STATUSES = ['active', 'revoked'] as const;
export type HrKioskDeviceStatus = (typeof HR_KIOSK_DEVICE_STATUSES)[number];

export const HR_KIOSK_PUNCH_KINDS = ['check_in', 'check_out'] as const;
export type HrKioskPunchKind = (typeof HR_KIOSK_PUNCH_KINDS)[number];

export const HR_KIOSK_OFFLINE_REVIEW_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type HrKioskOfflineReviewStatus = (typeof HR_KIOSK_OFFLINE_REVIEW_STATUSES)[number];

export const HR_KIOSK_DEVICE_NAME_MAX = 120;
export const HR_KIOSK_PIN_REGEX = /^\d{4,6}$/;
export const HR_KIOSK_CODE_REGEX = /^[A-Za-z0-9_-]{2,24}$/;
export const HR_KIOSK_TOKEN_HEADER = 'x-ludy-kiosk-token';
export const HR_KIOSK_CLIENT_PUNCH_ID_REGEX = /^[A-Za-z0-9_.:-]{4,120}$/;
export const HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS = 50;
export const HR_KIOSK_OFFLINE_DECIDE_MAX_ITEMS = 100;
export const HR_KIOSK_LIST_LIMIT_MAX = 200;
export const HR_KIOSK_REVIEW_NOTE_MAX = 500;

const zHrRotatingQrSeconds = z.union([z.literal(30), z.literal(45), z.literal(60)]);

// ---------------------------------------------------------------------------
// Rotating Branch QR
// ---------------------------------------------------------------------------

export const zHrRotatingQrGet = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.nullable().optional(),
  rotationSeconds: zHrRotatingQrSeconds.optional(),
});
export type HrRotatingQrGet = z.input<typeof zHrRotatingQrGet>;

export const zHrRotatingQrRotate = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.nullable().optional(),
  rotationSeconds: zHrRotatingQrSeconds.optional(),
});
export type HrRotatingQrRotate = z.input<typeof zHrRotatingQrRotate>;

export const zHrRotatingQrTokenView = z.object({
  secretId: zId,
  legalEntityId: zId,
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  rotationSeconds: zHrRotatingQrSeconds,
  token: z.string(),
  expiresAt: z.string(),
  step: z.number().int().nonnegative(),
  rotatedAt: z.string().optional(),
});
export type HrRotatingQrTokenView = z.infer<typeof zHrRotatingQrTokenView>;

// ---------------------------------------------------------------------------
// Paired Kiosk Devices
// ---------------------------------------------------------------------------

export const zHrKioskDeviceView = z.object({
  id: zId,
  legalEntityId: zId,
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  deviceName: z.string(),
  status: z.enum(HR_KIOSK_DEVICE_STATUSES),
  pinEnabled: z.boolean(),
  qrEnabled: z.boolean(),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrKioskDeviceView = z.infer<typeof zHrKioskDeviceView>;

export const zHrKioskDeviceList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  includeRevoked: z.boolean().default(false),
  limit: z.number().int().min(1).max(HR_KIOSK_LIST_LIMIT_MAX).optional(),
});
export type HrKioskDeviceList = z.input<typeof zHrKioskDeviceList>;

export const zHrKioskDeviceListResult = z.object({
  legalEntityId: zId,
  devices: z.array(zHrKioskDeviceView),
});
export type HrKioskDeviceListResult = z.infer<typeof zHrKioskDeviceListResult>;

export const zHrKioskDevicePair = z
  .strictObject({
    legalEntityId: zId.optional(),
    workLocationId: zId.nullable().optional(),
    deviceName: z.string().trim().min(1).max(HR_KIOSK_DEVICE_NAME_MAX),
    pinEnabled: z.boolean().default(true),
    qrEnabled: z.boolean().default(true),
  })
  .refine((v) => v.pinEnabled || v.qrEnabled, {
    message: 'Kiosk device must enable at least PIN or rotating QR mode',
  });
export type HrKioskDevicePair = z.input<typeof zHrKioskDevicePair>;

export const zHrKioskDevicePairResult = z.object({
  device: zHrKioskDeviceView,
  // Plaintext device token returned exactly once on pair or rotateToken; only SHA-256 is stored.
  token: z.string(),
});
export type HrKioskDevicePairResult = z.infer<typeof zHrKioskDevicePairResult>;

export const zHrKioskDeviceRotateToken = z.strictObject({
  deviceId: zId,
});
export type HrKioskDeviceRotateToken = z.input<typeof zHrKioskDeviceRotateToken>;

export const zHrKioskDeviceRevoke = z.strictObject({
  deviceId: zId,
});
export type HrKioskDeviceRevoke = z.input<typeof zHrKioskDeviceRevoke>;

// ---------------------------------------------------------------------------
// Employee Kiosk PIN Management (Metadata Only - Zero Plaintext/Hash/Salt)
// ---------------------------------------------------------------------------

export const zHrKioskPinMetaView = z.object({
  employeeId: zId,
  displayName: z.string(),
  homeLocationId: zId.nullable(),
  homeLocationCode: z.string().nullable(),
  homeLocationName: z.string().nullable(),
  hasPin: z.boolean(),
  kioskCode: z.string().nullable(),
  failedAttempts: z.number().int().min(0),
  lockedUntil: z.string().nullable(),
  isLocked: z.boolean(),
  updatedAt: z.string().nullable(),
});
export type HrKioskPinMetaView = z.infer<typeof zHrKioskPinMetaView>;

export const zHrKioskPinList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  limit: z.number().int().min(1).max(HR_KIOSK_LIST_LIMIT_MAX).optional(),
});
export type HrKioskPinList = z.input<typeof zHrKioskPinList>;

export const zHrKioskPinListResult = z.object({
  legalEntityId: zId,
  items: z.array(zHrKioskPinMetaView),
});
export type HrKioskPinListResult = z.infer<typeof zHrKioskPinListResult>;

export const zHrKioskPinSet = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId,
  kioskCode: z
    .string()
    .trim()
    .regex(HR_KIOSK_CODE_REGEX, 'kioskCode must be 2-24 ASCII letters, digits, underscores, or hyphens')
    .transform((v) => v.toUpperCase()),
  pin: z.string().trim().regex(HR_KIOSK_PIN_REGEX, 'PIN must be 4 to 6 digits'),
});
export type HrKioskPinSet = z.input<typeof zHrKioskPinSet>;

export const zHrKioskPinSetResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  kioskCode: z.string(),
  updatedAt: z.string(),
});
export type HrKioskPinSetResult = z.infer<typeof zHrKioskPinSetResult>;

export const zHrKioskPinClear = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId,
});
export type HrKioskPinClear = z.input<typeof zHrKioskPinClear>;

export const zHrKioskPinClearResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  cleared: z.boolean(),
});
export type HrKioskPinClearResult = z.infer<typeof zHrKioskPinClearResult>;

export const zHrKioskPinUnlock = z.strictObject({
  legalEntityId: zId.optional(),
  employeeId: zId,
});
export type HrKioskPinUnlock = z.input<typeof zHrKioskPinUnlock>;

export const zHrKioskPinUnlockResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  unlocked: z.boolean(),
});
export type HrKioskPinUnlockResult = z.infer<typeof zHrKioskPinUnlockResult>;

// ---------------------------------------------------------------------------
// Employee Self-Service Kiosk PIN
// ---------------------------------------------------------------------------

export const zHrSelfKioskPinStatus = z.strictObject({});
export type HrSelfKioskPinStatus = z.input<typeof zHrSelfKioskPinStatus>;

export const zHrSelfKioskPinStatusResult = z.object({
  employeeId: zId,
  legalEntityId: zId,
  kioskEnabled: z.boolean(),
  hasPin: z.boolean(),
  kioskCode: z.string().nullable(),
  isLocked: z.boolean(),
  lockedUntil: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type HrSelfKioskPinStatusResult = z.infer<typeof zHrSelfKioskPinStatusResult>;

export const zHrSelfKioskPinSet = z.strictObject({
  pin: z.string().trim().regex(HR_KIOSK_PIN_REGEX, 'PIN must be 4 to 6 digits'),
  kioskCode: z
    .string()
    .trim()
    .regex(HR_KIOSK_CODE_REGEX, 'kioskCode must be 2-24 ASCII letters, digits, underscores, or hyphens')
    .transform((v) => v.toUpperCase())
    .optional(),
});
export type HrSelfKioskPinSet = z.input<typeof zHrSelfKioskPinSet>;

// ---------------------------------------------------------------------------
// Stage 38B S38B-2 (#10095): Paired Kiosk HTTP Edge (Zero-PII Payloads)
// ---------------------------------------------------------------------------

export const zHrKioskEdgeStatusResult = z.object({
  orgName: z.string(),
  branchName: z.string().nullable(),
  branchCode: z.string().nullable(),
  deviceName: z.string(),
  serverNow: z.string(),
  pinEnabled: z.boolean(),
  qrEnabled: z.boolean(),
});
export type HrKioskEdgeStatusResult = z.infer<typeof zHrKioskEdgeStatusResult>;

export const zHrKioskEdgeQrResult = z.object({
  token: z.string(),
  expiresAt: z.string(),
  nextToken: z.string(),
  nextExpiresAt: z.string(),
  rotationSeconds: zHrRotatingQrSeconds,
  serverNow: z.string(),
});
export type HrKioskEdgeQrResult = z.infer<typeof zHrKioskEdgeQrResult>;

export const zHrKioskEdgePunchInput = z.strictObject({
  kioskToken: z.string().trim().min(16).max(200).optional(),
  kioskCode: z
    .string()
    .trim()
    .regex(HR_KIOSK_CODE_REGEX, 'kioskCode must be 2-24 ASCII letters, digits, underscores, or hyphens')
    .transform((v) => v.toUpperCase()),
  pin: z.string().trim().regex(HR_KIOSK_PIN_REGEX, 'PIN must be 4 to 6 digits'),
  action: z.enum(HR_KIOSK_PUNCH_KINDS),
  clientPunchId: z
    .string()
    .trim()
    .regex(HR_KIOSK_CLIENT_PUNCH_ID_REGEX, 'clientPunchId must be 4-120 ASCII token characters'),
  recordedAt: z.iso.datetime({ offset: true }).optional(),
});
export type HrKioskEdgePunchInput = z.input<typeof zHrKioskEdgePunchInput>;

export const zHrKioskEdgePunchResult = z.object({
  punchKind: z.enum(HR_KIOSK_PUNCH_KINDS),
  recordedTimeVn: z.string(),
  workDate: z.string(),
  maskedCode: z.string(),
  queuedForReview: z.literal(false),
  alreadyRecorded: z.boolean(),
});
export type HrKioskEdgePunchResult = z.infer<typeof zHrKioskEdgePunchResult>;

export const zHrKioskEdgeOfflineSyncItem = z.strictObject({
  clientPunchId: z
    .string()
    .trim()
    .regex(HR_KIOSK_CLIENT_PUNCH_ID_REGEX, 'clientPunchId must be 4-120 ASCII token characters'),
  kioskCode: z
    .string()
    .trim()
    .regex(HR_KIOSK_CODE_REGEX, 'kioskCode must be 2-24 ASCII letters, digits, underscores, or hyphens')
    .transform((v) => v.toUpperCase()),
  pin: z.string().trim().regex(HR_KIOSK_PIN_REGEX, 'PIN must be 4 to 6 digits').optional(),
  action: z.enum(HR_KIOSK_PUNCH_KINDS),
  deviceRecordedAt: z.iso.datetime({ offset: true }),
});
export type HrKioskEdgeOfflineSyncItem = z.input<typeof zHrKioskEdgeOfflineSyncItem>;

export const zHrKioskEdgeOfflineSyncInput = z.strictObject({
  kioskToken: z.string().trim().min(16).max(200).optional(),
  items: z.array(zHrKioskEdgeOfflineSyncItem).min(1).max(HR_KIOSK_OFFLINE_SYNC_MAX_ITEMS),
});
export type HrKioskEdgeOfflineSyncInput = z.input<typeof zHrKioskEdgeOfflineSyncInput>;

export const zHrKioskEdgeOfflineSyncItemResult = z.object({
  clientPunchId: z.string(),
  maskedCode: z.string(),
  status: z.enum(['queued', 'duplicate', 'rejected']),
  queuedForReview: z.boolean(),
  pinVerified: z.boolean(),
  clockSkewSeconds: z.number().int().nullable(),
  errorCode: z.string().optional(),
});
export type HrKioskEdgeOfflineSyncItemResult = z.infer<typeof zHrKioskEdgeOfflineSyncItemResult>;

export const zHrKioskEdgeOfflineSyncResult = z.object({
  acceptedCount: z.number().int().nonnegative(),
  duplicateCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  serverNow: z.string(),
  results: z.array(zHrKioskEdgeOfflineSyncItemResult),
});
export type HrKioskEdgeOfflineSyncResult = z.infer<typeof zHrKioskEdgeOfflineSyncResult>;

// ---------------------------------------------------------------------------
// Stage 38B S38B-2 (#10095): Manager Offline Punch Review Queue (Salary-Free)
// ---------------------------------------------------------------------------

export const zHrKioskOfflinePunchView = z.object({
  id: zId,
  legalEntityId: zId,
  kioskDeviceId: zId,
  deviceName: z.string(),
  workLocationId: zId.nullable(),
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  employeeId: zId,
  employeeName: z.string(),
  kioskCode: z.string().nullable(),
  clientPunchId: z.string(),
  punchKind: z.enum(HR_KIOSK_PUNCH_KINDS),
  workDate: z.string(),
  deviceRecordedAt: z.string(),
  serverReceivedAt: z.string(),
  clockSkewSeconds: z.number().int(),
  highClockSkew: z.boolean(),
  pinVerified: z.boolean(),
  reviewStatus: z.enum(HR_KIOSK_OFFLINE_REVIEW_STATUSES),
  reviewedBy: zId.nullable(),
  reviewedAt: z.string().nullable(),
  reviewNote: z.string().nullable(),
  attendanceLogId: zId.nullable(),
});
export type HrKioskOfflinePunchView = z.infer<typeof zHrKioskOfflinePunchView>;

export const zHrKioskOfflinePunchList = z.strictObject({
  legalEntityId: zId.optional(),
  workLocationId: zId.optional(),
  kioskDeviceId: zId.optional(),
  reviewStatus: z.enum(HR_KIOSK_OFFLINE_REVIEW_STATUSES).optional(),
  limit: z.number().int().min(1).max(HR_KIOSK_LIST_LIMIT_MAX).default(50),
  offset: z.number().int().min(0).max(10_000).default(0),
});
export type HrKioskOfflinePunchList = z.input<typeof zHrKioskOfflinePunchList>;

export const zHrKioskOfflinePunchBranchSummary = z.object({
  workLocationId: zId,
  workLocationCode: z.string().nullable(),
  workLocationName: z.string().nullable(),
  pendingCount: z.number().int().nonnegative(),
});
export type HrKioskOfflinePunchBranchSummary = z.infer<typeof zHrKioskOfflinePunchBranchSummary>;

export const zHrKioskOfflinePunchListResult = z.object({
  legalEntityId: zId,
  items: z.array(zHrKioskOfflinePunchView),
  pendingCount: z.number().int().nonnegative(),
  totalPendingCount: z.number().int().nonnegative().optional(),
  pendingBranches: z.array(zHrKioskOfflinePunchBranchSummary).optional(),
  hasMore: z.boolean(),
});
export type HrKioskOfflinePunchListResult = z.infer<typeof zHrKioskOfflinePunchListResult>;

export const zHrKioskOfflinePunchDecide = z.strictObject({
  ids: z.array(zId).min(1).max(HR_KIOSK_OFFLINE_DECIDE_MAX_ITEMS),
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(HR_KIOSK_REVIEW_NOTE_MAX).optional(),
});
export type HrKioskOfflinePunchDecide = z.input<typeof zHrKioskOfflinePunchDecide>;

export const zHrKioskOfflinePunchDecideItemResult = z.object({
  id: zId,
  reviewStatus: z.enum(HR_KIOSK_OFFLINE_REVIEW_STATUSES),
  attendanceLogId: zId.nullable(),
  alreadyDecided: z.boolean(),
});
export type HrKioskOfflinePunchDecideItemResult = z.infer<typeof zHrKioskOfflinePunchDecideItemResult>;

export const zHrKioskOfflinePunchDecideResult = z.object({
  decision: z.enum(['approve', 'reject']),
  processedCount: z.number().int().nonnegative(),
  skippedAlreadyDecidedCount: z.number().int().nonnegative(),
  items: z.array(zHrKioskOfflinePunchDecideItemResult),
});
export type HrKioskOfflinePunchDecideResult = z.infer<typeof zHrKioskOfflinePunchDecideResult>;
