// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28B (S28B-1, #8929): Unified /hr/my Self-Service Hub schemas, MoM payslip variance engine,
// annual 03/TNCN & 08/UQ-QTT-TNCN summary, presence-only onboarding/profile readiness, and zero-PII Ly explainer.
import { z } from 'zod';
import { HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS } from './hr-employee-documents.ts';
import { HR_ONBOARDING_STATUSES } from './hr-onboarding.ts';
import {
  HR_PIT_AUTHORIZATION_STATUSES,
  HR_PIT_ELIGIBILITY_STATUSES,
  zHrPitTaxYear,
} from './hr-pit-finalization.ts';
import {
  HR_EMPLOYMENT_LETTER_STATUSES,
  HR_PROFILE_CHANGE_STATUSES,
} from './hr-stage11c.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

export const HR_SELF_VARIANCE_DIRECTIONS = ['up', 'down', 'flat'] as const;
export type HrSelfVarianceDirection = (typeof HR_SELF_VARIANCE_DIRECTIONS)[number];

export const HR_SELF_VARIANCE_DRIVERS = [
  'base_wage_changed',
  'overtime_changed',
  'bonus_retro_changed',
  'allowance_changed',
  'insurance_changed',
  'pit_changed',
  'deduction_changed',
  'reimbursement_changed',
  'net_unchanged',
] as const;
export type HrSelfVarianceDriver = (typeof HR_SELF_VARIANCE_DRIVERS)[number];

export const HR_SELF_HUB_ACTION_KINDS = [
  'disputed_payslips',
  'unconfirmed_payslips',
  'pit_authorization_pending',
  'mandatory_documents_missing',
  'onboarding_incomplete',
  'pending_policies',
  'pending_profile_changes',
  'pending_letters',
] as const;
export type HrSelfHubActionKind = (typeof HR_SELF_HUB_ACTION_KINDS)[number];

export const HR_SELF_HUB_ACTION_SEVERITIES = ['high', 'medium', 'info'] as const;
export type HrSelfHubActionSeverity = (typeof HR_SELF_HUB_ACTION_SEVERITIES)[number];

export const HR_SELF_HUB_TARGET_TABS = ['pay', 'profile'] as const;
export type HrSelfHubTargetTab = (typeof HR_SELF_HUB_TARGET_TABS)[number];

export const HR_SELF_HUB_TARGET_ANCHORS = [
  '#hr-my-payslips',
  '#hr-my-pit',
  '#hr-my-documents',
  '#hr-my-onboarding',
  '#hr-my-policies',
  '#hr-my-profile-letters',
] as const;
export type HrSelfHubTargetAnchor = (typeof HR_SELF_HUB_TARGET_ANCHORS)[number];

export const HR_SELF_HUB_AI_MODES = ['used', 'off', 'over_budget', 'error'] as const;
export type HrSelfHubAiMode = (typeof HR_SELF_HUB_AI_MODES)[number];

const zYearMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM');

export const zHrSelfHubReadInput = z.strictObject({
  taxYear: zHrPitTaxYear.optional(),
});
export type HrSelfHubReadInput = z.input<typeof zHrSelfHubReadInput>;

export const zHrSelfPayslipComponents = z.object({
  lineId: zId,
  runId: zId,
  month: zYearMonth,
  currency: z.string().optional(),
  localizationPack: zLocalizationPack.optional(),
  gross: z.string(),
  baseWage: z.string(),
  allowances: z.string(),
  overtimeAndNight: z.string(),
  bonusAndRetro: z.string(),
  employeeInsurance: z.string(),
  pit: z.string(),
  deductions: z.string(),
  expenseReimbursement: z.string(),
  net: z.string(),
});
export type HrSelfPayslipComponents = z.infer<typeof zHrSelfPayslipComponents>;

export const zHrSelfPayslipVarianceDeltas = z.object({
  gross: z.string(),
  baseWage: z.string(),
  allowances: z.string(),
  overtimeAndNight: z.string(),
  bonusAndRetro: z.string(),
  employeeInsurance: z.string(),
  pit: z.string(),
  deductions: z.string(),
  expenseReimbursement: z.string(),
  net: z.string(),
});
export type HrSelfPayslipVarianceDeltas = z.infer<typeof zHrSelfPayslipVarianceDeltas>;

export const zHrSelfPayslipVariance = z.object({
  hasComparison: z.boolean(),
  current: zHrSelfPayslipComponents.nullable(),
  previous: zHrSelfPayslipComponents.nullable(),
  deltas: zHrSelfPayslipVarianceDeltas.nullable(),
  direction: z.enum(HR_SELF_VARIANCE_DIRECTIONS).nullable(),
  netChangePct: z.string().nullable(),
  grossChangePct: z.string().nullable(),
  drivers: z.array(z.enum(HR_SELF_VARIANCE_DRIVERS)),
  unconfirmedCount: z.number().int().nonnegative(),
  disputedCount: z.number().int().nonnegative(),
});
export type HrSelfPayslipVariance = z.infer<typeof zHrSelfPayslipVariance>;

export const zHrSelfPitAnnualSummary = z.object({
  taxYear: zHrPitTaxYear,
  approvedMonthsCount: z.number().int().nonnegative(),
  grossYtd: z.string(),
  employeeInsuranceYtd: z.string(),
  taxableIncomeYtd: z.string(),
  pitWithheldYtd: z.string(),
  netYtd: z.string(),
  eligibilityStatus: z.enum(HR_PIT_ELIGIBILITY_STATUSES).nullable(),
  authorizationStatus: z.enum(HR_PIT_AUTHORIZATION_STATUSES).nullable(),
  singleIncomeAttested: z.boolean(),
  continuous12m: z.boolean(),
  certificate03Issued: z.boolean(),
  certificate03Ref: z.string().nullable(),
  electronicCertificateNote: z.string(),
  notSentNotice: z.string(),
});
export type HrSelfPitAnnualSummary = z.infer<typeof zHrSelfPitAnnualSummary>;

export const zHrSelfLatestOnboarding = z.object({
  id: zId,
  status: z.enum(HR_ONBOARDING_STATUSES),
  contactConfirmed: z.boolean(),
  idConfirmed: z.boolean(),
  bankConfirmed: z.boolean(),
  handbookConfirmed: z.boolean(),
  createdAt: z.string(),
});
export type HrSelfLatestOnboarding = z.infer<typeof zHrSelfLatestOnboarding>;

export const zHrSelfMandatoryDocumentsSummary = z.object({
  totalRequired: z.number().int().nonnegative(),
  verifiedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  missingKinds: z.array(z.enum(HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)),
});
export type HrSelfMandatoryDocumentsSummary = z.infer<typeof zHrSelfMandatoryDocumentsSummary>;

export const zHrSelfOnboardingProfileReadiness = z.object({
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasInsuranceNumber: z.boolean(),
  hasBankAccount: z.boolean(),
  latestOnboarding: zHrSelfLatestOnboarding.nullable(),
  mandatoryDocuments: zHrSelfMandatoryDocumentsSummary,
  pendingProfileChangeCount: z.number().int().nonnegative(),
  latestProfileChangeStatus: z.enum(HR_PROFILE_CHANGE_STATUSES).nullable(),
  pendingLetterRequestCount: z.number().int().nonnegative(),
  latestLetterRequestStatus: z.enum(HR_EMPLOYMENT_LETTER_STATUSES).nullable(),
  pendingPolicyCount: z.number().int().nonnegative(),
});
export type HrSelfOnboardingProfileReadiness = z.infer<typeof zHrSelfOnboardingProfileReadiness>;

export const zHrSelfHubActionItem = z.object({
  kind: z.enum(HR_SELF_HUB_ACTION_KINDS),
  severity: z.enum(HR_SELF_HUB_ACTION_SEVERITIES),
  count: z.number().int().positive(),
  targetTab: z.enum(HR_SELF_HUB_TARGET_TABS),
  targetAnchor: z.enum(HR_SELF_HUB_TARGET_ANCHORS),
});
export type HrSelfHubActionItem = z.infer<typeof zHrSelfHubActionItem>;

export const zHrSelfHubReadiness = z.object({
  scorePct: z.number().int().min(0).max(100),
  pendingActionCount: z.number().int().nonnegative(),
  actionItems: z.array(zHrSelfHubActionItem),
});
export type HrSelfHubReadiness = z.infer<typeof zHrSelfHubReadiness>;

export const zHrSelfHubReadResult = z.object({
  linked: z.boolean(),
  taxYear: zHrPitTaxYear,
  asOf: zLocalDate,
  payslipVariance: zHrSelfPayslipVariance.nullable(),
  pitSummary: zHrSelfPitAnnualSummary.nullable(),
  onboardingProfile: zHrSelfOnboardingProfileReadiness.nullable(),
  readiness: zHrSelfHubReadiness,
});
export type HrSelfHubReadResult = z.infer<typeof zHrSelfHubReadResult>;

export const zHrSelfHubAiStatusInput = z.strictObject({});
export type HrSelfHubAiStatusInput = z.input<typeof zHrSelfHubAiStatusInput>;

export const zHrSelfHubAiStatusResult = z.object({
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
});
export type HrSelfHubAiStatusResult = z.infer<typeof zHrSelfHubAiStatusResult>;

export const zHrSelfHubAiAuditCommandInput = z.strictObject({
  taxYear: zHrPitTaxYear,
  hasComparison: z.boolean(),
  aiMode: z.enum(HR_SELF_HUB_AI_MODES),
  driverCount: z.number().int().nonnegative().max(20),
});
export type HrSelfHubAiAuditCommandInput = z.input<typeof zHrSelfHubAiAuditCommandInput>;

export const zHrSelfPayslipVarianceExplainInput = z.strictObject({
  taxYear: zHrPitTaxYear.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  withAi: z.boolean().default(true),
});
export type HrSelfPayslipVarianceExplainInput = z.input<typeof zHrSelfPayslipVarianceExplainInput>;

export const zHrSelfPayslipVarianceExplainResult = z.object({
  ai: z.enum(HR_SELF_HUB_AI_MODES),
  tainted: z.literal(true),
  linked: z.boolean(),
  taxYear: zHrPitTaxYear,
  hasComparison: z.boolean(),
  currentMonth: zYearMonth.nullable(),
  previousMonth: zYearMonth.nullable(),
  direction: z.enum(HR_SELF_VARIANCE_DIRECTIONS).nullable(),
  netChangePct: z.string().nullable(),
  grossChangePct: z.string().nullable(),
  drivers: z.array(z.enum(HR_SELF_VARIANCE_DRIVERS)),
  summary: z.string(),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicSummary: z.string(),
});
export type HrSelfPayslipVarianceExplainResult = z.infer<typeof zHrSelfPayslipVarianceExplainResult>;
