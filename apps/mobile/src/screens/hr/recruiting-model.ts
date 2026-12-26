// SPDX-License-Identifier: AGPL-3.0-only
// Pure data models, RBAC gates, tenant-scoped query keys, error classification, stage-transition rules,
// scorecard 3..5 criteria validators, decimal-safe formatting, and AI-off fallback helpers for Stage 36
// S36-3 Mobile Recruiting Pipeline & Post-Interview Scorecards (issue #9665), plus the Stage 46 S46-4
// pipeline board, unified candidate detail, and Ly pipeline check helpers (issue #13066).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import type { Locale } from '../approvals/format.ts';
import {
  isAuthBlockingError,
  isLikelyNetworkError,
  readErrorCodeAndStatus,
} from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import { formatHrMoney } from './currency.ts';

export type HrRecruitingFollowUpQueueView = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['followUpQueue']>
>;
export type HrRecruitingFollowUpQueueItem = HrRecruitingFollowUpQueueView['items'][number];
export type HrRecruitingFollowUpMilestone = HrRecruitingFollowUpQueueItem['milestone'];

export type HrOpeningView = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['openings']['list']>
>[number];
export type HrOpeningStatusFilter = 'open' | 'closed' | 'all';

export type HrCandidateView = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['candidates']['get']>
>;
export type HrCandidateStage = HrCandidateView['stage'];
export type HrCandidateSource = HrCandidateView['source'];
export type HrCandidateTransitionStage = Parameters<
  LudyClient['hr']['recruiting']['candidates']['moveStage']
>[0]['toStage'];
export type HrCandidateWritten = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['candidates']['moveStage']>
>;

export type HrScorecardView = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['scorecards']['list']>
>[number];
export type HrScorecardCriterion = HrScorecardView['criteria'][number];
export type HrScorecardRecommendation = HrScorecardView['recommendation'];
export type HrScorecardWritten = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['scorecards']['create']>
>;

export type HrRecruitingBriefResult = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['brief']>
>;
export type HrRecruitingReadinessFlag = HrRecruitingBriefResult['readiness']['flags'][number];
export type HrWageComparison = HrRecruitingBriefResult['readiness']['wageComparison'];
export type HrRecruitingAiReason = HrRecruitingBriefResult['ai']['reason'];

export type HrScorecardSummaryResult = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['scorecards']['summary']>
>;
export type HrScorecardConsensusSignal = HrScorecardSummaryResult['consensusSignal'];

type RecruitingPipelineClient = LudyClient['hr']['recruiting']['pipeline'];

export type HrRecruitingPipelineBoard = Awaited<ReturnType<RecruitingPipelineClient['board']>>;
export type HrRecruitingPipelineColumn = HrRecruitingPipelineBoard['columns'][number];
export type HrRecruitingPipelineCard = HrRecruitingPipelineColumn['cards'][number];
export type HrRecruitingPipelineFocus = HrRecruitingPipelineBoard['focus'];

export type HrRecruitingCandidate360 = Awaited<
  ReturnType<LudyClient['hr']['recruiting']['candidates']['detail360']>
>;
export type HrRecruitingOffer = NonNullable<HrRecruitingCandidate360['activeOffer']>;
export type HrRecruitingOfferStatus = HrRecruitingOffer['status'];
export type HrRecruitingPreboarding = NonNullable<HrRecruitingCandidate360['preboarding']>;

export type HrRecruitingPipelineAiStatus = Awaited<
  ReturnType<RecruitingPipelineClient['aiStatus']>
>;
export type HrRecruitingPipelineCheck = HrRecruitingPipelineAiStatus['checks'][number];
export type HrRecruitingPipelineBriefResult = Awaited<
  ReturnType<RecruitingPipelineClient['brief']>
>;
export type HrRecruitingPipelineAiMode = HrRecruitingPipelineBriefResult['aiMode'];

export const HR_RECRUITING_PIPELINE_FOCUS_FILTERS = [
  'all',
  'bottleneck',
  'offer_ready',
  'missing_onboarding',
] as const satisfies readonly HrRecruitingPipelineFocus[];

export const HR_RECRUITING_PIPELINE_CHECK_CODES = [
  'recruiting_stage_sla_bottleneck',
  'recruiting_scorecard_overdue',
  'recruiting_offer_expiring_or_ready_to_hire',
  'recruiting_hired_missing_onboarding',
] as const satisfies readonly HrRecruitingPipelineCheck['code'][];

export const HR_RECRUITING_HORIZON_MIN = 1;
export const HR_RECRUITING_HORIZON_MAX = 30;
export const HR_RECRUITING_HORIZON_DEFAULT = 3;
export const HR_RECRUITING_HORIZON_OPTIONS = [3, 7, 14, 30] as const;

export const HR_RECRUITING_LIST_LIMIT_MIN = 1;
export const HR_RECRUITING_LIST_LIMIT_MAX = 200;
export const HR_RECRUITING_OPENINGS_DEFAULT_LIMIT = 100;
export const HR_RECRUITING_CANDIDATES_DEFAULT_LIMIT = 100;

export const HR_OPENING_STATUS_FILTERS = ['open', 'closed', 'all'] as const;

export const HR_CANDIDATE_STAGES = [
  'applied',
  'screening',
  'interview',
  'offer',
  'hired',
  'rejected',
] as const;

export const HR_CANDIDATE_TRANSITION_STAGES = [
  'applied',
  'screening',
  'interview',
  'offer',
  'rejected',
] as const;

export const HR_SCORECARD_RECOMMENDATIONS = ['strong_yes', 'yes', 'neutral', 'no'] as const;

export const HR_SCORECARD_MIN_CRITERIA = 3;
export const HR_SCORECARD_MAX_CRITERIA = 5;
export const HR_SCORECARD_MIN_SCORE = 1;
export const HR_SCORECARD_MAX_SCORE = 5;
export const HR_SCORECARD_SCORE_OPTIONS = [1, 2, 3, 4, 5] as const;
export const HR_SCORECARD_KEY_MAX = 64;
export const HR_SCORECARD_LABEL_MAX = 120;
export const HR_SCORECARD_NOTES_MAX = 2000;

export const HR_DEFAULT_SCORECARD_CRITERIA = [
  { key: 'role_fit', labelKey: 'hr.recruiting.scorecard.criteria.role_fit' as MessageKey },
  {
    key: 'technical_skill',
    labelKey: 'hr.recruiting.scorecard.criteria.technical_skill' as MessageKey,
  },
  {
    key: 'communication',
    labelKey: 'hr.recruiting.scorecard.criteria.communication' as MessageKey,
  },
  {
    key: 'execution_ownership',
    labelKey: 'hr.recruiting.scorecard.criteria.execution_ownership' as MessageKey,
  },
] as const;

export const HR_EXTRA_SCORECARD_CRITERION = {
  key: 'culture_fit',
  labelKey: 'hr.recruiting.scorecard.criteria.culture_fit' as MessageKey,
} as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCORECARD_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const WAGE_RE = /^\d{1,16}(\.\d{1,2})?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// Disallow C0/C1 control characters except tab (9), LF (10), CR (13).
function hasUnsafeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

export function canAccessHrRecruiting(role: OrgRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function isValidUuid(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  return UUID_RE.test(value.trim());
}

export function isValidCalendarDate(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export function isValidWageString(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return WAGE_RE.test(value.trim());
}

export function hrRecruitingScopeKey(serverUrl: string, orgSlug: string) {
  return ['hr', 'recruiting', serverUrl, orgSlug] as const;
}

export function hrRecruitingFollowUpKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  milestone: HrRecruitingFollowUpMilestone | 'all',
  horizonDays: number,
) {
  return [
    'hr',
    'recruiting',
    serverUrl,
    orgSlug,
    userId ?? '',
    'follow-up',
    milestone,
    horizonDays,
  ] as const;
}

export function hrRecruitingOpeningsKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  status: HrOpeningStatusFilter,
) {
  return ['hr', 'recruiting', serverUrl, orgSlug, userId ?? '', 'openings', status] as const;
}

export function hrRecruitingCandidatesKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  openingId: string | null,
  stage: HrCandidateStage | 'all',
) {
  return [
    'hr',
    'recruiting',
    serverUrl,
    orgSlug,
    userId ?? '',
    'candidates',
    openingId ?? 'all',
    stage,
  ] as const;
}

export function hrRecruitingCandidateDetailKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  candidateId: string,
) {
  return ['hr', 'recruiting', serverUrl, orgSlug, userId ?? '', 'candidate', candidateId] as const;
}

export function hrRecruitingScorecardsKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  candidateId: string,
) {
  return ['hr', 'recruiting', serverUrl, orgSlug, userId ?? '', 'scorecards', candidateId] as const;
}

export type RecruitingActionFailureReason =
  | 'offline'
  | 'kernel-step-up'
  | 'auth'
  | 'module-disabled'
  | 'forbidden'
  | 'candidate-not-found'
  | 'candidate-erased'
  | 'candidate-hired'
  | 'transition-refused'
  | 'scorecard-not-found'
  | 'rate-limited'
  | 'validation'
  | 'refused';

function isModuleDisabledError(error: unknown): boolean {
  if (isAuthBlockingError(error) || isStepUpRequired(error) || isMfaRequired(error)) return false;
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'MODULE_DISABLED' || code === 'MODULE_OFF' || code === 'APP_DISABLED') return true;
  if (
    status === 404 &&
    !code?.startsWith('HR_') &&
    /mô-đun|module|chưa bật|chưa được bật|disabled/i.test(message)
  ) {
    return true;
  }
  return false;
}

export function classifyRecruitingActionError(error: unknown): {
  reason: RecruitingActionFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    return { reason: 'kernel-step-up', code, status, message };
  }
  if (isAuthBlockingError(error)) {
    return { reason: 'auth', code, status, message };
  }
  if (isModuleDisabledError(error)) {
    return { reason: 'module-disabled', code, status, message };
  }
  if (code === 'HR_CANDIDATE_NOT_FOUND') {
    return { reason: 'candidate-not-found', code, status, message };
  }
  if (code === 'HR_CANDIDATE_ERASED') {
    return { reason: 'candidate-erased', code, status, message };
  }
  if (code === 'HR_CANDIDATE_HIRED' || code === 'HR_CANDIDATE_ALREADY_HIRED') {
    return { reason: 'candidate-hired', code, status, message };
  }
  if (code === 'HR_RECRUITING_TRANSITION_REFUSED' || code === 'HR_CANDIDATE_STAGE_FINAL') {
    return { reason: 'transition-refused', code, status, message };
  }
  if (code === 'HR_SCORECARD_NOT_FOUND') {
    return { reason: 'scorecard-not-found', code, status, message };
  }
  if (code === 'FORBIDDEN' || status === 403) {
    return { reason: 'forbidden', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'BAD_REQUEST' || code === 'VALIDATION_ERROR' || status === 400 || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  if (isLikelyNetworkError(error)) {
    return { reason: 'offline', code, status, message };
  }
  return { reason: 'refused', code, status, message };
}

export function recruitingFailureMessageKey(reason: RecruitingActionFailureReason): MessageKey {
  switch (reason) {
    case 'offline':
      return 'hr.error.offline';
    case 'kernel-step-up':
      return 'stepUp.kernelMfaPrompt';
    case 'auth':
      return 'hr.error.auth';
    case 'module-disabled':
      return 'hr.error.moduleOff';
    case 'forbidden':
      return 'hr.ops.error.forbidden';
    case 'candidate-not-found':
      return 'hr.recruiting.error.candidateNotFound';
    case 'candidate-erased':
      return 'hr.recruiting.error.candidateErased';
    case 'candidate-hired':
      return 'hr.recruiting.error.candidateHired';
    case 'transition-refused':
      return 'hr.recruiting.error.transitionRefused';
    case 'scorecard-not-found':
      return 'hr.recruiting.error.scorecardNotFound';
    case 'rate-limited':
      return 'hr.recruiting.error.rateLimited';
    case 'validation':
      return 'hr.recruiting.error.validation';
    case 'refused':
    default:
      return 'hr.recruiting.error.generic';
  }
}

export function isCandidateErased(candidate: Pick<HrCandidateView, 'erasedAt'>): boolean {
  return candidate.erasedAt !== null;
}

export function isCandidateHired(candidate: Pick<HrCandidateView, 'stage'>): boolean {
  return candidate.stage === 'hired';
}

export function canMoveCandidateStage(
  candidate: Pick<HrCandidateView, 'stage' | 'erasedAt'>,
): boolean {
  return !isCandidateErased(candidate) && !isCandidateHired(candidate);
}

export function canWriteCandidateScorecard(candidate: Pick<HrCandidateView, 'erasedAt'>): boolean {
  return !isCandidateErased(candidate);
}

export function isCandidateTransitionStage(value: string): value is HrCandidateTransitionStage {
  return (HR_CANDIDATE_TRANSITION_STAGES as readonly string[]).includes(value);
}

export function getAllowedMobileStageTargets(
  candidate: Pick<HrCandidateView, 'stage' | 'erasedAt'>,
): readonly HrCandidateTransitionStage[] {
  if (!canMoveCandidateStage(candidate)) return [];
  if (candidate.stage === 'rejected') {
    return ['applied', 'screening'];
  }
  return HR_CANDIDATE_TRANSITION_STAGES.filter((stage) => stage !== candidate.stage);
}

export interface MobileStageTransitionCheck {
  allowed: boolean;
  blockReason: 'candidate-erased' | 'candidate-hired' | 'transition-refused' | null;
  requiresConfirmation: boolean;
  requiresAllowReopen: boolean;
  missingInterviewWarning: boolean;
  cancelsScheduledInterview: boolean;
}

export function evaluateMobileStageTransition(input: {
  candidate: Pick<HrCandidateView, 'stage' | 'erasedAt' | 'interviewEventId' | 'interviewStartsAt'>;
  toStage: HrCandidateTransitionStage;
  allowReopen?: boolean;
}): MobileStageTransitionCheck {
  const { candidate, toStage } = input;
  const hasScheduledInterview = Boolean(candidate.interviewEventId || candidate.interviewStartsAt);

  if (isCandidateErased(candidate)) {
    return {
      allowed: false,
      blockReason: 'candidate-erased',
      requiresConfirmation: false,
      requiresAllowReopen: false,
      missingInterviewWarning: false,
      cancelsScheduledInterview: false,
    };
  }
  if (candidate.stage === 'hired') {
    return {
      allowed: false,
      blockReason: 'candidate-hired',
      requiresConfirmation: false,
      requiresAllowReopen: false,
      missingInterviewWarning: false,
      cancelsScheduledInterview: false,
    };
  }
  if (!isCandidateTransitionStage(toStage) || candidate.stage === toStage) {
    return {
      allowed: false,
      blockReason: 'transition-refused',
      requiresConfirmation: false,
      requiresAllowReopen: false,
      missingInterviewWarning: false,
      cancelsScheduledInterview: false,
    };
  }
  if (candidate.stage === 'rejected') {
    const canReopen = (toStage === 'applied' || toStage === 'screening') && input.allowReopen === true;
    return {
      allowed: canReopen,
      blockReason: canReopen ? null : 'transition-refused',
      requiresConfirmation: false,
      requiresAllowReopen: toStage === 'applied' || toStage === 'screening',
      missingInterviewWarning: false,
      cancelsScheduledInterview: false,
    };
  }

  return {
    allowed: true,
    blockReason: null,
    requiresConfirmation: toStage === 'rejected',
    requiresAllowReopen: false,
    missingInterviewWarning: toStage === 'offer' && !hasScheduledInterview,
    cancelsScheduledInterview: toStage === 'rejected' && hasScheduledInterview,
  };
}

export function clampHorizonDays(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return HR_RECRUITING_HORIZON_DEFAULT;
  const truncated = Math.trunc(raw);
  return Math.min(HR_RECRUITING_HORIZON_MAX, Math.max(HR_RECRUITING_HORIZON_MIN, truncated));
}

export function clampListLimit(raw: number | null | undefined, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const truncated = Math.trunc(raw);
  return Math.min(HR_RECRUITING_LIST_LIMIT_MAX, Math.max(HR_RECRUITING_LIST_LIMIT_MIN, truncated));
}

export function buildFollowUpQueueInput(input?: {
  legalEntityId?: string | null;
  milestone?: HrRecruitingFollowUpMilestone | 'all' | null;
  horizonDays?: number | null;
}): Parameters<LudyClient['hr']['recruiting']['followUpQueue']>[0] {
  const payload: Parameters<LudyClient['hr']['recruiting']['followUpQueue']>[0] = {
    horizonDays: clampHorizonDays(input?.horizonDays),
  };
  if (input?.legalEntityId && isValidUuid(input.legalEntityId)) {
    payload.legalEntityId = input.legalEntityId.trim();
  }
  if (input?.milestone && input.milestone !== 'all') {
    payload.milestone = input.milestone;
  }
  return payload;
}

export function buildOpeningsListInput(input?: {
  status?: HrOpeningStatusFilter | null;
  legalEntityId?: string | null;
  limit?: number | null;
}): Parameters<LudyClient['hr']['recruiting']['openings']['list']>[0] {
  const payload: Parameters<LudyClient['hr']['recruiting']['openings']['list']>[0] = {
    status: input?.status ?? 'open',
    limit: clampListLimit(input?.limit, HR_RECRUITING_OPENINGS_DEFAULT_LIMIT),
  };
  if (input?.legalEntityId && isValidUuid(input.legalEntityId)) {
    payload.legalEntityId = input.legalEntityId.trim();
  }
  return payload;
}

export function buildCandidatesListInput(input?: {
  openingId?: string | null;
  stage?: HrCandidateStage | 'all' | null;
  limit?: number | null;
}): Parameters<LudyClient['hr']['recruiting']['candidates']['list']>[0] {
  const payload: Parameters<LudyClient['hr']['recruiting']['candidates']['list']>[0] = {
    limit: clampListLimit(input?.limit, HR_RECRUITING_CANDIDATES_DEFAULT_LIMIT),
  };
  if (input?.openingId && isValidUuid(input.openingId)) {
    payload.openingId = input.openingId.trim();
  }
  if (input?.stage && input.stage !== 'all') {
    payload.stage = input.stage;
  }
  return payload;
}

export function buildCandidateRefInput(
  candidateId: string,
):
  | { ok: true; payload: Parameters<LudyClient['hr']['recruiting']['candidates']['get']>[0] }
  | { ok: false; reason: 'validation' } {
  const trimmed = candidateId.trim();
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'validation' };
  return { ok: true, payload: { candidateId: trimmed } };
}

export type MoveStageBuildResult =
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['recruiting']['candidates']['moveStage']>[0];
      check: MobileStageTransitionCheck;
    }
  | {
      ok: false;
      reason: 'candidate-erased' | 'candidate-hired' | 'transition-refused' | 'validation';
      fieldError?: 'agreedWage' | 'plannedStartOn' | 'rejectionConfirmation';
    };

export function buildMoveStageInput(input: {
  candidate: Pick<
    HrCandidateView,
    'id' | 'stage' | 'erasedAt' | 'interviewEventId' | 'interviewStartsAt'
  >;
  toStage: HrCandidateTransitionStage;
  agreedWage?: string | null;
  plannedStartOn?: string | null;
  allowReopen?: boolean;
  confirmedRejection?: boolean;
}): MoveStageBuildResult {
  const candidateId = input.candidate.id.trim();
  if (!isValidUuid(candidateId)) {
    return { ok: false, reason: 'validation' };
  }

  const effectiveAllowReopen =
    input.allowReopen ??
    (input.candidate.stage === 'rejected' &&
      (input.toStage === 'applied' || input.toStage === 'screening'));

  const check = evaluateMobileStageTransition({
    candidate: input.candidate,
    toStage: input.toStage,
    allowReopen: effectiveAllowReopen,
  });
  if (!check.allowed) {
    return {
      ok: false,
      reason: check.blockReason ?? 'transition-refused',
    };
  }
  if (check.requiresConfirmation && input.confirmedRejection !== true) {
    return { ok: false, reason: 'validation', fieldError: 'rejectionConfirmation' };
  }

  const payload: Parameters<LudyClient['hr']['recruiting']['candidates']['moveStage']>[0] = {
    candidateId,
    toStage: input.toStage,
    allowReopen: effectiveAllowReopen,
  };

  if (input.agreedWage !== undefined) {
    const trimmedWage = input.agreedWage === null ? '' : input.agreedWage.trim();
    if (trimmedWage.length > 0) {
      if (!isValidWageString(trimmedWage)) {
        return { ok: false, reason: 'validation', fieldError: 'agreedWage' };
      }
      payload.agreedWage = trimmedWage;
    }
  }

  if (input.plannedStartOn !== undefined) {
    const trimmedDate = input.plannedStartOn === null ? '' : input.plannedStartOn.trim();
    if (trimmedDate.length > 0) {
      if (!isValidCalendarDate(trimmedDate)) {
        return { ok: false, reason: 'validation', fieldError: 'plannedStartOn' };
      }
      payload.plannedStartOn = trimmedDate;
    }
  }

  return { ok: true, payload, check };
}

export interface ScorecardCriterionDraft {
  key: string;
  label: string;
  score: number | null;
}

export type ScorecardValidationError =
  | 'criteria-count'
  | 'criterion-key-invalid'
  | 'criterion-key-duplicate'
  | 'criterion-label-empty'
  | 'criterion-score-invalid'
  | 'recommendation-invalid'
  | 'notes-too-long'
  | 'notes-invalid-char';

export function validateScorecardDraft(input: {
  criteria: readonly ScorecardCriterionDraft[];
  recommendation: string | null | undefined;
  notes?: string | null;
}):
  | {
      ok: true;
      criteria: HrScorecardCriterion[];
      recommendation: HrScorecardRecommendation;
      notes: string | null;
    }
  | {
      ok: false;
      error: ScorecardValidationError;
    } {
  if (
    input.criteria.length < HR_SCORECARD_MIN_CRITERIA ||
    input.criteria.length > HR_SCORECARD_MAX_CRITERIA
  ) {
    return { ok: false, error: 'criteria-count' };
  }

  const seenKeys = new Set<string>();
  const normalizedCriteria: HrScorecardCriterion[] = [];

  for (const item of input.criteria) {
    const key = item.key.trim().toLowerCase();
    if (key.length === 0 || key.length > HR_SCORECARD_KEY_MAX || !SCORECARD_KEY_RE.test(key)) {
      return { ok: false, error: 'criterion-key-invalid' };
    }
    if (seenKeys.has(key)) {
      return { ok: false, error: 'criterion-key-duplicate' };
    }
    seenKeys.add(key);

    const label = item.label.trim();
    if (label.length === 0 || label.length > HR_SCORECARD_LABEL_MAX) {
      return { ok: false, error: 'criterion-label-empty' };
    }

    if (
      typeof item.score !== 'number' ||
      !Number.isInteger(item.score) ||
      item.score < HR_SCORECARD_MIN_SCORE ||
      item.score > HR_SCORECARD_MAX_SCORE
    ) {
      return { ok: false, error: 'criterion-score-invalid' };
    }

    normalizedCriteria.push({ key, label, score: item.score });
  }

  if (
    typeof input.recommendation !== 'string' ||
    !(HR_SCORECARD_RECOMMENDATIONS as readonly string[]).includes(input.recommendation)
  ) {
    return { ok: false, error: 'recommendation-invalid' };
  }

  let normalizedNotes: string | null = null;
  if (typeof input.notes === 'string') {
    if (hasUnsafeControlChar(input.notes)) {
      return { ok: false, error: 'notes-invalid-char' };
    }
    const trimmedNotes = input.notes.trim();
    if (trimmedNotes.length > HR_SCORECARD_NOTES_MAX) {
      return { ok: false, error: 'notes-too-long' };
    }
    normalizedNotes = trimmedNotes.length > 0 ? trimmedNotes : null;
  }

  return {
    ok: true,
    criteria: normalizedCriteria,
    recommendation: input.recommendation as HrScorecardRecommendation,
    notes: normalizedNotes,
  };
}

export function buildScorecardCreateInput(input: {
  candidateId: string;
  criteria: readonly ScorecardCriterionDraft[];
  recommendation: string | null | undefined;
  notes?: string | null;
}):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['recruiting']['scorecards']['create']>[0];
    }
  | {
      ok: false;
      reason: 'validation';
      fieldError?: ScorecardValidationError;
    } {
  const candidateId = input.candidateId.trim();
  if (!isValidUuid(candidateId)) return { ok: false, reason: 'validation' };

  const validated = validateScorecardDraft(input);
  if (!validated.ok) {
    return { ok: false, reason: 'validation', fieldError: validated.error };
  }
  return {
    ok: true,
    payload: {
      candidateId,
      criteria: validated.criteria,
      recommendation: validated.recommendation,
      notes: validated.notes,
    },
  };
}

export function buildScorecardUpdateInput(input: {
  scorecardId: string;
  criteria: readonly ScorecardCriterionDraft[];
  recommendation: string | null | undefined;
  notes?: string | null;
}):
  | {
      ok: true;
      payload: Parameters<LudyClient['hr']['recruiting']['scorecards']['update']>[0];
    }
  | {
      ok: false;
      reason: 'validation';
      fieldError?: ScorecardValidationError;
    } {
  const scorecardId = input.scorecardId.trim();
  if (!isValidUuid(scorecardId)) return { ok: false, reason: 'validation' };

  const validated = validateScorecardDraft(input);
  if (!validated.ok) {
    return { ok: false, reason: 'validation', fieldError: validated.error };
  }
  return {
    ok: true,
    payload: {
      scorecardId,
      criteria: validated.criteria,
      recommendation: validated.recommendation,
      notes: validated.notes,
    },
  };
}

export function buildRecruitingBriefInput(input: {
  candidateId: string;
  lang: Locale;
  includeNotes?: boolean;
}):
  | { ok: true; payload: Parameters<LudyClient['hr']['recruiting']['brief']>[0] }
  | { ok: false; reason: 'validation' } {
  const candidateId = input.candidateId.trim();
  if (!isValidUuid(candidateId)) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      candidateId,
      lang: input.lang,
      // PDPL default: never include free-text candidate notes unless user explicitly opts in.
      includeNotes: input.includeNotes === true,
    },
  };
}

export function buildScorecardSummaryInput(input: {
  candidateId: string;
  lang: Locale;
  includeNotes?: boolean;
}):
  | { ok: true; payload: Parameters<LudyClient['hr']['recruiting']['scorecards']['summary']>[0] }
  | { ok: false; reason: 'validation' } {
  const candidateId = input.candidateId.trim();
  if (!isValidUuid(candidateId)) return { ok: false, reason: 'validation' };
  return {
    ok: true,
    payload: {
      candidateId,
      lang: input.lang,
      // PDPL default: never include free-text interviewer notes unless user explicitly opts in.
      includeNotes: input.includeNotes === true,
    },
  };
}

/**
 * Exact 2-decimal average score preview from integer 1..5 scores using BigInt scaled arithmetic
 * (zero JS floating-point precision loss).
 */
export function computeScorecardAverageDecimal(
  criteria: readonly Pick<ScorecardCriterionDraft, 'score'>[],
): string | null {
  let sum = 0n;
  let count = 0n;
  for (const item of criteria) {
    if (
      typeof item.score === 'number' &&
      Number.isInteger(item.score) &&
      item.score >= HR_SCORECARD_MIN_SCORE &&
      item.score <= HR_SCORECARD_MAX_SCORE
    ) {
      sum += BigInt(item.score);
      count += 1n;
    }
  }
  if (count === 0n) return null;
  const scaled = (sum * 100n + count / 2n) / count;
  const whole = scaled / 100n;
  const frac = (scaled % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${frac}`;
}

export function formatRecruitingWage(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  if (!raw || !raw.trim()) return '';
  return formatHrMoney(raw, currency, locale);
}

export function formatOpeningBudgetRange(
  budgetMinWage: string | null | undefined,
  budgetMaxWage: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  const minText = formatRecruitingWage(budgetMinWage, locale, currency);
  const maxText = formatRecruitingWage(budgetMaxWage, locale, currency);
  if (minText && maxText) return `${minText} - ${maxText}`;
  if (minText) return `>= ${minText}`;
  if (maxText) return `<= ${maxText}`;
  return '';
}

export interface BriefDisplayModel {
  summary: string;
  strengths: readonly string[];
  risks: readonly string[];
  questions: readonly string[];
  aiOk: boolean;
  aiReason: HrRecruitingAiReason;
  autoRejected: false;
  humanDecisionRequired: true;
}

export function buildBriefDisplayModel(
  result: HrRecruitingBriefResult,
  locale: Locale,
): BriefDisplayModel {
  const fallbackQuestions = result.readiness.focusQuestions.map((q) =>
    locale === 'en' ? q.en : q.vi,
  );
  const questions =
    result.interviewQuestions.length > 0 ? result.interviewQuestions : fallbackQuestions;
  const cleanSummary = result.summary.trim();
  const deterministicSummary =
    cleanSummary.length > 0
      ? cleanSummary
      : locale === 'en'
        ? `Deterministic readiness check: ${result.readiness.skillsMatchedCount}/${result.readiness.skillsRequiredCount} required skills matched.`
        : `Đánh giá chuẩn xác không dùng AI: khớp ${result.readiness.skillsMatchedCount}/${result.readiness.skillsRequiredCount} kỹ năng yêu cầu.`;

  return {
    summary: deterministicSummary,
    strengths: result.strengths,
    risks: result.risks,
    questions,
    aiOk: result.ai.ok,
    aiReason: result.ai.reason,
    autoRejected: false,
    humanDecisionRequired: true,
  };
}

export interface ScorecardSummaryDisplayModel {
  summary: string;
  highlights: readonly string[];
  concerns: readonly string[];
  followUpQuestions: readonly string[];
  aiOk: boolean;
  aiReason: HrRecruitingAiReason;
  autoRejected: false;
  humanDecisionRequired: true;
}

export function buildScorecardSummaryDisplayModel(
  result: HrScorecardSummaryResult,
  locale: Locale,
): ScorecardSummaryDisplayModel {
  const cleanSummary = result.summary.trim();
  const avgText = result.overallAverageScore ?? '-';
  const deterministicSummary =
    cleanSummary.length > 0
      ? cleanSummary
      : locale === 'en'
        ? `Deterministic scorecard rollup: ${result.scorecardCount} scorecard(s), average ${avgText}/5.`
        : `Tổng hợp phiếu đánh giá chuẩn xác: ${result.scorecardCount} phiếu, điểm trung bình ${avgText}/5.`;

  return {
    summary: deterministicSummary,
    highlights: result.highlights,
    concerns: result.concerns,
    followUpQuestions: result.followUpQuestions,
    aiOk: result.ai.ok,
    aiReason: result.ai.reason,
    autoRejected: false,
    humanDecisionRequired: true,
  };
}

export function candidateStageMessageKey(stage: HrCandidateStage): MessageKey {
  switch (stage) {
    case 'applied':
      return 'hr.recruiting.stages.applied';
    case 'screening':
      return 'hr.recruiting.stages.screening';
    case 'interview':
      return 'hr.recruiting.stages.interview';
    case 'offer':
      return 'hr.recruiting.stages.offer';
    case 'hired':
      return 'hr.recruiting.stages.hired';
    case 'rejected':
      return 'hr.recruiting.stages.rejected';
  }
}

export function candidateStageBadgeTone(
  stage: HrCandidateStage,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (stage) {
    case 'hired':
      return 'success';
    case 'offer':
      return 'warn';
    case 'rejected':
      return 'danger';
    case 'applied':
    case 'screening':
    case 'interview':
    default:
      return 'info';
  }
}

export function followUpMilestoneMessageKey(milestone: HrRecruitingFollowUpMilestone): MessageKey {
  switch (milestone) {
    case 'interview_upcoming':
      return 'hr.recruiting.milestones.interview_upcoming';
    case 'scorecard_overdue':
      return 'hr.recruiting.milestones.scorecard_overdue';
    case 'offer_ready_to_hire':
      return 'hr.recruiting.milestones.offer_ready_to_hire';
  }
}

export function followUpMilestoneBadgeTone(
  milestone: HrRecruitingFollowUpMilestone,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (milestone) {
    case 'scorecard_overdue':
      return 'danger';
    case 'offer_ready_to_hire':
      return 'success';
    case 'interview_upcoming':
    default:
      return 'warn';
  }
}

/**
 * Maps backend non-negative `hoursDelta` per milestone (`modules/hr/src/recruiting-followup.ts`):
 * - `interview_upcoming`: hours remaining until interview starts
 * - `scorecard_overdue`: positive hours elapsed since interview ended without scorecard
 * - `offer_ready_to_hire`: non-negative hours waiting since offer acceptance/preboarding
 */
export function resolveFollowUpHoursDisplay(
  milestone: HrRecruitingFollowUpMilestone,
  hoursDelta: number,
): { key: MessageKey; hours?: string } {
  const safeHours = Number.isFinite(hoursDelta) ? Math.abs(Math.trunc(hoursDelta)) : 0;
  if (milestone === 'scorecard_overdue') {
    return {
      key: 'hr.recruiting.followUp.hoursOverdue',
      hours: String(Math.max(1, safeHours)),
    };
  }
  if (milestone === 'offer_ready_to_hire') {
    if (safeHours === 0) {
      return { key: 'hr.recruiting.followUp.readyNow' };
    }
    return {
      key: 'hr.recruiting.followUp.hoursWaiting',
      hours: String(safeHours),
    };
  }
  if (hoursDelta < 0) {
    return {
      key: 'hr.recruiting.followUp.hoursOverdue',
      hours: String(safeHours),
    };
  }
  if (safeHours === 0) {
    return { key: 'hr.recruiting.followUp.dueNow' };
  }
  return {
    key: 'hr.recruiting.followUp.hoursRemaining',
    hours: String(safeHours),
  };
}

export function scorecardRecommendationMessageKey(
  recommendation: HrScorecardRecommendation,
): MessageKey {
  switch (recommendation) {
    case 'strong_yes':
      return 'hr.recruiting.recommendations.strong_yes';
    case 'yes':
      return 'hr.recruiting.recommendations.yes';
    case 'neutral':
      return 'hr.recruiting.recommendations.neutral';
    case 'no':
      return 'hr.recruiting.recommendations.no';
  }
}

export function scorecardRecommendationBadgeTone(
  recommendation: HrScorecardRecommendation,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (recommendation) {
    case 'strong_yes':
    case 'yes':
      return 'success';
    case 'neutral':
      return 'warn';
    case 'no':
      return 'danger';
  }
}

export function scorecardConsensusMessageKey(signal: HrScorecardConsensusSignal): MessageKey {
  switch (signal) {
    case 'aligned_positive':
      return 'hr.recruiting.consensus.aligned_positive';
    case 'mixed':
      return 'hr.recruiting.consensus.mixed';
    case 'aligned_cautious':
      return 'hr.recruiting.consensus.aligned_cautious';
    case 'no_scorecards':
      return 'hr.recruiting.consensus.no_scorecards';
  }
}

export function scorecardConsensusBadgeTone(
  signal: HrScorecardConsensusSignal,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (signal) {
    case 'aligned_positive':
      return 'success';
    case 'mixed':
      return 'warn';
    case 'aligned_cautious':
      return 'danger';
    case 'no_scorecards':
    default:
      return 'info';
  }
}

export function candidateSourceMessageKey(source: HrCandidateSource): MessageKey {
  switch (source) {
    case 'direct':
      return 'hr.recruiting.sources.direct';
    case 'zalo_oa':
      return 'hr.recruiting.sources.zalo_oa';
    case 'facebook':
      return 'hr.recruiting.sources.facebook';
    case 'referral':
      return 'hr.recruiting.sources.referral';
    case 'job_board':
      return 'hr.recruiting.sources.job_board';
    case 'other':
    default:
      return 'hr.recruiting.sources.other';
  }
}

export function wageComparisonMessageKey(comparison: HrWageComparison): MessageKey {
  switch (comparison) {
    case 'within_budget':
      return 'hr.recruiting.wageComparison.within_budget';
    case 'above_budget':
      return 'hr.recruiting.wageComparison.above_budget';
    case 'below_budget':
      return 'hr.recruiting.wageComparison.below_budget';
    case 'missing_expected_wage':
      return 'hr.recruiting.wageComparison.missing_expected_wage';
    case 'no_budget_range':
    default:
      return 'hr.recruiting.wageComparison.no_budget_range';
  }
}

export function readinessFlagMessageKey(flag: HrRecruitingReadinessFlag): MessageKey {
  switch (flag) {
    case 'above_budget':
      return 'hr.recruiting.readinessFlags.above_budget';
    case 'below_budget':
      return 'hr.recruiting.readinessFlags.below_budget';
    case 'within_budget':
      return 'hr.recruiting.readinessFlags.within_budget';
    case 'missing_expected_wage':
      return 'hr.recruiting.readinessFlags.missing_expected_wage';
    case 'missing_interview':
      return 'hr.recruiting.readinessFlags.missing_interview';
    case 'missing_offer_terms':
      return 'hr.recruiting.readinessFlags.missing_offer_terms';
    case 'skills_gap':
      return 'hr.recruiting.readinessFlags.skills_gap';
  }
}

export function lyAiReasonMessageKey(reason: HrRecruitingAiReason): MessageKey {
  switch (reason) {
    case 'ok':
      return 'hr.recruiting.ly.reason.ok';
    case 'off':
      return 'hr.recruiting.ly.reason.off';
    case 'budget':
      return 'hr.recruiting.ly.reason.budget';
    case 'rate_limited':
      return 'hr.recruiting.ly.reason.rate_limited';
    case 'refused':
      return 'hr.recruiting.ly.reason.refused';
    case 'unavailable':
    default:
      return 'hr.recruiting.ly.reason.unavailable';
  }
}

export function scorecardValidationMessageKey(error: ScorecardValidationError): MessageKey {
  switch (error) {
    case 'criteria-count':
      return 'hr.recruiting.scorecard.error.criteriaCount';
    case 'criterion-key-invalid':
      return 'hr.recruiting.scorecard.error.keyInvalid';
    case 'criterion-key-duplicate':
      return 'hr.recruiting.scorecard.error.keyDuplicate';
    case 'criterion-label-empty':
      return 'hr.recruiting.scorecard.error.labelEmpty';
    case 'criterion-score-invalid':
      return 'hr.recruiting.scorecard.error.scoreInvalid';
    case 'recommendation-invalid':
      return 'hr.recruiting.scorecard.error.recommendationInvalid';
    case 'notes-too-long':
      return 'hr.recruiting.scorecard.error.notesTooLong';
    case 'notes-invalid-char':
      return 'hr.recruiting.scorecard.error.notesInvalidChar';
  }
}

export function buildPipelineBoardInput(input?: {
  focus?: HrRecruitingPipelineFocus | null;
  openingId?: string | null;
}): Parameters<RecruitingPipelineClient['board']>[0] {
  const payload: Parameters<RecruitingPipelineClient['board']>[0] = {
    focus: input?.focus ?? 'all',
  };
  if (input?.openingId && isValidUuid(input.openingId)) {
    payload.openingId = input.openingId.trim();
  }
  return payload;
}

export function buildPipelineAiStatusInput(input?: {
  openingId?: string | null;
}): Parameters<RecruitingPipelineClient['aiStatus']>[0] {
  const payload: Parameters<RecruitingPipelineClient['aiStatus']>[0] = {};
  if (input?.openingId && isValidUuid(input.openingId)) {
    payload.openingId = input.openingId.trim();
  }
  return payload;
}

/** Only called from an explicit tap: `withAi: true` is what allows a metered model call. */
export function buildPipelineBriefInput(input: {
  openingId?: string | null;
  lang: Locale;
}): Parameters<RecruitingPipelineClient['brief']>[0] {
  const payload: Parameters<RecruitingPipelineClient['brief']>[0] = {
    lang: input.lang,
    checksOnly: false,
    withAi: true,
  };
  if (input.openingId && isValidUuid(input.openingId)) {
    payload.openingId = input.openingId.trim();
  }
  return payload;
}

/** Board cards in pipeline order, optionally narrowed to one stage. */
export function selectPipelineCards(
  board: Pick<HrRecruitingPipelineBoard, 'columns'> | null | undefined,
  stage: HrCandidateStage | 'all',
): HrRecruitingPipelineCard[] {
  if (!board) return [];
  return board.columns
    .filter((column) => stage === 'all' || column.stage === stage)
    .flatMap((column) => column.cards);
}

export function countPipelineCards(
  board: Pick<HrRecruitingPipelineBoard, 'columns'> | null | undefined,
): number {
  return board ? board.columns.reduce((sum, column) => sum + column.count, 0) : 0;
}

/**
 * All, Bottleneck and Offer Ready are always offered. Missing onboarding appears only when it has
 * someone in it, because the offer-ready watch also counts new hires without onboarding details.
 */
export function visiblePipelineFocusFilters(
  summary: Pick<HrRecruitingPipelineBoard['summary'], 'missingOnboardingCount'> | null | undefined,
  selected: HrRecruitingPipelineFocus,
): HrRecruitingPipelineFocus[] {
  return HR_RECRUITING_PIPELINE_FOCUS_FILTERS.filter(
    (focus) =>
      focus !== 'missing_onboarding' ||
      selected === 'missing_onboarding' ||
      (summary?.missingOnboardingCount ?? 0) > 0,
  );
}

export function pipelineFocusCount(
  summary: HrRecruitingPipelineBoard['summary'] | null | undefined,
  focus: HrRecruitingPipelineFocus,
): number {
  if (!summary) return 0;
  switch (focus) {
    case 'all':
      return summary.totalCandidates;
    case 'bottleneck':
      return summary.bottleneckCount;
    case 'offer_ready':
      return summary.offerReadyCount;
    case 'missing_onboarding':
      return summary.missingOnboardingCount;
  }
}

export function pipelineFocusMessageKey(focus: HrRecruitingPipelineFocus): MessageKey {
  switch (focus) {
    case 'all':
      return 'hr.recruiting.pipeline.focus.all';
    case 'bottleneck':
      return 'hr.recruiting.pipeline.focus.bottleneck';
    case 'offer_ready':
      return 'hr.recruiting.pipeline.focus.offer_ready';
    case 'missing_onboarding':
      return 'hr.recruiting.pipeline.focus.missing_onboarding';
  }
}

/** Time in stage only matters while a candidate is still moving through the pipeline. */
export function showsStageDwell(stage: HrCandidateStage): boolean {
  return stage !== 'hired' && stage !== 'rejected';
}

/**
 * The next stage a single tap may move to. Offer needs optional wage and start-date fields and
 * rejection needs a confirmation, so both stay in the full stage form.
 */
export function getOneTapNextStage(
  candidate: Pick<HrCandidateView, 'stage' | 'erasedAt'>,
): HrCandidateTransitionStage | null {
  if (!canMoveCandidateStage(candidate)) return null;
  if (candidate.stage === 'applied') return 'screening';
  if (candidate.stage === 'screening') return 'interview';
  return null;
}

export function offerStatusMessageKey(status: HrRecruitingOfferStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'hr.recruiting.offer.status.draft';
    case 'approved':
      return 'hr.recruiting.offer.status.approved';
    case 'sent':
      return 'hr.recruiting.offer.status.sent';
    case 'accepted':
      return 'hr.recruiting.offer.status.accepted';
    case 'declined':
      return 'hr.recruiting.offer.status.declined';
    case 'voided':
      return 'hr.recruiting.offer.status.voided';
  }
}

export function offerStatusTone(
  status: HrRecruitingOfferStatus,
): 'info' | 'warn' | 'danger' | 'success' {
  switch (status) {
    case 'accepted':
      return 'success';
    case 'sent':
      return 'warn';
    case 'declined':
    case 'voided':
      return 'danger';
    case 'draft':
    case 'approved':
      return 'info';
  }
}

const OFFER_DISPLAY_PRIORITY: Record<HrRecruitingOfferStatus, number> = {
  accepted: 1,
  sent: 2,
  approved: 3,
  draft: 4,
  declined: 5,
  voided: 6,
};

function offerDecisionMs(offer: HrRecruitingOffer): number {
  return Date.parse(offer.decidedAt ?? offer.sentAt ?? offer.approvedAt ?? offer.createdAt);
}

/**
 * The server's active offer is only an approved, sent or accepted one. Without it, show the draft,
 * declined or voided offer the board row shows, so the detail never claims there is no offer.
 */
export function resolveDisplayOffer(
  detail: Pick<HrRecruitingCandidate360, 'activeOffer' | 'offers'>,
): HrRecruitingOffer | null {
  if (detail.activeOffer) return detail.activeOffer;
  return (
    [...detail.offers].sort(
      (a, b) =>
        OFFER_DISPLAY_PRIORITY[a.status] - OFFER_DISPLAY_PRIORITY[b.status] ||
        offerDecisionMs(b) - offerDecisionMs(a),
    )[0] ?? null
  );
}

/**
 * The offer-ready watch also counts new hires without onboarding details, whom the offer-ready
 * filter leaves out. When they are all it counted, open their filter instead of an empty list.
 */
export function resolveWatchFocus(
  focus: HrRecruitingPipelineFocus,
  summary: Pick<HrRecruitingPipelineBoard['summary'], 'offerReadyCount' | 'missingOnboardingCount'>,
): HrRecruitingPipelineFocus {
  return focus === 'offer_ready' &&
    summary.offerReadyCount === 0 &&
    summary.missingOnboardingCount > 0
    ? 'missing_onboarding'
    : focus;
}

/** A finished record first, then a link that still works, the candidate's own before the later one. */
export function resolveOnboardingRecord(
  detail: Pick<HrRecruitingCandidate360, 'preboarding' | 'selfOnboardingInvite'>,
  nowMs: number,
): HrRecruitingPreboarding | null {
  const records = [detail.preboarding, detail.selfOnboardingInvite].filter(
    (record): record is HrRecruitingPreboarding => record !== null,
  );
  return (
    records.find((record) => record.status === 'approved' || record.status === 'submitted') ??
    records.find(
      (record) => record.status === 'pending' && !(Date.parse(record.expiresAt) <= nowMs),
    ) ??
    records.find((record) => record.status === 'pending') ??
    records[0] ??
    null
  );
}

export function preboardingStatusMessageKey(
  record: Pick<HrRecruitingPreboarding, 'status' | 'expiresAt'>,
  nowMs: number,
): MessageKey {
  switch (record.status) {
    case 'pending': {
      const expiresMs = Date.parse(record.expiresAt);
      return Number.isFinite(expiresMs) && expiresMs <= nowMs
        ? 'hr.recruiting.preboarding.status.expired'
        : 'hr.recruiting.preboarding.status.pending';
    }
    case 'submitted':
      return 'hr.recruiting.preboarding.status.submitted';
    case 'approved':
      return 'hr.recruiting.preboarding.status.approved';
    case 'rejected':
      return 'hr.recruiting.preboarding.status.rejected';
    case 'revoked':
      return 'hr.recruiting.preboarding.status.revoked';
  }
}

export interface PreboardingReadinessItem {
  labelKey: MessageKey;
  ready: boolean;
}

/** Presence flags only, never the values. Vietnam social insurance is left out for Global orgs. */
export function buildPreboardingReadiness(
  record: Pick<
    HrRecruitingPreboarding,
    'hasNationalId' | 'hasTaxCode' | 'hasBankAccount' | 'hasInsuranceNumber'
  >,
  isGlobalPack: boolean,
): PreboardingReadinessItem[] {
  const items: PreboardingReadinessItem[] = [
    { labelKey: 'hr.recruiting.preboarding.field.nationalId', ready: record.hasNationalId },
    { labelKey: 'hr.recruiting.preboarding.field.taxCode', ready: record.hasTaxCode },
    { labelKey: 'hr.recruiting.preboarding.field.bankAccount', ready: record.hasBankAccount },
  ];
  if (!isGlobalPack) {
    items.push({
      labelKey: 'hr.recruiting.preboarding.field.insuranceNumber',
      ready: record.hasInsuranceNumber,
    });
  }
  return items;
}

/** The Vietnam banner cites a Vietnamese law, so Global orgs get the same promise without it. */
export function humanDecisionBannerMessageKey(isGlobalPack: boolean): MessageKey {
  return isGlobalPack
    ? 'hr.recruiting.ly.humanDecisionBannerGlobal'
    : 'hr.recruiting.ly.humanDecisionBanner';
}

export function pipelineCheckMessageKey(code: HrRecruitingPipelineCheck['code']): MessageKey {
  switch (code) {
    case 'recruiting_stage_sla_bottleneck':
      return 'hr.recruiting.ly.pipeline.check.recruiting_stage_sla_bottleneck';
    case 'recruiting_scorecard_overdue':
      return 'hr.recruiting.ly.pipeline.check.recruiting_scorecard_overdue';
    case 'recruiting_offer_expiring_or_ready_to_hire':
      return 'hr.recruiting.ly.pipeline.check.recruiting_offer_expiring_or_ready_to_hire';
    case 'recruiting_hired_missing_onboarding':
      return 'hr.recruiting.ly.pipeline.check.recruiting_hired_missing_onboarding';
  }
}

export function pipelineCheckSeverityMessageKey(
  severity: HrRecruitingPipelineCheck['severity'],
): MessageKey {
  switch (severity) {
    case 'info':
      return 'hr.recruiting.ly.pipeline.severity.info';
    case 'warn':
      return 'hr.recruiting.ly.pipeline.severity.warn';
    case 'block':
      return 'hr.recruiting.ly.pipeline.severity.block';
  }
}

export function pipelineCheckSeverityTone(
  severity: HrRecruitingPipelineCheck['severity'],
): 'success' | 'warn' | 'danger' {
  switch (severity) {
    case 'info':
      return 'success';
    case 'warn':
      return 'warn';
    case 'block':
      return 'danger';
  }
}

export function pipelineAiModeMessageKey(mode: HrRecruitingPipelineAiMode): MessageKey {
  switch (mode) {
    case 'used':
      return 'hr.recruiting.ly.pipeline.mode.used';
    case 'off':
      return 'hr.recruiting.ly.pipeline.mode.off';
    case 'over_budget':
      return 'hr.recruiting.ly.pipeline.mode.over_budget';
    case 'rate_limited':
      return 'hr.recruiting.ly.pipeline.mode.rate_limited';
    case 'refused':
      return 'hr.recruiting.ly.pipeline.mode.refused';
    case 'unavailable':
      return 'hr.recruiting.ly.pipeline.mode.unavailable';
    case 'not_requested':
      return 'hr.recruiting.ly.pipeline.mode.not_requested';
  }
}

export interface PipelineBriefDisplayModel {
  summary: string;
  priorities: readonly string[];
  highlights: readonly string[];
  nextActions: readonly string[];
  aiUsed: boolean;
  humanApprovalRequired: true;
}

/** With AI off, over budget or refused, the server's deterministic narrative is shown instead. */
export function buildPipelineBriefDisplayModel(
  result: HrRecruitingPipelineBriefResult,
): PipelineBriefDisplayModel {
  const narrative = result.narrative.trim();
  return {
    summary: result.aiUsed && narrative.length > 0 ? narrative : result.deterministicNarrative,
    priorities: result.priorities,
    highlights: result.highlights,
    // The server may send the priorities again as next actions; one copy is enough.
    nextActions: result.nextActions.filter((line) => !result.priorities.includes(line)),
    aiUsed: result.aiUsed,
    humanApprovalRequired: true,
  };
}
