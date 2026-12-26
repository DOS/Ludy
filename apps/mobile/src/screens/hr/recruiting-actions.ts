// SPDX-License-Identifier: AGPL-3.0-only
// Typed @ludy/client oRPC actions for Stage 36 S36-3 Mobile Recruiting Pipeline, Post-Interview
// Scorecards, and Ly Candidate Brief / Scorecard Summary (issue #9665), plus the Stage 46 S46-4
// pipeline board, unified candidate detail, and Ly pipeline checks / brief (issue #13066).
// Explicitly omits hire, erase, and cvDownload (those remain web-only).

import type { Locale } from '../approvals/format.ts';
import type { HrActionDeps } from './attendance-actions.ts';
import {
  buildCandidateRefInput,
  buildCandidatesListInput,
  buildFollowUpQueueInput,
  buildMoveStageInput,
  buildOpeningsListInput,
  buildPipelineAiStatusInput,
  buildPipelineBoardInput,
  buildPipelineBriefInput,
  buildRecruitingBriefInput,
  buildScorecardCreateInput,
  buildScorecardSummaryInput,
  buildScorecardUpdateInput,
  classifyRecruitingActionError,
  type HrCandidateStage,
  type HrCandidateTransitionStage,
  type HrCandidateView,
  type HrCandidateWritten,
  type HrOpeningStatusFilter,
  type HrOpeningView,
  type HrRecruitingBriefResult,
  type HrRecruitingCandidate360,
  type HrRecruitingFollowUpMilestone,
  type HrRecruitingFollowUpQueueView,
  type HrRecruitingPipelineAiStatus,
  type HrRecruitingPipelineBoard,
  type HrRecruitingPipelineBriefResult,
  type HrRecruitingPipelineFocus,
  type HrScorecardSummaryResult,
  type HrScorecardView,
  type HrScorecardWritten,
  type RecruitingActionFailureReason,
  type ScorecardCriterionDraft,
  type ScorecardValidationError,
} from './recruiting-model.ts';

export type RecruitingActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: RecruitingActionFailureReason;
      code?: string | null;
      status?: number | null;
      message?: string;
      fieldError?:
        | 'agreedWage'
        | 'plannedStartOn'
        | 'rejectionConfirmation'
        | ScorecardValidationError;
    };

function mapRecruitingError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): RecruitingActionOutcome<T> {
  const classified = classifyRecruitingActionError(error);
  if (classified.reason === 'kernel-step-up' || classified.reason === 'auth') {
    onKernelError?.(error);
  }
  return {
    ok: false,
    reason: classified.reason,
    code: classified.code,
    status: classified.status,
    message: classified.message,
  };
}

export async function loadRecruitingFollowUpQueue(
  deps: HrActionDeps,
  input?: {
    legalEntityId?: string | null;
    milestone?: HrRecruitingFollowUpMilestone | 'all' | null;
    horizonDays?: number | null;
  },
): Promise<RecruitingActionOutcome<HrRecruitingFollowUpQueueView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.followUpQueue(buildFollowUpQueueInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingOpenings(
  deps: HrActionDeps,
  input?: {
    status?: HrOpeningStatusFilter | null;
    legalEntityId?: string | null;
    limit?: number | null;
  },
): Promise<RecruitingActionOutcome<HrOpeningView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.openings.list(buildOpeningsListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingCandidates(
  deps: HrActionDeps,
  input?: {
    openingId?: string | null;
    stage?: HrCandidateStage | 'all' | null;
    limit?: number | null;
  },
): Promise<RecruitingActionOutcome<HrCandidateView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.candidates.list(buildCandidatesListInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingCandidateDetail(
  deps: HrActionDeps,
  candidateId: string,
): Promise<RecruitingActionOutcome<HrCandidateView>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCandidateRefInput(candidateId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.recruiting.candidates.get(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function submitCandidateMoveStage(
  deps: HrActionDeps,
  input: {
    candidate: Pick<
      HrCandidateView,
      'id' | 'stage' | 'erasedAt' | 'interviewEventId' | 'interviewStartsAt'
    >;
    toStage: HrCandidateTransitionStage;
    agreedWage?: string | null;
    plannedStartOn?: string | null;
    allowReopen?: boolean;
    confirmedRejection?: boolean;
  },
): Promise<RecruitingActionOutcome<HrCandidateWritten>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildMoveStageInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason, fieldError: built.fieldError };
  }
  try {
    const value = await deps.client.hr.recruiting.candidates.moveStage(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadCandidateScorecards(
  deps: HrActionDeps,
  candidateId: string,
): Promise<RecruitingActionOutcome<HrScorecardView[]>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCandidateRefInput(candidateId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.recruiting.scorecards.list(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function submitScorecardCreate(
  deps: HrActionDeps,
  input: {
    candidateId: string;
    criteria: readonly ScorecardCriterionDraft[];
    recommendation: string | null | undefined;
    notes?: string | null;
  },
): Promise<RecruitingActionOutcome<HrScorecardWritten>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildScorecardCreateInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason, fieldError: built.fieldError };
  }
  try {
    const value = await deps.client.hr.recruiting.scorecards.create(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function submitScorecardUpdate(
  deps: HrActionDeps,
  input: {
    scorecardId: string;
    criteria: readonly ScorecardCriterionDraft[];
    recommendation: string | null | undefined;
    notes?: string | null;
  },
): Promise<RecruitingActionOutcome<HrScorecardWritten>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildScorecardUpdateInput(input);
  if (!built.ok) {
    return { ok: false, reason: built.reason, fieldError: built.fieldError };
  }
  try {
    const value = await deps.client.hr.recruiting.scorecards.update(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function requestRecruitingBrief(
  deps: HrActionDeps,
  input: {
    candidateId: string;
    lang: Locale;
    includeNotes?: boolean;
  },
): Promise<RecruitingActionOutcome<HrRecruitingBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildRecruitingBriefInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.recruiting.brief(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function requestScorecardSummary(
  deps: HrActionDeps,
  input: {
    candidateId: string;
    lang: Locale;
    includeNotes?: boolean;
  },
): Promise<RecruitingActionOutcome<HrScorecardSummaryResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildScorecardSummaryInput(input);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.recruiting.scorecards.summary(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingPipelineBoard(
  deps: HrActionDeps,
  input?: { focus?: HrRecruitingPipelineFocus | null; openingId?: string | null },
): Promise<RecruitingActionOutcome<HrRecruitingPipelineBoard>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.pipeline.board(buildPipelineBoardInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingCandidate360(
  deps: HrActionDeps,
  candidateId: string,
): Promise<RecruitingActionOutcome<HrRecruitingCandidate360>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  const built = buildCandidateRefInput(candidateId);
  if (!built.ok) return { ok: false, reason: built.reason };
  try {
    const value = await deps.client.hr.recruiting.candidates.detail360(built.payload);
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function loadRecruitingPipelineAiStatus(
  deps: HrActionDeps,
  input?: { openingId?: string | null },
): Promise<RecruitingActionOutcome<HrRecruitingPipelineAiStatus>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.pipeline.aiStatus(
      buildPipelineAiStatusInput(input),
    );
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}

export async function requestRecruitingPipelineBrief(
  deps: HrActionDeps,
  input: { openingId?: string | null; lang: Locale },
): Promise<RecruitingActionOutcome<HrRecruitingPipelineBriefResult>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const value = await deps.client.hr.recruiting.pipeline.brief(buildPipelineBriefInput(input));
    return { ok: true, value };
  } catch (error) {
    return mapRecruitingError(error, deps.onKernelError);
  }
}
