// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 46 (S46-1, #13063, docs/plan/payroll.md Section 48):
// Visual Recruiting Pipeline Board (Kanban + Table), Slide-Over Candidate 360 Read,
// and shared SLA / recruiting focus constants for Vietnam (`vn`) and Global (`global`) orgs.
import { z } from 'zod';
import { HR_PROBATION_ROLE_TIERS, zHrWage } from './hr.ts';
import {
  HR_CANDIDATE_STAGES,
  HR_JOB_OPENING_STATUSES,
  zHrCandidateSource,
  zHrCandidateSourceChannel,
  zHrCandidateView,
  zHrOpeningView,
} from './hr-recruiting.ts';
import {
  HR_JOB_OFFER_STATUSES,
  HR_SCORECARD_CONSENSUS_SIGNALS,
  HR_SCORECARD_RECOMMENDATIONS,
  zHrJobOfferView,
  zHrScorecardCriterionAggregate,
  zHrScorecardView,
} from './hr-stage7f.ts';
import { zHrInterviewBookingLinkItem } from './hr-stage9d.ts';
import { zHrCandidateEmailDeliveryView } from './hr-stage12c.ts';
import {
  HR_PREBOARDING_INVITE_KINDS,
  HR_PREBOARDING_INVITE_STATUSES,
} from './hr-stage17b.ts';
import {
  zHrHirePreviewOffer,
  zHrHirePreviewPreboarding,
} from './hr-stage22-handover.ts';
import { zId, zLocalDate, zLocalizationPack } from './schemas.ts';

const zInstant = z.iso.datetime({ offset: true });

// Shared single source of truth constants reused across S46-1..S46-5.
export const RECRUITING_PIPELINE_STAGES = HR_CANDIDATE_STAGES;
export type RecruitingPipelineStage = (typeof RECRUITING_PIPELINE_STAGES)[number];

export const RECRUITING_PIPELINE_FOCUS_MODES = [
  'all',
  'bottleneck',
  'offer_ready',
  'missing_onboarding',
] as const;
export type RecruitingPipelineFocusMode = (typeof RECRUITING_PIPELINE_FOCUS_MODES)[number];
export const zRecruitingPipelineFocusMode = z.enum(RECRUITING_PIPELINE_FOCUS_MODES);

export const RECRUITING_STAGE_SLA_DAYS = 7 as const;
export const RECRUITING_OFFER_EXPIRING_DAYS = 5 as const;
export const RECRUITING_SCORECARD_OVERDUE_HOURS = 24 as const;
export const RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES = 500 as const;

export const zHrRecruitingOrgContext = z.strictObject({
  localizationPack: zLocalizationPack,
  isGlobalPack: z.boolean(),
  orgTimezone: z.string().min(1),
  baseCurrency: z.string().min(3).max(8),
  localToday: zLocalDate,
});
export type HrRecruitingOrgContext = z.infer<typeof zHrRecruitingOrgContext>;

// ---------------------------------------------------------------------------------------------------------------------
// 1. Visual Recruiting Pipeline Board (`hr.recruiting.pipeline.board`)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrRecruitingPipelineBoardInput = z.strictObject({
  legalEntityId: zId.optional(),
  openingId: zId.optional(),
  search: z.string().trim().max(120).optional(),
  source: zHrCandidateSource.optional(),
  focus: zRecruitingPipelineFocusMode.default('all'),
  includeArchived: z.boolean().default(false),
});
export type HrRecruitingPipelineBoardInput = z.input<typeof zHrRecruitingPipelineBoardInput>;

export const zHrRecruitingPipelineOpeningOption = z.strictObject({
  id: zId,
  legalEntityId: zId,
  title: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  status: z.enum(HR_JOB_OPENING_STATUSES),
  workLocation: z.string().nullable(),
  budgetMinWage: zHrWage.nullable(),
  budgetMaxWage: zHrWage.nullable(),
  activeCandidateCount: z.number().int().nonnegative(),
  totalCandidateCount: z.number().int().nonnegative(),
});
export type HrRecruitingPipelineOpeningOption = z.infer<typeof zHrRecruitingPipelineOpeningOption>;

export const zHrRecruitingPipelineCardOffer = z.strictObject({
  offerId: zId,
  offerNumber: z.string(),
  status: z.enum(HR_JOB_OFFER_STATUSES),
  offeredBaseWage: zHrWage,
  allowancesWage: zHrWage,
  totalMonthlyCompensation: zHrWage,
  probationWage: zHrWage.nullable(),
  probationMonths: z.number().int().min(0).max(12).nullable(),
  startOn: zLocalDate,
  expiresOn: zLocalDate.nullable(),
  isExpiringSoon: z.boolean(),
});
export type HrRecruitingPipelineCardOffer = z.infer<typeof zHrRecruitingPipelineCardOffer>;

export const zHrRecruitingPipelineCard = z.strictObject({
  candidateId: zId,
  legalEntityId: zId,
  openingId: zId.nullable(),
  openingTitle: z.string().nullable(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  displayName: z.string(),
  stage: z.enum(RECRUITING_PIPELINE_STAGES),
  source: zHrCandidateSource,
  sourceChannel: zHrCandidateSourceChannel.nullable(),
  hasCv: z.boolean(),
  yearsExperience: z.number().int().nullable(),
  expectedWage: zHrWage.nullable(),
  agreedWage: zHrWage.nullable(),
  plannedStartOn: zLocalDate.nullable(),
  appliedAt: zInstant,
  stageEnteredAt: zInstant,
  dwellDays: z.number().int().nonnegative(),
  slaBreached: z.boolean(),
  scorecardCount: z.number().int().nonnegative(),
  avgScore: z.string().nullable(),
  latestRecommendation: z.enum(HR_SCORECARD_RECOMMENDATIONS).nullable(),
  scorecardOverdue: z.boolean(),
  upcomingInterviewAt: zInstant.nullable(),
  interviewerName: z.string().nullable(),
  latestOffer: zHrRecruitingPipelineCardOffer.nullable(),
  preboardingStatus: z.enum(HR_PREBOARDING_INVITE_STATUSES).nullable(),
  hasSubmittedPreboarding: z.boolean(),
  hasSelfOnboardingInvite: z.boolean(),
  hiredEmployeeId: zId.nullable(),
  hiredAt: zInstant.nullable(),
  missingOnboarding: z.boolean(),
  erasedAt: zInstant.nullable(),
  updatedAt: zInstant,
});
export type HrRecruitingPipelineCard = z.infer<typeof zHrRecruitingPipelineCard>;

export const zHrRecruitingPipelineColumn = z.strictObject({
  stage: z.enum(RECRUITING_PIPELINE_STAGES),
  count: z.number().int().nonnegative(),
  slaBreachedCount: z.number().int().nonnegative(),
  cards: z.array(zHrRecruitingPipelineCard),
});
export type HrRecruitingPipelineColumn = z.infer<typeof zHrRecruitingPipelineColumn>;

export const zHrRecruitingPipelineSummary = z.strictObject({
  totalCandidates: z.number().int().nonnegative(),
  activeCandidates: z.number().int().nonnegative(),
  hiredCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  bottleneckCount: z.number().int().nonnegative(),
  offerReadyCount: z.number().int().nonnegative(),
  missingOnboardingCount: z.number().int().nonnegative(),
  scorecardOverdueCount: z.number().int().nonnegative(),
  offerExpiringSoonCount: z.number().int().nonnegative(),
  openOpeningsCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type HrRecruitingPipelineSummary = z.infer<typeof zHrRecruitingPipelineSummary>;

export const zHrRecruitingPipelineBoardResult = z.strictObject({
  orgContext: zHrRecruitingOrgContext,
  focus: zRecruitingPipelineFocusMode,
  openings: z.array(zHrRecruitingPipelineOpeningOption),
  summary: zHrRecruitingPipelineSummary,
  columns: z.array(zHrRecruitingPipelineColumn),
});
export type HrRecruitingPipelineBoardResult = z.infer<typeof zHrRecruitingPipelineBoardResult>;

// ---------------------------------------------------------------------------------------------------------------------
// 2. Unified Candidate 360 Read (`hr.recruiting.candidate.detail360`)
// ---------------------------------------------------------------------------------------------------------------------

export const zHrRecruitingCandidateDetail360Input = z.strictObject({
  candidateId: zId,
  probationRoleTier: z.enum(HR_PROBATION_ROLE_TIERS).optional(),
});
export type HrRecruitingCandidateDetail360Input = z.input<typeof zHrRecruitingCandidateDetail360Input>;

export const zHrRecruitingStageHistoryItem = z.strictObject({
  id: zId,
  fromStage: z.enum(RECRUITING_PIPELINE_STAGES).nullable(),
  toStage: z.enum(RECRUITING_PIPELINE_STAGES),
  occurredAt: zInstant,
  exitedAt: zInstant.nullable(),
  dwellDays: z.number().int().nonnegative(),
  actorUserId: zId.nullable(),
  actorName: z.string().nullable(),
});
export type HrRecruitingStageHistoryItem = z.infer<typeof zHrRecruitingStageHistoryItem>;

export const zHrRecruitingCandidateDetail360Interviews = z.strictObject({
  activeEvent: z
    .strictObject({
      eventId: zId,
      startsAt: zInstant,
      endsAt: zInstant,
      timeZone: z.string(),
      interviewerUserId: zId.nullable(),
      interviewerName: z.string().nullable(),
    })
    .nullable(),
  bookingLinks: z.array(zHrInterviewBookingLinkItem),
});
export type HrRecruitingCandidateDetail360Interviews = z.infer<
  typeof zHrRecruitingCandidateDetail360Interviews
>;

export const zHrRecruitingCandidateDetail360ScorecardSummary = z.strictObject({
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
});
export type HrRecruitingCandidateDetail360ScorecardSummary = z.infer<
  typeof zHrRecruitingCandidateDetail360ScorecardSummary
>;

export const zHrRecruitingCandidateDetail360Preboarding = z.strictObject({
  inviteId: zId,
  inviteKind: z.enum(HR_PREBOARDING_INVITE_KINDS),
  status: z.enum(HR_PREBOARDING_INVITE_STATUSES),
  linkedEmployeeId: zId.nullable(),
  expectedStartDate: zLocalDate.nullable(),
  expiresAt: zInstant,
  submittedAt: zInstant.nullable(),
  reviewedAt: zInstant.nullable(),
  pdplConsented: z.boolean(),
  bankCode: z.string().nullable(),
  hasNationalId: z.boolean(),
  hasTaxCode: z.boolean(),
  hasBankAccount: z.boolean(),
  hasInsuranceNumber: z.boolean(),
  dependentsCount: z.number().int().nonnegative(),
});
export type HrRecruitingCandidateDetail360Preboarding = z.infer<
  typeof zHrRecruitingCandidateDetail360Preboarding
>;

export const zHrRecruitingCandidateDetail360HirePreview = z.strictObject({
  candidateId: zId,
  legalEntityId: zId,
  probationCapApplied: z.boolean(),
  acceptedOffer: zHrHirePreviewOffer.nullable(),
  preboarding: zHrHirePreviewPreboarding.nullable(),
});
export type HrRecruitingCandidateDetail360HirePreview = z.infer<
  typeof zHrRecruitingCandidateDetail360HirePreview
>;

export const zHrRecruitingCandidateDetail360Result = z.strictObject({
  orgContext: zHrRecruitingOrgContext,
  candidate: zHrCandidateView,
  opening: zHrOpeningView.nullable(),
  stageEnteredAt: zInstant,
  dwellDays: z.number().int().nonnegative(),
  slaBreached: z.boolean(),
  stageHistory: z.array(zHrRecruitingStageHistoryItem),
  interviews: zHrRecruitingCandidateDetail360Interviews,
  scorecards: z.array(zHrScorecardView),
  scorecardSummary: zHrRecruitingCandidateDetail360ScorecardSummary,
  offers: z.array(zHrJobOfferView),
  activeOffer: zHrJobOfferView.nullable(),
  emailDeliveries: z.array(zHrCandidateEmailDeliveryView),
  preboarding: zHrRecruitingCandidateDetail360Preboarding.nullable(),
  selfOnboardingInvite: zHrRecruitingCandidateDetail360Preboarding.nullable(),
  missingOnboarding: z.boolean(),
  hirePreview: zHrRecruitingCandidateDetail360HirePreview,
});
export type HrRecruitingCandidateDetail360Result = z.infer<
  typeof zHrRecruitingCandidateDetail360Result
>;

// ---------------------------------------------------------------------------------------------------------------------
// 3. Stage 46 S46-2 (#13064): AI Ly 4 Deterministic Recruiting Checks, Metered Brief & AI Status
// ---------------------------------------------------------------------------------------------------------------------

export const HR_RECRUITING_PIPELINE_CHECK_CODES = [
  'recruiting_stage_sla_bottleneck',
  'recruiting_scorecard_overdue',
  'recruiting_offer_expiring_or_ready_to_hire',
  'recruiting_hired_missing_onboarding',
] as const;
export type HrRecruitingPipelineCheckCode = (typeof HR_RECRUITING_PIPELINE_CHECK_CODES)[number];

export const HR_RECRUITING_PIPELINE_CHECK_SEVERITIES = ['info', 'warn', 'block'] as const;
export type HrRecruitingPipelineCheckSeverity =
  (typeof HR_RECRUITING_PIPELINE_CHECK_SEVERITIES)[number];

export const HR_RECRUITING_PIPELINE_AI_MODES = [
  'used',
  'off',
  'over_budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrRecruitingPipelineAiMode = (typeof HR_RECRUITING_PIPELINE_AI_MODES)[number];

export const HR_RECRUITING_PIPELINE_BRIEF_AI_REASONS = [
  'ok',
  'off',
  'budget',
  'rate_limited',
  'refused',
  'unavailable',
  'not_requested',
] as const;
export type HrRecruitingPipelineBriefAiReason =
  (typeof HR_RECRUITING_PIPELINE_BRIEF_AI_REASONS)[number];

export const zHrRecruitingPipelineCheck = z.strictObject({
  code: z.enum(HR_RECRUITING_PIPELINE_CHECK_CODES),
  severity: z.enum(HR_RECRUITING_PIPELINE_CHECK_SEVERITIES),
  count: z.number().int().nonnegative(),
  llmCost: z.literal(0),
  aliases: z.array(z.string()),
  summaryVi: z.string(),
  summaryEn: z.string(),
});
export type HrRecruitingPipelineCheck = z.infer<typeof zHrRecruitingPipelineCheck>;

export const zHrRecruitingPipelineAiStatusInput = z.strictObject({
  legalEntityId: zId.optional(),
  openingId: zId.optional(),
});
export type HrRecruitingPipelineAiStatusInput = z.input<
  typeof zHrRecruitingPipelineAiStatusInput
>;

export const zHrRecruitingPipelineAiStatusCheckInput = z.strictObject({
  legalEntityId: zId.optional(),
  openingId: zId.optional(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
});
export type HrRecruitingPipelineAiStatusCheckInput = z.input<
  typeof zHrRecruitingPipelineAiStatusCheckInput
>;

export const zHrRecruitingPipelineAiStatusResult = z.strictObject({
  orgContext: zHrRecruitingOrgContext,
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  checks: z.array(zHrRecruitingPipelineCheck),
  llmCost: z.literal(0),
});
export type HrRecruitingPipelineAiStatusResult = z.infer<
  typeof zHrRecruitingPipelineAiStatusResult
>;

export const zHrRecruitingPipelineBriefInput = z.strictObject({
  legalEntityId: zId.optional(),
  openingId: zId.optional(),
  lang: z.enum(['vi', 'en']).default('vi'),
  checksOnly: z.boolean().optional(),
  withAi: z.boolean().optional(),
});
export type HrRecruitingPipelineBriefInput = z.input<typeof zHrRecruitingPipelineBriefInput>;

export const zHrRecruitingPipelineBriefResult = z.strictObject({
  orgContext: zHrRecruitingOrgContext,
  openingId: zId.nullable(),
  checks: z.array(zHrRecruitingPipelineCheck),
  narrative: z.string(),
  priorities: z.array(z.string()),
  highlights: z.array(z.string()),
  nextActions: z.array(z.string()),
  deterministicNarrative: z.string(),
  aiUsed: z.boolean(),
  llmCost: z.number().int().nonnegative(),
  aiMode: z.enum(HR_RECRUITING_PIPELINE_AI_MODES),
  fallbackReason: z.enum(HR_RECRUITING_PIPELINE_BRIEF_AI_REASONS).nullable(),
  ai: z.strictObject({
    ok: z.boolean(),
    reason: z.enum(HR_RECRUITING_PIPELINE_BRIEF_AI_REASONS),
  }),
  generatedAt: z.string(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type HrRecruitingPipelineBriefResult = z.infer<typeof zHrRecruitingPipelineBriefResult>;

export const zHrRecruitingPipelineBriefAuditInput = z.strictObject({
  legalEntityId: zId.optional(),
  openingId: zId.optional(),
  lang: z.enum(['vi', 'en']),
  aiOk: z.boolean(),
  aiMode: z.enum(HR_RECRUITING_PIPELINE_AI_MODES),
  checkCount: z.number().int().nonnegative(),
  flaggedCheckCount: z.number().int().nonnegative(),
  blockingCheckCount: z.number().int().nonnegative(),
  requiredLegalEntityIds: z.array(zId).max(200).optional(),
});
export type HrRecruitingPipelineBriefAuditInput = z.infer<
  typeof zHrRecruitingPipelineBriefAuditInput
>;
