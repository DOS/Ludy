// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-5 Part 2 (#13067, docs/plan/payroll.md Section 48): Mobile side of the cross-channel
// verification contract for Visual Recruiting Pipeline Board, Candidate 360 & 1-Click Offer-to-Hire.
// Pins shared Zod-validated board/detail360/aiStatus/brief contracts across Mobile, Web, and Kernel;
// exact Stage 46 Vy watch IDs and /hr/recruiting?... deep-links across modules/hr/src/today.ts,
// apps/app/src/lib/vy-hr-watches.ts, and apps/mobile/src/screens/hr/ops-pulse-model.ts;
// HR_OPS_PILLS invariance; Global (ludy.so) suppression of VN HR_REGIONS, Art. 25 cap, and
// BHXH/CCCD/Zalo OA copy across Mobile and Web; 4 deterministic Ly checks (llmCost: 0) with
// click-only metered brief and accented + unaccented #1210 Vy-only guard; offline 0-RPC guard;
// 5-trigger gcTime: 0 cache purge (HR_RECRUITING_PIPELINE_QUERY_PREFIX) + copy-once preboarding
// token boundary alignment; minHeight: 48 touch targets; zero forbidden @ludy/* workspace imports
// in apps/mobile/src/**; SPDX headers; zero em/en dashes; and vi/en i18n parity.
import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator, type MessageKey } from '../src/i18n.ts';
import {
  HR_RECRUITING_PIPELINE_GC_TIME_MS,
  HR_RECRUITING_PIPELINE_QUERY_PREFIX,
  RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS,
  clearChildHrQueries,
  hrRecruitingCandidate360QueryKey,
  hrRecruitingPipelineAiStatusQueryKey,
  hrRecruitingPipelineBoardQueryKey,
  hrRecruitingPipelineScopeKey,
  purgeRecruitingPipelineQueriesForTrigger,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_RECRUITING_MESSAGES } from '../src/screens/hr/i18n-recruiting.ts';
import { loadHrTodayRecruitingWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  HR_OPS_PILLS,
  HR_RECRUITING_PIPELINE_WATCH_IDS,
  actionFeedItemTitleKey,
  canOpenHrOpsSubTab,
  mergeActionFeedWithJobPayWatches,
  projectRecruitingPipelineTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  loadRecruitingCandidate360,
  loadRecruitingFollowUpQueue,
  loadRecruitingOpenings,
  loadRecruitingPipelineAiStatus,
  loadRecruitingPipelineBoard,
  requestRecruitingPipelineBrief,
  submitCandidateMoveStage,
} from '../src/screens/hr/recruiting-actions.ts';
import {
  HR_CANDIDATE_STAGES,
  HR_RECRUITING_PIPELINE_CHECK_CODES,
  HR_RECRUITING_PIPELINE_FOCUS_FILTERS,
  buildPipelineAiStatusInput,
  buildPipelineBoardInput,
  buildPipelineBriefDisplayModel,
  buildPipelineBriefInput,
  buildPreboardingReadiness,
  canAccessHrRecruiting,
  countPipelineCards,
  getOneTapNextStage,
  humanDecisionBannerMessageKey,
  offerStatusMessageKey,
  pipelineAiModeMessageKey,
  pipelineCheckMessageKey,
  pipelineCheckSeverityMessageKey,
  pipelineCheckSeverityTone,
  pipelineFocusCount,
  pipelineFocusMessageKey,
  preboardingStatusMessageKey,
  resolveDisplayOffer,
  resolveOnboardingRecord,
  resolveWatchFocus,
  selectPipelineCards,
  showsStageDwell,
  visiblePipelineFocusFilters,
  type HrRecruitingCandidate360,
  type HrRecruitingOfferStatus,
  type HrRecruitingPipelineAiMode,
  type HrRecruitingPipelineAiStatus,
  type HrRecruitingPipelineBoard,
  type HrRecruitingPipelineBriefResult,
  type HrRecruitingPreboarding,
} from '../src/screens/hr/recruiting-model.ts';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const MOBILE_SRC = join(REPO_ROOT, 'apps/mobile/src');

const VY_ONLY_FORBIDDEN =
  /hỏi\s+ly|hoi\s+ly|ask\s+ly|trợ\s+lý\s+ly|tro\s+ly\s+ly|trợ\s+lý|tro\s+ly|ly\s+assistant|\bassistant\b|chatbot|chat\s+drawer/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;
const VN_GLOBAL_FORBIDDEN_TERMS =
  /Art\.\s*25|Điều\s*25|BHXH|social\s+insurance|CCCD|134\/2025|Zalo\s+OA/i;

const STAGE_46_WATCHES = [
  {
    id: 'hr-recruiting-sla-bottleneck',
    titleKey: 'recruitingSlaBottleneck',
    href: '/hr/recruiting?view=board&focus=bottleneck',
    expectedEmissionsInTodayTs: 1,
    expectedFocus: 'bottleneck' as const,
    buttonLabelKey: 'hr.ops.feed.actions.openRecruitingBottleneck' as const,
    expectedBucketOnWarn: 'attention' as const,
  },
  {
    id: 'hr-recruiting-offer-ready-to-hire',
    titleKey: 'recruitingOfferReadyToHire',
    href: '/hr/recruiting?view=board&stage=offer',
    expectedEmissionsInTodayTs: 1,
    expectedFocus: 'offer_ready' as const,
    buttonLabelKey: 'hr.ops.feed.actions.openRecruitingOfferReady' as const,
    expectedBucketOnWarn: 'within_7d' as const,
  },
] as const;

const STAGE_46_MOBILE_FILES = [
  'screens/hr/HrRecruitingSection.tsx',
  'screens/hr/recruiting-model.ts',
  'screens/hr/recruiting-actions.ts',
  'screens/hr/i18n-recruiting.ts',
  'screens/hr/hr-query-cache.ts',
  'screens/hr/ops-pulse-model.ts',
  'screens/hr/ops-pulse-actions.ts',
  'screens/hr/i18n-ops-pulse.ts',
  'screens/hr/HrOpsPulseSection.tsx',
  'screens/hr/HrOpsCommandView.tsx',
  'screens/hr/HrWorkspaceScreen.tsx',
] as const;

// Canonical cross-channel fixture IDs aligned with apps/app/test/hr-stage46-cross-channel.test.tsx.
const LE_ID = '00000000-0000-7000-8000-000000004601';
const DEPT_ID = '00000000-0000-7000-8000-000000004602';
const OPENING_ID = '00000000-0000-7000-8000-000000004603';
const CAND_1_ID = '00000000-0000-7000-8000-000000004611';
const CAND_2_ID = '00000000-0000-7000-8000-000000004612';
const CAND_3_ID = '00000000-0000-7000-8000-000000004613';
const EMP_1_ID = '00000000-0000-7000-8000-000000004621';
const OFFER_1_ID = '00000000-0000-7000-8000-000000004631';
const PREBOARD_1_ID = '00000000-0000-7000-8000-000000004641';
const SELF_ONBOARD_1_ID = '00000000-0000-7000-8000-000000004642';
const STAGE_HIST_1_ID = '00000000-0000-7000-8000-000000004651';
const NOW_ISO = '2026-12-20T08:00:00.000Z';

function collectMobileSources(): Array<{ file: string; text: string }> {
  return readdirSync(MOBILE_SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(MOBILE_SRC, file), 'utf8') }));
}

function extractPlaceholders(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
    .map((match) => match[1] ?? '')
    .sort();
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    indexes.push(pos);
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return indexes;
}

function makeCanonicalPreboarding(
  overrides: Partial<HrRecruitingPreboarding> = {},
): HrRecruitingPreboarding {
  return {
    inviteId: PREBOARD_1_ID,
    inviteKind: 'candidate',
    status: 'pending',
    linkedEmployeeId: null,
    expectedStartDate: '2027-01-05',
    expiresAt: '2026-12-27T08:00:00.000Z',
    submittedAt: null,
    reviewedAt: null,
    pdplConsented: true,
    bankCode: 'VCB',
    hasNationalId: true,
    hasTaxCode: false,
    hasBankAccount: true,
    hasInsuranceNumber: false,
    dependentsCount: 0,
    ...overrides,
  };
}

function makeCanonicalBoard(): HrRecruitingPipelineBoard {
  return {
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    focus: 'all',
    openings: [
      {
        id: OPENING_ID,
        legalEntityId: LE_ID,
        title: 'Senior Product Engineer',
        departmentId: DEPT_ID,
        departmentName: 'Engineering',
        status: 'open',
        workLocation: 'Ho Chi Minh City',
        budgetMinWage: '25000000',
        budgetMaxWage: '40000000',
        activeCandidateCount: 2,
        totalCandidateCount: 3,
      },
    ],
    summary: {
      totalCandidates: 3,
      activeCandidates: 2,
      hiredCount: 1,
      rejectedCount: 0,
      bottleneckCount: 1,
      offerReadyCount: 1,
      missingOnboardingCount: 1,
      scorecardOverdueCount: 1,
      offerExpiringSoonCount: 1,
      openOpeningsCount: 1,
      truncated: false,
    },
    columns: [
      {
        stage: 'applied',
        count: 1,
        slaBreachedCount: 0,
        cards: [
          {
            candidateId: CAND_1_ID,
            legalEntityId: LE_ID,
            openingId: OPENING_ID,
            openingTitle: 'Senior Product Engineer',
            departmentId: DEPT_ID,
            departmentName: 'Engineering',
            displayName: 'Nguyen Van An',
            stage: 'applied',
            source: 'direct',
            sourceChannel: 'linkedin',
            hasCv: true,
            yearsExperience: 6,
            expectedWage: '32000000',
            agreedWage: '35000000',
            plannedStartOn: '2027-01-05',
            appliedAt: NOW_ISO,
            stageEnteredAt: NOW_ISO,
            dwellDays: 3,
            slaBreached: false,
            scorecardCount: 1,
            avgScore: '4.50',
            latestRecommendation: 'strong_yes',
            scorecardOverdue: false,
            upcomingInterviewAt: null,
            interviewerName: null,
            latestOffer: null,
            preboardingStatus: null,
            hasSubmittedPreboarding: false,
            hasSelfOnboardingInvite: false,
            hiredEmployeeId: null,
            hiredAt: null,
            missingOnboarding: false,
            erasedAt: null,
            updatedAt: NOW_ISO,
          },
        ],
      },
      { stage: 'screening', count: 0, slaBreachedCount: 0, cards: [] },
      { stage: 'interview', count: 0, slaBreachedCount: 0, cards: [] },
      {
        stage: 'offer',
        count: 1,
        slaBreachedCount: 1,
        cards: [
          {
            candidateId: CAND_2_ID,
            legalEntityId: LE_ID,
            openingId: OPENING_ID,
            openingTitle: 'Senior Product Engineer',
            departmentId: DEPT_ID,
            departmentName: 'Engineering',
            displayName: 'Tran Minh Binh',
            stage: 'offer',
            source: 'referral',
            sourceChannel: 'referral',
            hasCv: true,
            yearsExperience: 5,
            expectedWage: '30000000',
            agreedWage: '33000000',
            plannedStartOn: '2027-01-10',
            appliedAt: NOW_ISO,
            stageEnteredAt: NOW_ISO,
            dwellDays: 9,
            slaBreached: true,
            scorecardCount: 1,
            avgScore: '4.20',
            latestRecommendation: 'yes',
            scorecardOverdue: true,
            upcomingInterviewAt: null,
            interviewerName: null,
            latestOffer: {
              offerId: OFFER_1_ID,
              offerNumber: 'OF-2026-01',
              status: 'accepted',
              offeredBaseWage: '33000000',
              allowancesWage: '2000000',
              totalMonthlyCompensation: '35000000',
              probationWage: '28050000',
              probationMonths: 2,
              startOn: '2027-01-10',
              expiresOn: '2026-12-23',
              isExpiringSoon: true,
            },
            preboardingStatus: null,
            hasSubmittedPreboarding: false,
            hasSelfOnboardingInvite: false,
            hiredEmployeeId: null,
            hiredAt: null,
            missingOnboarding: false,
            erasedAt: null,
            updatedAt: NOW_ISO,
          },
        ],
      },
      {
        stage: 'hired',
        count: 1,
        slaBreachedCount: 0,
        cards: [
          {
            candidateId: CAND_3_ID,
            legalEntityId: LE_ID,
            openingId: OPENING_ID,
            openingTitle: 'Senior Product Engineer',
            departmentId: DEPT_ID,
            departmentName: 'Engineering',
            displayName: 'Le Thu Cuc',
            stage: 'hired',
            source: 'direct',
            sourceChannel: 'careers_site',
            hasCv: true,
            yearsExperience: 4,
            expectedWage: '28000000',
            agreedWage: '30000000',
            plannedStartOn: '2027-01-02',
            appliedAt: NOW_ISO,
            stageEnteredAt: NOW_ISO,
            dwellDays: 1,
            slaBreached: false,
            scorecardCount: 2,
            avgScore: '4.60',
            latestRecommendation: 'strong_yes',
            scorecardOverdue: false,
            upcomingInterviewAt: null,
            interviewerName: null,
            latestOffer: null,
            preboardingStatus: null,
            hasSubmittedPreboarding: false,
            hasSelfOnboardingInvite: false,
            hiredEmployeeId: EMP_1_ID,
            hiredAt: NOW_ISO,
            missingOnboarding: true,
            erasedAt: null,
            updatedAt: NOW_ISO,
          },
        ],
      },
      { stage: 'rejected', count: 0, slaBreachedCount: 0, cards: [] },
    ],
  };
}

function makeCanonicalDetail360(): HrRecruitingCandidate360 {
  return {
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    candidate: {
      id: CAND_1_ID,
      legalEntityId: LE_ID,
      openingId: OPENING_ID,
      departmentId: DEPT_ID,
      openingTitle: 'Senior Product Engineer',
      departmentName: 'Engineering',
      displayName: 'Nguyen Van An',
      email: 'an@example.com',
      phone: '+84 900 000 001',
      source: 'direct',
      sourceChannel: 'linkedin',
      stage: 'applied',
      appliedViaCareers: false,
      referredByEmployeeId: null,
      referredByEmployeeName: null,
      returningCount: 0,
      pdplConsentedAt: NOW_ISO,
      hasCv: true,
      cvFilename: 'an-cv.pdf',
      cvSizeBytes: 120_000,
      yearsExperience: 6,
      matchedSkills: ['TypeScript'],
      expectedWage: '32000000',
      agreedWage: '35000000',
      plannedStartOn: null,
      notes: null,
      interviewEventId: null,
      interviewStartsAt: null,
      interviewEndsAt: null,
      interviewerUserId: null,
      interviewerName: null,
      hiredEmployeeId: null,
      hiredAt: null,
      erasedAt: null,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    opening: {
      id: OPENING_ID,
      legalEntityId: LE_ID,
      departmentId: DEPT_ID,
      title: 'Senior Product Engineer',
      departmentName: 'Engineering',
      contractType: 'indefinite',
      region: 'I',
      payFunction: 'admin',
      budgetMinWage: '25000000',
      budgetMaxWage: '40000000',
      requiredSkills: ['TypeScript', 'PostgreSQL'],
      publicEnabled: false,
      publicDescription: null,
      workLocation: 'Ho Chi Minh City',
      status: 'open',
      closedAt: null,
      candidateCount: 3,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    stageEnteredAt: NOW_ISO,
    dwellDays: 3,
    slaBreached: false,
    stageHistory: [
      {
        id: STAGE_HIST_1_ID,
        fromStage: null,
        toStage: 'applied',
        occurredAt: NOW_ISO,
        exitedAt: null,
        dwellDays: 3,
        actorUserId: null,
        actorName: 'HR Admin',
      },
    ],
    interviews: {
      activeEvent: null,
      bookingLinks: [],
    },
    scorecards: [],
    scorecardSummary: {
      scorecardCount: 0,
      overallAverageScore: null,
      consensusSignal: 'no_scorecards',
      recommendationCounts: { strong_yes: 0, yes: 0, neutral: 0, no: 0 },
      criterionAverages: [],
    },
    offers: [],
    activeOffer: null,
    emailDeliveries: [],
    preboarding: makeCanonicalPreboarding(),
    selfOnboardingInvite: null,
    missingOnboarding: false,
    hirePreview: {
      candidateId: CAND_1_ID,
      legalEntityId: LE_ID,
      probationCapApplied: true,
      acceptedOffer: null,
      preboarding: null,
    },
  };
}

function makeCanonicalAiStatus(): HrRecruitingPipelineAiStatus {
  return {
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    aiStopped: false,
    aiBudgetSpent: false,
    llmCost: 0,
    checks: [
      {
        code: 'recruiting_stage_sla_bottleneck',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['C2'],
        summaryVi: '1 ứng viên đang dừng quá 7 ngày.',
        summaryEn: '1 candidate has exceeded the 7-day stage SLA.',
      },
      {
        code: 'recruiting_scorecard_overdue',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['C2'],
        summaryVi: '1 buổi phỏng vấn quá 24 giờ chưa có phiếu đánh giá.',
        summaryEn: '1 completed interview is past 24h without a scorecard.',
      },
      {
        code: 'recruiting_offer_expiring_or_ready_to_hire',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['C2'],
        summaryVi: '1 thư mời nhận việc đã đồng ý sẵn sàng nhận việc.',
        summaryEn: '1 accepted offer is ready to convert to hire.',
      },
      {
        code: 'recruiting_hired_missing_onboarding',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['C3'],
        summaryVi: '1 nhân sự mới nhận việc chưa có hồ sơ tiếp nhận.',
        summaryEn: '1 recent hire is missing onboarding details.',
      },
    ],
  };
}

function makeCanonicalBrief(
  overrides: Partial<HrRecruitingPipelineBriefResult> = {},
): HrRecruitingPipelineBriefResult {
  return {
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    openingId: null,
    checks: makeCanonicalAiStatus().checks,
    narrative: 'Deterministic summary: 1 SLA bottleneck, 1 ready offer, 1 hire missing onboarding.',
    priorities: ['Convert C2 accepted offer to hire before expiry.'],
    highlights: ['C3 was hired without a preboarding or self-onboarding invite.'],
    nextActions: ['Send C3 a single-use self-onboarding magic link.'],
    deterministicNarrative:
      'Deterministic summary: 1 SLA bottleneck, 1 ready offer, 1 hire missing onboarding.',
    aiUsed: false,
    llmCost: 0,
    aiMode: 'off',
    fallbackReason: 'off',
    ai: { ok: false, reason: 'off' },
    generatedAt: NOW_ISO,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

const mobileSources = collectMobileSources();

describe('Stage 46 S46-5 Part 2: Mobile cross-channel verification (#13067)', () => {
  it('validates canonical board, detail360, aiStatus, and brief fixtures against kernel-contract Zod schemas and pins RBAC parity', async () => {
    const stage46ContractUrl = pathToFileURL(
      join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage46.ts'),
    ).href;
    const contract = (await import(stage46ContractUrl)) as {
      RECRUITING_PIPELINE_STAGES: readonly string[];
      RECRUITING_PIPELINE_FOCUS_MODES: readonly string[];
      HR_RECRUITING_PIPELINE_CHECK_CODES: readonly string[];
      HR_RECRUITING_PIPELINE_AI_MODES: readonly string[];
      zHrRecruitingPipelineBoardInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingPipelineBoardResult: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingCandidateDetail360Result: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingPipelineAiStatusInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingPipelineAiStatusResult: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingPipelineBriefInput: { safeParse: (v: unknown) => { success: boolean } };
      zHrRecruitingPipelineBriefResult: { safeParse: (v: unknown) => { success: boolean } };
    };

    expect([...HR_CANDIDATE_STAGES]).toEqual([...contract.RECRUITING_PIPELINE_STAGES]);
    expect([...HR_RECRUITING_PIPELINE_FOCUS_FILTERS]).toEqual([
      ...contract.RECRUITING_PIPELINE_FOCUS_MODES,
    ]);
    expect([...HR_RECRUITING_PIPELINE_CHECK_CODES]).toEqual([
      ...contract.HR_RECRUITING_PIPELINE_CHECK_CODES,
    ]);

    const board = makeCanonicalBoard();
    const detail360 = makeCanonicalDetail360();
    const aiStatus = makeCanonicalAiStatus();
    const brief = makeCanonicalBrief();

    expect(contract.zHrRecruitingPipelineBoardResult.safeParse(board).success).toBe(true);
    expect(contract.zHrRecruitingCandidateDetail360Result.safeParse(detail360).success).toBe(true);
    expect(contract.zHrRecruitingPipelineAiStatusResult.safeParse(aiStatus).success).toBe(true);
    expect(contract.zHrRecruitingPipelineBriefResult.safeParse(brief).success).toBe(true);

    for (const focus of HR_RECRUITING_PIPELINE_FOCUS_FILTERS) {
      expect(
        contract.zHrRecruitingPipelineBoardInput.safeParse(
          buildPipelineBoardInput({ focus, openingId: OPENING_ID }),
        ).success,
        `board input ${focus}`,
      ).toBe(true);
    }
    expect(
      contract.zHrRecruitingPipelineAiStatusInput.safeParse(
        buildPipelineAiStatusInput({ openingId: OPENING_ID }),
      ).success,
    ).toBe(true);
    expect(
      contract.zHrRecruitingPipelineBriefInput.safeParse(
        buildPipelineBriefInput({ openingId: OPENING_ID, lang: 'en' }),
      ).success,
    ).toBe(true);

    // Board & Candidate 360 helper parity.
    expect(countPipelineCards(board)).toBe(3);
    expect(selectPipelineCards(board, 'all').map((c) => c.candidateId)).toEqual([
      CAND_1_ID,
      CAND_2_ID,
      CAND_3_ID,
    ]);
    expect(selectPipelineCards(board, 'offer').map((c) => c.candidateId)).toEqual([CAND_2_ID]);
    expect(visiblePipelineFocusFilters(board.summary, 'all')).toEqual([
      ...HR_RECRUITING_PIPELINE_FOCUS_FILTERS,
    ]);
    expect(
      HR_RECRUITING_PIPELINE_FOCUS_FILTERS.map((f) => pipelineFocusCount(board.summary, f)),
    ).toEqual([3, 1, 1, 1]);
    expect(resolveWatchFocus('offer_ready', { offerReadyCount: 0, missingOnboardingCount: 1 })).toBe(
      'missing_onboarding',
    );
    expect(getOneTapNextStage({ stage: 'applied', erasedAt: null })).toBe('screening');
    expect(getOneTapNextStage({ stage: 'screening', erasedAt: null })).toBe('interview');
    expect(getOneTapNextStage({ stage: 'interview', erasedAt: null })).toBeNull();
    expect(showsStageDwell('offer')).toBe(true);
    expect(showsStageDwell('hired')).toBe(false);
    expect(resolveDisplayOffer(detail360)).toBeNull();
    expect(
      resolveOnboardingRecord(
        {
          preboarding: makeCanonicalPreboarding({ status: 'pending' }),
          selfOnboardingInvite: makeCanonicalPreboarding({
            inviteId: SELF_ONBOARD_1_ID,
            inviteKind: 'employee_self_onboarding',
            status: 'submitted',
          }),
        },
        Date.parse(NOW_ISO),
      )?.inviteId,
    ).toBe(SELF_ONBOARD_1_ID);
    expect(
      preboardingStatusMessageKey(
        makeCanonicalPreboarding({ status: 'pending', expiresAt: '2026-12-19T08:00:00.000Z' }),
        Date.parse(NOW_ISO),
      ),
    ).toBe('hr.recruiting.preboarding.status.expired');

    // Strict owner/admin RBAC parity (member & viewer denied; 403 maps cleanly to 'forbidden').
    expect(canAccessHrRecruiting('owner')).toBe(true);
    expect(canAccessHrRecruiting('admin')).toBe(true);
    expect(canAccessHrRecruiting('member')).toBe(false);
    expect(canAccessHrRecruiting('viewer')).toBe(false);
    expect(canOpenHrOpsSubTab('owner')).toBe(true);
    expect(canOpenHrOpsSubTab('admin')).toBe(true);
    expect(canOpenHrOpsSubTab('member')).toBe(false);
    expect(canOpenHrOpsSubTab('viewer')).toBe(false);

    const forbiddenClient = {
      hr: {
        recruiting: {
          pipeline: {
            board: vi.fn().mockRejectedValue(Object.assign(new Error('Forbidden'), { status: 403 })),
          },
        },
      },
    } as unknown as LudyClient;
    const denied = await loadRecruitingPipelineBoard(
      { client: forbiddenClient, isOffline: false },
      { focus: 'all' },
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.reason).toBe('forbidden');
    }

    // All contract AI modes, offer statuses, focus modes, checks, and severities resolve cleanly.
    const tEn = createTranslator('en');
    const tVi = createTranslator('vi');
    for (const mode of contract.HR_RECRUITING_PIPELINE_AI_MODES as readonly HrRecruitingPipelineAiMode[]) {
      const k = pipelineAiModeMessageKey(mode);
      expect(tEn(k), `${mode}:en`).not.toBe(k);
      expect(tVi(k), `${mode}:vi`).not.toBe(k);
    }
    for (const status of [
      'draft',
      'approved',
      'sent',
      'accepted',
      'declined',
      'voided',
    ] satisfies readonly HrRecruitingOfferStatus[]) {
      const k = offerStatusMessageKey(status);
      expect(tEn(k), `${status}:en`).not.toBe(k);
      expect(tVi(k), `${status}:vi`).not.toBe(k);
    }
    for (const focus of HR_RECRUITING_PIPELINE_FOCUS_FILTERS) {
      const k = pipelineFocusMessageKey(focus);
      expect(tEn(k, { count: '1' }), `${focus}:en`).not.toBe(k);
      expect(tVi(k, { count: '1' }), `${focus}:vi`).not.toBe(k);
    }
    for (const sev of ['info', 'warn', 'block'] as const) {
      const k = pipelineCheckSeverityMessageKey(sev);
      expect(tEn(k), `${sev}:en`).not.toBe(k);
      expect(tVi(k), `${sev}:vi`).not.toBe(k);
    }
    expect(pipelineCheckSeverityTone('block')).toBe('danger');
  });

  it('pins Stage 46 Vy watch IDs & /hr/recruiting?... deep-links across today.ts, Web, and Mobile while keeping HR_OPS_PILLS invariant', async () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_RECRUITING_PIPELINE_WATCH_IDS).toEqual(STAGE_46_WATCHES.map((w) => w.id));

    const todaySrc = readFileSync(join(REPO_ROOT, 'modules/hr/src/today.ts'), 'utf8');
    const webWatchesSrc = readFileSync(
      join(REPO_ROOT, 'apps/app/src/lib/vy-hr-watches.ts'),
      'utf8',
    );
    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');

    for (const watch of STAGE_46_WATCHES) {
      // 1. Server today.ts emissions match exact watch ID, hrTitle key, and canonical href.
      const positions = findAllOccurrences(todaySrc, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} in today.ts`).toBe(watch.expectedEmissionsInTodayTs);
      for (const pos of positions) {
        const block = todaySrc.slice(Math.max(0, pos - 240), todaySrc.indexOf('});', pos));
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(`href: '${watch.href}'`);
      }

      // 2. Web vy-hr-watches.ts pins the exact same watch ID and canonical href.
      expect(webWatchesSrc, `web watch ${watch.id}`).toContain(`'${watch.id}': '${watch.href}'`);

      // 3. Mobile projection preserves canonical href, bucket, severity, and counts only.
      const projected = projectRecruitingPipelineTodayWatches([
        { id: watch.id, app: 'hr', count: 3, severity: 'warn', href: watch.href },
      ]);
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({
        id: watch.id,
        count: 3,
        severity: 'warn',
        bucket: watch.expectedBucketOnWarn,
        href: watch.href,
      });

      const projectedFallback = projectRecruitingPipelineTodayWatches([
        { id: watch.id, app: 'hr', count: 2, severity: 'block' },
      ]);
      expect(projectedFallback[0]).toMatchObject({
        id: watch.id,
        severity: 'critical',
        href: watch.href,
      });

      // 4. Action Feed navigation routes directly to the recruiting pill with exact focus.
      expect(
        resolveActionFeedNavigation({ id: watch.id, href: watch.href }, { canOpenTeam: true }),
      ).toEqual({
        kind: 'in-app-section',
        section: 'recruiting',
        recruitingFocus: watch.expectedFocus,
        buttonLabelKey: watch.buttonLabelKey,
      });

      // 5. Title & CTA copy resolve cleanly in both vi and en with zero dashes or #1210 violations.
      const titleKey = actionFeedItemTitleKey(watch.id);
      for (const key of [titleKey, watch.buttonLabelKey] as const) {
        const viText = tVi(key);
        const enText = tEn(key);
        expect(new Set([key, viText, enText]).size, key).toBe(3);
        expect(viText, `${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText.normalize('NFC'), `${key}:vi vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
        expect(enText.normalize('NFC'), `${key}:en vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }

    // Online watch loader merges both Stage 46 watches into Action Feed counts cleanly.
    const todayList = vi.fn().mockResolvedValue({
      items: [
        {
          id: 'hr-recruiting-sla-bottleneck',
          app: 'hr',
          count: 4,
          severity: 'warn',
          href: '/hr/recruiting?view=board&focus=bottleneck',
        },
        {
          id: 'hr-recruiting-offer-ready-to-hire',
          app: 'hr',
          count: 2,
          severity: 'block',
          href: '/hr/recruiting?view=board&stage=offer',
        },
      ],
    });
    const loaded = await loadHrTodayRecruitingWatches({
      client: { today: { list: todayList } } as unknown as LudyClient,
      isOffline: false,
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const merged = mergeActionFeedWithJobPayWatches(
      [],
      { total: 1, overdue: 0, within_7d: 1, days_8_15: 0, days_16_30: 0, attention: 0 },
      loaded.value,
    );
    expect(merged.items.map((it) => it.id)).toEqual(STAGE_46_WATCHES.map((w) => w.id));
    expect(merged.bucketCounts.total).toBe(7);
    expect(merged.bucketCounts.attention).toBe(4);
    expect(merged.bucketCounts.overdue).toBe(2);

    // Ops Pulse & Ops Command wire Stage 46 watches and focus propagation into HrRecruitingSection.
    const pulseSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsPulseSection.tsx'), 'utf8');
    const commandSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrOpsCommandView.tsx'), 'utf8');
    expect(pulseSrc).toContain('loadHrTodayRecruitingWatches');
    expect(pulseSrc).toContain("navTarget.section === 'recruiting'");
    expect(commandSrc).toContain('recruitingFocus');
    expect(commandSrc).toContain('<HrRecruitingSection');
  });

  it('suppresses VN HR_REGIONS, Art. 25 60-day cap, and BHXH/CCCD/Zalo OA copy in Global (ludy.so) mode across Mobile and Web', () => {
    const preboarding = makeCanonicalPreboarding();
    const vnFields = buildPreboardingReadiness(preboarding, false);
    const globalFields = buildPreboardingReadiness(preboarding, true);

    expect(vnFields).toHaveLength(4);
    expect(globalFields).toHaveLength(3);
    expect(globalFields.map((f) => f.labelKey)).not.toContain(
      'hr.recruiting.preboarding.field.insuranceNumber',
    );

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const translate of [tVi, tEn]) {
      const globalRendered = [
        ...globalFields.map((f) => translate(f.labelKey)),
        translate(humanDecisionBannerMessageKey(true)),
      ].join(' ');
      expect(globalRendered).not.toMatch(VN_GLOBAL_FORBIDDEN_TERMS);
    }
    expect(tVi(humanDecisionBannerMessageKey(false))).toContain('134/2025');

    // Mobile section wires Global localizationPack into both preboarding readiness & Ly banner,
    // and never renders VN HR_REGIONS or Art. 25 cap copy.
    const sectionSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrRecruitingSection.tsx'), 'utf8');
    expect(sectionSrc).toContain('buildPreboardingReadiness(');
    expect(sectionSrc).toContain('humanDecisionBannerMessageKey(');
    expect(sectionSrc).not.toContain('HR_REGIONS');
    expect(sectionSrc).not.toMatch(/Art\.\s*25|Điều\s*25/i);

    // Cross-channel Web check: Stage 46 Web handover & Engage panels gate VN Art. 25 / BHXH / CCCD / Zalo OA behind isGlobalOrg.
    const webHandoverSrc = readFileSync(
      join(REPO_ROOT, 'apps/app/src/components/hr-hire-handover-panel.tsx'),
      'utf8',
    );
    const webStage5dSrc = readFileSync(
      join(REPO_ROOT, 'apps/app/src/components/hr-recruiting-stage5d.tsx'),
      'utf8',
    );
    expect(webHandoverSrc).toContain('isGlobalOrg');
    expect(webHandoverSrc).toContain('probationNoteGlobal');
    expect(webHandoverSrc).toContain('!isGlobalOrg');
    expect(webStage5dSrc).toContain('isGlobalOrg');
  });

  it('verifies Ly 4 deterministic checks (llmCost: 0), click-only brief, and accented + unaccented #1210 Vy-only guard', () => {
    const aiStatus = makeCanonicalAiStatus();
    expect(aiStatus.llmCost).toBe(0);
    expect(aiStatus.checks.map((c) => c.code)).toEqual([...HR_RECRUITING_PIPELINE_CHECK_CODES]);
    expect(aiStatus.checks.every((c) => c.llmCost === 0)).toBe(true);

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const code of HR_RECRUITING_PIPELINE_CHECK_CODES) {
      const k = pipelineCheckMessageKey(code);
      expect(tVi(k), `${code}:vi`).not.toBe(k);
      expect(tEn(k), `${code}:en`).not.toBe(k);
    }

    const aiOffBrief = makeCanonicalBrief({
      narrative: 'Ignored AI narrative when aiUsed is false',
      deterministicNarrative: 'Deterministic 0-cost fallback summary',
      priorities: ['Action A'],
      nextActions: ['Action A', 'Action B'],
      aiUsed: false,
      aiMode: 'off',
    });
    expect(buildPipelineBriefDisplayModel(aiOffBrief)).toEqual({
      summary: 'Deterministic 0-cost fallback summary',
      priorities: ['Action A'],
      highlights: ['C3 was hired without a preboarding or self-onboarding invite.'],
      nextActions: ['Action B'],
      aiUsed: false,
      humanApprovalRequired: true,
    });

    // Click-only metered brief invariant in HrRecruitingSection.tsx (never called automatically on mount).
    const sectionSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrRecruitingSection.tsx'), 'utf8');
    expect(sectionSrc.match(/handleRunPipelineBrief\(\)/g)).toHaveLength(2);
    expect(sectionSrc).toContain('onPress={() => void handleRunPipelineBrief()}');
    expect(sectionSrc).toContain('hr.recruiting.ly.pipeline.humanNote');
    expect(sectionSrc).toContain('hr.recruiting.ly.pipeline.taintedBadge');

    // Accented + unaccented #1210 Vy-only guard across Mobile Stage 46 files.
    for (const banned of [
      'Hỏi Ly',
      'Hoi Ly',
      'Ask Ly',
      'trợ lý',
      'tro ly',
      'assistant',
      'Chatbot',
      'chat drawer',
    ]) {
      expect(banned.normalize('NFC'), banned).toMatch(VY_ONLY_FORBIDDEN);
    }
    for (const rel of STAGE_46_MOBILE_FILES) {
      const text = readFileSync(join(MOBILE_SRC, rel), 'utf8');
      const nonComment = text.replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment.normalize('NFC'), `#1210 in ${rel}`).not.toMatch(VY_ONLY_FORBIDDEN);
    }
  });

  it('enforces offline 0-RPC guard, 5-trigger gcTime: 0 cache purge (HR_RECRUITING_PIPELINE_QUERY_PREFIX), copy-once token boundary, and zero forbidden @ludy/* imports', async () => {
    // 1. Offline 0-RPC guard across all Stage 46 recruiting actions and watch loader.
    const spies = {
      board: vi.fn(),
      aiStatus: vi.fn(),
      brief: vi.fn(),
      detail360: vi.fn(),
      moveStage: vi.fn(),
      followUpQueue: vi.fn(),
      openingsList: vi.fn(),
      todayList: vi.fn(),
    };
    const offlineClient = {
      hr: {
        recruiting: {
          pipeline: {
            board: spies.board,
            aiStatus: spies.aiStatus,
            brief: spies.brief,
          },
          candidates: {
            detail360: spies.detail360,
            moveStage: spies.moveStage,
          },
          followUpQueue: spies.followUpQueue,
          openings: { list: spies.openingsList },
        },
      },
      today: { list: spies.todayList },
    } as unknown as LudyClient;
    const offlineDeps = { client: offlineClient, isOffline: true };

    const outcomes = await Promise.all([
      loadRecruitingPipelineBoard(offlineDeps, { focus: 'bottleneck', openingId: OPENING_ID }),
      loadRecruitingCandidate360(offlineDeps, CAND_1_ID),
      loadRecruitingPipelineAiStatus(offlineDeps, { openingId: OPENING_ID }),
      requestRecruitingPipelineBrief(offlineDeps, { openingId: OPENING_ID, lang: 'en' }),
      submitCandidateMoveStage(offlineDeps, {
        candidate: {
          id: CAND_1_ID,
          stage: 'applied',
          erasedAt: null,
          interviewEventId: null,
          interviewStartsAt: null,
        },
        toStage: 'screening',
      }),
      loadRecruitingFollowUpQueue(offlineDeps),
      loadRecruitingOpenings(offlineDeps),
      loadHrTodayRecruitingWatches(offlineDeps),
    ]);
    for (const outcome of outcomes) {
      expect(outcome).toEqual({ ok: false, reason: 'offline' });
    }
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, `offline 0-RPC spy ${name}`).not.toHaveBeenCalled();
    }

    // 2. 5-trigger cache purge for HR_RECRUITING_PIPELINE_QUERY_PREFIX with gcTime: 0.
    expect(HR_RECRUITING_PIPELINE_QUERY_PREFIX).toEqual(['hr', 'recruiting-pipeline']);
    expect(HR_RECRUITING_PIPELINE_GC_TIME_MS).toBe(0);
    expect(RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);

    const serverUrl = 'https://app.ludy.vn';
    const orgSlug = 'demo-org';
    const userId = EMP_1_ID;
    const scope = hrRecruitingPipelineScopeKey(serverUrl, orgSlug);

    for (const trigger of RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS) {
      const qc = new QueryClient();
      const cancelSpy = vi.spyOn(qc, 'cancelQueries');
      const keys = [
        hrRecruitingPipelineBoardQueryKey(serverUrl, orgSlug, userId, 'bottleneck', OPENING_ID),
        hrRecruitingCandidate360QueryKey(serverUrl, orgSlug, userId, CAND_1_ID),
        hrRecruitingPipelineAiStatusQueryKey(serverUrl, orgSlug, userId, OPENING_ID),
      ] as const;
      const unrelatedKey = ['other', 'keep', trigger] as const;

      for (const key of keys) {
        expect(key.slice(0, scope.length)).toEqual([...scope]);
        qc.setQueryData(key, { sensitive: true });
      }
      qc.setQueryData(unrelatedKey, { ok: true });

      expect(purgeRecruitingPipelineQueriesForTrigger(qc, trigger)).toBe(trigger);
      expect(cancelSpy).toHaveBeenCalledWith({ queryKey: HR_RECRUITING_PIPELINE_QUERY_PREFIX });
      for (const key of keys) {
        expect(qc.getQueryData(key), `${trigger}:${key.join('.')}`).toBeUndefined();
      }
      expect(qc.getQueryData(unrelatedKey), `${trigger}:unrelated`).toEqual({ ok: true });
    }

    const sharedQc = new QueryClient();
    const detailKey = hrRecruitingCandidate360QueryKey(serverUrl, orgSlug, userId, CAND_1_ID);
    sharedQc.setQueryData(detailKey, { sensitive: true });
    clearChildHrQueries(sharedQc, serverUrl, orgSlug, 'org-switch');
    expect(sharedQc.getQueryData(detailKey)).toBeUndefined();

    // 3. Section, Workspace, and Ops Command wire all 5 triggers, gcTime: 0, and copy-once boundary.
    const sectionSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrRecruitingSection.tsx'), 'utf8');
    const workspaceSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrWorkspaceScreen.tsx'), 'utf8');
    const actionsSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/recruiting-actions.ts'), 'utf8');
    for (const trigger of RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS) {
      expect(sectionSrc, `section trigger ${trigger}`).toContain(
        `purgePipelineForTrigger('${trigger}')`,
      );
      expect(workspaceSrc, `workspace trigger ${trigger}`).toContain(
        `purgeRecruitingPipelineQueriesForTrigger(qc, '${trigger}')`,
      );
    }
    expect(sectionSrc.match(/gcTime: HR_RECRUITING_PIPELINE_GC_TIME_MS/g)).toHaveLength(3);
    // Mobile never creates plaintext preboarding/self-onboarding tokens on device (stays Web copy-once).
    expect(actionsSrc).not.toContain('preboarding.create');
    expect(sectionSrc).not.toContain('preboarding.create');
    const webSheetSrc = readFileSync(
      join(REPO_ROOT, 'apps/app/src/components/hr/hr-candidate-peek-sheet.tsx'),
      'utf8',
    );
    expect(webSheetSrc).toContain('setSelfOnboardingLink(null)');
    expect(webSheetSrc).toContain('gcTime: 0');

    // 4. Zero forbidden @ludy/* workspace imports across ALL of apps/mobile/src/**.
    expect(mobileSources.length).toBeGreaterThan(100);
    let clientImportCount = 0;
    for (const { file, text } of mobileSources) {
      const imported = [
        ...text.matchAll(/(?:from|import|require)\s*\(?\s*['"](@ludy\/[^'"]+)['"]/g),
      ].map((match) => match[1] ?? '');
      clientImportCount += imported.filter((name) => name === '@ludy/client').length;
      const forbidden = imported.filter((name) => name !== '@ludy/client');
      expect(forbidden, file).toEqual([]);
    }
    expect(clientImportCount).toBeGreaterThan(0);
  });

  it('locks minHeight: 48 touch targets, semantic palette tokens, SPDX headers, zero em/en dashes, and vi/en i18n parity', () => {
    const partsSrc = readFileSync(join(MOBILE_SRC, 'ui/parts.tsx'), 'utf8');
    expect(partsSrc).toContain('minHeight: 48');

    const sectionSrc = readFileSync(join(MOBILE_SRC, 'screens/hr/HrRecruitingSection.tsx'), 'utf8');
    expect(sectionSrc).toContain('usePalette()');
    const pressables = sectionSrc.split('<Pressable').slice(1);
    expect(pressables.length).toBeGreaterThan(0);
    for (const block of pressables) {
      expect(block.slice(0, 900)).toContain('minHeight: 48');
    }
    const sectionNonComment = sectionSrc.replace(/^\s*(?:\/\/|\*).*$/gm, '');
    expect(sectionNonComment).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const rel of STAGE_46_MOBILE_FILES) {
      const src = readFileSync(join(MOBILE_SRC, rel), 'utf8');
      expect(src.split('\n')[0], `SPDX ${rel}`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `dash ${rel}`).not.toMatch(EM_OR_EN_DASH);
    }

    const dictionaries = [
      { name: 'HR_RECRUITING_MESSAGES', dict: HR_RECRUITING_MESSAGES },
      { name: 'HR_OPS_PULSE_MESSAGES', dict: HR_OPS_PULSE_MESSAGES },
    ] as const;

    for (const { name, dict } of dictionaries) {
      const viKeys = Object.keys(dict.vi).sort();
      const enKeys = Object.keys(dict.en).sort();
      expect(viKeys.length, name).toBeGreaterThan(0);
      expect(enKeys, `${name} key parity`).toEqual(viKeys);
      for (const key of viKeys) {
        const viText = (dict.vi as Record<string, string>)[key] ?? '';
        const enText = (dict.en as Record<string, string>)[key] ?? '';
        expect(viText.trim().length, `${name}.${key}:vi`).toBeGreaterThan(0);
        expect(enText.trim().length, `${name}.${key}:en`).toBeGreaterThan(0);
        expect(extractPlaceholders(enText), `${name}.${key} placeholders`).toEqual(
          extractPlaceholders(viText),
        );
        expect(viText, `${name}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
        expect(enText, `${name}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText.normalize('NFC'), `${name}.${key}:vi vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
        expect(enText.normalize('NFC'), `${name}.${key}:en vy-only`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const sampleKey of [
      'hr.recruiting.pipeline.title',
      'hr.recruiting.pipeline.focus.bottleneck',
      'hr.recruiting.ly.pipeline.heading',
      'hr.recruiting.ly.pipeline.humanNote',
      'hr.recruiting.ly.pipeline.taintedBadge',
      'hr.recruiting.ly.humanDecisionBannerGlobal',
      'hr.ops.feed.items.hr-recruiting-sla-bottleneck',
      'hr.ops.feed.items.hr-recruiting-offer-ready-to-hire',
      'hr.ops.feed.actions.openRecruitingBottleneck',
      'hr.ops.feed.actions.openRecruitingOfferReady',
    ] satisfies readonly MessageKey[]) {
      expect(tVi(sampleKey), `${sampleKey}:vi`).not.toBe(sampleKey);
      expect(tEn(sampleKey), `${sampleKey}:en`).not.toBe(sampleKey);
    }
  });
});
