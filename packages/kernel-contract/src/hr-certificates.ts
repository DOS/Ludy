// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4) & Stage 47 S47-1 (#13210): Employee training courses, skills matrix,
// mandatory certificate/license expiry schemas, Global categories, and deterministic compliance checks.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_CERTIFICATE_CATEGORIES = [
  'safety_atld',
  'fire_pccc',
  'driver_forklift',
  'practicing_cpa',
  'food_hygiene',
  'training_course',
  'ehs_safety',
  'data_privacy',
  'anti_harassment',
  'professional_license',
  'other',
] as const;
export type HrCertificateCategory = (typeof HR_CERTIFICATE_CATEGORIES)[number];

export const HR_CERTIFICATE_GLOBAL_CATEGORIES = [
  'ehs_safety',
  'data_privacy',
  'anti_harassment',
  'professional_license',
  'training_course',
  'other',
] as const;
export type HrCertificateGlobalCategory = (typeof HR_CERTIFICATE_GLOBAL_CATEGORIES)[number];

export const HR_CERTIFICATE_STATUSES = ['valid', 'renewed', 'revoked'] as const;
export type HrCertificateStatus = (typeof HR_CERTIFICATE_STATUSES)[number];

export const HR_CERTIFICATE_RECORD_KINDS = ['certificate', 'training', 'skill'] as const;
export type HrCertificateRecordKind = (typeof HR_CERTIFICATE_RECORD_KINDS)[number];

export const HR_CERTIFICATE_PROFICIENCY_LEVELS = [
  'beginner',
  'intermediate',
  'proficient',
  'expert',
] as const;
export type HrCertificateProficiencyLevel = (typeof HR_CERTIFICATE_PROFICIENCY_LEVELS)[number];

export const HR_CERTIFICATE_COMPLETION_STATUSES = [
  'enrolled',
  'in_progress',
  'completed',
] as const;
export type HrCertificateCompletionStatus = (typeof HR_CERTIFICATE_COMPLETION_STATUSES)[number];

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

export const HR_CERTIFICATE_CHECK_CODES = [
  'cert_expired_mandatory',
  'cert_expiring_30d_cluster',
  'cert_missing_evidence_file',
  'skill_single_point_of_failure',
] as const;
export type HrCertificateCheckCode = (typeof HR_CERTIFICATE_CHECK_CODES)[number];

export const HR_CERTIFICATE_TITLE_MAX = 200;
export const HR_CERTIFICATE_ISSUER_MAX = 200;
export const HR_CERTIFICATE_NO_MAX = 100;
export const HR_CERTIFICATE_NOTE_MAX = 1000;
export const HR_CERTIFICATE_REVOKE_REASON_MAX = 500;
export const HR_CERTIFICATE_SKILL_AREA_MAX = 120;
export const HR_CERTIFICATE_LIST_LIMIT_MAX = 200;

export const zHrTrainingHours = z
  .string()
  .trim()
  .regex(/^\d{1,5}(?:\.\d{1,2})?$/, 'Training hours must be a non-negative decimal with up to 2 fraction digits')
  .refine((v) => {
    const [whole, frac = ''] = v.split('.');
    const w = Number(whole);
    if (w > 10000) return false;
    if (w === 10000 && Number(frac) > 0) return false;
    return true;
  }, 'Training hours must be between 0 and 10000');

export const zHrCertificateDeterministicCheck = z.object({
  code: z.enum(HR_CERTIFICATE_CHECK_CODES),
  severity: z.enum(['critical', 'warn', 'info']),
  count: z.number().int().nonnegative(),
  message: z.string(),
});
export type HrCertificateDeterministicCheck = z.infer<typeof zHrCertificateDeterministicCheck>;

export const zHrCertificateList = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  category: z.enum(HR_CERTIFICATE_CATEGORIES).optional(),
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES).optional(),
  isMandatory: z.boolean().optional(),
  skillArea: z.string().trim().min(1).max(HR_CERTIFICATE_SKILL_AREA_MAX).optional(),
  missingEvidenceOnly: z.boolean().optional(),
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
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS),
  skillArea: z.string().nullable(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable(),
  trainingHours: z.string().nullable(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES),
  isMandatory: z.boolean(),
  fileId: zId.nullable(),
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
  orgTimezone: z.string().optional(),
  items: z.array(zHrCertificateView),
  counts: zHrCertificateCounts,
});
export type HrCertificateListResult = z.infer<typeof zHrCertificateListResult>;

export const zHrCertificateCreate = z.strictObject({
  employeeId: zId,
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
  skillArea: z.string().trim().min(1).max(HR_CERTIFICATE_SKILL_AREA_MAX).nullable().optional(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable().optional(),
  trainingHours: zHrTrainingHours.nullable().optional(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES).optional(),
  isMandatory: z.boolean().optional(),
  fileId: zId.nullable().optional(),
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
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
  skillArea: z.string().trim().min(1).max(HR_CERTIFICATE_SKILL_AREA_MAX).nullable().optional(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable().optional(),
  trainingHours: zHrTrainingHours.nullable().optional(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES).optional(),
  isMandatory: z.boolean().optional(),
  fileId: zId.nullable().optional(),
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
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
  skillArea: z.string().trim().min(1).max(HR_CERTIFICATE_SKILL_AREA_MAX).nullable().optional(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable().optional(),
  trainingHours: zHrTrainingHours.nullable().optional(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES).optional(),
  isMandatory: z.boolean().optional(),
  fileId: zId.nullable().optional(),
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
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
});
export type HrSelfCertificateListAsk = z.infer<typeof zHrSelfCertificateListAsk>;

export const zHrSelfCertificateView = z.object({
  id: zId,
  category: z.enum(HR_CERTIFICATE_CATEGORIES),
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS),
  skillArea: z.string().nullable(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable(),
  trainingHours: z.string().nullable(),
  completionStatus: z.enum(HR_CERTIFICATE_COMPLETION_STATUSES),
  isMandatory: z.boolean(),
  fileId: zId.nullable(),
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
  orgTimezone: z.string().optional(),
  items: z.array(zHrSelfCertificateView),
  counts: z.object({
    total: z.number().int().nonnegative(),
    valid: z.number().int().nonnegative(),
    expiringSoon: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
  }),
});
export type HrSelfCertificateListResult = z.infer<typeof zHrSelfCertificateListResult>;

export const zHrSkillsMatrixAsk = z.strictObject({
  legalEntityId: zId.optional(),
  departmentId: zId.optional(),
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).optional(),
  category: z.enum(HR_CERTIFICATE_CATEGORIES).optional(),
  mandatoryOnly: z.boolean().optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrSkillsMatrixAsk = z.infer<typeof zHrSkillsMatrixAsk>;

export const zHrSkillsMatrixCellStatus = z.enum([
  'valid',
  'expiring_soon',
  'expired',
  'in_progress',
  'enrolled',
  'missing',
]);
export type HrSkillsMatrixCellStatus = z.infer<typeof zHrSkillsMatrixCellStatus>;

export const zHrSkillsMatrixCell = z.object({
  status: zHrSkillsMatrixCellStatus,
  recordId: zId.nullable(),
  recordKind: z.enum(HR_CERTIFICATE_RECORD_KINDS).nullable(),
  proficiencyLevel: z.enum(HR_CERTIFICATE_PROFICIENCY_LEVELS).nullable(),
  trainingHours: z.string().nullable(),
  expiresOn: zLocalDate.nullable(),
  daysRemaining: z.number().int().nullable(),
  hasEvidenceFile: z.boolean(),
  isMandatory: z.boolean(),
});
export type HrSkillsMatrixCell = z.infer<typeof zHrSkillsMatrixCell>;

export const zHrSkillsMatrixColumn = z.object({
  key: z.string(),
  label: z.string(),
  category: z.enum(HR_CERTIFICATE_CATEGORIES).nullable(),
  skillArea: z.string().nullable(),
  isMandatory: z.boolean(),
  validHolders: z.number().int().nonnegative(),
  expiringSoonHolders: z.number().int().nonnegative(),
  expiredHolders: z.number().int().nonnegative(),
  missingHolders: z.number().int().nonnegative(),
  coveragePct: z.string(),
  singlePointOfFailure: z.boolean(),
});
export type HrSkillsMatrixColumn = z.infer<typeof zHrSkillsMatrixColumn>;

export const zHrSkillsMatrixEmployeeRow = z.object({
  employeeId: zId,
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  cells: z.record(z.string(), zHrSkillsMatrixCell),
  mandatoryTotal: z.number().int().nonnegative(),
  mandatorySatisfied: z.number().int().nonnegative(),
  mandatoryGaps: z.number().int().nonnegative(),
  readinessPct: z.string(),
  totalTrainingHours: z.string(),
});
export type HrSkillsMatrixEmployeeRow = z.infer<typeof zHrSkillsMatrixEmployeeRow>;

export const zHrSkillsMatrixResult = z.object({
  asOfDate: zLocalDate,
  orgTimezone: z.string(),
  localizationPack: z.enum(['vn', 'global']),
  columns: z.array(zHrSkillsMatrixColumn),
  employees: z.array(zHrSkillsMatrixEmployeeRow),
  summary: z.object({
    activeEmployees: z.number().int().nonnegative(),
    trackedColumns: z.number().int().nonnegative(),
    mandatoryColumns: z.number().int().nonnegative(),
    overallCoveragePct: z.string(),
    mandatoryCoveragePct: z.string(),
    mandatoryGapCount: z.number().int().nonnegative(),
    missingEvidenceCount: z.number().int().nonnegative(),
    singlePointOfFailureCount: z.number().int().nonnegative(),
    expiredMandatoryCount: z.number().int().nonnegative(),
    expiring30dCount: z.number().int().nonnegative(),
    totalTrainingHours: z.string(),
  }),
  deterministicChecks: z.array(zHrCertificateDeterministicCheck),
});
export type HrSkillsMatrixResult = z.infer<typeof zHrSkillsMatrixResult>;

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
  checks: z.array(zHrCertificateDeterministicCheck).optional(),
  asOfDate: zLocalDate.optional(),
  orgTimezone: z.string().optional(),
  counts: z.object({
    activeEmployees: z.number().int().nonnegative(),
    expiredCount: z.number().int().nonnegative(),
    expiring30dCount: z.number().int().nonnegative(),
    expiring60dCount: z.number().int().nonnegative(),
    expiredMandatoryCount: z.number().int().nonnegative().optional(),
    missingEvidenceCount: z.number().int().nonnegative().optional(),
    singlePointOfFailureCount: z.number().int().nonnegative().optional(),
  }),
});
export type HrCertificateComplianceSummaryResult = z.infer<typeof zHrCertificateComplianceSummaryResult>;
