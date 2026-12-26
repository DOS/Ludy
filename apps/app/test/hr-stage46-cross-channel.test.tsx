// SPDX-License-Identifier: AGPL-3.0-only
// Stage 46 S46-5 Part 2 (#13067, docs/plan/payroll.md Section 48): Web side of the cross-channel
// verification contract for Visual Recruiting Pipeline Board, Slide-Over Candidate 360 & 1-Click
// Offer-to-Hire. Pins shared Zod-validated board/detail360/aiStatus/brief contracts across Web,
// Mobile, and Kernel; Stage 46 Vy watch IDs and /hr/recruiting?... deep-links across
// modules/hr/src/today.ts, apps/app/src/lib/vy-hr-watches.ts, apps/app/src/lib/vy-today.ts, and
// apps/mobile/src/screens/hr/ops-pulse-model.ts; 4 deterministic Ly checks (llmCost: 0) with
// click-only metered brief (zero auto-fetch on mount); copy-once self-onboarding token wipe on
// close, candidate switch, org switch, and unmount; Global (ludy.so) suppression of VN HR_REGIONS,
// Art. 25 60-day probation cap, and BHXH/CCCD/Zalo OA copy; accented + unaccented #1210 Vy-only
// guard; >= 44px touch targets; semantic tokens; SPDX headers; zero em/en dashes; and vi/en parity.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_RECRUITING_PIPELINE_AI_MODES,
  HR_RECRUITING_PIPELINE_CHECK_CODES,
  RECRUITING_OFFER_EXPIRING_DAYS,
  RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES,
  RECRUITING_PIPELINE_FOCUS_MODES,
  RECRUITING_PIPELINE_STAGES,
  RECRUITING_SCORECARD_OVERDUE_HOURS,
  RECRUITING_STAGE_SLA_DAYS,
  resolveOrgTimezone,
  zHrRecruitingCandidateDetail360Result,
  zHrRecruitingPipelineAiStatusInput,
  zHrRecruitingPipelineAiStatusResult,
  zHrRecruitingPipelineBoardInput,
  zHrRecruitingPipelineBoardResult,
  zHrRecruitingPipelineBriefInput,
  zHrRecruitingPipelineBriefResult,
  type HrCandidateHirePreviewResult,
  type HrCandidateView,
  type HrDepartmentView,
  type HrOpeningView,
  type HrPreboardingInviteCreated,
  type HrRecruitingCandidateDetail360Result,
  type HrRecruitingPipelineAiStatusResult,
  type HrRecruitingPipelineBoardResult,
  type HrRecruitingPipelineBriefResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import {
  HR_RECRUITING_PIPELINE_WATCH_HREFS,
  hrRecruitingPipelineWatchHref,
  hrTodayWatchHref,
  safeHrHref,
} from '../src/lib/vy-hr-watches.ts';
import { safeTodayItemPath } from '../src/lib/vy-today.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  toastSpy: vi.fn(),
  boardFetchSpy: vi.fn(),
  aiStatusFetchSpy: vi.fn(),
  moveStageSpy: vi.fn(),
  eraseSpy: vi.fn(),
  pipelineBriefSpy: vi.fn(),
  preboardingCreateSpy: vi.fn(),
  boardError: null as unknown,
  aiStatusError: null as unknown,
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
    }) =>
      h(
        'section',
        {
          role: 'dialog',
          'data-slot': 'sheet-content',
          'data-side': side,
          'data-close-label': closeLabel,
          ...rest,
        },
        children,
      ),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('header', { 'data-slot': 'sheet-header', ...rest }, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('h2', { 'data-slot': 'sheet-title', ...rest }, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('p', { 'data-slot': 'sheet-description', ...rest }, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('div', { 'data-slot': 'sheet-body', ...rest }, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
    SheetClose: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      h('button', { type: 'button', 'data-slot': 'sheet-close', ...rest }, children),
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
              return { queryKey, queryFn: async () => [makeCanonicalOpening()] };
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
            if (joined === 'hr.recruiting.pipeline.board') {
              return {
                queryKey,
                queryFn: async () => {
                  testState.boardFetchSpy(opts?.input);
                  if (testState.boardError) throw testState.boardError;
                  return testState.boardResult;
                },
              };
            }
            if (joined === 'hr.recruiting.pipeline.aiStatus') {
              return {
                queryKey,
                queryFn: async () => {
                  testState.aiStatusFetchSpy(opts?.input);
                  if (testState.aiStatusError) throw testState.aiStatusError;
                  return testState.aiStatusResult;
                },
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
              joined === 'hr.recruiting.email.list' ||
              joined === 'hr.preboarding.list'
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
    isStepUpRequired: () => false,
    extractRecruitingCv: vi.fn(),
  };
});

// Bootstrap React 19 with `document.oninput` and `document.onchange` before importing react-dom/client.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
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
const { CandidateCvAndConsentSummary, JobOffersPanel } = await import(
  '../src/components/hr-recruiting-stage7f.tsx'
);
const { HireCandidatePanel, OpeningForm, buildHireDefaults } = await import(
  '../src/routes/hr-recruiting.tsx'
);

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const readRepo = (relPath: string) => readFileSync(join(REPO_ROOT, relPath), 'utf8');

const VY_ONLY_FORBIDDEN =
  /hỏi\s+ly|hoi\s+ly|ask\s+ly|trợ\s+lý\s+ly|tro\s+ly\s+ly|trợ\s+lý|tro\s+ly|ly\s+assistant|\bassistant\b|chatbot|chat\s+drawer/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;

const STAGE_46_WATCHES = [
  {
    id: 'hr-recruiting-sla-bottleneck',
    titleKey: 'recruitingSlaBottleneck',
    href: '/hr/recruiting?view=board&focus=bottleneck',
    expectedEmissionsInTodayTs: 1,
    expectedUrlState: {
      view: 'board',
      viewExplicit: true,
      focus: 'bottleneck',
      stage: '',
      candidateId: null,
    },
  },
  {
    id: 'hr-recruiting-offer-ready-to-hire',
    titleKey: 'recruitingOfferReadyToHire',
    href: '/hr/recruiting?view=board&stage=offer',
    expectedEmissionsInTodayTs: 1,
    expectedUrlState: {
      view: 'board',
      viewExplicit: true,
      focus: 'all',
      stage: 'offer',
      candidateId: null,
    },
  },
] as const;

const STAGE_46_WEB_FILES = [
  'apps/app/src/components/hr/hr-recruiting-pipeline-board.tsx',
  'apps/app/src/components/hr/hr-candidate-peek-sheet.tsx',
  'apps/app/src/components/hr-hire-handover-panel.tsx',
  'apps/app/src/components/hr-recruiting-stage5d.tsx',
  'apps/app/src/components/hr-recruiting-stage7f.tsx',
  'apps/app/src/routes/hr-recruiting.tsx',
  'apps/app/src/lib/vy-hr-watches.ts',
  'apps/app/src/lib/vy-today.ts',
] as const;

// Canonical cross-channel fixture IDs aligned with apps/mobile/test/hr-stage46-cross-channel.test.ts.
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

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Ludy Demo Co',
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
    activeEmployees: 4,
    activeBaseWageTotal: '80000000',
  },
];

function leaves(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, path === '' ? key : `${path}.${key}`),
  );
}

function extractPlaceholders(text: string): string[] {
  return Array.from(
    new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\s*(?=[,}])/g)].map((match) => match[1] ?? '')),
  )
    .filter((name) => name.length > 0)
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

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function renderSsr(ui: ReactNode, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makeCanonicalOpening(overrides: Partial<HrOpeningView> = {}): HrOpeningView {
  return {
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
    ...overrides,
  };
}

function makeCanonicalCandidate(overrides: Partial<HrCandidateView> = {}): HrCandidateView {
  return {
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
    ...overrides,
  };
}

function makeCanonicalBoard(
  overrides: Partial<HrRecruitingPipelineBoardResult> = {},
): HrRecruitingPipelineBoardResult {
  return zHrRecruitingPipelineBoardResult.parse({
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
    ...overrides,
  });
}

function makeCanonicalDetail360(
  candidate: HrCandidateView,
  overrides: Partial<HrRecruitingCandidateDetail360Result> = {},
): HrRecruitingCandidateDetail360Result {
  return zHrRecruitingCandidateDetail360Result.parse({
    orgContext: {
      localizationPack: 'vn',
      isGlobalPack: false,
      orgTimezone: 'Asia/Ho_Chi_Minh',
      baseCurrency: 'VND',
      localToday: '2026-12-20',
    },
    candidate,
    opening: makeCanonicalOpening(),
    stageEnteredAt: NOW_ISO,
    dwellDays: 4,
    slaBreached: false,
    stageHistory: [
      {
        id: STAGE_HIST_1_ID,
        fromStage: null,
        toStage: candidate.stage,
        occurredAt: NOW_ISO,
        exitedAt: null,
        dwellDays: 4,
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
    missingOnboarding: candidate.stage === 'hired',
    hirePreview: {
      candidateId: candidate.id,
      legalEntityId: LE_ID,
      probationCapApplied: true,
      acceptedOffer: null,
      preboarding: null,
    },
    ...overrides,
  });
}

function makeCanonicalAiStatus(
  overrides: Partial<HrRecruitingPipelineAiStatusResult> = {},
): HrRecruitingPipelineAiStatusResult {
  return zHrRecruitingPipelineAiStatusResult.parse({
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
    ...overrides,
  });
}

function makeCanonicalBrief(
  overrides: Partial<HrRecruitingPipelineBriefResult> = {},
): HrRecruitingPipelineBriefResult {
  return zHrRecruitingPipelineBriefResult.parse({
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
  });
}

beforeEach(() => {
  testState.queryClient.clear();
  setCurrentOrg('demo-org');
  testState.toastSpy.mockReset();
  testState.boardFetchSpy.mockReset();
  testState.aiStatusFetchSpy.mockReset();
  testState.moveStageSpy.mockReset();
  testState.eraseSpy.mockReset();
  testState.pipelineBriefSpy.mockReset();
  testState.preboardingCreateSpy.mockReset();
  testState.boardError = null;
  testState.aiStatusError = null;
  testState.boardResult = makeCanonicalBoard();
  testState.aiStatusResult = makeCanonicalAiStatus();
  testState.detail360ById.clear();
  testState.candidatesList = [];
});

afterEach(() => {
  setCurrentOrg(null);
});

describe('Stage 46 S46-5 Part 2: Web cross-channel verification (#13067)', () => {
  it('validates shared Zod contracts, focus filters, 6 Kanban columns, and Mobile model parity', async () => {
    const mobileModelSrc = readRepo('apps/mobile/src/screens/hr/recruiting-model.ts');
    for (const stage of RECRUITING_PIPELINE_STAGES) {
      expect(mobileModelSrc, `mobile stage ${stage}`).toContain(`'${stage}'`);
    }
    for (const focus of RECRUITING_PIPELINE_FOCUS_MODES) {
      expect(mobileModelSrc, `mobile focus ${focus}`).toContain(`'${focus}'`);
    }
    for (const code of HR_RECRUITING_PIPELINE_CHECK_CODES) {
      expect(mobileModelSrc, `mobile check ${code}`).toContain(`'${code}'`);
    }
    expect(RECRUITING_STAGE_SLA_DAYS).toBe(7);
    expect(RECRUITING_OFFER_EXPIRING_DAYS).toBe(5);
    expect(RECRUITING_SCORECARD_OVERDUE_HOURS).toBe(24);
    expect(RECRUITING_PIPELINE_BOARD_MAX_CANDIDATES).toBe(500);

    // Input schemas accept Web & Mobile payload shapes cleanly.
    for (const focus of RECRUITING_PIPELINE_FOCUS_MODES) {
      expect(
        zHrRecruitingPipelineBoardInput.safeParse({ focus, openingId: OPENING_ID }).success,
        `board input ${focus}`,
      ).toBe(true);
    }
    expect(zHrRecruitingPipelineAiStatusInput.safeParse({ openingId: OPENING_ID }).success).toBe(
      true,
    );
    expect(
      zHrRecruitingPipelineBriefInput.safeParse({
        openingId: OPENING_ID,
        lang: 'en',
        withAi: true,
      }).success,
    ).toBe(true);

    // Pure stage & URL helpers
    expect(nextForwardStage('applied')).toBe('screening');
    expect(nextForwardStage('screening')).toBe('interview');
    expect(nextForwardStage('interview')).toBe('offer');
    expect(nextForwardStage('offer')).toBeNull();
    expect(nextForwardStage('hired')).toBeNull();
    expect(nextForwardStage('rejected')).toBeNull();

    const searchWithFocus = buildRecruitingPipelineSearchParams('', {
      view: 'board',
      focus: 'bottleneck',
      candidateId: CAND_1_ID,
    });
    expect(resolveRecruitingPipelineUrlState(searchWithFocus)).toEqual({
      view: 'board',
      viewExplicit: true,
      focus: 'bottleneck',
      stage: '',
      candidateId: CAND_1_ID,
    });
    expect(resolveRecruitingPipelineUrlState('?candidateId=not-a-uuid&focus=bogus&stage=nope')).toEqual({
      view: 'table',
      viewExplicit: false,
      focus: 'all',
      stage: '',
      candidateId: null,
    });

    // Strict owner/admin gating: non-managers render nothing.
    expect(
      renderSsr(
        <HrRecruitingPipelineBoard
          isManager={false}
          focus="all"
          stageHighlight=""
          selectedCandidateId={null}
          onFocusChange={() => undefined}
          onClearStageHighlight={() => undefined}
          onSelectCandidate={() => undefined}
        />,
        'en',
      ),
    ).toBe('');
    expect(renderSsr(<HrRecruitingLyStrip isManager={false} />, 'en')).toBe('');

    // Interactive Kanban board: all 4 focus buttons, all 6 columns, and 403 fail-closed.
    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    try {
      const onFocusChange = vi.fn();
      const onClearStageHighlight = vi.fn();
      const onSelectCandidate = vi.fn();

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingPipelineBoard
                isManager={true}
                openings={[makeCanonicalOpening()]}
                openingId=""
                onSelectOpeningId={() => undefined}
                focus="all"
                stageHighlight=""
                selectedCandidateId={null}
                onFocusChange={onFocusChange}
                onClearStageHighlight={onClearStageHighlight}
                onSelectCandidate={onSelectCandidate}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-kanban-columns"]') !== null,
        'Kanban columns mounted',
      );

      for (const stage of RECRUITING_PIPELINE_STAGES) {
        expect(
          container.querySelector(`[data-testid="hr-kanban-col-${stage}"]`),
          `kanban column ${stage}`,
        ).not.toBeNull();
      }
      for (const mode of RECRUITING_PIPELINE_FOCUS_MODES) {
        const btn = container.querySelector(`[data-testid="hr-pipeline-focus-${mode}"]`);
        expect(btn, `focus btn ${mode}`).not.toBeNull();
        await act(async () => {
          clickNode(btn!);
        });
      }
      expect(onFocusChange.mock.calls.map((call) => call[0])).toEqual([
        ...RECRUITING_PIPELINE_FOCUS_MODES,
      ]);

      // Opening candidate card calls onSelectCandidate with exact candidateId.
      const openBtn = container.querySelector(`[data-testid="hr-kanban-open-${CAND_1_ID}"]`);
      expect(openBtn).not.toBeNull();
      await act(async () => {
        clickNode(openBtn!);
      });
      expect(onSelectCandidate).toHaveBeenCalledWith(CAND_1_ID, expect.anything());

      // 403 fail-closed: both board and Ly strip render null on HTTP 403.
      testState.boardError = Object.assign(new Error('Forbidden'), { status: 403 });
      testState.aiStatusError = Object.assign(new Error('Forbidden'), { status: 403 });
      testState.queryClient.clear();
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <div key="403-check">
                <HrRecruitingLyStrip isManager={true} />
                <HrRecruitingPipelineBoard
                  isManager={true}
                  openings={[makeCanonicalOpening()]}
                  openingId=""
                  onSelectOpeningId={() => undefined}
                  focus="all"
                  stageHighlight=""
                  selectedCandidateId={null}
                  onFocusChange={onFocusChange}
                  onClearStageHighlight={onClearStageHighlight}
                  onSelectCandidate={onSelectCandidate}
                />
              </div>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await waitUntil(
        () =>
          testState.boardFetchSpy.mock.calls.length >= 2 &&
          testState.aiStatusFetchSpy.mock.calls.length >= 1 &&
          container.querySelector('[data-testid="hr-recruiting-pipeline-board"]') === null &&
          container.querySelector('[data-testid="hr-pipeline-ly-strip"]') === null,
        '403 fail-closed hides board and Ly strip',
      );
    } finally {
      await harness.teardownScopedDom();
    }
  });

  it('pins Stage 46 Vy watch IDs and /hr/recruiting?... deep-links across today.ts, Web, and Mobile', () => {
    const todaySrc = readRepo('modules/hr/src/today.ts');
    const recruitingRouteSrc = readRepo('apps/app/src/routes/hr-recruiting.tsx');
    const mobileOpsModelSrc = readRepo('apps/mobile/src/screens/hr/ops-pulse-model.ts');

    expect(Object.keys(HR_RECRUITING_PIPELINE_WATCH_HREFS).sort()).toEqual(
      STAGE_46_WATCHES.map((w) => w.id).sort(),
    );

    for (const watch of STAGE_46_WATCHES) {
      // 1. Server modules/hr/src/today.ts emits exact watch ID, hrTitle key, canonical href, and zero PII.
      const positions = findAllOccurrences(todaySrc, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} emissions in today.ts`).toBe(
        watch.expectedEmissionsInTodayTs,
      );
      for (const pos of positions) {
        const blockStart = Math.max(0, pos - 240);
        const blockEnd = todaySrc.indexOf('});', pos);
        const block = todaySrc.slice(blockStart, blockEnd);
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(`href: '${watch.href}'`);
        expect(block, `${watch.id} content-free`).not.toMatch(
          /displayName|fullName|email|phone|expectedWage|agreedWage|nationalId|bhxh/i,
        );
      }

      // 2. Web vy-hr-watches.ts & vy-today.ts resolve canonical hrefs and reject external URLs.
      expect(HR_RECRUITING_PIPELINE_WATCH_HREFS[watch.id]).toBe(watch.href);
      expect(hrRecruitingPipelineWatchHref(watch.id)).toBe(watch.href);
      expect(hrTodayWatchHref(watch.id)).toBe(watch.href);
      expect(safeHrHref(watch.href)).toBe(watch.href);
      expect(safeTodayItemPath('demo-org', { app: 'hr', id: watch.id, href: watch.href })).toBe(
        `/demo-org${watch.href}`,
      );
      expect(
        safeTodayItemPath('demo-org', {
          app: 'hr',
          id: watch.id,
          href: 'https://evil.example/hr/recruiting',
        }),
        'external host rejected',
      ).toBeNull();

      // 3. Web deep-link parser handles both watch query strings cleanly.
      const searchStr = watch.href.slice(watch.href.indexOf('?'));
      expect(resolveRecruitingPipelineUrlState(searchStr)).toEqual(watch.expectedUrlState);

      // 4. Mobile ops-pulse-model.ts pins exact same watch ID and exact same canonical href.
      expect(mobileOpsModelSrc, `mobile watch ID ${watch.id}`).toContain(`'${watch.id}'`);
      expect(mobileOpsModelSrc, `mobile watch href ${watch.href}`).toContain(`'${watch.href}'`);
    }

    expect(hrRecruitingPipelineWatchHref('hr-recruiting-unknown')).toBeNull();
    expect(recruitingRouteSrc).toContain('resolveRecruitingPipelineUrlState');
    expect(recruitingRouteSrc).toContain('buildRecruitingPipelineSearchParams');
  });

  it('runs 4 deterministic Ly checks at 0 AI cost, enforces click-only brief (0 auto-fetch on mount), and enforces accented + unaccented #1210 Vy-only guard', async () => {
    const aiStatusPayload = makeCanonicalAiStatus({ aiStopped: true, aiBudgetSpent: false });
    const briefPayload = makeCanonicalBrief({ aiMode: 'off', aiUsed: false, llmCost: 0 });
    expect(aiStatusPayload.checks.map((c) => c.code)).toEqual([
      ...HR_RECRUITING_PIPELINE_CHECK_CODES,
    ]);
    expect(aiStatusPayload.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(briefPayload.tainted).toBe(true);
    expect(briefPayload.humanApprovalRequired).toBe(true);

    testState.aiStatusResult = aiStatusPayload;
    testState.pipelineBriefSpy.mockResolvedValue(briefPayload);

    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    try {
      const onFocusSelect = vi.fn();
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <HrRecruitingLyStrip isManager={true} onFocusSelect={onFocusSelect} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-ly-checks"]') !== null,
        'Ly 4 deterministic checks rendered',
      );

      // Zero auto-fetch of metered brief on mount.
      expect(testState.aiStatusFetchSpy).toHaveBeenCalledTimes(1);
      expect(testState.pipelineBriefSpy).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="hr-pipeline-ly-ai-off-hint"]')).not.toBeNull();

      for (const code of HR_RECRUITING_PIPELINE_CHECK_CODES) {
        expect(
          container.querySelector(`[data-testid="hr-pipeline-ly-check-${code}"]`),
          `Ly check ${code}`,
        ).not.toBeNull();
      }

      // Clicking a non-zero check focuses the board without invoking the metered brief.
      await act(async () => {
        clickNode(
          container.querySelector(
            '[data-testid="hr-pipeline-ly-check-recruiting_offer_expiring_or_ready_to_hire"]',
          )!,
        );
      });
      expect(onFocusSelect).toHaveBeenCalledWith('offer_ready');
      expect(testState.pipelineBriefSpy).not.toHaveBeenCalled();

      // Clicking the explicit brief button calls hr.recruiting.pipeline.brief once.
      const briefBtn = container.querySelector('[data-testid="hr-pipeline-ly-brief-btn"]');
      expect(briefBtn).not.toBeNull();
      await act(async () => {
        clickNode(briefBtn!);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-pipeline-ly-brief-result"]') !== null,
        'Ly brief fallback result rendered',
      );
      expect(testState.pipelineBriefSpy).toHaveBeenCalledTimes(1);
      expect(testState.pipelineBriefSpy).toHaveBeenCalledWith({ lang: 'en', withAi: true });
      const stripText = container.querySelector('[data-testid="hr-pipeline-ly-strip"]')?.textContent ?? '';
      expect(stripText).toContain('Works fully with AI off');
      expect(stripText).not.toMatch(VY_ONLY_FORBIDDEN);
    } finally {
      await harness.teardownScopedDom();
    }

    // Accented + unaccented #1210 Vy-only guard across Web sources & Stage 46 i18n bundles.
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
    for (const relPath of STAGE_46_WEB_FILES) {
      const nonComment = readRepo(relPath).replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment.normalize('NFC'), `#1210 in ${relPath}`).not.toMatch(VY_ONLY_FORBIDDEN);
    }
    for (const messages of [enMessages, viMessages]) {
      const entries = [
        ...leaves(messages.hrRecruiting.pipelineBoard, 'hrRecruiting.pipelineBoard'),
        ...leaves(messages.hrRecruiting.peekSheet, 'hrRecruiting.peekSheet'),
        ...leaves(messages.hrRecruiting.hireHandover, 'hrRecruiting.hireHandover'),
        ['today.items.hr.recruitingSlaBottleneck', messages.today.items.hr.recruitingSlaBottleneck],
        [
          'today.items.hr.recruitingOfferReadyToHire',
          messages.today.items.hr.recruitingOfferReadyToHire,
        ],
      ] as const;
      for (const [path, text] of entries) {
        expect(text.normalize('NFC'), `#1210 in ${path}`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }
  });

  it('wipes copy-once self-onboarding token on candidate switch, org switch, sheet close, and unmount', async () => {
    const hiredA = makeCanonicalCandidate({
      id: CAND_1_ID,
      displayName: 'Hired Candidate A',
      stage: 'hired',
      hiredEmployeeId: EMP_1_ID,
      hiredAt: NOW_ISO,
    });
    const hiredB = makeCanonicalCandidate({
      id: CAND_2_ID,
      displayName: 'Hired Candidate B',
      stage: 'hired',
      hiredEmployeeId: '00000000-0000-7000-8000-000000004622',
      hiredAt: NOW_ISO,
    });
    testState.detail360ById.set(CAND_1_ID, makeCanonicalDetail360(hiredA));
    testState.detail360ById.set(CAND_2_ID, makeCanonicalDetail360(hiredB));

    // Presence booleans only on preboarding schema (no plaintext SubjectVault values).
    const maskedDetail = makeCanonicalDetail360(hiredA, {
      preboarding: {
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
        hasTaxCode: true,
        hasBankAccount: true,
        hasInsuranceNumber: false,
        dependentsCount: 0,
      },
    });
    expect(Object.keys(maskedDetail.preboarding ?? {})).not.toContain('nationalId');
    expect(Object.keys(maskedDetail.preboarding ?? {})).not.toContain('taxCode');
    expect(Object.keys(maskedDetail.preboarding ?? {})).not.toContain('bankAccount');
    expect(Object.keys(maskedDetail.preboarding ?? {})).not.toContain('insuranceNumber');

    expect(
      isSelfOnboardingInviteActive(
        { status: 'pending', expiresAt: '2026-12-27T08:00:00.000Z' },
        Date.parse('2026-12-20T08:00:00.000Z'),
      ),
    ).toBe(true);
    expect(
      isSelfOnboardingInviteActive(
        { status: 'pending', expiresAt: '2026-12-19T08:00:00.000Z' },
        Date.parse('2026-12-20T08:00:00.000Z'),
      ),
    ).toBe(false);

    const singleUseToken = 'stage46-self-onboard-sample-token-0001';
    const createdInvite: HrPreboardingInviteCreated = {
      inviteId: SELF_ONBOARD_1_ID,
      token: singleUseToken,
      path: `/-/preboard#${singleUseToken}`,
      expiresAt: '2026-12-27T08:00:00.000Z',
      status: 'pending',
    };
    testState.preboardingCreateSpy.mockResolvedValue(createdInvite);

    const harness = createScopedDomHarness();
    const body = harness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderSheet = (opts: { open: boolean; candidateId: string | null; candidate: HrCandidateView | null }) => (
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <HrCandidatePeekSheet
            open={opts.open}
            candidateId={opts.candidateId}
            candidate={opts.candidate}
            openings={[makeCanonicalOpening()]}
            departments={DEPARTMENTS}
            owner={true}
            isGlobalOrg={false}
            onClose={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>
    );

    const triggerCreateAndVerifyVisible = async () => {
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]') !== null,
        'Create self-onboarding button mounted',
      );
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-candidate-self-onboarding-create"]')!);
      });
      await waitUntil(
        () => container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]') !== null,
        'Copy-once self-onboarding link rendered',
      );
      expect(
        container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')?.textContent,
      ).toContain(singleUseToken);
    };

    try {
      setActiveLocale('en');
      // 1. Candidate switch wipes plaintext token immediately.
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      await triggerCreateAndVerifyVisible();

      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_2_ID, candidate: hiredB }));
      });
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')).toBeNull();
      expect(container.textContent).not.toContain(singleUseToken);

      // 2. Sheet close + reopen wipes plaintext token.
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      await triggerCreateAndVerifyVisible();

      await act(async () => {
        root.render(renderSheet({ open: false, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      expect(container.textContent).not.toContain(singleUseToken);

      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')).toBeNull();
      expect(container.textContent).not.toContain(singleUseToken);

      // 3. Org switch wipes plaintext token.
      await triggerCreateAndVerifyVisible();
      setCurrentOrg('other-org');
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      expect(container.querySelector('[data-testid="hr-candidate-self-onboarding-link"]')).toBeNull();
      expect(container.textContent).not.toContain(singleUseToken);

      // 4. Unmount cleans up cleanly without retaining token in DOM.
      setCurrentOrg('demo-org');
      await act(async () => {
        root.render(renderSheet({ open: true, candidateId: CAND_1_ID, candidate: hiredA }));
      });
      await triggerCreateAndVerifyVisible();
      await act(async () => {
        root.unmount();
      });
      harness.setMountedRoot(null);
      expect(container.textContent).not.toContain(singleUseToken);
    } finally {
      await harness.teardownScopedDom();
    }

    // Static guard: detail360 & createSelfOnboarding both declare gcTime: 0.
    const sheetSrc = readRepo('apps/app/src/components/hr/hr-candidate-peek-sheet.tsx');
    expect(sheetSrc).toContain('gcTime: 0');
    expect(sheetSrc).toContain('setSelfOnboardingLink(null)');
  });

  it('enforces Global (ludy.so) parity across Web Stage 46 forms, handover panel, CV consent, offers, and Engage invite', () => {
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' })).toBe(
      'America/New_York',
    );
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'XX' })).toBe('UTC');

    const cand = makeCanonicalCandidate({ stage: 'offer', plannedStartOn: null });
    const opening = makeCanonicalOpening();
    expect(buildHireDefaults(cand, opening, '2026-12-25').effectiveFrom).toBe('2026-12-25');

    // 1. HR_REGIONS (Regions I..IV) suppressed on Global orgs in OpeningForm and HireCandidatePanel.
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

    const vnHireHtml = renderSsr(
      <HireCandidatePanel
        candidate={cand}
        opening={opening}
        departments={DEPARTMENTS}
        isGlobalOrg={false}
        localToday="2026-12-25"
      />,
      'en',
    );
    const globalHireHtml = renderSsr(
      <HireCandidatePanel
        candidate={cand}
        opening={opening}
        departments={DEPARTMENTS}
        isGlobalOrg={true}
        localToday="2026-12-25"
      />,
      'en',
    );
    expect(vnHireHtml).toContain('id="hr-hire-region"');
    expect(globalHireHtml).not.toContain('id="hr-hire-region"');

    // 2. Art. 25 60-day probation cap and VN BHXH/CCCD/MST/PDPL labels suppressed in HrHireHandoverPanel.
    const preview: HrCandidateHirePreviewResult = {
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
        inviteId: PREBOARD_1_ID,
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
      <HrHireHandoverPanel
        preview={preview}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
        isGlobalOrg={false}
      />,
      'en',
    );
    const globalHandoverHtml = renderSsr(
      <HrHireHandoverPanel
        preview={preview}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
        isGlobalOrg={true}
      />,
      'en',
    );
    expect(vnHandoverHtml).toContain('Art. 25');
    expect(vnHandoverHtml).toContain('BHXH');
    expect(vnHandoverHtml).toContain('CCCD');
    expect(globalHandoverHtml).not.toMatch(/Art\.\s*25|Điều\s*25|BHXH|CCCD|\bMST\b|Zalo\s+OA/i);
    expect(globalHandoverHtml).toContain('National ID');
    expect(globalHandoverHtml).toContain('Tax ID');

    // 3. Zalo OA suppressed in EngageInvitePanel; VN PDPL & VN Offer PDF wording suppressed on Global orgs.
    expect(renderSsr(<EngageInvitePanel candidate={cand} isGlobalOrg={false} />, 'en')).toContain(
      'Zalo OA',
    );
    expect(renderSsr(<EngageInvitePanel candidate={cand} isGlobalOrg={true} />, 'en')).not.toContain(
      'Zalo OA',
    );
    expect(
      renderSsr(<CandidateCvAndConsentSummary candidate={cand} isGlobalOrg={false} />, 'en'),
    ).toContain('PDPL 91/2025/QH15');
    expect(
      renderSsr(<CandidateCvAndConsentSummary candidate={cand} isGlobalOrg={true} />, 'en'),
    ).not.toContain('PDPL 91/2025/QH15');
    expect(
      renderSsr(
        <JobOffersPanel
          candidate={cand}
          opening={opening}
          localToday="2026-12-25"
          isGlobalOrg={false}
        />,
        'en',
      ),
    ).toContain('Vietnamese Offer Letter PDF');
    expect(
      renderSsr(
        <JobOffersPanel
          candidate={cand}
          opening={opening}
          localToday="2026-12-25"
          isGlobalOrg={true}
        />,
        'en',
      ),
    ).not.toContain('Vietnamese Offer Letter PDF');
  });

  it('locks vi/en i18n parity, zero em/en dashes, SPDX headers, >= 44px touch targets, and semantic tokens', () => {
    // 1. Stage 46 Today watch titles in en/vi
    for (const { titleKey } of STAGE_46_WATCHES) {
      const enVal = enMessages.today.items.hr[titleKey];
      const viVal = viMessages.today.items.hr[titleKey];
      expect(enVal.trim().length, `${titleKey}:en`).toBeGreaterThan(0);
      expect(viVal.trim().length, `${titleKey}:vi`).toBeGreaterThan(0);
      expect(viVal, `${titleKey} translated`).not.toBe(enVal);
      expect(extractPlaceholders(viVal), `${titleKey} placeholders`).toEqual(
        extractPlaceholders(enVal),
      );
      expect(enVal, `${titleKey}:en dash`).not.toMatch(EM_OR_EN_DASH);
      expect(viVal, `${titleKey}:vi dash`).not.toMatch(EM_OR_EN_DASH);
    }

    // 2. Full Stage 46 Web i18n key + placeholder parity across pipelineBoard, peekSheet, and hireHandover.
    for (const [sectionName, enTree, viTree] of [
      [
        'hrRecruiting.pipelineBoard',
        enMessages.hrRecruiting.pipelineBoard,
        viMessages.hrRecruiting.pipelineBoard,
      ],
      [
        'hrRecruiting.peekSheet',
        enMessages.hrRecruiting.peekSheet,
        viMessages.hrRecruiting.peekSheet,
      ],
      [
        'hrRecruiting.hireHandover',
        enMessages.hrRecruiting.hireHandover,
        viMessages.hrRecruiting.hireHandover,
      ],
    ] as const) {
      const enLeaves = leaves(enTree);
      const viLeaves = leaves(viTree);
      const enMap = new Map(enLeaves);
      const viMap = new Map(viLeaves);
      expect(enLeaves.length, sectionName).toBeGreaterThan(0);
      expect([...viMap.keys()].sort(), `${sectionName} keys`).toEqual([...enMap.keys()].sort());
      for (const [key, enText] of enLeaves) {
        const viText = viMap.get(key) ?? '';
        expect(enText.trim().length, `${sectionName}.${key}:en`).toBeGreaterThan(0);
        expect(viText.trim().length, `${sectionName}.${key}:vi`).toBeGreaterThan(0);
        expect(extractPlaceholders(viText), `${sectionName}.${key} placeholders`).toEqual(
          extractPlaceholders(enText),
        );
        expect(enText, `${sectionName}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText, `${sectionName}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
      }
    }

    // 3. Every AI mode and check code in kernel-contract has non-empty vi + en copy.
    for (const code of HR_RECRUITING_PIPELINE_CHECK_CODES) {
      expect(enMessages.hrRecruiting.pipelineBoard.ly.checkLabels[code].trim()).not.toBe('');
      expect(viMessages.hrRecruiting.pipelineBoard.ly.checkLabels[code].trim()).not.toBe('');
    }
    for (const mode of HR_RECRUITING_PIPELINE_AI_MODES) {
      expect(enMessages.hrRecruiting.pipelineBoard.ly.aiModes[mode].trim()).not.toBe('');
      expect(viMessages.hrRecruiting.pipelineBoard.ly.aiModes[mode].trim()).not.toBe('');
    }

    // 4. SPDX headers, zero em/en dashes, >= 44px touch targets, semantic tokens, zero raw hex colors.
    for (const relPath of STAGE_46_WEB_FILES) {
      const src = readRepo(relPath);
      expect(src.split('\n')[0], `SPDX ${relPath}`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `dash ${relPath}`).not.toMatch(EM_OR_EN_DASH);
    }

    const boardSrc = readRepo('apps/app/src/components/hr/hr-recruiting-pipeline-board.tsx');
    const sheetSrc = readRepo('apps/app/src/components/hr/hr-candidate-peek-sheet.tsx');
    for (const [name, src] of [
      ['hr-recruiting-pipeline-board.tsx', boardSrc],
      ['hr-candidate-peek-sheet.tsx', sheetSrc],
    ] as const) {
      expect(src, `${name} min-h-11`).toContain('min-h-11');
      expect(src, `${name} semantic bg-card`).toContain('bg-card');
      expect(src, `${name} semantic border-border`).toContain('border-border');
      expect(src, `${name} semantic text-foreground`).toContain('text-foreground');
      expect(src, `${name} semantic text-muted-foreground`).toContain('text-muted-foreground');
      expect(src, `${name} no role=status`).not.toMatch(/role=["']status["']/);
      const nonComment = src.replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment, `${name} no raw hex`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    }
  });
});
