// SPDX-License-Identifier: AGPL-3.0-only
// Contract schemas for HR Stage 7F (#5383): opt-in public careers portal (/careers/:orgSlug),
// standardized 3-to-5-criterion interview scorecards, internal employee referrals, Offer Letter PDF,
// and Ly JD drafting + pseudonymized C1 scorecard summary.
import { z } from 'zod';
import { HR_CONTRACT_TYPES, HR_REGIONS, zHrWage } from './hr.ts';
import { zId, zLocalDate } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });
const zEmail = z.string().trim().email().max(320);
const zSkill = z.string().trim().min(1).max(60);
const zSkills = z.array(zSkill).max(30);

export const CAREERS_PAGE_PREFIX = '/careers';
export const HR_CAREERS_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const HR_PDPL_CONSENT_VERSION = '91/2025/QH15-v1';

export const HR_CV_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
] as const;
export type HrCvMimeType = (typeof HR_CV_MIME_TYPES)[number];

// ---------------------------------------------------------------------------------------------------------------------
// 1. Public Careers Portal (/careers/:orgSlug)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrPublicCareersOpeningView = z.strictObject({
  id: zId,
  title: z.string(),
  departmentName: z.string().nullable(),
  contractType: z.enum(HR_CONTRACT_TYPES),
  region: z.enum(HR_REGIONS),
  workLocation: z.string().nullable(),
  publicDescription: z.string().nullable(),
  requiredSkills: z.array(z.string()),
  budgetMinWage: zHrWage.nullable(),
  budgetMaxWage: zHrWage.nullable(),
  updatedAt: zInstant,
});
export type HrPublicCareersOpeningView = z.infer<typeof zHrPublicCareersOpeningView>;

export const zHrPublicCareersView = z.strictObject({
  orgSlug: z.string(),
  orgName: z.string(),
  openings: z.array(zHrPublicCareersOpeningView),
});
export type HrPublicCareersView = z.infer<typeof zHrPublicCareersView>;

export const zHrPublicCareersApplyBody = z.strictObject({
  displayName: z.string().trim().min(1).max(200),
  email: zEmail,
  phone: z.string().trim().min(1).max(40).nullable().optional(),
  yearsExperience: z.number().int().min(0).max(80).nullable().optional(),
  matchedSkills: zSkills.default([]),
  expectedWage: zHrWage.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  referredByEmployeeId: zId.nullable().optional(),
  pdplConsent: z.literal(true),
});
export type HrPublicCareersApplyBody = z.input<typeof zHrPublicCareersApplyBody>;

export const zHrCareersCvBlobInput = z.strictObject({
  filename: z.string().trim().min(1).max(255),
  mimeType: z.enum(HR_CV_MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().min(1).max(512),
  storageGeneration: z.string().min(1).max(1040),
});
export type HrCareersCvBlobInput = z.infer<typeof zHrCareersCvBlobInput>;

export const zHrCareersApplyCommandInput = z.strictObject({
  openingId: zId,
  displayName: z.string().trim().min(1).max(200),
  email: zEmail,
  phone: z.string().trim().min(1).max(40).nullable().optional(),
  yearsExperience: z.number().int().min(0).max(80).nullable().optional(),
  matchedSkills: zSkills.default([]),
  expectedWage: zHrWage.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  referredByEmployeeId: zId.nullable().optional(),
  pdplConsentedAt: zInstant,
  pdplConsentVersion: z.string().trim().min(1).max(64).default(HR_PDPL_CONSENT_VERSION),
  cv: zHrCareersCvBlobInput.nullable().optional(),
});
export type HrCareersApplyCommandInput = z.input<typeof zHrCareersApplyCommandInput>;

export const zHrPublicCareersApplyResult = z.strictObject({
  candidateId: zId,
  submittedAt: zInstant,
});
export type HrPublicCareersApplyResult = z.infer<typeof zHrPublicCareersApplyResult>;

export const zHrCandidateCvResult = z.strictObject({
  candidateId: zId,
  filename: z.string(),
  contentType: z.enum(HR_CV_MIME_TYPES),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  cvBase64: z.string(),
});
export type HrCandidateCvResult = z.infer<typeof zHrCandidateCvResult>;

export const zHrCandidateCvOrphanCheck = z.strictObject({
  storageKey: z.string().min(1).max(512),
});
export type HrCandidateCvOrphanCheck = z.infer<typeof zHrCandidateCvOrphanCheck>;

// ---------------------------------------------------------------------------------------------------------------------
// 2. Standardized 3-to-5-Criterion Interview Scorecards
// ---------------------------------------------------------------------------------------------------------------------

export const HR_SCORECARD_RECOMMENDATIONS = ['strong_yes', 'yes', 'neutral', 'no'] as const;
export type HrScorecardRecommendation = (typeof HR_SCORECARD_RECOMMENDATIONS)[number];

export const HR_DEFAULT_SCORECARD_CRITERIA = [
  { key: 'role_fit', labelVi: 'Độ phù hợp vị trí', labelEn: 'Role fit' },
  { key: 'technical_skill', labelVi: 'Chuyên môn & kỹ năng', labelEn: 'Domain & technical skill' },
  { key: 'communication', labelVi: 'Giao tiếp & phối hợp', labelEn: 'Communication & teamwork' },
  { key: 'execution_ownership', labelVi: 'Tinh thần chủ động & cam kết', labelEn: 'Execution & ownership' },
] as const;

export const zHrScorecardCriterion = z.strictObject({
  key: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9_-]*$/),
  label: z.string().trim().min(1).max(120),
  score: z.number().int().min(1).max(5),
});
export type HrScorecardCriterion = z.infer<typeof zHrScorecardCriterion>;

const zHrScorecardCriteriaList = z
  .array(zHrScorecardCriterion)
  .min(3)
  .max(5)
  .refine(
    (items) => {
      const seen = new Set<string>();
      for (const item of items) {
        const k = item.key.trim().toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
      }
      return true;
    },
    { message: 'Each scorecard criterion key must be unique' },
  );

export const zHrScorecardView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  candidateId: zId,
  interviewerUserId: zId.nullable(),
  interviewerName: z.string().nullable(),
  criteria: z.array(zHrScorecardCriterion),
  averageScore: z.string().nullable(),
  recommendation: z.enum(HR_SCORECARD_RECOMMENDATIONS),
  notes: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: zInstant,
  updatedAt: zInstant,
});
export type HrScorecardView = z.infer<typeof zHrScorecardView>;

export const zHrScorecardList = z.strictObject({
  candidateId: zId,
});
export type HrScorecardList = z.infer<typeof zHrScorecardList>;

export const zHrScorecardCreate = z.strictObject({
  candidateId: zId,
  interviewerUserId: zId.optional(),
  criteria: zHrScorecardCriteriaList,
  recommendation: z.enum(HR_SCORECARD_RECOMMENDATIONS),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type HrScorecardCreate = z.input<typeof zHrScorecardCreate>;

export const zHrScorecardUpdate = z.strictObject({
  scorecardId: zId,
  criteria: zHrScorecardCriteriaList.optional(),
  recommendation: z.enum(HR_SCORECARD_RECOMMENDATIONS).optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type HrScorecardUpdate = z.input<typeof zHrScorecardUpdate>;

export const zHrScorecardWritten = z.strictObject({
  scorecardId: zId,
  candidateId: zId,
  recommendation: z.enum(HR_SCORECARD_RECOMMENDATIONS),
});
export type HrScorecardWritten = z.infer<typeof zHrScorecardWritten>;

// ---------------------------------------------------------------------------------------------------------------------
// 3. Offer Letter PDF (`ludy_hr.job_offer`, handoff-ready for Ludy eSign)
// ---------------------------------------------------------------------------------------------------------------------

export const HR_JOB_OFFER_STATUSES = ['draft', 'approved', 'sent', 'accepted', 'declined', 'voided'] as const;
export type HrJobOfferStatus = (typeof HR_JOB_OFFER_STATUSES)[number];

export const HR_JOB_OFFER_TRANSITION_STATUSES = ['sent', 'accepted', 'declined', 'voided'] as const;
export type HrJobOfferTransitionStatus = (typeof HR_JOB_OFFER_TRANSITION_STATUSES)[number];

export const zHrJobOfferView = z.strictObject({
  id: zId,
  legalEntityId: zId,
  candidateId: zId,
  openingId: zId.nullable(),
  offerNumber: z.string(),
  jobTitle: z.string(),
  departmentName: z.string().nullable(),
  contractType: z.enum(HR_CONTRACT_TYPES),
  offeredBaseWage: zHrWage,
  probationWage: zHrWage.nullable(),
  allowancesWage: zHrWage,
  totalMonthlyCompensation: zHrWage,
  probationMonths: z.number().int().min(0).max(12).nullable(),
  startOn: zLocalDate,
  expiresOn: zLocalDate.nullable(),
  notes: z.string().nullable(),
  status: z.enum(HR_JOB_OFFER_STATUSES),
  approvedBy: zId.nullable(),
  approvedAt: zInstant.nullable(),
  sentAt: zInstant.nullable(),
  decidedAt: zInstant.nullable(),
  signEnvelopeId: zId.nullable(),
  createdBy: zId.nullable(),
  createdAt: zInstant,
  updatedAt: zInstant,
});
export type HrJobOfferView = z.infer<typeof zHrJobOfferView>;

export const zHrJobOfferList = z.strictObject({
  candidateId: zId,
});
export type HrJobOfferList = z.infer<typeof zHrJobOfferList>;

export const zHrJobOfferCreate = z
  .strictObject({
    candidateId: zId,
    offerNumber: z.string().trim().min(1).max(64).optional(),
    jobTitle: z.string().trim().min(1).max(160),
    departmentName: z.string().trim().min(1).max(120).nullable().optional(),
    contractType: z.enum(HR_CONTRACT_TYPES).default('indefinite'),
    offeredBaseWage: zHrWage,
    probationWage: zHrWage.nullable().optional(),
    allowancesWage: zHrWage.default('0'),
    probationMonths: z.number().int().min(0).max(12).nullable().optional(),
    startOn: zLocalDate,
    expiresOn: zLocalDate.nullable().optional(),
    notes: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((v) => !v.expiresOn || v.expiresOn >= v.startOn || v.expiresOn.length === 10, {
    message: 'Invalid offer expiry date',
    path: ['expiresOn'],
  });
export type HrJobOfferCreate = z.input<typeof zHrJobOfferCreate>;

export const zHrJobOfferUpdate = z.strictObject({
  offerId: zId,
  offerNumber: z.string().trim().min(1).max(64).optional(),
  jobTitle: z.string().trim().min(1).max(160).optional(),
  departmentName: z.string().trim().min(1).max(120).nullable().optional(),
  contractType: z.enum(HR_CONTRACT_TYPES).optional(),
  offeredBaseWage: zHrWage.optional(),
  probationWage: zHrWage.nullable().optional(),
  allowancesWage: zHrWage.optional(),
  probationMonths: z.number().int().min(0).max(12).nullable().optional(),
  startOn: zLocalDate.optional(),
  expiresOn: zLocalDate.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});
export type HrJobOfferUpdate = z.input<typeof zHrJobOfferUpdate>;

export const zHrJobOfferApprove = z.strictObject({
  offerId: zId,
});
export type HrJobOfferApprove = z.infer<typeof zHrJobOfferApprove>;

export const zHrJobOfferMarkStatus = z.strictObject({
  offerId: zId,
  status: z.enum(HR_JOB_OFFER_TRANSITION_STATUSES),
  signEnvelopeId: zId.nullable().optional(),
});
export type HrJobOfferMarkStatus = z.input<typeof zHrJobOfferMarkStatus>;

export const zHrJobOfferWritten = z.strictObject({
  offerId: zId,
  candidateId: zId,
  offerNumber: z.string(),
  status: z.enum(HR_JOB_OFFER_STATUSES),
});
export type HrJobOfferWritten = z.infer<typeof zHrJobOfferWritten>;

export const zHrJobOfferPdfAsk = z.strictObject({
  offerId: zId,
  includeSignTags: z.boolean().optional(),
});
export type HrJobOfferPdfAsk = z.input<typeof zHrJobOfferPdfAsk>;

export const zHrJobOfferPdfResult = z.strictObject({
  offerId: zId,
  candidateId: zId,
  offerNumber: z.string(),
  status: z.enum(HR_JOB_OFFER_STATUSES),
  filename: z.string(),
  contentType: z.literal('application/pdf'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  totalMonthlyCompensation: zHrWage,
  pdfBase64: z.string(),
});
export type HrJobOfferPdfResult = z.infer<typeof zHrJobOfferPdfResult>;

// ---------------------------------------------------------------------------------------------------------------------
// 4. AI Coworker `Ly`: JD Drafting (`hr.job_description_draft`) & C1 Scorecard Summary (`hr.scorecard_summary`)
// ---------------------------------------------------------------------------------------------------------------------

export const HR_STAGE7F_AI_REASONS = ['ok', 'off', 'budget', 'rate_limited', 'unavailable', 'refused'] as const;
export type HrStage7fAiReason = (typeof HR_STAGE7F_AI_REASONS)[number];

export const HR_SCORECARD_CONSENSUS_SIGNALS = [
  'aligned_positive',
  'mixed',
  'aligned_cautious',
  'no_scorecards',
] as const;
export type HrScorecardConsensusSignal = (typeof HR_SCORECARD_CONSENSUS_SIGNALS)[number];

export const zHrJdDraftAsk = z.strictObject({
  openingId: zId.optional(),
  title: z.string().trim().min(1).max(160),
  departmentName: z.string().trim().max(120).nullable().optional(),
  contractType: z.enum(HR_CONTRACT_TYPES).default('indefinite'),
  region: z.enum(HR_REGIONS).default('I'),
  workLocation: z.string().trim().max(200).nullable().optional(),
  requiredSkills: zSkills.default([]),
  lang: z.enum(['vi', 'en']).default('vi'),
});
export type HrJdDraftAsk = z.input<typeof zHrJdDraftAsk>;

export const zHrJdDraftAudit = z.strictObject({
  openingId: zId.nullable().optional(),
  skillsCount: z.number().int().nonnegative(),
  aiReason: z.enum(HR_STAGE7F_AI_REASONS),
});
export type HrJdDraftAudit = z.input<typeof zHrJdDraftAudit>;

export const zHrJdDraftResult = z.strictObject({
  summary: z.string(),
  responsibilities: z.array(z.string()),
  requirements: z.array(z.string()),
  benefits: z.array(z.string()),
  fullText: z.string(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_STAGE7F_AI_REASONS),
  }),
});
export type HrJdDraftResult = z.infer<typeof zHrJdDraftResult>;

export const zHrScorecardSummaryAsk = z.strictObject({
  candidateId: zId,
  lang: z.enum(['vi', 'en']).default('vi'),
  includeNotes: z.boolean().default(false),
});
export type HrScorecardSummaryAsk = z.input<typeof zHrScorecardSummaryAsk>;

export const zHrScorecardSummaryAudit = z.strictObject({
  candidateId: zId,
  scorecardCount: z.number().int().nonnegative(),
  includeNotes: z.boolean().default(false),
  aiReason: z.enum(HR_STAGE7F_AI_REASONS),
});
export type HrScorecardSummaryAudit = z.input<typeof zHrScorecardSummaryAudit>;

export const zHrScorecardCriterionAggregate = z.strictObject({
  key: z.string(),
  label: z.string(),
  averageScore: z.string(),
  minScore: z.number().int().min(1).max(5),
  maxScore: z.number().int().min(1).max(5),
  count: z.number().int().positive(),
});
export type HrScorecardCriterionAggregate = z.infer<typeof zHrScorecardCriterionAggregate>;

export const zHrScorecardSummaryResult = z.strictObject({
  candidateId: zId,
  alias: z.literal('C1'),
  scorecardCount: z.number().int().nonnegative(),
  overallAverageScore: z.string().nullable(),
  consensusSignal: z.enum(HR_SCORECARD_CONSENSUS_SIGNALS),
  recommendationCounts: z.strictObject({
    strong_yes: z.number().int().nonnegative(),
    yes: z.number().int().nonnegative(),
    neutral: z.number().int().nonnegative(),
    no: z.number().int().nonnegative(),
  }),
  criterionAverages: z.array(zHrScorecardCriterionAggregate),
  summary: z.string(),
  highlights: z.array(z.string()),
  concerns: z.array(z.string()),
  followUpQuestions: z.array(z.string()),
  autoRejected: z.literal(false),
  humanDecisionRequired: z.literal(true),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_STAGE7F_AI_REASONS),
  }),
});
export type HrScorecardSummaryResult = z.infer<typeof zHrScorecardSummaryResult>;
