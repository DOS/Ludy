// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13A (S13-1, #6740): Lightweight 3-step SME performance appraisal cycle
// (Self -> Manager/HR -> Owner/Admin Final) and qualitative Ly draft (`hr.review_draft`).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (value: string): boolean => !value.includes('\u0000');

export const HR_REVIEW_CYCLE_STATUSES = ['draft', 'open', 'closed'] as const;
export type HrReviewCycleStatus = (typeof HR_REVIEW_CYCLE_STATUSES)[number];

export const HR_REVIEW_STEP_STATUSES = [
  'pending_self',
  'pending_manager',
  'pending_final',
  'finalized',
] as const;
export type HrReviewStepStatus = (typeof HR_REVIEW_STEP_STATUSES)[number];

export const HR_REVIEW_RATING_BANDS = [
  'exceeds',
  'meets',
  'developing',
  'needs_attention',
] as const;
export type HrReviewRatingBand = (typeof HR_REVIEW_RATING_BANDS)[number];

export const HR_REVIEW_FINAL_OUTCOMES = [
  'keep',
  'commend',
  'coaching',
  'followup_later',
] as const;
export type HrReviewFinalOutcome = (typeof HR_REVIEW_FINAL_OUTCOMES)[number];

export const HR_REVIEW_DRAFT_AI_STATES = [
  'used',
  'off',
  'busy',
  'budget',
  'failed',
  'no_data',
] as const;
export type HrReviewDraftAiState = (typeof HR_REVIEW_DRAFT_AI_STATES)[number];

const zReviewText = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(noNul, 'no NUL character');

const zOkrQuarter = z
  .string()
  .trim()
  .regex(/^[0-9]{4}-Q[1-4]$/, 'YYYY-QN format required');

export const zHrAppraisalCyclesListAsk = z.strictObject({
  legalEntityId: zId.optional(),
  status: z.enum(['draft', 'open', 'closed', 'all']).default('all'),
  limit: z.number().int().min(1).max(100).default(50),
});
export type HrAppraisalCyclesListAsk = z.input<typeof zHrAppraisalCyclesListAsk>;

export const zHrAppraisalCycleCreate = z
  .strictObject({
    legalEntityId: zId.optional(),
    title: z.string().trim().min(1).max(200).refine(noNul, 'no NUL character'),
    periodLabel: z.string().trim().min(1).max(80).refine(noNul, 'no NUL character'),
    okrQuarter: zOkrQuarter.optional(),
    startsOn: zLocalDate,
    endsOn: zLocalDate,
    selfDueOn: zLocalDate.optional(),
    managerDueOn: zLocalDate.optional(),
    employeeIds: z.array(zId).max(200).optional(),
    openImmediately: z.boolean().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.endsOn < v.startsOn) {
      ctx.addIssue({
        code: 'custom',
        message: 'endsOn must be on or after startsOn',
        path: ['endsOn'],
      });
    }
    if (v.selfDueOn && v.selfDueOn < v.startsOn) {
      ctx.addIssue({
        code: 'custom',
        message: 'selfDueOn must be on or after startsOn',
        path: ['selfDueOn'],
      });
    }
    if (v.managerDueOn && v.managerDueOn < v.startsOn) {
      ctx.addIssue({
        code: 'custom',
        message: 'managerDueOn must be on or after startsOn',
        path: ['managerDueOn'],
      });
    }
    if (v.selfDueOn && v.managerDueOn && v.managerDueOn < v.selfDueOn) {
      ctx.addIssue({
        code: 'custom',
        message: 'managerDueOn must be on or after selfDueOn',
        path: ['managerDueOn'],
      });
    }
  });
export type HrAppraisalCycleCreate = z.input<typeof zHrAppraisalCycleCreate>;

export const zHrAppraisalCycleSetStatus = z.strictObject({
  cycleId: zId,
  status: z.enum(['open', 'closed']),
  employeeIds: z.array(zId).max(200).optional(),
});
export type HrAppraisalCycleSetStatus = z.input<typeof zHrAppraisalCycleSetStatus>;

export const zHrAppraisalCycleCounts = z.object({
  total: z.number().int().nonnegative(),
  pendingSelf: z.number().int().nonnegative(),
  pendingManager: z.number().int().nonnegative(),
  pendingFinal: z.number().int().nonnegative(),
  finalized: z.number().int().nonnegative(),
});
export type HrAppraisalCycleCounts = z.infer<typeof zHrAppraisalCycleCounts>;

export const zHrAppraisalCycleView = z.object({
  id: zId,
  legalEntityId: zId,
  title: z.string(),
  periodLabel: z.string(),
  okrQuarter: z.string().nullable(),
  startsOn: zLocalDate,
  endsOn: zLocalDate,
  selfDueOn: zLocalDate.nullable(),
  managerDueOn: zLocalDate.nullable(),
  status: z.enum(HR_REVIEW_CYCLE_STATUSES),
  createdBy: zId.nullable(),
  closedBy: zId.nullable(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  counts: zHrAppraisalCycleCounts,
});
export type HrAppraisalCycleView = z.infer<typeof zHrAppraisalCycleView>;

export const zHrAppraisalCyclesListResult = z.object({
  cycles: z.array(zHrAppraisalCycleView),
});
export type HrAppraisalCyclesListResult = z.infer<typeof zHrAppraisalCyclesListResult>;

export const zHrAppraisalListAsk = z.strictObject({
  cycleId: zId.optional(),
  employeeId: zId.optional(),
  stepStatus: z
    .enum(['pending_self', 'pending_manager', 'pending_final', 'finalized', 'all'])
    .default('all'),
  scope: z.enum(['all', 'self', 'team']).default('all'),
  limit: z.number().int().min(1).max(200).default(100),
});
export type HrAppraisalListAsk = z.input<typeof zHrAppraisalListAsk>;

export const zHrAppraisalOkrFact = z.object({
  objectiveId: zId,
  title: z.string(),
  quarter: z.string(),
  scope: z.string(),
  status: z.string(),
  progressPct: z.string(),
});
export type HrAppraisalOkrFact = z.infer<typeof zHrAppraisalOkrFact>;

export const zHrAppraisalRecognitionFact = z.object({
  id: zId,
  entryKind: z.string(),
  title: z.string(),
  issuedOn: zLocalDate,
});
export type HrAppraisalRecognitionFact = z.infer<typeof zHrAppraisalRecognitionFact>;

export const zHrAppraisalProjectTaskFact = z.object({
  taskId: zId,
  title: z.string(),
  projectId: zId.nullable(),
  projectName: z.string().nullable(),
  completedAt: z.string(),
});
export type HrAppraisalProjectTaskFact = z.infer<typeof zHrAppraisalProjectTaskFact>;

export const zHrAppraisalEvidenceSummary = z.object({
  okrQuarter: z.string().nullable(),
  okrs: z.array(zHrAppraisalOkrFact),
  recognitions: z.array(zHrAppraisalRecognitionFact),
  recognitionCount: z.number().int().nonnegative(),
  kudosCount: z.number().int().nonnegative(),
  activeDisciplineCount: z.number().int().nonnegative(),
  projectsAvailable: z.boolean(),
  completedTasksCount: z.number().int().nonnegative(),
  completedTasks: z.array(zHrAppraisalProjectTaskFact),
});
export type HrAppraisalEvidenceSummary = z.infer<typeof zHrAppraisalEvidenceSummary>;

export const zHrAppraisalParticipantView = z.object({
  id: zId,
  legalEntityId: zId,
  cycleId: zId,
  cycleTitle: z.string(),
  periodLabel: z.string(),
  okrQuarter: z.string().nullable(),
  cycleStatus: z.enum(HR_REVIEW_CYCLE_STATUSES),
  startsOn: zLocalDate,
  endsOn: zLocalDate,
  selfDueOn: zLocalDate.nullable(),
  managerDueOn: zLocalDate.nullable(),
  employeeId: zId,
  employeeName: z.string(),
  departmentId: zId.nullable(),
  departmentName: z.string().nullable(),
  jobTitle: z.string().nullable(),
  stepStatus: z.enum(HR_REVIEW_STEP_STATUSES),
  selfSummary: z.string().nullable(),
  selfHighlights: z.string().nullable(),
  selfChallenges: z.string().nullable(),
  selfRatingBand: z.enum(HR_REVIEW_RATING_BANDS).nullable(),
  selfSubmittedAt: z.string().nullable(),
  managerSummary: z.string().nullable(),
  managerStrengths: z.string().nullable(),
  managerGrowth: z.string().nullable(),
  managerRatingBand: z.enum(HR_REVIEW_RATING_BANDS).nullable(),
  managerSubmittedAt: z.string().nullable(),
  finalRatingBand: z.enum(HR_REVIEW_RATING_BANDS).nullable(),
  finalOutcome: z.enum(HR_REVIEW_FINAL_OUTCOMES).nullable(),
  finalNote: z.string().nullable(),
  linkedOkrObjectiveIds: z.array(zId),
  linkedRecognitionIds: z.array(zId),
  finalizedBy: zId.nullable(),
  finalizedByName: z.string().nullable(),
  finalizedAt: z.string().nullable(),
  erasedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canSelfSubmit: z.boolean(),
  canManagerSubmit: z.boolean(),
  canFinalize: z.boolean(),
  evidence: zHrAppraisalEvidenceSummary,
});
export type HrAppraisalParticipantView = z.infer<typeof zHrAppraisalParticipantView>;

export const zHrAppraisalListResult = z.object({
  callerRole: z.enum(['owner', 'admin', 'member']),
  selfEmployeeId: zId.nullable(),
  participants: z.array(zHrAppraisalParticipantView),
});
export type HrAppraisalListResult = z.infer<typeof zHrAppraisalListResult>;

export const zHrAppraisalSelfSubmit = z.strictObject({
  participantId: zId,
  selfSummary: zReviewText,
  selfHighlights: zReviewText.optional(),
  selfChallenges: zReviewText.optional(),
  selfRatingBand: z.enum(HR_REVIEW_RATING_BANDS),
});
export type HrAppraisalSelfSubmit = z.input<typeof zHrAppraisalSelfSubmit>;

export const zHrAppraisalManagerSubmit = z.strictObject({
  participantId: zId,
  managerSummary: zReviewText,
  managerStrengths: zReviewText.optional(),
  managerGrowth: zReviewText.optional(),
  managerRatingBand: z.enum(HR_REVIEW_RATING_BANDS),
  linkedOkrObjectiveIds: z.array(zId).max(50).optional(),
  linkedRecognitionIds: z.array(zId).max(50).optional(),
});
export type HrAppraisalManagerSubmit = z.input<typeof zHrAppraisalManagerSubmit>;

export const zHrAppraisalFinalize = z.strictObject({
  participantId: zId,
  finalRatingBand: z.enum(HR_REVIEW_RATING_BANDS),
  finalOutcome: z.enum(HR_REVIEW_FINAL_OUTCOMES),
  finalNote: zReviewText.optional(),
});
export type HrAppraisalFinalize = z.input<typeof zHrAppraisalFinalize>;

export const zHrReviewDraftAsk = z.strictObject({
  participantId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type HrReviewDraftAsk = z.input<typeof zHrReviewDraftAsk>;

export const zHrReviewDraftAudit = z.strictObject({
  participantId: zId,
  aiStatus: z.enum(HR_REVIEW_DRAFT_AI_STATES),
  okrCount: z.number().int().nonnegative(),
  taskCount: z.number().int().nonnegative(),
});
export type HrReviewDraftAudit = z.input<typeof zHrReviewDraftAudit>;

export const zHrReviewDraftResult = z.object({
  status: z.enum(HR_REVIEW_DRAFT_AI_STATES),
  tainted: z.literal(true),
  managerSummary: z.string(),
  managerStrengths: z.string(),
  managerGrowth: z.string(),
  deterministicSummary: z.string(),
});
export type HrReviewDraftResult = z.infer<typeof zHrReviewDraftResult>;
