// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12A (#6670, S12-1): Employee document vault & onboarding mandatory file checklist schemas.
import { z } from 'zod';
import { zId, zLocalDate, type LocalizationPack } from './schemas.ts';

export const HR_EMPLOYEE_DOCUMENT_KINDS = [
  'cccd_id',
  'degree_certificate',
  'health_check',
  'tax_commitment_08',
  'prior_decision',
  'other',
] as const;
export type HrEmployeeDocumentKind = (typeof HR_EMPLOYEE_DOCUMENT_KINDS)[number];

export const HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS = [
  'cccd_id',
  'degree_certificate',
  'health_check',
  'tax_commitment_08',
] as const;
export type HrMandatoryOnboardingDocumentKind = (typeof HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)[number];

export const HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS = [
  'degree_certificate',
  'health_check',
] as const;
export type HrGlobalMandatoryOnboardingDocumentKind =
  (typeof HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS)[number];

/** Returns mandatory onboarding document kinds for the tenant localization pack. */
export function mandatoryOnboardingDocumentKindsForPack(
  localizationPack: LocalizationPack | null | undefined,
): readonly HrMandatoryOnboardingDocumentKind[] {
  return localizationPack === 'global'
    ? HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS
    : HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS;
}

export const HR_TODAY_MANDATORY_DOCUMENT_KINDS = [
  'tax_commitment_08',
  'health_check',
  'cccd_id',
] as const;
export type HrTodayMandatoryDocumentKind = (typeof HR_TODAY_MANDATORY_DOCUMENT_KINDS)[number];

export const HR_EMPLOYEE_DOCUMENT_STATUSES = [
  'valid',
  'pending_review',
  'expired',
  'revoked',
] as const;
export type HrEmployeeDocumentStatus = (typeof HR_EMPLOYEE_DOCUMENT_STATUSES)[number];

export const HR_EMPLOYEE_DOCUMENT_EXPIRY_STATES = [
  'no_expiry',
  'valid',
  'expiring_soon',
  'expired',
  'pending_review',
  'revoked',
] as const;
export type HrEmployeeDocumentExpiryState = (typeof HR_EMPLOYEE_DOCUMENT_EXPIRY_STATES)[number];

export const HR_EMPLOYEE_DOCUMENT_EXPIRING_WINDOWS = ['30d', '60d'] as const;
export type HrEmployeeDocumentExpiringWindow = (typeof HR_EMPLOYEE_DOCUMENT_EXPIRING_WINDOWS)[number];

export const HR_EMPLOYEE_DOCUMENT_CHECKLIST_STATES = [
  'valid',
  'pending_review',
  'expired',
  'missing',
] as const;
export type HrEmployeeDocumentChecklistState = (typeof HR_EMPLOYEE_DOCUMENT_CHECKLIST_STATES)[number];

export const HR_EMPLOYEE_DOCUMENT_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'locked',
  'no_data',
] as const;
export type HrEmployeeDocumentAiState = (typeof HR_EMPLOYEE_DOCUMENT_AI_STATES)[number];

export const HR_EMPLOYEE_DOCUMENT_TITLE_MAX = 200;
export const HR_EMPLOYEE_DOCUMENT_ISSUER_MAX = 200;
export const HR_EMPLOYEE_DOCUMENT_NOTES_MAX = 1000;
export const HR_EMPLOYEE_DOCUMENT_LIST_LIMIT_MAX = 200;
export const HR_EMPLOYEE_DOCUMENT_ERASED_TITLE = '[Đã xóa PDPL]';

export const zHrEmployeeDocumentList = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
  documentKind: z.enum(HR_EMPLOYEE_DOCUMENT_KINDS).optional(),
  status: z.enum(['all', ...HR_EMPLOYEE_DOCUMENT_STATUSES]).optional(),
  expiringWindow: z.enum(HR_EMPLOYEE_DOCUMENT_EXPIRING_WINDOWS).optional(),
  expiredOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(HR_EMPLOYEE_DOCUMENT_LIST_LIMIT_MAX).optional(),
});
export type HrEmployeeDocumentList = z.infer<typeof zHrEmployeeDocumentList>;

export const zHrEmployeeDocumentView = z.object({
  id: zId,
  employeeId: zId,
  employeeName: z.string(),
  employeeStatus: z.enum(['active', 'ended']),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  uploadedBy: zId.nullable(),
  documentKind: z.enum(HR_EMPLOYEE_DOCUMENT_KINDS),
  title: z.string(),
  fileId: zId.nullable(),
  issuer: z.string().nullable(),
  issuedOn: zLocalDate.nullable(),
  expiresOn: zLocalDate.nullable(),
  status: z.enum(HR_EMPLOYEE_DOCUMENT_STATUSES),
  expiryState: z.enum(HR_EMPLOYEE_DOCUMENT_EXPIRY_STATES),
  daysRemaining: z.number().int().nullable(),
  notes: z.string().nullable(),
  reviewedBy: zId.nullable(),
  reviewedByName: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  erasedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrEmployeeDocumentView = z.infer<typeof zHrEmployeeDocumentView>;

export const zHrEmployeeDocumentCounts = z.object({
  total: z.number().int().nonnegative(),
  valid: z.number().int().nonnegative(),
  pendingReview: z.number().int().nonnegative(),
  expiring30d: z.number().int().nonnegative(),
  expiring60d: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
  revoked: z.number().int().nonnegative(),
});
export type HrEmployeeDocumentCounts = z.infer<typeof zHrEmployeeDocumentCounts>;

export const zHrEmployeeDocumentListResult = z.object({
  todayVn: zLocalDate,
  items: z.array(zHrEmployeeDocumentView),
  counts: zHrEmployeeDocumentCounts,
});
export type HrEmployeeDocumentListResult = z.infer<typeof zHrEmployeeDocumentListResult>;

export const zHrEmployeeDocumentUpsert = z.strictObject({
  documentId: zId.optional(),
  employeeId: zId,
  documentKind: z.enum(HR_EMPLOYEE_DOCUMENT_KINDS),
  title: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_TITLE_MAX),
  fileId: zId.nullable().optional(),
  issuer: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_ISSUER_MAX).nullable().optional(),
  issuedOn: zLocalDate.nullable().optional(),
  expiresOn: zLocalDate.nullable().optional(),
  status: z.enum(['valid', 'pending_review', 'expired']).optional(),
  notes: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_NOTES_MAX).nullable().optional(),
});
export type HrEmployeeDocumentUpsert = z.infer<typeof zHrEmployeeDocumentUpsert>;

export const zHrEmployeeDocumentVerify = z.strictObject({
  documentId: zId,
  decision: z.enum(['approve', 'reject']),
  expiresOn: zLocalDate.nullable().optional(),
  notes: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_NOTES_MAX).nullable().optional(),
});
export type HrEmployeeDocumentVerify = z.infer<typeof zHrEmployeeDocumentVerify>;

export const zHrEmployeeDocumentRevoke = z.strictObject({
  documentId: zId,
  notes: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_NOTES_MAX).nullable().optional(),
});
export type HrEmployeeDocumentRevoke = z.infer<typeof zHrEmployeeDocumentRevoke>;

export const zHrEmployeeDocumentWriteResult = z.object({
  documentId: zId,
  status: z.enum(HR_EMPLOYEE_DOCUMENT_STATUSES),
});
export type HrEmployeeDocumentWriteResult = z.infer<typeof zHrEmployeeDocumentWriteResult>;

export const zHrEmployeeDocumentChecklistItem = z.object({
  documentKind: z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS),
  state: z.enum(HR_EMPLOYEE_DOCUMENT_CHECKLIST_STATES),
  documentId: zId.nullable(),
  expiresOn: zLocalDate.nullable(),
});
export type HrEmployeeDocumentChecklistItem = z.infer<typeof zHrEmployeeDocumentChecklistItem>;

export const zHrEmployeeDocumentChecklistEmployee = z.object({
  employeeId: zId,
  employeeName: z.string(),
  legalEntityId: zId,
  departmentName: z.string().nullable(),
  completedCount: z.number().int().nonnegative(),
  totalMandatory: z.number().int().positive(),
  missingKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
  pendingReviewKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
  expiredKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
  items: z.array(zHrEmployeeDocumentChecklistItem),
});
export type HrEmployeeDocumentChecklistEmployee = z.infer<typeof zHrEmployeeDocumentChecklistEmployee>;

export const zHrEmployeeDocumentChecklistAsk = z.strictObject({
  employeeId: zId.optional(),
  legalEntityId: zId.optional(),
});
export type HrEmployeeDocumentChecklistAsk = z.infer<typeof zHrEmployeeDocumentChecklistAsk>;

export const zHrEmployeeDocumentChecklistCounts = z.object({
  totalEmployees: z.number().int().nonnegative(),
  completeEmployees: z.number().int().nonnegative(),
  missingAnyEmployees: z.number().int().nonnegative(),
  missingTax08Count: z.number().int().nonnegative(),
  missingHealthCheckCount: z.number().int().nonnegative(),
  missingCccdCount: z.number().int().nonnegative(),
  missingDegreeCount: z.number().int().nonnegative(),
  pendingReviewCount: z.number().int().nonnegative(),
  expiring30dCount: z.number().int().nonnegative(),
  expiring60dCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
});
export type HrEmployeeDocumentChecklistCounts = z.infer<typeof zHrEmployeeDocumentChecklistCounts>;

export const zHrEmployeeDocumentChecklistResult = z.object({
  todayVn: zLocalDate,
  mandatoryKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
  employees: z.array(zHrEmployeeDocumentChecklistEmployee),
  counts: zHrEmployeeDocumentChecklistCounts,
});
export type HrEmployeeDocumentChecklistResult = z.infer<typeof zHrEmployeeDocumentChecklistResult>;

export const zHrSelfEmployeeDocumentListAsk = z.strictObject({
  status: z.enum(['all', ...HR_EMPLOYEE_DOCUMENT_STATUSES]).optional(),
});
export type HrSelfEmployeeDocumentListAsk = z.infer<typeof zHrSelfEmployeeDocumentListAsk>;

export const zHrSelfEmployeeDocumentSubmit = z.strictObject({
  documentId: zId.optional(),
  documentKind: z.enum(HR_EMPLOYEE_DOCUMENT_KINDS),
  title: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_TITLE_MAX),
  fileId: zId.nullable().optional(),
  issuer: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_ISSUER_MAX).nullable().optional(),
  issuedOn: zLocalDate.nullable().optional(),
  expiresOn: zLocalDate.nullable().optional(),
  notes: z.string().trim().min(1).max(HR_EMPLOYEE_DOCUMENT_NOTES_MAX).nullable().optional(),
});
export type HrSelfEmployeeDocumentSubmit = z.infer<typeof zHrSelfEmployeeDocumentSubmit>;

export const zHrSelfEmployeeDocumentView = z.object({
  id: zId,
  documentKind: z.enum(HR_EMPLOYEE_DOCUMENT_KINDS),
  title: z.string(),
  fileId: zId.nullable(),
  issuer: z.string().nullable(),
  issuedOn: zLocalDate.nullable(),
  expiresOn: zLocalDate.nullable(),
  status: z.enum(HR_EMPLOYEE_DOCUMENT_STATUSES),
  expiryState: z.enum(HR_EMPLOYEE_DOCUMENT_EXPIRY_STATES),
  daysRemaining: z.number().int().nullable(),
  notes: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type HrSelfEmployeeDocumentView = z.infer<typeof zHrSelfEmployeeDocumentView>;

export const zHrSelfEmployeeDocumentListResult = z.object({
  todayVn: zLocalDate,
  employeeId: zId,
  mandatoryKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
  checklist: z.array(zHrEmployeeDocumentChecklistItem),
  items: z.array(zHrSelfEmployeeDocumentView),
  counts: z.object({
    total: z.number().int().nonnegative(),
    valid: z.number().int().nonnegative(),
    pendingReview: z.number().int().nonnegative(),
    expiringSoon: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
  }),
});
export type HrSelfEmployeeDocumentListResult = z.infer<typeof zHrSelfEmployeeDocumentListResult>;

export const zHrEmployeeDocumentChecklistSummaryAsk = z.strictObject({
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type HrEmployeeDocumentChecklistSummaryAsk = z.infer<typeof zHrEmployeeDocumentChecklistSummaryAsk>;

export const zHrEmployeeDocumentChecklistAuditInput = z.strictObject({
  aiStatus: z.enum(HR_EMPLOYEE_DOCUMENT_AI_STATES),
  missingAnyEmployees: z.number().int().nonnegative(),
  expiring60dCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
});
export type HrEmployeeDocumentChecklistAuditInput = z.infer<typeof zHrEmployeeDocumentChecklistAuditInput>;

export const zHrEmployeeDocumentChecklistSummaryResult = z.object({
  status: z.enum(HR_EMPLOYEE_DOCUMENT_AI_STATES),
  tainted: z.boolean(),
  summary: z.string(),
  checklist: z.array(z.string()),
  deterministicSummary: z.string(),
  deterministicChecklist: z.array(z.string()),
  counts: z.object({
    totalEmployees: z.number().int().nonnegative(),
    completeEmployees: z.number().int().nonnegative(),
    missingAnyEmployees: z.number().int().nonnegative(),
    pendingReviewCount: z.number().int().nonnegative(),
    expiring30dCount: z.number().int().nonnegative(),
    expiring60dCount: z.number().int().nonnegative(),
    expiredCount: z.number().int().nonnegative(),
  }),
});
export type HrEmployeeDocumentChecklistSummaryResult = z.infer<typeof zHrEmployeeDocumentChecklistSummaryResult>;
