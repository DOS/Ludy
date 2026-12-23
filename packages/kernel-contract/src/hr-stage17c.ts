// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17C (#7796, S17-3): Pseudonymized Ly AI pre-boarding readiness contracts (`hr.preboarding.ai_readiness`).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const HR_PREBOARDING_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed', 'no_data'] as const;
export type HrPreboardingAiState = (typeof HR_PREBOARDING_AI_STATES)[number];

export const HR_ONBOARDING_LY_CHECK_CODES = [
  'onboarding_payroll_blockers',
  'self_onboarding_ready_for_approval',
  'self_onboarding_link_expiring',
] as const;
export type HrOnboardingLyCheckCode = (typeof HR_ONBOARDING_LY_CHECK_CODES)[number];

export const zHrOnboardingLyCheck = z.strictObject({
  code: z.enum(HR_ONBOARDING_LY_CHECK_CODES),
  severity: z.enum(['info', 'warn']),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string().regex(/^(?:E|C)\d{1,4}$/)).max(100),
  summaryVi: z.string().min(1).max(400),
  summaryEn: z.string().min(1).max(400),
});
export type HrOnboardingLyCheck = z.infer<typeof zHrOnboardingLyCheck>;

export const zHrOnboardingEmployeeReadinessItem = z.strictObject({
  alias: z.string().regex(/^E\d{1,4}$/),
  employeeId: zId,
  displayName: z.string().min(1).max(200),
  completenessDone: z.number().int().nonnegative().max(20),
  completenessTotal: z.number().int().positive().max(20),
  payrollBlockingMissing: z.array(z.enum(['bankPayout', 'taxCode', 'nationalId', 'insuranceNumber'])).max(4),
  hasPendingInvite: z.boolean(),
  hasSubmittedInvite: z.boolean(),
});
export type HrOnboardingEmployeeReadinessItem = z.infer<typeof zHrOnboardingEmployeeReadinessItem>;

export const HR_PREBOARDING_READINESS_STATUSES = [
  'pending',
  'submitted',
  'approved',
  'rejected',
  'revoked',
  'expired',
] as const;
export type HrPreboardingReadinessStatus = (typeof HR_PREBOARDING_READINESS_STATUSES)[number];

export const zHrPreboardingAiReadinessAsk = z.strictObject({
  legalEntityId: zId.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrPreboardingAiReadinessAsk = z.input<typeof zHrPreboardingAiReadinessAsk>;

export const zHrPreboardingAiReadinessCounts = z.strictObject({
  totalInvites: z.number().int().min(0),
  totalMatchingInvites: z.number().int().min(0),
  truncated: z.boolean().optional(),
  pendingCount: z.number().int().min(0),
  readyToApproveCount: z.number().int().min(0),
  submittedIncompleteCount: z.number().int().min(0),
  approvedCount: z.number().int().min(0),
  expiredCount: z.number().int().min(0),
  rejectedOrRevokedCount: z.number().int().min(0),
  missingCccdCount: z.number().int().min(0),
  missingTaxIdCount: z.number().int().min(0),
  missingBankCount: z.number().int().min(0),
  missingInsuranceCount: z.number().int().min(0),
  missingConsentCount: z.number().int().min(0),
  expiresSoonCount: z.number().int().min(0),
  activeEmployeesEvaluated: z.number().int().min(0).optional(),
  activeEmployeesTotal: z.number().int().min(0).optional(),
  employeesTruncated: z.boolean().optional(),
  onboardingPayrollBlockersCount: z.number().int().min(0).optional(),
  selfOnboardingReadyForApprovalCount: z.number().int().min(0).optional(),
  selfOnboardingLinkExpiringCount: z.number().int().min(0).optional(),
});
export type HrPreboardingAiReadinessCounts = z.infer<typeof zHrPreboardingAiReadinessCounts>;

export const zHrPreboardingAiReadinessItem = z.strictObject({
  alias: z.string().regex(/^C\d+$/),
  inviteId: zId,
  displayName: z.string().nullable(),
  status: z.enum(HR_PREBOARDING_READINESS_STATUSES),
  expectedStartDate: zLocalDate.nullable(),
  daysUntilStart: z.number().int().nullable(),
  missingCccd: z.boolean(),
  missingTaxId: z.boolean(),
  missingBank: z.boolean(),
  missingInsurance: z.boolean(),
  missingConsent: z.boolean(),
  ocrPending: z.boolean(),
  expiresSoon: z.boolean(),
  readyToApprove: z.boolean(),
  dependentsCount: z.number().int().nonnegative(),
  inviteKind: z.enum(['candidate', 'employee_self_onboarding']).optional(),
  employeeId: zId.nullable().optional(),
  unsubmittedOver3Days: z.boolean().optional(),
});
export type HrPreboardingAiReadinessItem = z.infer<typeof zHrPreboardingAiReadinessItem>;

export const zHrPreboardingAiReadinessResult = z.strictObject({
  status: z.enum(HR_PREBOARDING_AI_STATES),
  usedAi: z.boolean(),
  tainted: z.literal(true),
  readyToApproveCount: z.number().int().min(0),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
  counts: zHrPreboardingAiReadinessCounts,
  invites: z.array(zHrPreboardingAiReadinessItem),
  totalCount: z.number().int().min(0),
  truncated: z.boolean().optional(),
  promptTruncated: z.boolean().optional(),
  localizationPack: z.enum(['vn', 'global']).optional(),
  humanApprovalRequired: z.literal(true).optional(),
  checks: z.array(zHrOnboardingLyCheck).max(3).optional(),
  employees: z.array(zHrOnboardingEmployeeReadinessItem).max(200).optional(),
});
export type HrPreboardingAiReadinessResult = z.infer<typeof zHrPreboardingAiReadinessResult>;

export const zHrPreboardingAiReadinessAudit = z.strictObject({
  aiStatus: z.enum(HR_PREBOARDING_AI_STATES),
  totalInvites: z.number().int().min(0),
  readyToApproveCount: z.number().int().min(0),
  submittedIncompleteCount: z.number().int().min(0),
  missingCccdCount: z.number().int().min(0),
  missingTaxIdCount: z.number().int().min(0),
  missingBankCount: z.number().int().min(0),
  missingConsentCount: z.number().int().min(0),
  expiresSoonCount: z.number().int().min(0),
  localizationPack: z.enum(['vn', 'global']).optional(),
  onboardingPayrollBlockersCount: z.number().int().min(0).optional(),
  selfOnboardingReadyForApprovalCount: z.number().int().min(0).optional(),
  selfOnboardingLinkExpiringCount: z.number().int().min(0).optional(),
});
export type HrPreboardingAiReadinessAudit = z.infer<typeof zHrPreboardingAiReadinessAudit>;
