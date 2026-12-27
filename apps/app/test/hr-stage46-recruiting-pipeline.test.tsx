// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-3 (#13065, docs/plan/payroll.md Section 48):
// Unit & component tests for Visual Recruiting Pipeline Board (Kanban + Table toggle),
// Slide-Over Candidate 360 PeekSheet, 1-Click Offer -> Hire -> Stage 41 Self-Onboarding
// copy-once link & plaintext token wipe, Ly 4 deterministic checks + click-only brief,
// Vy watch deep-links, Global (ludy.so) parity, #1210 Vy-only guard, and VI/EN parity.
import { QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCandidateHirePreviewResult,
  HrCandidateHireResult,
  HrCandidateView,
  HrDepartmentView,
  HrOpeningView,
  HrPreboardingInviteCreated,
  HrRecruitingCandidateDetail360Result,
  HrRecruitingPipelineAiStatusResult,
  HrRecruitingPipelineBoardResult,
  HrRecruitingPipelineBriefResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import {
  HR_RECRUITING_PIPELINE_WATCH_HREFS,
  hrRecruitingPipelineWatchHref,
  hrTodayWatchHref,
} from '../src/lib/vy-hr-watches.ts';
import { safeTodayItemPath } from '../src/lib/vy-today.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  boardFetchSpy: vi.fn(),
  moveStageSpy: vi.fn(),
  eraseSpy: vi.fn(),
  pipelineBriefSpy: vi.fn(),
  preboardingCreateSpy: vi.fn(),
  stepUpCheck: false,
  boardResult: null as HrRecruitingPipelineBoardResult | null,
  aiStatusResult: null as HrRecruitingPipelineAiStatusResult | null,
  detail360ById: new Map<string, HrRecruitingCandidateDetail360Result>(),
  candidatesList: [] as HrCandidateView[],
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      h('div', { 'data-slot': 'sheet', 'data-open': open ? 'true' : 'false' }, open ? children : null),
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      finalFocus?: unknown;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', { 'data-slot': 'sheet-header', ...rest }, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', { 'data-slot': 'sheet-title', ...rest }, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', { 'data-slot': 'sheet-description', ...rest }, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { 'data-slot': 'sheet-body', ...rest }, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
    SheetClose: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('button', { type: 'button', 'data-slot': 'sheet-close', ...rest }, children),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'demo-org' }),
  useLocation: () => ({ searchStr: '', href: '', state: {} }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useRouter: () => ({ history: { push: vi.fn() } }),
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ modules: ['hr', 'finance', 'sign', 'meetings'], aiEnabled: false }),
  oauthSignInConfig: () => null,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance', 'sign', 'meetings'],
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/toast.ts')>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      testState.toastSpy(...args);
      return actual.toast(...args);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            if (joined === 'org.get') {
              return {
                queryKey,
                queryFn: async () => ({
                  role: 'owner',
                  slug: 'demo-org',
                  localizationPack: 'vn',
                  timezone: 'Asia/Ho_Chi_Minh',
                  baseCurrency: 'VND',
                }),
              };
            }
            if (joined === 'legalEntities.list') {
              return { queryKey, queryFn: async () => ENTITIES };
            }
            if (joined === 'hr.departments.list') {
              return { queryKey, queryFn: async () => DEPARTMENTS };
            }
            if (joined === 'hr.recruiting.openings.list') {
              return { queryKey, queryFn: async () => [makeOpening()] };
            }
            if (joined === 'hr.recruiting.candidates.get') {
              const candId = (opts?.input as { candidateId?: string } | undefined)?.candidateId ?? '';
              return {
                queryKey,
                queryFn: async () =>
                  testState.detail360ById.get(candId)?.candidate ??
                  testState.candidatesList.find((c) => c.id === candId) ??
                  null,
              };
            }
            if (joined === 'hr.preboarding.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'hr.recruiting.followUpQueue.list') {
              return { queryKey, queryFn: async () => ({ items: [], adminChannelConfigured: false }) };
            }
            if (joined === 'hr.recruiting.pipeline.board') {
              return {
                queryKey,
                queryFn: async () => {
                  testState.boardFetchSpy(opts?.input);
                  return testState.boardResult;
                },
              };
            }
            if (joined === 'hr.recruiting.pipeline.aiStatus') {
              return {
                queryKey,
                queryFn: async () => testState.aiStatusResult,
              };
            }
            if (joined === 'hr.recruiting.candidates.detail360') {
              const candId = (opts?.input as { candidateId?: string } | undefined)?.candidateId ?? '';
              return {
                queryKey,
                queryFn: async () => testState.detail360ById.get(candId) ?? null,
              };
            }
            if (joined === 'hr.recruiting.interviewers.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (
              joined === 'hr.recruiting.scorecards.list' ||
              joined === 'hr.recruiting.offers.list' ||
              joined === 'hr.recruiting.interviewBookings.list' ||
              joined === 'hr.recruiting.email.list'
            ) {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'hr.recruiting.candidates.returningHistory') {
              return { queryKey, queryFn: async () => ({ returningCount: 0, previousApplications: [] }) };
            }
            if (joined === 'hr.minutesCopy.list') {
              return { queryKey, queryFn: async () => ({ items: [] }) };
            }
            if (joined === 'hr.recruiting.candidates.hirePreview') {
              return {
                queryKey,
                queryFn: async () => ({
                  candidateId: CAND_1_ID,
                  legalEntityId: LE_ID,
                  acceptedOffer: null,
                  preboarding: null,
                }),
              };
            }
            return {
              queryKey,
              queryFn: async () => null,
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: string | undefined) => unknown;
            initialPageParam: string | undefined;
            getNextPageParam: (lastPage: HrCandidateView[], allPages: HrCandidateView[][]) => string | undefined;
          }) => {
            const joined = path.join('.');
            return {
              queryKey: [...path, 'infinite', opts.input(opts.initialPageParam)],
              initialPageParam: opts.initialPageParam,
              queryFn: async () => (joined === 'hr.recruiting.candidates.list' ? testState.candidatesList : []),
              getNextPageParam: opts.getNextPageParam,
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        recruiting: {
          pipeline: {
            brief: (...args: unknown[]) => testState.pipelineBriefSpy(...args),
          },
          candidates: {
            moveStage: (...args: unknown[]) => testState.moveStageSpy(...args),
            hire: vi.fn(),
            erase: (...args: unknown[]) => testState.eraseSpy(...args),
          },
        },
        preboarding: {
          create: (...args: unknown[]) => testState.preboardingCreateSpy(...args),
        },
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) =>
      testState.stepUpCheck && e instanceof Error && e.message === 'STEP_UP_REQUIRED',
    extractRecruitingCv: vi.fn(),
  };
});

const {
  HrRecruitingLyStrip,
  HrRecruitingPipelineBoard,
  buildRecruitingPipelineSearchParams,
  nextForwardStage,
  resolveRecruitingPipelineUrlState,
} = await import('../src/components/hr/hr-recruiting-pipeline-board.tsx');
const { HrCandidatePeekSheet, isSelfOnboardingInviteActive } = await import(
  '../src/components/hr/hr-candidate-peek-sheet.tsx'
);
const { HrHireHandoverPanel } = await import('../src/components/hr-hire-handover-panel.tsx');
const { EngageInvitePanel } = await import('../src/components/hr-recruiting-stage5d.tsx');
const { CandidateCvAndConsentSummary, JobOffersPanel } = await import('../src/components/hr-recruiting-stage7f.tsx');
const { HireCandidatePanel, HrRecruitingContent, OpeningForm, buildHireDefaults } = await import(
  '../src/routes/hr-recruiting.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
// Bootstrap React 19 with `document.oninput` and `document.onchange` defined before loading `react-dom/client`
// so React attaches `input`/`change` listeners on FakeDomNode (same pattern as sales-invoice-mtt-ui.test.tsx).
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const LE_ID = '00000000-0000-7000-8000-000000004601';
const DEPT_ID = '00000000-0000-7000-8000-000000004602';
const OPENING_ID = '00000000-0000-7000-8000-000000004603';
const CAND_1_ID = '00000000-0000-7000-8000-000000004611';
const CAND_2_ID = '00000000-0000-7000-8000-000000004612';
const EMP_1_ID = '00000000-0000-7000-8000-000000004621';
const OFFER_1_ID = '00000000-0000-7000-8000-000000004631';
const NOW_ISO = '2026-12-20T08:00:00.000Z';

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Global Corp LLC',
    kind: 'company',
    taxCode: null,
    parentId: null,
    isDefault: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
];

const DEPARTMENTS: HrDepartmentView[] = [
  {
    id: DEPT_ID,
    legalEntityId: LE_ID,
    code: 'ENG',
    name: 'Engineering',
    payFunction: 'admin',
    managerUserId: null,
    managerName: null,
    archivedAt: null,
    activeEmployees: 0,
    activeBaseWageTotal: '0',
  },
];

function makeOpening(overrides: Partial<HrOpeningView> = {}): HrOpeningView {
  return {
    id: OPENING_ID,
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    title: 'Senior Product Engineer',
    departmentName: 'Engineering',
    contractType: 'indefinite',
    region: 'I',
    payFunction: 'admin',
    budgetMinWage: '4000',
    budgetMaxWage: '6000',
    requiredSkills: ['TypeScript', 'PostgreSQL'],
    publicEnabled: false,
    publicDescription: null,
    workLocation: 'Remote',
    status: 'open',
    closedAt: null,
    candidateCount: 2,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<HrCandidateView> = {}): HrCandidateView {
  return {
    id: CAND_1_ID,
    legalEntityId: LE_ID,
    openingId: OPENING_ID,
    departmentId: DEPT_ID,
    openingTitle: 'Senior Product Engineer',
    departmentName: 'Engineering',
    displayName: 'Alex Nguyen',
    email: 'alex@example.com',
    phone: '+1 555 0100',
    source: 'direct',
    sourceChannel: 'linkedin',
    stage: 'applied',
    appliedViaCareers: false,
    referredByEmployeeId: null,
    referredByEmployeeName: null,
    returningCount: 0,
    pdplConsentedAt: NOW_ISO,
    hasCv: true,
    cvFilename: 'alex-cv.pdf',
    cvSizeBytes: 120_000,
    yearsExperience: 6,
    matchedSkills: ['TypeScript'],
    expectedWage: '5000',
    agreedWage: '5200',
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
    ...overrides,
  };
}

function makeBoard(overrides: Partial<HrRecruitingPipelineBoardResult> = {}): HrRecruitingPipelineBoardResult {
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
        workLocation: 'Remote',
        budgetMinWage: '4000',
        budgetMaxWage: '6000',
        activeCandidateCount: 1,
        totalCandidateCount: 2,
      },
    ],
    summary: {
      totalCandidates: 2,
      activeCandidates: 1,
      hiredCount: 1,
      rejectedCount: 0,
      bottleneckCount: 1,
      offerReadyCount: 1,
      missingOnboardingCount: 1,
      scorecardOverdueCount: 0,
      offerExpiringSoonCount: 0,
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
            displayName: 'Alex Nguyen',
            stage: 'applied',
            source: 'direct',
            sourceChannel: 'linkedin',
            hasCv: true,
            yearsExperience: 6,
            expectedWage: '5000',
            agreedWage: '5200',
            plannedStartOn: '2027-01-05',
            appliedAt: NOW_ISO,
            stageEnteredAt: NOW_ISO,
            dwellDays: 3,
            slaBreached: false,
            scorecardCount: 2,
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
      {
        stage: 'interview',
        count: 0,
        slaBreachedCount: 1,
        cards: [],
      },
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
            displayName: 'Jamie Tran',
            stage: 'offer',
            source: 'referral',
            sourceChannel: 'referral',
            hasCv: true,
            yearsExperience: 5,
            expectedWage: '4800',
            agreedWage: '5000',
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
              offeredBaseWage: '5000',
              allowancesWage: '200',
              totalMonthlyCompensation: '5200',
              probationWage: '4500',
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
            missingOnboarding: true,
            erasedAt: null,
            updatedAt: NOW_ISO,
          },
        ],
      },
      { stage: 'hired', count: 0, slaBreachedCount: 0, cards: [] },
      { stage: 'rejected', count: 0, slaBreachedCount: 0, cards: [] },
    ],
    ...overrides,
  };
}

function makeAiStatus(overrides: Partial<HrRecruitingPipelineAiStatusResult> = {}): HrRecruitingPipelineAiStatusResult {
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
        aliases: ['C1'],
        summaryVi: '1 ứng viên ở vòng phỏng vấn quá 7 ngày.',
        summaryEn: '1 candidate has been in interview for 7+ days.',
      },
      {
        code: 'recruiting_scorecard_overdue',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['C2'],
        summaryVi: '1 buổi phỏng vấn quá 24 giờ chưa có phiếu chấm.',
        summaryEn: '1 completed interview is past 24h with no scorecard.',
      },
      {
        code: 'recruiting_offer_expiring_or_ready_to_hire',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['C2'],
        summaryVi: '1 thư mời đã đồng ý đang sẵn sàng nhận việc.',
        summaryEn: '1 accepted offer is ready to convert to hire.',
      },
      {
        code: 'recruiting_hired_missing_onboarding',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Tất cả nhân sự mới đều đã có hồ sơ tiếp nhận.',
        summaryEn: 'All recent hires have onboarding coverage.',
      },
    ],
    ...overrides,
  };
}

function makeDetail360(
  cand: HrCandidateView,
  overrides: Partial<HrRecruitingCandidateDetail360Result> = {},
): HrRecruitingCandidateDetail360Result {
  return {
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    candidate: cand,
    opening: makeOpening(),
    stageEnteredAt: NOW_ISO,
    dwellDays: 4,
    slaBreached: false,
    stageHistory: [
      {
        id: '00000000-0000-7000-8000-000000004691',
        fromStage: null,
        toStage: 'applied',
        occurredAt: '2026-12-10T08:00:00.000Z',
        exitedAt: '2026-12-14T08:00:00.000Z',
        dwellDays: 4,
        actorUserId: null,
        actorName: 'HR Admin',
      },
      {
        id: '00000000-0000-7000-8000-000000004692',
        fromStage: 'applied',
        toStage: cand.stage,
        occurredAt: '2026-12-14T08:00:00.000Z',
        exitedAt: null,
        dwellDays: 6,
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
    preboarding: null,
    selfOnboardingInvite: null,
    missingOnboarding: cand.stage === 'hired',
    hirePreview: {
      candidateId: cand.id,
      legalEntityId: LE_ID,
      probationCapApplied: true,
      acceptedOffer: null,
      preboarding: null,
    },
    ...overrides,
  };
}

function renderSsr(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(el: FakeDomNode, nextValue: string): void {
  valueSetter.call(el, nextValue);
  el.dispatchEvent({ type: 'input', bubbles: true, cancelable: true, target: el, currentTarget: el });
}

function clickNode(el: FakeDomNode): void {
  el.dispatchEvent({ type: 'click', bubbles: true, cancelable: true, defaultPrevented: false, target: el, currentTarget: el });
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('Stage 46 S46-3 Web Visual Recruiting Pipeline Board & Candidate 360 PeekSheet (#13065)', () => {
  beforeEach(() => {
    setCurrentOrg('demo-org');
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.boardFetchSpy.mockReset();
    testState.moveStageSpy.mockReset();
    testState.eraseSpy.mockReset();
    testState.pipelineBriefSpy.mockReset();
    testState.preboardingCreateSpy.mockReset();
    testState.stepUpCheck = false;
    onlineManager.setOnline(true);
    testState.boardResult = makeBoard();
    testState.aiStatusResult = makeAiStatus();
    testState.detail360ById.clear();
    testState.candidatesList = [];
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses and syncs URL query params (?view=board|table, ?focus=, ?stage=, ?candidateId=) and nextForwardStage cleanly', () => {
    expect(resolveRecruitingPipelineUrlState('')).toEqual({
      view: 'table',
      viewExplicit: false,
      focus: 'all',
      stage: '',
      candidateId: null,
    });
    expect(resolveRecruitingPipelineUrlState('?view=board&focus=bottleneck')).toEqual({
      view: 'board',
      viewExplicit: true,
      focus: 'bottleneck',
      stage: '',
      candidateId: null,
    });
    expect(resolveRecruitingPipelineUrlState('?view=board&stage=offer')).toEqual({
      view: 'board',
      viewExplicit: true,
      focus: 'all',
      stage: 'offer',
      candidateId: null,
    });
    expect(resolveRecruitingPipelineUrlState(`?focus=offer_ready&candidateId=${CAND_1_ID}`)).toEqual({
      view: 'board',
      viewExplicit: false,
      focus: 'offer_ready',
      stage: '',
      candidateId: CAND_1_ID,
    });
    expect(resolveRecruitingPipelineUrlState('?view=table&focus=missing_onboarding&candidateId=bad-id')).toEqual({
      view: 'table',
      viewExplicit: true,
      focus: 'missing_onboarding',
      stage: '',
      candidateId: null,
    });

    expect(
      buildRecruitingPipelineSearchParams('?tab=headcount_slots', {
        view: 'board',
        focus: 'bottleneck',
        stage: 'offer',
        candidateId: CAND_1_ID,
      }),
    ).toBe(`?tab=headcount_slots&view=board&focus=bottleneck&stage=offer&candidateId=${CAND_1_ID}`);

    expect(
      buildRecruitingPipelineSearchParams(`?view=board&focus=bottleneck&stage=offer&candidateId=${CAND_1_ID}`, {
        focus: 'all',
        stage: '',
        candidateId: null,
      }),
    ).toBe('?view=board');

    expect(nextForwardStage('applied')).toBe('screening');
    expect(nextForwardStage('screening')).toBe('interview');
    expect(nextForwardStage('interview')).toBe('offer');
    expect(nextForwardStage('offer')).toBeNull();
    expect(nextForwardStage('hired')).toBeNull();
    expect(nextForwardStage('rejected')).toBeNull();
  });

  it('registers Stage 46 Vy watch deep-links in vy-hr-watches.ts validated through safeHrHref', () => {
    expect(HR_RECRUITING_PIPELINE_WATCH_HREFS).toEqual({
      'hr-recruiting-sla-bottleneck': '/hr/recruiting?view=board&focus=bottleneck',
      'hr-recruiting-offer-ready-to-hire': '/hr/recruiting?view=board&stage=offer',
    });
    expect(hrRecruitingPipelineWatchHref('hr-recruiting-sla-bottleneck')).toBe(
      '/hr/recruiting?view=board&focus=bottleneck',
    );
    expect(hrRecruitingPipelineWatchHref('hr-recruiting-offer-ready-to-hire')).toBe(
      '/hr/recruiting?view=board&stage=offer',
    );
    expect(hrRecruitingPipelineWatchHref('unknown-watch')).toBeNull();

    expect(hrTodayWatchHref('hr-recruiting-sla-bottleneck')).toBe(
      '/hr/recruiting?view=board&focus=bottleneck',
    );
    expect(hrTodayWatchHref('hr-recruiting-offer-ready-to-hire')).toBe(
      '/hr/recruiting?view=board&stage=offer',
    );

    expect(
      safeTodayItemPath('acme', {
        app: 'hr',
        id: 'hr-recruiting-sla-bottleneck',
        href: '/hr/recruiting?view=board&focus=bottleneck',
      }),
    ).toBe('/acme/hr/recruiting?view=board&focus=bottleneck');
    expect(
      safeTodayItemPath('acme', {
        app: 'hr',
        id: 'hr-recruiting-offer-ready-to-hire',
        href: '/hr/recruiting?view=board&stage=offer',
      }),
    ).toBe('/acme/hr/recruiting?view=board&stage=offer');
  });

  it('renders 6-column Kanban board with dwell/SLA/scorecard/offer badges and executes 1-click stage advance', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);
      const onSelectCandidate = vi.fn();
      const onFocusChange = vi.fn();
      testState.moveStageSpy.mockResolvedValue({ candidateId: CAND_1_ID, stage: 'screening' });

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingPipelineBoard
                isManager={true}
                focus="all"
                stageHighlight=""
                selectedCandidateId={null}
                onFocusChange={onFocusChange}
                onClearStageHighlight={() => undefined}
                onSelectCandidate={onSelectCandidate}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector(`[data-testid="hr-kanban-card-${CAND_1_ID}"]`) !== null,
        'Kanban board cards rendered',
      );

      for (const stage of ['applied', 'screening', 'interview', 'offer', 'hired', 'rejected']) {
        expect(container.querySelector(`[data-testid="hr-kanban-col-${stage}"]`)).not.toBeNull();
      }
      const cardNode = container.querySelector(`[data-testid="hr-kanban-card-${CAND_1_ID}"]`)!;
      expect(cardNode.getAttribute('data-peek-row')).toBe(CAND_1_ID);
      expect(container.textContent).toContain('Alex Nguyen');
      expect(container.textContent).toContain('Jamie Tran');
      expect(container.textContent).toContain('SLA >= 7d');
      expect(container.textContent).toContain('Ready to hire');
      expect(container.textContent).toContain('Scorecard overdue');
      expect(container.textContent).toContain('Missing onboarding');

      const openBtn = container.querySelector(`[data-testid="hr-kanban-open-${CAND_1_ID}"]`)!;
      expect(openBtn.getAttribute('data-peek-trigger')).toBe(CAND_1_ID);
      await act(async () => {
        clickNode(openBtn);
      });
      expect(onSelectCandidate).toHaveBeenCalledWith(CAND_1_ID, openBtn);

      const advanceBtn = container.querySelector(`[data-testid="hr-kanban-advance-${CAND_1_ID}"]`)!;
      await act(async () => {
        clickNode(advanceBtn);
      });
      expect(testState.moveStageSpy).toHaveBeenCalledWith({
        candidateId: CAND_1_ID,
        toStage: 'screening',
      });

      const bottleneckBtn = container.querySelector('[data-testid="hr-pipeline-focus-bottleneck"]')!;
      await act(async () => {
        clickNode(bottleneckBtn);
      });
      expect(onFocusChange).toHaveBeenCalledWith('bottleneck');
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('debounces rapid board search typing into a single server request while keeping previous data visible', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      (globalThis.document as unknown as Record<string, unknown>).oninput = null;
      (globalThis.document as unknown as Record<string, unknown>).onchange = null;
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingPipelineBoard
                isManager={true}
                focus="all"
                stageHighlight=""
                selectedCandidateId={null}
                onFocusChange={() => undefined}
                onClearStageHighlight={() => undefined}
                onSelectCandidate={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector(`[data-testid="hr-kanban-card-${CAND_1_ID}"]`) !== null,
        'Initial Kanban board loaded',
      );
      expect(testState.boardFetchSpy).toHaveBeenCalledTimes(1);
      testState.boardFetchSpy.mockClear();

      vi.useFakeTimers();
      try {
        const searchInput = container.querySelector('[data-testid="hr-pipeline-search"]')!;
        await act(async () => {
          typeInput(searchInput, 'A');
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
          typeInput(searchInput, 'Al');
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(100);
          typeInput(searchInput, 'Alex');
        });

        // Rapid keystrokes MUST NOT trigger per-keystroke requests or drop the board
        expect(testState.boardFetchSpy).not.toHaveBeenCalled();
        expect(container.querySelector(`[data-testid="hr-kanban-card-${CAND_1_ID}"]`)).not.toBeNull();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(testState.boardFetchSpy).toHaveBeenCalledTimes(1);
        expect(testState.boardFetchSpy).toHaveBeenCalledWith({
          focus: 'all',
          search: 'Alex',
        });
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('renders Ly 4 deterministic checks at 0 AI cost and invokes metered brief strictly on explicit click with AI-off fallback', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);
      const briefRes: HrRecruitingPipelineBriefResult = {
        orgContext: testState.aiStatusResult!.orgContext,
        openingId: null,
        checks: testState.aiStatusResult!.checks,
        narrative: 'Deterministic summary: 1 offer ready to hire.',
        priorities: ['Convert accepted offer for C2.'],
        highlights: ['Scorecard overdue for C2.'],
        nextActions: ['Open Offer tab and complete hire.'],
        deterministicNarrative: 'Deterministic summary: 1 offer ready to hire.',
        aiUsed: false,
        llmCost: 0,
        aiMode: 'off',
        fallbackReason: 'off',
        ai: { ok: false, reason: 'off' },
        generatedAt: NOW_ISO,
        tainted: true,
        humanApprovalRequired: true,
      };
      testState.pipelineBriefSpy.mockResolvedValue(briefRes);

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingLyStrip isManager={true} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-ly-checks"]') !== null,
        'Ly 4 deterministic checks rendered',
      );
      expect(testState.pipelineBriefSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="hr-pipeline-ly-check-recruiting_stage_sla_bottleneck"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-pipeline-ly-check-recruiting_scorecard_overdue"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-pipeline-ly-check-recruiting_offer_expiring_or_ready_to_hire"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-pipeline-ly-check-recruiting_hired_missing_onboarding"]')).not.toBeNull();

      const briefBtn = container.querySelector('[data-testid="hr-pipeline-ly-brief-btn"]')!;
      await act(async () => {
        clickNode(briefBtn);
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-ly-brief-result"]') !== null,
        'Ly pipeline brief result rendered',
      );
      expect(testState.pipelineBriefSpy).toHaveBeenCalledTimes(1);
      expect(testState.pipelineBriefSpy).toHaveBeenCalledWith({ lang: 'en', withAi: true });
      expect(container.textContent).toContain('Deterministic summary: 1 offer ready to hire.');
      expect(container.querySelector('[data-testid="hr-pipeline-ly-brief-mode"]')?.textContent).toContain('0 AI cost');
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('opens HrCandidatePeekSheet with 4 tabs, stage history, Prev/Next nav, and wipes Stage 41 self-onboarding plaintext token on switch, close, and unmount', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const cand1 = makeCandidate({ id: CAND_1_ID, displayName: 'Alex Nguyen', stage: 'hired', hiredEmployeeId: EMP_1_ID, hiredAt: NOW_ISO });
      const cand2 = makeCandidate({ id: CAND_2_ID, displayName: 'Jamie Tran', stage: 'offer' });
      testState.detail360ById.set(CAND_1_ID, makeDetail360(cand1));
      testState.detail360ById.set(CAND_2_ID, makeDetail360(cand2));

      const secretInvite: HrPreboardingInviteCreated = {
        inviteId: '00000000-0000-7000-8000-000000004699',
        token: 'secret-stage41-token-xyz-1234567890',
        path: '/-/preboard#secret-stage41-token-xyz-1234567890',
        expiresAt: '2026-12-27T08:00:00.000Z',
        status: 'pending',
      };
      testState.preboardingCreateSpy.mockResolvedValue(secretInvite);

      const stepSpy = vi.fn();
      const renderSheet = (opts: { open: boolean; candidateId: string; candidate: HrCandidateView }) => (
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrCandidatePeekSheet
              open={opts.open}
              candidateId={opts.candidateId}
              candidate={opts.candidate}
              openings={[makeOpening()]}
              departments={DEPARTMENTS}
              owner={true}
              isGlobalOrg={false}
              localToday="2026-12-20"
              peek={{
                peekId: 'test-peek',
                activeIndex: 0,
                total: 2,
                canPrevious: false,
                canNext: true,
                step: stepSpy,
              }}
              onClose={() => undefined}
              renderHirePanel={({ onHired }) => (
                <button
                  type="button"
                  data-testid="mock-trigger-hire"
                  onClick={() =>
                    onHired({
                      candidateId: opts.candidateId,
                      employeeId: EMP_1_ID,
                      employmentId: '00000000-0000-7000-8000-000000004622',
                      legalEntityId: LE_ID,
                      stage: 'hired',
                      hiredAt: NOW_ISO,
                      syncedFromOfferId: OFFER_1_ID,
                      syncedPreboardingInviteId: null,
                    } satisfies HrCandidateHireResult)
                  }
                >
                  Mock Hire
                </button>
              )}
            />
          </I18nProvider>
        </QueryClientProvider>
      );

      setActiveLocale('en');
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: cand1 }));
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-stage-history"]') !== null,
        'Candidate 360 stage history rendered',
      );

      // Verify Prev/Next header nav
      const nextBtn = container.querySelector('[data-testid="peek-next-btn"]')!;
      await act(async () => {
        clickNode(nextBtn);
      });
      expect(stepSpy).toHaveBeenCalledWith(1);

      // Switch to Hire & Self-Onboarding tab -> inactive sections stay mounted (hidden) so unsaved drafts survive tab switches
      const hireTab = container.querySelector('[data-testid="hr-candidate-peek-tab-hire"]')!;
      await act(async () => {
        clickNode(hireTab);
      });
      const overviewSection = container.querySelector('[data-testid="hr-candidate-peek-section-overview"]');
      const hireSection = container.querySelector('[data-testid="hr-candidate-peek-section-hire"]');
      expect(overviewSection).not.toBeNull();
      expect(overviewSection?.className).toContain('hidden');
      expect(overviewSection?.getAttribute('aria-hidden')).toBe('true');
      expect(hireSection).not.toBeNull();
      expect(hireSection?.className).not.toContain('hidden');
      expect(hireSection?.getAttribute('aria-hidden')).toBeNull();

      // Create Stage 41 Self-Onboarding Magic Link
      const createBtn = container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]')!;
      await act(async () => {
        clickNode(createBtn);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]') !== null,
        'Copy-once self-onboarding link rendered',
      );
      expect(testState.preboardingCreateSpy).toHaveBeenCalledWith({
        employeeId: EMP_1_ID,
        inviteKind: 'employee_self_onboarding',
      });
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')?.textContent).toContain(
        '/-/preboard#secret-stage41-token-xyz-1234567890',
      );

      // 1. Switch candidate -> plaintext token MUST be wiped immediately
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_2_ID, candidate: cand2 }));
      });
      expect(container.textContent).not.toContain('secret-stage41-token-xyz-1234567890');

      // Switch back to cand1 -> token remains wiped (copy-once!)
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: cand1 }));
      });
      expect(container.textContent).not.toContain('secret-stage41-token-xyz-1234567890');

      // Create again, then close & reopen sheet -> token MUST be wiped immediately
      const createBtn2 = container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]')!;
      await act(async () => {
        clickNode(createBtn2);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]') !== null,
        'Second self-onboarding link rendered',
      );
      await act(async () => {
        root.render(renderSheet({ open: false, candidateId: CAND_1_ID, candidate: cand1 }));
      });
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: cand1 }));
      });
      expect(container.textContent).not.toContain('secret-stage41-token-xyz-1234567890');
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('resets nested offer form state when stepping from Candidate A to Candidate B', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const candA = makeCandidate({ id: CAND_1_ID, displayName: 'Candidate A', stage: 'interview' });
      const candB = makeCandidate({ id: CAND_2_ID, displayName: 'Candidate B', stage: 'offer' });
      testState.detail360ById.set(CAND_1_ID, makeDetail360(candA));
      testState.detail360ById.set(CAND_2_ID, makeDetail360(candB));

      const renderSheet = (cand: HrCandidateView) => (
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrCandidatePeekSheet
              open={true}
              candidateId={cand.id}
              candidate={cand}
              openings={[makeOpening()]}
              departments={DEPARTMENTS}
              owner={true}
              isGlobalOrg={false}
              localToday="2026-12-20"
              onClose={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>
      );

      setActiveLocale('en');
      await act(async () => {
        root.render(renderSheet(candA));
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-offer-new"]') !== null,
        'Offer new button rendered for Candidate A',
      );

      // Open offer draft form on Candidate A
      const newOfferBtn = container.querySelector('[data-testid="hr-offer-new"]')!;
      await act(async () => {
        clickNode(newOfferBtn);
      });
      expect(container.querySelector('[data-testid="hr-offer-form"]')).not.toBeNull();

      // Step to Candidate B -> nested offer form MUST reset/close cleanly
      await act(async () => {
        root.render(renderSheet(candB));
      });
      expect(container.querySelector('[data-testid="hr-offer-form"]')).toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('allows re-creating a self-onboarding link when the prior invite is revoked, rejected, or expired', async () => {
    const nowMs = Date.parse('2026-12-26T08:00:00.000Z');
    expect(isSelfOnboardingInviteActive(null, nowMs)).toBe(false);
    expect(
      isSelfOnboardingInviteActive({ status: 'pending', expiresAt: '2026-12-27T08:00:00.000Z' }, nowMs),
    ).toBe(true);
    expect(
      isSelfOnboardingInviteActive({ status: 'pending', expiresAt: '2026-12-25T08:00:00.000Z' }, nowMs),
    ).toBe(false);
    expect(
      isSelfOnboardingInviteActive({ status: 'revoked', expiresAt: '2026-12-27T08:00:00.000Z' }, nowMs),
    ).toBe(false);
    expect(
      isSelfOnboardingInviteActive({ status: 'rejected', expiresAt: '2026-12-27T08:00:00.000Z' }, nowMs),
    ).toBe(false);
    expect(
      isSelfOnboardingInviteActive({ status: 'submitted', expiresAt: '2026-12-20T08:00:00.000Z' }, nowMs),
    ).toBe(true);
    expect(
      isSelfOnboardingInviteActive({ status: 'approved', expiresAt: '2026-12-20T08:00:00.000Z' }, nowMs),
    ).toBe(true);

    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const candRevoked = makeCandidate({
        id: CAND_1_ID,
        displayName: 'Revoked Invite Hire',
        stage: 'hired',
        hiredEmployeeId: EMP_1_ID,
        hiredAt: NOW_ISO,
      });
      const candExpired = makeCandidate({
        id: CAND_2_ID,
        displayName: 'Expired Invite Hire',
        stage: 'hired',
        hiredEmployeeId: EMP_1_ID,
        hiredAt: NOW_ISO,
      });

      testState.detail360ById.set(CAND_1_ID, {
        ...makeDetail360(candRevoked),
        selfOnboardingInvite: {
          inviteId: '00000000-0000-7000-8000-000000004691',
          inviteKind: 'employee_self_onboarding',
          status: 'revoked',
          linkedEmployeeId: EMP_1_ID,
          expectedStartDate: null,
          expiresAt: '2099-01-01T00:00:00.000Z',
          submittedAt: null,
          reviewedAt: null,
          pdplConsented: false,
          bankCode: null,
          hasNationalId: false,
          hasTaxCode: false,
          hasBankAccount: false,
          hasInsuranceNumber: false,
          dependentsCount: 0,
        },
      });
      testState.detail360ById.set(CAND_2_ID, {
        ...makeDetail360(candExpired),
        selfOnboardingInvite: {
          inviteId: '00000000-0000-7000-8000-000000004692',
          inviteKind: 'employee_self_onboarding',
          status: 'pending',
          linkedEmployeeId: EMP_1_ID,
          expectedStartDate: null,
          expiresAt: '2020-01-01T00:00:00.000Z',
          submittedAt: null,
          reviewedAt: null,
          pdplConsented: false,
          bankCode: null,
          hasNationalId: false,
          hasTaxCode: false,
          hasBankAccount: false,
          hasInsuranceNumber: false,
          dependentsCount: 0,
        },
      });

      setActiveLocale('en');
      // 1. Revoked invite -> no active badge, create button available
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrCandidatePeekSheet
                open={true}
                candidateId={CAND_1_ID}
                candidate={candRevoked}
                openings={[makeOpening()]}
                departments={DEPARTMENTS}
                owner={true}
                isGlobalOrg={false}
                onClose={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]') !== null,
        'Self-onboarding create button rendered for revoked invite',
      );
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-active"]')).toBeNull();

      // 2. Expired pending invite -> no active badge, create button available
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrCandidatePeekSheet
                open={true}
                candidateId={CAND_2_ID}
                candidate={candExpired}
                openings={[makeOpening()]}
                departments={DEPARTMENTS}
                owner={true}
                isGlobalOrg={false}
                onClose={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]') !== null,
        'Self-onboarding create button rendered for expired pending invite',
      );
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-active"]')).toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('keeps Candidate 360 PeekSheet open and preserves copy-once link when refetch drops candidate from filtered board, syncs URL on Prev/Next, and clears stage filter on focus switch', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const loc = {
        origin: 'http://localhost:5173',
        pathname: '/demo-org/hr/recruiting',
        search: '?view=board&stage=offer',
        hash: '',
      };
      vi.stubGlobal('location', loc);
      vi.stubGlobal('history', {
        state: null,
        replaceState: (_state: unknown, _title: string, url: string) => {
          const qIdx = url.indexOf('?');
          loc.search = qIdx >= 0 ? url.slice(qIdx) : '';
        },
      });

      const cand1 = makeCandidate({
        id: CAND_1_ID,
        displayName: 'Hired Missing One',
        stage: 'hired',
        hiredEmployeeId: EMP_1_ID,
        hiredAt: NOW_ISO,
      });
      const cand2 = makeCandidate({
        id: CAND_2_ID,
        displayName: 'Hired Missing Two',
        stage: 'hired',
        hiredEmployeeId: '00000000-0000-7000-8000-000000004629',
        hiredAt: NOW_ISO,
      });
      testState.candidatesList = [cand1, cand2];
      testState.detail360ById.set(CAND_1_ID, makeDetail360(cand1));
      testState.detail360ById.set(CAND_2_ID, makeDetail360(cand2));

      const card1: HrRecruitingPipelineBoardResult['columns'][number]['cards'][number] = {
        candidateId: CAND_1_ID,
        legalEntityId: LE_ID,
        openingId: OPENING_ID,
        openingTitle: 'Senior Product Engineer',
        departmentId: DEPT_ID,
        departmentName: 'Engineering',
        displayName: 'Hired Missing One',
        stage: 'hired',
        source: 'direct',
        sourceChannel: null,
        hasCv: false,
        yearsExperience: 4,
        expectedWage: '5000',
        agreedWage: '5000',
        plannedStartOn: null,
        appliedAt: NOW_ISO,
        stageEnteredAt: NOW_ISO,
        dwellDays: 1,
        slaBreached: false,
        scorecardCount: 0,
        avgScore: null,
        latestRecommendation: null,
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
      };
      const card2 = {
        ...card1,
        candidateId: CAND_2_ID,
        displayName: 'Hired Missing Two',
        hiredEmployeeId: '00000000-0000-7000-8000-000000004629',
      };

      const buildMissingBoard = (cards: typeof card1[]) =>
        makeBoard({
          focus: 'missing_onboarding',
          columns: [
            { stage: 'applied', count: 0, slaBreachedCount: 0, cards: [] },
            { stage: 'screening', count: 0, slaBreachedCount: 0, cards: [] },
            { stage: 'interview', count: 0, slaBreachedCount: 0, cards: [] },
            { stage: 'offer', count: 0, slaBreachedCount: 0, cards: [] },
            { stage: 'hired', count: cards.length, slaBreachedCount: 0, cards },
            { stage: 'rejected', count: 0, slaBreachedCount: 0, cards: [] },
          ],
        });

      testState.boardResult = buildMissingBoard([card1, card2]);

      testState.preboardingCreateSpy.mockImplementation(async () => {
        // Simulate server removing card1 from focus=missing_onboarding on refetch while card2 remains!
        testState.boardResult = buildMissingBoard([card2]);
        return {
          inviteId: '00000000-0000-7000-8000-000000004698',
          token: 'secret-route-level-token-999888777',
          path: '/-/preboard#secret-route-level-token-999888777',
          expiresAt: '2026-12-27T08:00:00.000Z',
          status: 'pending',
        } satisfies HrPreboardingInviteCreated;
      });

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingContent />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-stage-highlight"]') !== null,
        'Initial ?stage=offer highlight banner rendered',
      );

      // 1. Switching focus from ?stage=offer to missing_onboarding clears stage filter & banner
      const missingFocusBtn = container.querySelector('[data-testid="hr-pipeline-focus-missing_onboarding"]')!;
      await act(async () => {
        clickNode(missingFocusBtn);
      });
      await waitUntil(
        () => container.querySelector(`[data-testid="hr-kanban-open-${CAND_1_ID}"]`) !== null,
        'Missing onboarding board cards rendered after clearing stage filter',
      );
      expect(container.querySelector('[data-testid="hr-pipeline-stage-highlight"]')).toBeNull();
      expect(loc.search).not.toContain('stage=offer');

      // 2. Open Candidate 1 -> URL syncs ?candidateId=CAND_1_ID
      const openCard1 = container.querySelector(`[data-testid="hr-kanban-open-${CAND_1_ID}"]`)!;
      await act(async () => {
        clickNode(openCard1);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-detail"]') !== null,
        'Route-level Candidate 360 PeekSheet opened',
      );
      expect(loc.search).toContain(`candidateId=${CAND_1_ID}`);

      // 3. Step Next -> URL updates to ?candidateId=CAND_2_ID, then Prev back to CAND_1_ID
      const nextBtn = container.querySelector('[data-testid="peek-next-btn"]')!;
      await act(async () => {
        clickNode(nextBtn);
      });
      await waitUntil(() => loc.search.includes(`candidateId=${CAND_2_ID}`), 'URL synced to CAND_2_ID on Next');
      const prevBtn = container.querySelector('[data-testid="peek-prev-btn"]')!;
      await act(async () => {
        clickNode(prevBtn);
      });
      await waitUntil(() => loc.search.includes(`candidateId=${CAND_1_ID}`), 'URL synced back to CAND_1_ID on Prev');

      // 4. Create self-onboarding link -> board refetch drops CAND_1_ID while CAND_2_ID stays,
      //    yet PeekSheet MUST stay open and keep the copy-once link visible!
      const createBtn = container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]')!;
      await act(async () => {
        clickNode(createBtn);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]') !== null,
        'Copy-once self-onboarding link rendered in route-level PeekSheet',
      );
      // Wait for the board refetch dropping CAND_1_ID to finish
      await waitUntil(
        () => container.querySelector(`[data-testid="hr-kanban-card-${CAND_1_ID}"]`) === null,
        'Board refetch removed CAND_1_ID from missing_onboarding column',
      );
      expect(container.querySelector('[data-testid="hr-candidate-detail"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')?.textContent).toContain(
        '/-/preboard#secret-route-level-token-999888777',
      );
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('targets the original candidate when an offline-paused move resumes after stepping to B, and clears step-up erase errors across A-to-B switches', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const candA = makeCandidate({ id: CAND_1_ID, displayName: 'Candidate A', stage: 'applied' });
      const candB = makeCandidate({ id: CAND_2_ID, displayName: 'Candidate B', stage: 'applied' });
      testState.detail360ById.set(CAND_1_ID, makeDetail360(candA));
      testState.detail360ById.set(CAND_2_ID, makeDetail360(candB));
      testState.moveStageSpy.mockResolvedValue({ candidateId: CAND_1_ID, stage: 'screening' });

      const renderSheet = (cand: HrCandidateView) => (
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrCandidatePeekSheet
              open={true}
              candidateId={cand.id}
              candidate={cand}
              openings={[makeOpening()]}
              departments={DEPARTMENTS}
              owner={true}
              isGlobalOrg={false}
              onClose={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>
      );

      // 1. Offline pause on A -> step to B -> resume online: moveStage MUST execute with A's id (never B's)
      setActiveLocale('en');
      await act(async () => {
        root.render(renderSheet(candA));
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-stage-screening"]') !== null,
        'Stage button rendered for A',
      );
      onlineManager.setOnline(false);
      const moveBtnA = container.querySelector('[data-testid="hr-stage-screening"]')!;
      await act(async () => {
        clickNode(moveBtnA);
      });
      expect(testState.moveStageSpy).not.toHaveBeenCalled();

      // Step to B while paused
      await act(async () => {
        root.render(renderSheet(candB));
      });

      // Reconnect -> paused mutation resumes with A's candidateId
      await act(async () => {
        onlineManager.setOnline(true);
      });
      await waitUntil(() => testState.moveStageSpy.mock.calls.length === 1, 'Paused moveStage resumed');
      expect(testState.moveStageSpy).toHaveBeenCalledWith({
        candidateId: CAND_1_ID,
        toStage: 'screening',
      });

      // 2. Step-up erase error on rejected Candidate A MUST NOT carry over onto rejected Candidate B
      const rejA = makeCandidate({ id: CAND_1_ID, displayName: 'Rejected A', stage: 'rejected' });
      const rejB = makeCandidate({ id: CAND_2_ID, displayName: 'Rejected B', stage: 'rejected' });
      testState.detail360ById.set(CAND_1_ID, makeDetail360(rejA));
      testState.detail360ById.set(CAND_2_ID, makeDetail360(rejB));
      testState.stepUpCheck = true;
      testState.eraseSpy.mockRejectedValue(new Error('STEP_UP_REQUIRED'));

      await act(async () => {
        root.render(renderSheet(rejA));
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-erase-ask"]') !== null,
        'Erase button rendered for Rejected A',
      );
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-candidate-erase-ask"]')!);
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-candidate-erase-confirm"]')!);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="step-up-prompt"]') !== null || container.textContent.includes('Confirm permanent erasure'),
        'Erase triggered on Rejected A',
      );
      expect(testState.eraseSpy).toHaveBeenCalledWith({ candidateId: CAND_1_ID });

      // Step to Rejected B and open erase confirmation -> A's step-up error MUST be gone
      await act(async () => {
        root.render(renderSheet(rejB));
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-erase-ask"]') !== null,
        'Erase button rendered for Rejected B',
      );
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-candidate-erase-ask"]')!);
      });
      expect(container.querySelector('[data-testid="step-up-prompt"]')).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      await dom.teardownScopedDom();
    }
  });

  it('does not mark preboarding as synced when submitted dossier is unlinked to the hired employee', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const hiredUnsynced = makeCandidate({
        id: CAND_1_ID,
        displayName: 'Hired Unsynced',
        stage: 'hired',
        hiredEmployeeId: EMP_1_ID,
        hiredAt: NOW_ISO,
      });
      testState.detail360ById.set(CAND_1_ID, {
        ...makeDetail360(hiredUnsynced),
        preboarding: {
          inviteId: '00000000-0000-7000-8000-000000004677',
          inviteKind: 'candidate',
          status: 'submitted',
          linkedEmployeeId: null,
          expectedStartDate: null,
          expiresAt: '2026-12-27T08:00:00.000Z',
          submittedAt: NOW_ISO,
          reviewedAt: null,
          pdplConsented: true,
          bankCode: null,
          hasNationalId: true,
          hasTaxCode: false,
          hasBankAccount: false,
          hasInsuranceNumber: false,
          dependentsCount: 0,
        },
        selfOnboardingInvite: null,
      });

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrCandidatePeekSheet
                open={true}
                candidateId={CAND_1_ID}
                candidate={hiredUnsynced}
                openings={[makeOpening()]}
                departments={DEPARTMENTS}
                owner={true}
                isGlobalOrg={false}
                onClose={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]') !== null,
        'Create self-onboarding link remains available when preboarding dossier was not synced to employee',
      );
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-synced"]')).toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('syncs same-route Vy Watch URL deep-link updates (focus -> stage -> candidateId) in place without remounting HrRecruitingContent', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const loc = {
        origin: 'http://localhost:5173',
        pathname: '/demo-org/hr/recruiting',
        search: '?view=board&focus=bottleneck',
        hash: '',
      };
      vi.stubGlobal('location', loc);
      vi.stubGlobal('history', {
        state: null,
        replaceState: (_state: unknown, _title: string, url: string) => {
          const qIdx = url.indexOf('?');
          loc.search = qIdx >= 0 ? url.slice(qIdx) : '';
        },
      });

      const cand1 = makeCandidate({ id: CAND_1_ID, displayName: 'Watch Target Candidate', stage: 'offer' });
      testState.candidatesList = [cand1];
      testState.detail360ById.set(CAND_1_ID, makeDetail360(cand1));

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      setActiveLocale('en');
      // 1. Initial Vy watch URL: ?view=board&focus=bottleneck
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingContent urlSearch="?view=board&focus=bottleneck" navKey="nav-1" />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () =>
          container.querySelector('[data-testid="hr-pipeline-focus-bottleneck"]')?.getAttribute('aria-pressed') ===
          'true',
        'Initial bottleneck focus active from urlSearch',
      );
      expect(container.querySelector('[data-testid="hr-pipeline-stage-highlight"]')).toBeNull();

      // 2. Same-route Vy watch click: ?view=board&stage=offer (must update in place!)
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingContent urlSearch="?view=board&stage=offer" navKey="nav-2" />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-stage-highlight"]') !== null,
        'Stage highlight banner appeared on same-route Vy watch navigation',
      );
      expect(
        container.querySelector('[data-testid="hr-pipeline-focus-all"]')?.getAttribute('aria-pressed'),
      ).toBe('true');

      // 3. Same-route deep link with ?candidateId= -> opens Candidate 360 PeekSheet without peekResetKey wiping it
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingContent
                urlSearch={`?view=board&focus=bottleneck&candidateId=${CAND_1_ID}`}
                navKey="nav-3"
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-detail"]') !== null,
        'Candidate 360 PeekSheet opened on same-route candidateId navigation',
      );
      expect(
        container.querySelector('[data-testid="hr-pipeline-focus-bottleneck"]')?.getAttribute('aria-pressed'),
      ).toBe('true');
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('exposes Opening selector and Clear filters control directly in Board view toolbar', async () => {
    const dom = createScopedDomHarness();
    try {
      const body = dom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const { createRoot } = await import('react-dom/client');
      const root = createRoot(container as unknown as Element);
      dom.setMountedRoot(root);

      const onSelectOpeningId = vi.fn();
      const onClearFilters = vi.fn();
      const openings = [makeOpening()];

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingPipelineBoard
                isManager={true}
                openings={openings}
                openingId={OPENING_ID}
                onSelectOpeningId={onSelectOpeningId}
                onClearFilters={onClearFilters}
                focus="all"
                stageHighlight=""
                selectedCandidateId={null}
                onFocusChange={() => undefined}
                onClearStageHighlight={() => undefined}
                onSelectCandidate={() => undefined}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-opening-filter"]') !== null,
        'Board view opening selector rendered',
      );
      const clearBtn = container.querySelector('[data-testid="hr-pipeline-clear-filters"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clickNode(clearBtn!);
      });
      expect(onClearFilters).toHaveBeenCalledTimes(1);
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('enforces Global Mode (ludy.so) parity: hides HR_REGIONS I..IV, Art. 25 60-day cap, BHXH/CCCD/Zalo OA copy, and uses org localToday', () => {
    const cand = makeCandidate({ stage: 'offer', plannedStartOn: null });
    const opening = makeOpening();

    // 1. buildHireDefaults respects org localToday
    expect(buildHireDefaults(cand, opening, '2026-12-25').effectiveFrom).toBe('2026-12-25');

    // 2. OpeningForm hides HR_REGIONS I..IV on Global orgs
    const vnOpeningHtml = renderSsr(
      <OpeningForm departments={DEPARTMENTS} entities={ENTITIES} isGlobalOrg={false} onClose={() => undefined} />,
      'en',
    );
    const globalOpeningHtml = renderSsr(
      <OpeningForm departments={DEPARTMENTS} entities={ENTITIES} isGlobalOrg={true} onClose={() => undefined} />,
      'en',
    );
    expect(vnOpeningHtml).toContain('id="hr-open-region"');
    expect(globalOpeningHtml).not.toContain('id="hr-open-region"');

    // 3. HireCandidatePanel hides HR_REGIONS I..IV on Global orgs
    const vnHireHtml = renderSsr(
      <HireCandidatePanel candidate={cand} opening={opening} departments={DEPARTMENTS} isGlobalOrg={false} localToday="2026-12-25" />,
      'en',
    );
    const globalHireHtml = renderSsr(
      <HireCandidatePanel candidate={cand} opening={opening} departments={DEPARTMENTS} isGlobalOrg={true} localToday="2026-12-25" />,
      'en',
    );
    expect(vnHireHtml).toContain('id="hr-hire-region"');
    expect(globalHireHtml).not.toContain('id="hr-hire-region"');

    // 4. HrHireHandoverPanel hides Art. 25 cap wording and VN CCCD/MST/BHXH/PDPL labels on Global orgs
    const handoverPreview: HrCandidateHirePreviewResult = {
      candidateId: CAND_1_ID,
      legalEntityId: LE_ID,
      acceptedOffer: {
        offerId: OFFER_1_ID,
        status: 'accepted',
        jobTitle: 'Senior Product Engineer',
        departmentName: 'Engineering',
        contractType: 'indefinite',
        offeredBaseWage: '5000',
        allowancesWage: '200',
        probationWage: '4500',
        probationMonths: 2,
        startOn: '2027-01-01',
        suggestedProbationEndOn: '2027-03-01',
      },
      preboarding: {
        inviteId: '00000000-0000-7000-8000-000000004688',
        status: 'submitted',
        linkedEmployeeId: null,
        expectedStartDate: '2027-01-01',
        pdplConsented: true,
        bankCode: 'CHASE',
        hasNationalId: true,
        hasTaxCode: true,
        hasBankAccount: true,
        hasInsuranceNumber: false,
        dependentsCount: 0,
      },
    };
    const vnHandoverHtml = renderSsr(
      <HrHireHandoverPanel preview={handoverPreview} syncPreboarding={true} onSyncPreboardingChange={() => undefined} isGlobalOrg={false} />,
      'en',
    );
    const globalHandoverHtml = renderSsr(
      <HrHireHandoverPanel preview={handoverPreview} syncPreboarding={true} onSyncPreboardingChange={() => undefined} isGlobalOrg={true} />,
      'en',
    );
    expect(vnHandoverHtml).toContain('Art. 25');
    expect(vnHandoverHtml).toContain('BHXH');
    expect(vnHandoverHtml).toContain('CCCD');
    expect(globalHandoverHtml).not.toContain('Art. 25');
    expect(globalHandoverHtml).not.toContain('BHXH');
    expect(globalHandoverHtml).not.toContain('CCCD');
    expect(globalHandoverHtml).not.toContain('MST');
    expect(globalHandoverHtml).toContain('National ID');
    expect(globalHandoverHtml).toContain('Tax ID');
    expect(globalHandoverHtml).toContain('Privacy consent');

    // 5. EngageInvitePanel suppresses Zalo OA on Global orgs
    const vnEngageHtml = renderSsr(<EngageInvitePanel candidate={cand} isGlobalOrg={false} />, 'en');
    const globalEngageHtml = renderSsr(<EngageInvitePanel candidate={cand} isGlobalOrg={true} />, 'en');
    expect(vnEngageHtml).toContain('Zalo OA');
    expect(globalEngageHtml).not.toContain('Zalo OA');

    // 6. CandidateCvAndConsentSummary & JobOffersPanel suppress VN-specific PDPL / Vietnamese PDF copy on Global orgs
    const globalCvHtml = renderSsr(<CandidateCvAndConsentSummary candidate={cand} isGlobalOrg={true} />, 'en');
    expect(globalCvHtml).not.toContain('PDPL 91/2025/QH15');
    expect(globalCvHtml).toContain('Personal-data privacy consent');

    const globalOfferHtml = renderSsr(
      <JobOffersPanel candidate={cand} opening={opening} localToday="2026-12-25" isGlobalOrg={true} />,
      'en',
    );
    expect(globalOfferHtml).not.toContain('Vietnamese Offer Letter PDF');
  });

  it('enforces #1210 Vy-only compliance, zero em/en dashes, gcTime: 0, >= 44px targets, and exact VI/EN i18n parity', () => {
    const appRoot = join(import.meta.dirname, '..');
    const stage46Files = [
      'src/components/hr/hr-recruiting-pipeline-board.tsx',
      'src/components/hr/hr-candidate-peek-sheet.tsx',
      'src/lib/vy-hr-watches.ts',
    ];
    for (const rel of stage46Files) {
      const src = readFileSync(join(appRoot, rel), 'utf8');
      expect(src, `${rel} no em/en dashes`).not.toMatch(/[\u2013\u2014]/u);
      expect(src, `${rel} no role=status`).not.toMatch(/role=["']status["']/);
      expect(src, `${rel} no #1210 forbidden terms`).not.toMatch(
        /hỏi ly|hoi ly|ask ly|trợ lý|tro ly|assistant|chatbot|\bcrove\b/iu,
      );
    }

    const boardSrc = readFileSync(join(appRoot, 'src/components/hr/hr-recruiting-pipeline-board.tsx'), 'utf8');
    const sheetSrc = readFileSync(join(appRoot, 'src/components/hr/hr-candidate-peek-sheet.tsx'), 'utf8');
    expect(boardSrc).toContain('gcTime: 0');
    expect(boardSrc).toContain('min-h-11');
    expect(sheetSrc).toContain('gcTime: 0');
    expect(sheetSrc).toContain('min-h-11');

    // VI/EN i18n key parity for Stage 46 sections
    const viBoardKeys = collectKeyPaths(viMessages.hrRecruiting.pipelineBoard as unknown as Record<string, unknown>);
    const enBoardKeys = collectKeyPaths(enMessages.hrRecruiting.pipelineBoard as unknown as Record<string, unknown>);
    expect(enBoardKeys).toEqual(viBoardKeys);

    const viSheetKeys = collectKeyPaths(viMessages.hrRecruiting.peekSheet as unknown as Record<string, unknown>);
    const enSheetKeys = collectKeyPaths(enMessages.hrRecruiting.peekSheet as unknown as Record<string, unknown>);
    expect(enSheetKeys).toEqual(viSheetKeys);

    // Zero #1210 forbidden strings or em/en dashes in Stage 46 i18n strings
    const allStage46Strings = [
      ...Object.values(viMessages.hrRecruiting.pipelineBoard),
      ...Object.values(enMessages.hrRecruiting.pipelineBoard),
      ...Object.values(viMessages.hrRecruiting.peekSheet),
      ...Object.values(enMessages.hrRecruiting.peekSheet),
    ].map((v) => JSON.stringify(v)).join('\n');
    expect(allStage46Strings).not.toMatch(/[\u2013\u2014]/u);
    expect(allStage46Strings).not.toMatch(/hỏi ly|hoi ly|ask ly|trợ lý|tro ly|assistant|chatbot|\bcrove\b/iu);
  });
});
