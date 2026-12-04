// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4): Employee training courses and mandatory certificate/license expiry schemas.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_CERTIFICATE_CATEGORIES = [
  'safety_atld',
  'fire_pccc',
  'driver_forklift',
  'practicing_cpa',
  'food_hygiene',
  'training_course',
  'other',
] as const;
export type HrCertificateCategory = (typeof HR_CERTIFICATE_CATEGORIES)[number];

export const HR_CERTIFICATE_STATUSES = ['valid', 'renewed', 'revoked'] as const;
export type HrCertificateStatus = (typeof HR_CERTIFICATE_STATUSES)[number];

export const HR_CERTIFICATE_EXPIRY_STATES = [
  'no_expiry',
  'valid',
  'expiring_soon',
  'expired',
  'renewed',
  'revoked',
] as const;
export type HrCertificateExpiryState = (typeof HR_CERTIFICATE_EXPIRY_STATES)[number];

export const HR_CERTIFICATE_EXPIRING_WINDOWS = ['30d', '60d'] as const;
export type HrCertificateExpiringWindow = (typeof HR_CERTIFICATE_EXPIRING_WINDOWS)[number];

export const HR_CERTIFICATE_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'locked',
  'no_data',
] as const;
export type HrCertificateAiState = (typeof HR_CERTIFICATE_AI_STATES)[number];

export const HR_CERTIFICATE_TITLE_MAX = 200;
export const HR_CERTIFICATE_ISSUER_MAX = 200;
export const HR_CERTIFICATE_NO_MAX = 100;
export const HR_CERTIFICATE_NOTE_MAX = 1000;
export const HR_CERTIFICATE_REVOKE_REASON_MAX = 500;
export const HR_CERTIFICATE_LIST_LIMIT_MAX = 200;

export const zHrCertificateList = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  category: z.enum(HR_CERTIFICATE_CATEGORIES).optional(),
  status: z.enum(['all', ...HR_CERTIFICATE_STATUSES]).optional(),
  expiringWindow: z.enum(HR_CERTIFICATE_EXPIRING_WINDOWS).optional(),
  expiredOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(HR_CERTIFICATE_LIST_LIMIT_MAX).optional(),
});
export type HrCertificateList = z.infer<typeof zHrCertificateList>;

export const zHrCertificateView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  employeeStatus: z.enum(['active', 'ended']),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  title: z.string(),
  issuer: z.string().nullable(),
  certificateNo: z.string().nullable(),
  issuedOn: zLocalDate,
  expiresOn: zLocalDate.nullable(),
  renewalReminderDays: z.number().int(),
  note: z.string().nullable(),
  status: z.enum(HR_CERTIFICATE_STATUSES),
  expiryState: z.enum(HR_CERTIFICATE_EXPIRY_STATES),
  daysRemaining: z.number().int().nullable(),
  renewedFromId: zId.nullable(),
  revokedAt: z.string().nullable(),
  revokeReason: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrCertificateView = z.infer<typeof zHrCertificateView>;

export const zHrCertificateCounts = z.object({
  total: z.number().int().nonnegative(),
  valid: z.number().int().nonnegative(),
  expiring30d: z.number().int().nonnegative(),
  expiring60d: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  renewed: z.number().int().nonnegative(),
  revoked: z.number().int().nonnegative(),
});
export type HrCertificateCounts = z.infer<typeof zHrCertificateCounts>;

export const zHrCertificateListResult = z.object({
  todayVn: zLocalDate,
  items: z.array(zHrCertificateView),
  counts: zHrCertificateCounts,
});
export type HrCertificateListResult = z.infer<typeof zHrCertificateListResult>;

export const zHrCertificateCreate = z.strictObject({
  employeeId: zId,
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  title: z.string().trim().min(1).max(HR_CERTIFICATE_TITLE_MAX),
  issuer: z.string().trim().min(1).max(HR_CERTIFICATE_ISSUER_MAX).nullable().optional(),
  certificateNo: z.string().trim().min(1).max(HR_CERTIFICATE_NO_MAX).nullable().optional(),
  issuedOn: zLocalDate,
  expiresOn: zLocalDate.nullable().optional(),
  renewalReminderDays: z.number().int().min(1).max(365).optional(),
  note: z.string().trim().min(1).max(HR_CERTIFICATE_NOTE_MAX).nullable().optional(),
});
export type HrCertificateCreate = z.infer<typeof zHrCertificateCreate>;

export const zHrCertificateUpdate = z.strictObject({
  certificateId: zId,
  category: z.enum(HR_CERTIFICATE_CATEGORIES).optional(),
  title: z.string().trim().min(1).max(HR_CERTIFICATE_TITLE_MAX).optional(),
  issuer: z.string().trim().min(1).max(HR_CERTIFICATE_ISSUER_MAX).nullable().optional(),
  certificateNo: z.string().trim().min(1).max(HR_CERTIFICATE_NO_MAX).nullable().optional(),
  issuedOn: zLocalDate.optional(),
  expiresOn: zLocalDate.nullable().optional(),
  renewalReminderDays: z.number().int().min(1).max(365).optional(),
  note: z.string().trim().min(1).max(HR_CERTIFICATE_NOTE_MAX).nullable().optional(),
});
export type HrCertificateUpdate = z.infer<typeof zHrCertificateUpdate>;

export const zHrCertificateRenew = z.strictObject({
  certificateId: zId,
  issuedOn: zLocalDate,
  expiresOn: zLocalDate.nullable().optional(),
  renewalReminderDays: z.number().int().min(1).max(365).optional(),
  title: z.string().trim().min(1).max(HR_CERTIFICATE_TITLE_MAX).optional(),
  issuer: z.string().trim().min(1).max(HR_CERTIFICATE_ISSUER_MAX).nullable().optional(),
  certificateNo: z.string().trim().min(1).max(HR_CERTIFICATE_NO_MAX).nullable().optional(),
  note: z.string().trim().min(1).max(HR_CERTIFICATE_NOTE_MAX).nullable().optional(),
});
export type HrCertificateRenew = z.infer<typeof zHrCertificateRenew>;

export const zHrCertificateRevoke = z.strictObject({
  certificateId: zId,
  reason: z.string().trim().min(1).max(HR_CERTIFICATE_REVOKE_REASON_MAX).nullable().optional(),
});
export type HrCertificateRevoke = z.infer<typeof zHrCertificateRevoke>;

export const zHrCertificateWriteResult = z.object({
  certificateId: zId,
  status: z.enum(HR_CERTIFICATE_STATUSES),
  renewedFromId: zId.nullable().optional(),
});
export type HrCertificateWriteResult = z.infer<typeof zHrCertificateWriteResult>;

export const zHrSelfCertificateListAsk = z.strictObject({
  expiringWindow: z.enum(HR_CERTIFICATE_EXPIRING_WINDOWS).optional(),
  expiredOnly: z.boolean().optional(),
});
export type HrSelfCertificateListAsk = z.infer<typeof zHrSelfCertificateListAsk>;

export const zHrSelfCertificateView = z.object({
  id: zId,
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  title: z.string(),
  issuer: z.string().nullable(),
  certificateNo: z.string().nullable(),
  issuedOn: zLocalDate,
  expiresOn: zLocalDate.nullable(),
  renewalReminderDays: z.number().int(),
  status: z.enum(HR_CERTIFICATE_STATUSES),
  expiryState: z.enum(HR_CERTIFICATE_EXPIRY_STATES),
  daysRemaining: z.number().int().nullable(),
});
export type HrSelfCertificateView = z.infer<typeof zHrSelfCertificateView>;

export const zHrSelfCertificateListResult = z.object({
  todayVn: zLocalDate,
  items: z.array(zHrSelfCertificateView),
  counts: z.object({
    total: z.number().int().nonnegative(),
    valid: z.number().int().nonnegative(),
    expiringSoon: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
  }),
});
export type HrSelfCertificateListResult = z.infer<typeof zHrSelfCertificateListResult>;

export const zHrCertificateComplianceSummaryAsk = z.strictObject({
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrCertificateComplianceSummaryAsk = z.infer<typeof zHrCertificateComplianceSummaryAsk>;

export const zHrCertificateComplianceAuditInput = z.strictObject({
  aiStatus: z.enum(HR_CERTIFICATE_AI_STATES),
  expiredCount: z.number().int().nonnegative(),
  expiring60dCount: z.number().int().nonnegative(),
});
export type HrCertificateComplianceAuditInput = z.infer<typeof zHrCertificateComplianceAuditInput>;

export const zHrCertificateComplianceSummaryResult = z.object({
  status: z.enum(HR_CERTIFICATE_AI_STATES),
  tainted: z.boolean(),
  summary: z.string(),
  checklist: z.array(z.string()),
  deterministicSummary: z.string(),
  deterministicChecklist: z.array(z.string()),
  counts: z.object({
    activeEmployees: z.number().int().nonnegative(),
    expiredCount: z.number().int().nonnegative(),
    expiring30dCount: z.number().int().nonnegative(),
    expiring60dCount: z.number().int().nonnegative(),
  }),
});
export type HrCertificateComplianceSummaryResult = z.infer<typeof zHrCertificateComplianceSummaryResult>;
