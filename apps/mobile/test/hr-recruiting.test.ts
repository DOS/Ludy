// SPDX-License-Identifier: AGPL-3.0-only
// Unit, stage-transition, scorecard 3..5 criteria, PDPL includeNotes default, AI-off deterministic
// fallback, erased-candidate guard, @ludy/kernel-contract Zod sync, and hygiene tests for Stage 36
// S36-3 Mobile Recruiting Pipeline & Post-Interview Scorecards (issue #9665).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { HR_RECRUITING_MESSAGES } from '../src/screens/hr/i18n-recruiting.ts';
import {
  loadCandidateScorecards,
  loadRecruitingCandidateDetail,
  loadRecruitingCandidates,
  loadRecruitingFollowUpQueue,
  loadRecruitingOpenings,
  requestRecruitingBrief,
  requestScorecardSummary,
  submitCandidateMoveStage,
  submitScorecardCreate,
  submitScorecardUpdate,
} from '../src/screens/hr/recruiting-actions.ts';
import {
  buildBriefDisplayModel,
  buildCandidateRefInput,
  buildCandidatesListInput,
  buildFollowUpQueueInput,
  buildMoveStageInput,
  buildOpeningsListInput,
  buildRecruitingBriefInput,
  buildScorecardCreateInput,
  buildScorecardSummaryDisplayModel,
  buildScorecardSummaryInput,
  buildScorecardUpdateInput,
  canAccessHrRecruiting,
  canMoveCandidateStage,
  canWriteCandidateScorecard,
  classifyRecruitingActionError,
  computeScorecardAverageDecimal,
  evaluateMobileStageTransition,
  formatOpeningBudgetRange,
  formatRecruitingWage,
  getAllowedMobileStageTargets,
  HR_CANDIDATE_TRANSITION_STAGES,
  HR_DEFAULT_SCORECARD_CRITERIA,
  HR_SCORECARD_NOTES_MAX,
  hrRecruitingCandidateDetailKey,
  hrRecruitingCandidatesKey,
  hrRecruitingFollowUpKey,
  hrRecruitingOpeningsKey,
  hrRecruitingScopeKey,
  hrRecruitingScorecardsKey,
  isCandidateErased,
  isValidCalendarDate,
  isValidWageString,
  lyAiReasonMessageKey,
  recruitingFailureMessageKey,
  resolveFollowUpHoursDisplay,
  validateScorecardDraft,
  type HrCandidateView,
  type HrRecruitingBriefResult,
  type HrScorecardSummaryResult,
  type ScorecardCriterionDraft,
} from '../src/screens/hr/recruiting-model.ts';

interface SafeParseResult {
  success: boolean;
  error?: unknown;
}

interface ContractSchema {
  safeParse: (value: unknown) => SafeParseResult;
}

interface HrRecruitingContractExports {
  zHrRecruitingFollowUpQueueQuery: ContractSchema;
  zHrOpeningList: ContractSchema;
  zHrCandidateList: ContractSchema;
  zHrCandidateRef: ContractSchema;
  zHrCandidateMoveStage: ContractSchema;
  zHrScorecardList: ContractSchema;
  zHrScorecardCreate: ContractSchema;
  zHrScorecardUpdate: ContractSchema;
  zHrRecruitingBriefAsk: ContractSchema;
  zHrScorecardSummaryAsk: ContractSchema;
}

interface PackageManifest {
  exports?: Record<string, string | { default?: string; import?: string }>;
  main?: string;
}

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const LE_ID = '00000000-0000-4000-8000-000000009661';
const OPENING_ID = '00000000-0000-4000-8000-000000009662';
const CANDIDATE_ID = '00000000-0000-4000-8000-000000009663';
const SCORECARD_ID = '00000000-0000-4000-8000-000000009664';
const EVENT_ID = '00000000-0000-4000-8000-000000009665';

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

async function loadRecruitingContract(): Promise<HrRecruitingContractExports> {
  const url = resolvePackageEntry('packages/kernel-contract');
  return (await import(/* @vite-ignore */ url)) as HrRecruitingContractExports;
}

function makeCandidate(overrides: Partial<HrCandidateView> = {}): HrCandidateView {
  return {
    id: CANDIDATE_ID,
    legalEntityId: LE_ID,
    openingId: OPENING_ID,
    openingTitle: 'Software Engineer',
    departmentId: null,
    departmentName: 'Engineering',
    displayName: 'Nguyen Minh Anh',
    email: 'anh.nguyen@example.com',
    phone: '0901234567',
    stage: 'interview',
    source: 'referral',
    sourceChannel: 'referral',
    referredByEmployeeId: null,
    referredByEmployeeName: null,
    appliedViaCareers: false,
    pdplConsentedAt: '2026-12-10T09:00:00.000Z',
    hasCv: true,
    cvFilename: 'cv-minh-anh.pdf',
    cvSizeBytes: 120_000,
    yearsExperience: 4,
    matchedSkills: ['TypeScript', 'React'],
    expectedWage: '25000000',
    agreedWage: null,
    plannedStartOn: null,
    notes: 'Strong system design fundamentals.',
    interviewEventId: EVENT_ID,
    interviewStartsAt: '2026-12-19T03:00:00.000Z',
    interviewEndsAt: '2026-12-19T03:45:00.000Z',
    interviewerUserId: null,
    interviewerName: 'Tran Van Hung',
    hiredEmployeeId: null,
    hiredAt: null,
    erasedAt: null,
    returningCount: 0,
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-17T09:00:00.000Z',
    ...overrides,
  };
}

function makeValidCriteria(): ScorecardCriterionDraft[] {
  return [
    { key: 'role_fit', label: 'Role fit', score: 5 },
    { key: 'technical_skill', label: 'Domain & technical skill', score: 4 },
    { key: 'communication', label: 'Communication & teamwork', score: 4 },
    { key: 'execution_ownership', label: 'Execution & ownership', score: 4 },
  ];
}

describe('RBAC and tenant-scoped query keys', () => {
  it('strictly gates recruiting access to owner and admin only', () => {
    expect(canAccessHrRecruiting('owner')).toBe(true);
    expect(canAccessHrRecruiting('admin')).toBe(true);
    expect(canAccessHrRecruiting('member')).toBe(false);
    expect(canAccessHrRecruiting('viewer')).toBe(false);
  });

  it('scopes all recruiting query keys under ["hr", "recruiting", serverUrl, orgSlug, userId]', () => {
    const scope = hrRecruitingScopeKey('https://ludy.vn', 'acme');
    expect(scope).toEqual(['hr', 'recruiting', 'https://ludy.vn', 'acme']);
    expect(hrRecruitingFollowUpKey('https://ludy.vn', 'acme', 'u1', 'all', 3).slice(0, 5)).toEqual([
      'hr',
      'recruiting',
      'https://ludy.vn',
      'acme',
      'u1',
    ]);
    expect(hrRecruitingOpeningsKey('https://ludy.vn', 'acme', null, 'open').slice(0, 5)).toEqual([
      'hr',
      'recruiting',
      'https://ludy.vn',
      'acme',
      '',
    ]);
    expect(
      hrRecruitingCandidatesKey('https://ludy.vn', 'acme', 'u1', OPENING_ID, 'interview').slice(
        0,
        5,
      ),
    ).toEqual(['hr', 'recruiting', 'https://ludy.vn', 'acme', 'u1']);
    expect(
      hrRecruitingCandidateDetailKey('https://ludy.vn', 'acme', 'u1', CANDIDATE_ID).slice(0, 5),
    ).toEqual(['hr', 'recruiting', 'https://ludy.vn', 'acme', 'u1']);
    expect(
      hrRecruitingScorecardsKey('https://ludy.vn', 'acme', 'u1', CANDIDATE_ID).slice(0, 5),
    ).toEqual(['hr', 'recruiting', 'https://ludy.vn', 'acme', 'u1']);
  });
});

describe('stage transitions, erased guards, and decimal money formatting', () => {
  it('never exposes hired as a mobile transition stage', () => {
    expect(HR_CANDIDATE_TRANSITION_STAGES).toEqual([
      'applied',
      'screening',
      'interview',
      'offer',
      'rejected',
    ]);
    expect((HR_CANDIDATE_TRANSITION_STAGES as readonly string[]).includes('hired')).toBe(false);
  });

  it('blocks stage moves and scorecard writes on erased candidates', () => {
    const erased = makeCandidate({ erasedAt: '2026-12-16T10:00:00.000Z' });
    expect(isCandidateErased(erased)).toBe(true);
    expect(canMoveCandidateStage(erased)).toBe(false);
    expect(canWriteCandidateScorecard(erased)).toBe(false);
    expect(getAllowedMobileStageTargets(erased)).toEqual([]);

    const moved = buildMoveStageInput({ candidate: erased, toStage: 'offer' });
    expect(moved).toEqual({ ok: false, reason: 'candidate-erased' });
  });

  it('blocks stage moves on hired candidates', () => {
    const hired = makeCandidate({ stage: 'hired', hiredAt: '2026-12-16T10:00:00.000Z' });
    expect(canMoveCandidateStage(hired)).toBe(false);
    expect(getAllowedMobileStageTargets(hired)).toEqual([]);
    const moved = buildMoveStageInput({ candidate: hired, toStage: 'rejected', confirmedRejection: true });
    expect(moved).toEqual({ ok: false, reason: 'candidate-hired' });
  });

  it('requires explicit confirmation before moving to rejected and warns if interview will cancel', () => {
    const candidate = makeCandidate({ stage: 'interview', interviewEventId: EVENT_ID });
    const check = evaluateMobileStageTransition({ candidate, toStage: 'rejected' });
    expect(check.allowed).toBe(true);
    expect(check.requiresConfirmation).toBe(true);
    expect(check.cancelsScheduledInterview).toBe(true);

    const unconfirmed = buildMoveStageInput({ candidate, toStage: 'rejected' });
    expect(unconfirmed).toEqual({
      ok: false,
      reason: 'validation',
      fieldError: 'rejectionConfirmation',
    });

    const confirmed = buildMoveStageInput({
      candidate,
      toStage: 'rejected',
      confirmedRejection: true,
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.payload).toEqual({
        candidateId: CANDIDATE_ID,
        toStage: 'rejected',
        allowReopen: false,
      });
    }
  });

  it('allows reopening rejected candidates only to applied or screening with allowReopen=true', () => {
    const rejected = makeCandidate({ stage: 'rejected' });
    expect(getAllowedMobileStageTargets(rejected)).toEqual(['applied', 'screening']);

    const toOffer = buildMoveStageInput({ candidate: rejected, toStage: 'offer' });
    expect(toOffer).toEqual({ ok: false, reason: 'transition-refused' });

    const reopened = buildMoveStageInput({ candidate: rejected, toStage: 'screening' });
    expect(reopened.ok).toBe(true);
    if (reopened.ok) {
      expect(reopened.payload.allowReopen).toBe(true);
      expect(reopened.payload.toStage).toBe('screening');
    }
  });

  it('warns when moving to offer without scheduled interview and validates decimal wage + Gregorian date', () => {
    const candidate = makeCandidate({
      stage: 'screening',
      interviewEventId: null,
      interviewStartsAt: null,
    });

    const badWage = buildMoveStageInput({
      candidate,
      toStage: 'offer',
      agreedWage: '25,000,000',
    });
    expect(badWage).toEqual({ ok: false, reason: 'validation', fieldError: 'agreedWage' });

    const badDate = buildMoveStageInput({
      candidate,
      toStage: 'offer',
      agreedWage: '25000000',
      plannedStartOn: '2027-02-30',
    });
    expect(badDate).toEqual({ ok: false, reason: 'validation', fieldError: 'plannedStartOn' });

    const valid = buildMoveStageInput({
      candidate,
      toStage: 'offer',
      agreedWage: '25000000.50',
      plannedStartOn: '2027-02-28',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.check.missingInterviewWarning).toBe(true);
      expect(valid.payload.agreedWage).toBe('25000000.50');
      expect(valid.payload.plannedStartOn).toBe('2027-02-28');
    }
  });

  it('maps non-negative backend hoursDelta accurately per follow-up milestone', () => {
    expect(resolveFollowUpHoursDisplay('interview_upcoming', 12)).toEqual({
      key: 'hr.recruiting.followUp.hoursRemaining',
      hours: '12',
    });
    expect(resolveFollowUpHoursDisplay('interview_upcoming', 0)).toEqual({
      key: 'hr.recruiting.followUp.dueNow',
    });
    expect(resolveFollowUpHoursDisplay('scorecard_overdue', 30)).toEqual({
      key: 'hr.recruiting.followUp.hoursOverdue',
      hours: '30',
    });
    expect(resolveFollowUpHoursDisplay('scorecard_overdue', 0)).toEqual({
      key: 'hr.recruiting.followUp.hoursOverdue',
      hours: '1',
    });
    expect(resolveFollowUpHoursDisplay('offer_ready_to_hire', 18)).toEqual({
      key: 'hr.recruiting.followUp.hoursWaiting',
      hours: '18',
    });
    expect(resolveFollowUpHoursDisplay('offer_ready_to_hire', 0)).toEqual({
      key: 'hr.recruiting.followUp.readyNow',
    });
  });

  it('validates wage strings and Gregorian calendar dates accurately', () => {
    expect(isValidWageString('18000000')).toBe(true);
    expect(isValidWageString('18000000.25')).toBe(true);
    expect(isValidWageString('-100')).toBe(false);
    expect(isValidWageString('18000000.123')).toBe(false);
    expect(isValidCalendarDate('2028-02-29')).toBe(true);
    expect(isValidCalendarDate('2027-02-29')).toBe(false);
    expect(formatRecruitingWage('25000000', 'vi')).toBe('25.000.000 ₫');
    expect(formatOpeningBudgetRange('15000000', '25000000', 'en')).toBe(
      '15,000,000 ₫ - 25,000,000 ₫',
    );
  });
});

describe('scorecard validation and exact decimal averages', () => {
  it('enforces 3..5 criteria with unique lowercase keys, integer 1..5 scores, and notes <= 2000', () => {
    expect(HR_DEFAULT_SCORECARD_CRITERIA.map((c) => c.key)).toEqual([
      'role_fit',
      'technical_skill',
      'communication',
      'execution_ownership',
    ]);

    const ok = validateScorecardDraft({
      criteria: makeValidCriteria(),
      recommendation: 'strong_yes',
      notes: 'Clear architecture answers.',
    });
    expect(ok.ok).toBe(true);

    // Too few criteria
    expect(
      validateScorecardDraft({
        criteria: makeValidCriteria().slice(0, 2),
        recommendation: 'yes',
      }),
    ).toEqual({ ok: false, error: 'criteria-count' });

    // Too many criteria
    expect(
      validateScorecardDraft({
        criteria: [
          ...makeValidCriteria(),
          { key: 'culture_fit', label: 'Culture', score: 4 },
          { key: 'leadership', label: 'Leadership', score: 5 },
        ],
        recommendation: 'yes',
      }),
    ).toEqual({ ok: false, error: 'criteria-count' });

    // Duplicate keys (case-insensitive)
    expect(
      validateScorecardDraft({
        criteria: [
          { key: 'role_fit', label: 'Role fit', score: 4 },
          { key: 'ROLE_FIT', label: 'Duplicate', score: 5 },
          { key: 'communication', label: 'Comm', score: 4 },
        ],
        recommendation: 'yes',
      }),
    ).toEqual({ ok: false, error: 'criterion-key-duplicate' });

    // Invalid key regex
    expect(
      validateScorecardDraft({
        criteria: [
          { key: '_bad_key', label: 'Bad', score: 4 },
          { key: 'technical_skill', label: 'Tech', score: 4 },
          { key: 'communication', label: 'Comm', score: 4 },
        ],
        recommendation: 'yes',
      }),
    ).toEqual({ ok: false, error: 'criterion-key-invalid' });

    // Non-integer or out-of-range score
    expect(
      validateScorecardDraft({
        criteria: [
          { key: 'role_fit', label: 'Role fit', score: 3.5 },
          { key: 'technical_skill', label: 'Tech', score: 4 },
          { key: 'communication', label: 'Comm', score: 4 },
        ],
        recommendation: 'yes',
      }),
    ).toEqual({ ok: false, error: 'criterion-score-invalid' });

    // Notes > 2000 chars
    expect(
      validateScorecardDraft({
        criteria: makeValidCriteria(),
        recommendation: 'neutral',
        notes: 'a'.repeat(HR_SCORECARD_NOTES_MAX + 1),
      }),
    ).toEqual({ ok: false, error: 'notes-too-long' });

    // Missing recommendation
    expect(
      validateScorecardDraft({
        criteria: makeValidCriteria(),
        recommendation: null,
      }),
    ).toEqual({ ok: false, error: 'recommendation-invalid' });
  });

  it('computes exact 2-decimal average scores without JS float drift', () => {
    expect(computeScorecardAverageDecimal(makeValidCriteria())).toBe('4.25');
    expect(
      computeScorecardAverageDecimal([
        { score: 5 },
        { score: 5 },
        { score: 4 },
      ]),
    ).toBe('4.67');
    expect(computeScorecardAverageDecimal([{ score: null }])).toBeNull();
  });
});

describe('Ly PDPL includeNotes default and AI-off deterministic fallback', () => {
  it('defaults includeNotes to false for both brief and scorecard summary', () => {
    const briefDefault = buildRecruitingBriefInput({ candidateId: CANDIDATE_ID, lang: 'vi' });
    expect(briefDefault).toEqual({
      ok: true,
      payload: { candidateId: CANDIDATE_ID, lang: 'vi', includeNotes: false },
    });

    const summaryDefault = buildScorecardSummaryInput({ candidateId: CANDIDATE_ID, lang: 'en' });
    expect(summaryDefault).toEqual({
      ok: true,
      payload: { candidateId: CANDIDATE_ID, lang: 'en', includeNotes: false },
    });

    const summaryOptIn = buildScorecardSummaryInput({
      candidateId: CANDIDATE_ID,
      lang: 'vi',
      includeNotes: true,
    });
    expect(summaryOptIn).toEqual({
      ok: true,
      payload: { candidateId: CANDIDATE_ID, lang: 'vi', includeNotes: true },
    });
  });

  it('renders deterministic fallback with autoRejected=false and humanDecisionRequired=true when AI is off', () => {
    const briefRes: HrRecruitingBriefResult = {
      candidateId: CANDIDATE_ID,
      readiness: {
        stage: 'interview',
        flags: ['within_budget', 'skills_gap'],
        wageComparison: 'within_budget',
        wageVariance: null,
        skillsMatchedCount: 2,
        skillsRequiredCount: 3,
        missingSkillsCount: 1,
        hasNotes: false,
        focusQuestions: [
          {
            code: 'verify_skills_gap',
            vi: 'Hỏi sâu kỹ năng PostgreSQL còn thiếu.',
            en: 'Probe missing PostgreSQL skill.',
          },
        ],
      },
      summary: '',
      strengths: [],
      risks: [],
      interviewQuestions: [],
      returningDelta: null,
      autoRejected: false,
      ai: { ok: false, reason: 'off' },
    };

    const briefVi = buildBriefDisplayModel(briefRes, 'vi');
    expect(briefVi.aiOk).toBe(false);
    expect(briefVi.aiReason).toBe('off');
    expect(briefVi.autoRejected).toBe(false);
    expect(briefVi.humanDecisionRequired).toBe(true);
    expect(briefVi.summary).toContain('2/3');
    expect(briefVi.questions).toEqual(['Hỏi sâu kỹ năng PostgreSQL còn thiếu.']);
    expect(lyAiReasonMessageKey('off')).toBe('hr.recruiting.ly.reason.off');

    const summaryRes: HrScorecardSummaryResult = {
      candidateId: CANDIDATE_ID,
      alias: 'C1',
      scorecardCount: 2,
      overallAverageScore: '4.25',
      consensusSignal: 'aligned_positive',
      recommendationCounts: { strong_yes: 1, yes: 1, neutral: 0, no: 0 },
      criterionAverages: [],
      summary: '',
      highlights: [],
      concerns: [],
      followUpQuestions: [],
      autoRejected: false,
      humanDecisionRequired: true,
      ai: { ok: false, reason: 'budget' },
    };

    const summaryEn = buildScorecardSummaryDisplayModel(summaryRes, 'en');
    expect(summaryEn.aiOk).toBe(false);
    expect(summaryEn.aiReason).toBe('budget');
    expect(summaryEn.autoRejected).toBe(false);
    expect(summaryEn.humanDecisionRequired).toBe(true);
    expect(summaryEn.summary).toContain('4.25/5');
  });
});

describe('error classification and typed oRPC action wrappers', () => {
  it('classifies backend recruiting error codes cleanly', () => {
    expect(
      classifyRecruitingActionError({ code: 'HR_CANDIDATE_NOT_FOUND', status: 404 }).reason,
    ).toBe('candidate-not-found');
    expect(classifyRecruitingActionError({ code: 'HR_CANDIDATE_ERASED', status: 409 }).reason).toBe(
      'candidate-erased',
    );
    expect(classifyRecruitingActionError({ code: 'HR_CANDIDATE_HIRED', status: 409 }).reason).toBe(
      'candidate-hired',
    );
    expect(
      classifyRecruitingActionError({ code: 'HR_RECRUITING_TRANSITION_REFUSED', status: 422 })
        .reason,
    ).toBe('transition-refused');
    expect(
      classifyRecruitingActionError({ code: 'HR_SCORECARD_NOT_FOUND', status: 404 }).reason,
    ).toBe('scorecard-not-found');
    expect(recruitingFailureMessageKey('candidate-erased')).toBe(
      'hr.recruiting.error.candidateErased',
    );
  });

  it('invokes exact camelCase @ludy/client oRPC methods and respects offline short-circuit', async () => {
    const followUpQueue = vi.fn().mockResolvedValue({
      totalPending: 0,
      interviewUpcomingCount: 0,
      scorecardOverdueCount: 0,
      offerReadyToHireCount: 0,
      adminChannelReady: false,
      items: [],
    });
    const openingsList = vi.fn().mockResolvedValue([]);
    const candidatesList = vi.fn().mockResolvedValue([]);
    const candidatesGet = vi.fn().mockResolvedValue(makeCandidate());
    const moveStage = vi.fn().mockResolvedValue({
      candidateId: CANDIDATE_ID,
      legalEntityId: LE_ID,
      stage: 'offer',
    });
    const scorecardsList = vi.fn().mockResolvedValue([]);
    const scorecardsCreate = vi.fn().mockResolvedValue({
      scorecardId: SCORECARD_ID,
      candidateId: CANDIDATE_ID,
      recommendation: 'strong_yes',
    });
    const scorecardsUpdate = vi.fn().mockResolvedValue({
      scorecardId: SCORECARD_ID,
      candidateId: CANDIDATE_ID,
      recommendation: 'yes',
    });
    const brief = vi.fn().mockResolvedValue({
      candidateId: CANDIDATE_ID,
      readiness: {
        stage: 'interview',
        flags: [],
        wageComparison: 'within_budget',
        wageVariance: null,
        skillsMatchedCount: 2,
        skillsRequiredCount: 2,
        missingSkillsCount: 0,
        hasNotes: false,
        focusQuestions: [],
      },
      summary: 'Ready.',
      strengths: [],
      risks: [],
      interviewQuestions: [],
      returningDelta: null,
      autoRejected: false,
      ai: { ok: false, reason: 'off' },
    });
    const summary = vi.fn().mockResolvedValue({
      candidateId: CANDIDATE_ID,
      alias: 'C1',
      scorecardCount: 1,
      overallAverageScore: '4.25',
      consensusSignal: 'aligned_positive',
      recommendationCounts: { strong_yes: 1, yes: 0, neutral: 0, no: 0 },
      criterionAverages: [],
      summary: 'Aligned.',
      highlights: [],
      concerns: [],
      followUpQuestions: [],
      autoRejected: false,
      humanDecisionRequired: true,
      ai: { ok: false, reason: 'off' },
    });

    const mockClient = {
      hr: {
        recruiting: {
          followUpQueue,
          openings: { list: openingsList },
          candidates: { list: candidatesList, get: candidatesGet, moveStage },
          scorecards: {
            list: scorecardsList,
            create: scorecardsCreate,
            update: scorecardsUpdate,
            summary,
          },
          brief,
        },
      },
    } as unknown as LudyClient;

    // Offline guard
    expect(await loadRecruitingFollowUpQueue({ client: mockClient, isOffline: true })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(followUpQueue).not.toHaveBeenCalled();

    const deps = { client: mockClient, isOffline: false };
    expect((await loadRecruitingFollowUpQueue(deps, { horizonDays: 7 })).ok).toBe(true);
    expect(followUpQueue).toHaveBeenCalledWith({ horizonDays: 7 });

    expect((await loadRecruitingOpenings(deps, { status: 'all' })).ok).toBe(true);
    expect(openingsList).toHaveBeenCalledWith({ status: 'all', limit: 100 });

    expect(
      (await loadRecruitingCandidates(deps, { openingId: OPENING_ID, stage: 'interview' })).ok,
    ).toBe(true);
    expect(candidatesList).toHaveBeenCalledWith({
      openingId: OPENING_ID,
      stage: 'interview',
      limit: 100,
    });

    expect((await loadRecruitingCandidateDetail(deps, CANDIDATE_ID)).ok).toBe(true);
    expect(candidatesGet).toHaveBeenCalledWith({ candidateId: CANDIDATE_ID });

    expect(
      (
        await submitCandidateMoveStage(deps, {
          candidate: makeCandidate(),
          toStage: 'offer',
          agreedWage: '26000000',
          plannedStartOn: '2027-01-15',
        })
      ).ok,
    ).toBe(true);
    expect(moveStage).toHaveBeenCalledWith({
      candidateId: CANDIDATE_ID,
      toStage: 'offer',
      agreedWage: '26000000',
      plannedStartOn: '2027-01-15',
      allowReopen: false,
    });

    expect((await loadCandidateScorecards(deps, CANDIDATE_ID)).ok).toBe(true);
    expect(scorecardsList).toHaveBeenCalledWith({ candidateId: CANDIDATE_ID });

    expect(
      (
        await submitScorecardCreate(deps, {
          candidateId: CANDIDATE_ID,
          criteria: makeValidCriteria(),
          recommendation: 'strong_yes',
          notes: 'Great problem solver.',
        })
      ).ok,
    ).toBe(true);
    expect(scorecardsCreate).toHaveBeenCalledTimes(1);

    expect(
      (
        await submitScorecardUpdate(deps, {
          scorecardId: SCORECARD_ID,
          criteria: makeValidCriteria(),
          recommendation: 'yes',
          notes: '',
        })
      ).ok,
    ).toBe(true);
    expect(scorecardsUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        scorecardId: SCORECARD_ID,
        recommendation: 'yes',
        notes: null,
      }),
    );

    expect((await requestRecruitingBrief(deps, { candidateId: CANDIDATE_ID, lang: 'vi' })).ok).toBe(
      true,
    );
    expect(brief).toHaveBeenCalledWith({
      candidateId: CANDIDATE_ID,
      lang: 'vi',
      includeNotes: false,
    });

    expect(
      (await requestScorecardSummary(deps, { candidateId: CANDIDATE_ID, lang: 'en' })).ok,
    ).toBe(true);
    expect(summary).toHaveBeenCalledWith({
      candidateId: CANDIDATE_ID,
      lang: 'en',
      includeNotes: false,
    });
  });
});

describe('@ludy/kernel-contract Zod schema sync', () => {
  it('validates every mobile recruiting payload against the live kernel-contract Zod schemas', async () => {
    const contract = await loadRecruitingContract();

    expect(
      contract.zHrRecruitingFollowUpQueueQuery.safeParse(
        buildFollowUpQueueInput({ legalEntityId: LE_ID, milestone: 'scorecard_overdue', horizonDays: 14 }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrOpeningList.safeParse(
        buildOpeningsListInput({ status: 'open', legalEntityId: LE_ID, limit: 50 }),
      ).success,
    ).toBe(true);

    expect(
      contract.zHrCandidateList.safeParse(
        buildCandidatesListInput({ openingId: OPENING_ID, stage: 'interview', limit: 100 }),
      ).success,
    ).toBe(true);

    const ref = buildCandidateRefInput(CANDIDATE_ID);
    expect(ref.ok).toBe(true);
    if (ref.ok) {
      expect(contract.zHrCandidateRef.safeParse(ref.payload).success).toBe(true);
      expect(contract.zHrScorecardList.safeParse(ref.payload).success).toBe(true);
    }

    const move = buildMoveStageInput({
      candidate: makeCandidate(),
      toStage: 'offer',
      agreedWage: '25000000',
      plannedStartOn: '2027-01-20',
    });
    expect(move.ok).toBe(true);
    if (move.ok) {
      expect(contract.zHrCandidateMoveStage.safeParse(move.payload).success).toBe(true);
    }

    const createSc = buildScorecardCreateInput({
      candidateId: CANDIDATE_ID,
      criteria: makeValidCriteria(),
      recommendation: 'strong_yes',
      notes: 'Solid communication.',
    });
    expect(createSc.ok).toBe(true);
    if (createSc.ok) {
      expect(contract.zHrScorecardCreate.safeParse(createSc.payload).success).toBe(true);
    }

    const updateSc = buildScorecardUpdateInput({
      scorecardId: SCORECARD_ID,
      criteria: makeValidCriteria(),
      recommendation: 'yes',
      notes: null,
    });
    expect(updateSc.ok).toBe(true);
    if (updateSc.ok) {
      expect(contract.zHrScorecardUpdate.safeParse(updateSc.payload).success).toBe(true);
    }

    const briefAsk = buildRecruitingBriefInput({
      candidateId: CANDIDATE_ID,
      lang: 'vi',
    });
    expect(briefAsk.ok).toBe(true);
    if (briefAsk.ok) {
      expect(contract.zHrRecruitingBriefAsk.safeParse(briefAsk.payload).success).toBe(true);
    }

    const summaryAsk = buildScorecardSummaryInput({
      candidateId: CANDIDATE_ID,
      lang: 'en',
      includeNotes: true,
    });
    expect(summaryAsk.ok).toBe(true);
    if (summaryAsk.ok) {
      expect(contract.zHrScorecardSummaryAsk.safeParse(summaryAsk.payload).success).toBe(true);
    }
  });
});

describe('mobile hygiene, copy parity, privacy, and Law 134/2025/QH15 compliance', () => {
  const sourceFiles = [
    'src/screens/hr/recruiting-model.ts',
    'src/screens/hr/recruiting-actions.ts',
    'src/screens/hr/i18n-recruiting.ts',
    'src/screens/hr/HrRecruitingSection.tsx',
    'src/screens/hr/HrOpsCommandView.tsx',
  ];

  it('enforces SPDX headers, zero em/en dashes, allowed imports only, and zero web-only RPCs', () => {
    for (const relPath of sourceFiles) {
      const text = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(text.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), relPath).toBe(true);
      expect(text, relPath).not.toMatch(/[—–]/);
      expect(text, relPath).not.toMatch(/@ludy\/kernel-contract|@ludy\/l10n-vn/);
      expect(text, relPath).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(text, relPath).not.toMatch(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      );
      expect(text, relPath).not.toMatch(
        /AsyncStorage|localStorage|expo-secure-store|expo-file-system|WebView|Linking\.openURL/,
      );
      // Never wire hire, erase, or cvDownload on mobile.
      expect(text, relPath).not.toMatch(/candidates\.(hire|erase|cvDownload)\b/);
    }
  });

  it('keeps candidate phone and email off list rows and clears recruiting queries on scope revocation', () => {
    const sectionSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrRecruitingSection.tsx'),
      'utf8',
    );
    const listRowStart = sectionSrc.indexOf('const CandidateListRow = memo(');
    const listRowEnd = sectionSrc.indexOf('export function HrRecruitingSection(');
    expect(listRowStart).toBeGreaterThan(-1);
    expect(listRowEnd).toBeGreaterThan(listRowStart);
    const listRowSlice = sectionSrc.slice(listRowStart, listRowEnd);
    expect(listRowSlice).not.toMatch(/candidate\.(phone|email)\b/);

    const workspaceSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/hr/HrWorkspaceScreen.tsx'),
      'utf8',
    );
    expect(workspaceSrc).toContain('hrRecruitingScopeKey(serverUrl, orgSlug)');
    expect(workspaceSrc).toContain('if (profile === null || profileErrorReason !== null) return;');
    expect(sectionSrc).toContain('selectedCandidateIdRef.current !== targetCandidateId');
  });

  it('keeps exact vi/en key and placeholder parity and task-framed Ly copy without chatbot/assistant wording', () => {
    const viKeys = Object.keys(HR_RECRUITING_MESSAGES.vi).sort();
    const enKeys = Object.keys(HR_RECRUITING_MESSAGES.en).sort();
    expect(enKeys).toEqual(viKeys);

    for (const key of viKeys) {
      const viVal = (HR_RECRUITING_MESSAGES.vi as Record<string, string>)[key] ?? '';
      const enVal = (HR_RECRUITING_MESSAGES.en as Record<string, string>)[key] ?? '';
      expect(viVal.trim(), `vi.${key}`).not.toBe('');
      expect(enVal.trim(), `en.${key}`).not.toBe('');
      expect(viVal, `vi.${key}`).not.toMatch(/[—–]/);
      expect(enVal, `en.${key}`).not.toMatch(/[—–]/);
      expect(viVal.match(/\{\w+\}/g)?.sort() ?? [], `vi.${key}`).toEqual(
        enVal.match(/\{\w+\}/g)?.sort() ?? [],
      );
      expect(viVal, `vi.${key}`).not.toMatch(/Hỏi Ly|trợ lý|chatbot/i);
      expect(enVal, `en.${key}`).not.toMatch(/Ask Ly|assistant|chatbot/i);
    }

    expect(HR_RECRUITING_MESSAGES.vi['hr.recruiting.ly.humanDecisionBanner']).toContain(
      'Không tự động loại ứng viên, con người quyết định',
    );
    expect(HR_RECRUITING_MESSAGES.en['hr.recruiting.ly.humanDecisionBanner']).toContain(
      'No automatic candidate rejection, human decision required',
    );
  });
});
