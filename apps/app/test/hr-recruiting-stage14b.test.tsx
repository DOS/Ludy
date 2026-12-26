// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Stage 14B (#6972, S14-2): JD-CV criteria screening panel, channel ROI analytics table,
// granular candidate sourceChannel selector/filter, and command i18n keys in VI and EN.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CANDIDATE_SOURCE_CHANNELS,
  HR_CANDIDATE_STAGES,
  type HrCandidateScreenResult,
  type HrCandidateView,
  type HrOpeningView,
  type HrRecruitingAnalyticsResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

interface DrivenMutationOptions {
  mutationFn?: (variables: unknown) => Promise<unknown>;
  onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
}

interface DrivenMutationSlot {
  isPending: boolean;
  error: unknown;
  variables: unknown;
  inFlight: Promise<void> | null;
  options?: DrivenMutationOptions;
}

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const routerState = vi.hoisted(() => ({ slug: 'acme' }));
const screenDraftMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as DrivenMutationSlot[],
  mutationCursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; cleanup?: () => void }>,
  effectCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(typeof initialState === 'function' ? (initialState as () => S)() : initialState);
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
    useRef: (<T,>(initialValue: T) => {
      if (!hookDriver.inTargetComponent) return actual.useRef(initialValue);
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useEffect: ((effect: () => void | (() => void), deps?: unknown[]) => {
      if (!hookDriver.inTargetComponent) return actual.useEffect(effect, deps);
      const idx = hookDriver.effectCursor++;
      const prev = hookDriver.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = effect();
        hookDriver.effects[idx] = { deps, ...(typeof cleanup === 'function' ? { cleanup } : {}) };
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: DrivenMutationOptions) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null, options });
      }
      const slot = hookDriver.mutations[idx]!;
      slot.options = options;
      return {
        isPending: slot.isPending,
        error: slot.error,
        variables: slot.variables,
        reset: () => {
          slot.isPending = false;
          slot.error = null;
          slot.variables = undefined;
        },
        mutate: (variables?: unknown) => {
          slot.isPending = true;
          slot.error = null;
          slot.variables = variables;
          slot.inFlight = (async () => {
            try {
              const data = await slot.options?.mutationFn?.(variables);
              await slot.options?.onSuccess?.(data, variables);
              slot.isPending = false;
            } catch (err) {
              slot.error = err;
              slot.isPending = false;
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: routerState.slug }),
  useLocation: () => ({
    searchStr: typeof window !== 'undefined' ? (window.location?.search ?? '') : '',
    href: typeof window !== 'undefined' ? (window.location?.search ?? '') : '',
    state: {},
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  cache.current = new QueryClient();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: unknown) => unknown;
            initialPageParam: unknown;
            getNextPageParam: (lastPage: unknown, allPages: unknown[]) => unknown;
          }) => ({
            queryKey: [...path, 'infinite', opts.input(opts.initialPageParam)],
            initialPageParam: opts.initialPageParam,
            queryFn: () => Promise.reject(new Error('not fetched')),
            getNextPageParam: opts.getNextPageParam,
          });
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
          openings: { add: vi.fn(), edit: vi.fn(), close: vi.fn() },
          candidates: { add: vi.fn(), edit: vi.fn(), moveStage: vi.fn(), scheduleInterview: vi.fn(), cancelInterview: vi.fn(), hire: vi.fn(), erase: vi.fn() },
          brief: vi.fn(),
          screenDraft: screenDraftMock,
          inviteDraft: vi.fn(),
        },
      },
    },
    extractRecruitingCv: vi.fn(),
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { CandidateScreenPanel, CandidateForm, FunnelAnalyticsSection, HrRecruitingPage } = await import(
  '../src/routes/hr-recruiting.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const NOW = '2027-05-08T09:00:00.000Z';
const ENTITY_ID = '00000000-0000-7000-8000-000000000001';
const OPENING_ID = '00000000-0000-7000-8000-000000000011';
const CANDIDATE_ID = '00000000-0000-7000-8000-000000000021';

const sampleOpening: HrOpeningView = {
  id: OPENING_ID,
  legalEntityId: ENTITY_ID,
  departmentId: null,
  title: 'Kế toán tổng hợp',
  departmentName: 'Tài chính',
  contractType: 'indefinite',
  region: 'I',
  payFunction: 'admin',
  budgetMinWage: '15000000',
  budgetMaxWage: '22000000',
  requiredSkills: ['MISA AMIS', 'Excel', 'Thuế GTGT'],
  publicEnabled: true,
  publicDescription: 'Yêu cầu 2 năm kinh nghiệm kế toán.',
  workLocation: 'TP.HCM',
  status: 'open',
  closedAt: null,
  candidateCount: 2,
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleCandidate: HrCandidateView = {
  id: CANDIDATE_ID,
  legalEntityId: ENTITY_ID,
  openingId: OPENING_ID,
  openingTitle: sampleOpening.title,
  departmentId: null,
  departmentName: 'Tài chính',
  displayName: 'Nguyễn Minh Anh',
  email: 'minhanh@hr.test',
  phone: '0901234567',
  stage: 'screening',
  source: 'job_board',
  sourceChannel: 'topcv',
  referredByEmployeeId: null,
  referredByEmployeeName: null,
  appliedViaCareers: false,
  pdplConsentedAt: NOW,
  hasCv: false,
  cvFilename: null,
  cvSizeBytes: null,
  yearsExperience: 3,
  matchedSkills: ['MISA AMIS', 'Excel'],
  expectedWage: '18000000',
  agreedWage: null,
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
  returningCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleScreenResult: HrCandidateScreenResult = {
  candidateId: CANDIDATE_ID,
  alias: 'C1',
  openingId: OPENING_ID,
  openingTitle: sampleOpening.title,
  scorePct: '75.0',
  matchedCriteria: ['MISA AMIS', 'Excel'],
  missingCriteria: ['Thuế GTGT'],
  criteria: [
    { criterion: 'MISA AMIS', status: 'matched', evidence: 'Có trong kỹ năng phù hợp của ứng viên' },
    { criterion: 'Excel', status: 'matched', evidence: 'Có trong kỹ năng phù hợp của ứng viên' },
    { criterion: 'Thuế GTGT', status: 'missing', evidence: 'Chưa thấy trong hồ sơ ứng viên' },
  ],
  experienceStatus: 'meets',
  wageComparison: 'within_budget',
  ruleReasons: ['Khớp 2/3 tiêu chí kỹ năng từ mô tả công việc.'],
  summary: 'Ứng viên C1 đạt 75.0% mức khớp tiêu chí cho vị trí Kế toán tổng hợp.',
  explanation: 'C1 đáp ứng MISA AMIS, Excel và mức lương nằm trong khung ngân sách; cần hỏi thêm về Thuế GTGT.',
  interviewFocusPrompts: ['Bạn đã lập tờ khai Thuế GTGT hàng quý trực tiếp chưa?'],
  tainted: true,
  autoRejected: false,
  humanDecisionRequired: true,
  ai: { ok: true, reason: 'ok' },
};

function wrap(ui: React.ReactNode, locale: 'vi' | 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 14B JD-CV screening & granular channel ROI UI (#6972)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.refs = [];
    hookDriver.refCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    hookDriver.effects = [];
    hookDriver.effectCursor = 0;
    cache.current.clear();
    screenDraftMock.mockReset();
  });

  it('registers Stage 14B command i18n keys and renders JD-CV criteria screening panel in VI and EN', () => {
    expect(viMessages.commands.hr.recruiting.screen_read).toBeTruthy();
    expect(viMessages.commands.hr.recruiting.screen_audit).toBeTruthy();
    expect(en.commands.hr.recruiting.screen_read).toBeTruthy();
    expect(en.commands.hr.recruiting.screen_audit).toBeTruthy();
    expect(HR_CANDIDATE_SOURCE_CHANNELS).toContain('topcv');
    expect(HR_CANDIDATE_SOURCE_CHANNELS).toContain('careerviet');

    const htmlVi = wrap(
      <CandidateScreenPanel
        candidateId={CANDIDATE_ID}
        candidateVersion="v1"
        initialResult={sampleScreenResult}
      />,
      'vi',
    );
    expect(htmlVi).toContain('hr-candidate-screen-panel');
    expect(htmlVi).toContain('hr-candidate-screen-run');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('hr-candidate-screen-score');
    expect(htmlVi).toContain('75.0%');
    expect(htmlVi).toContain('hr-candidate-screen-matched');
    expect(htmlVi).toContain('hr-candidate-screen-missing');
    expect(htmlVi).toContain('hr-candidate-screen-human-notice');
    expect(htmlVi).toContain(viMessages.hrRecruiting.stage14b.humanNotice);

    const htmlEn = wrap(
      <CandidateScreenPanel
        candidateId={CANDIDATE_ID}
        candidateVersion="v1"
        initialResult={sampleScreenResult}
      />,
      'en',
    );
    expect(htmlEn).toContain(en.hrRecruiting.stage14b.title);
    expect(htmlEn).toContain(en.hrRecruiting.stage14b.humanNotice);
  });

  it('renders granular channel ROI table, sourceChannel form selector, and page filter cleanly', () => {
    const analyticsSample: HrRecruitingAnalyticsResult = {
      legalEntityId: ENTITY_ID,
      openingId: null,
      from: null,
      to: null,
      llmCost: 0,
      totalCandidates: 10,
      activeCandidates: 5,
      hiredCount: 3,
      rejectedCount: 2,
      erasedExcludedCount: 1,
      timeToHire: { sampleSize: 3, avgDays: '7.0', medianDays: '6.0' },
      stages: HR_CANDIDATE_STAGES.map((stage) => ({ stage, count: 1, sharePct: '10.0' })),
      funnel: [
        { fromStage: 'applied', toStage: 'screening', enteredFromCount: 10, reachedToCount: 7, conversionPct: '70.0', dropOffPct: '30.0' },
      ],
      sources: [
        { source: 'job_board', totalCount: 6, activeCount: 3, hiredCount: 2, rejectedCount: 1, hireRatePct: '33.3', avgTimeToHireDays: '7.0' },
      ],
      channelMetrics: [
        { channel: 'topcv', count: 4, sharePct: '40.0', interviewCount: 3, offerCount: 2, hiredCount: 2, hireRatePct: '50.0' },
        { channel: 'linkedin', count: 2, sharePct: '20.0', interviewCount: 1, offerCount: 1, hiredCount: 1, hireRatePct: '50.0' },
      ],
    };

    const roiVi = wrap(<FunnelAnalyticsSection analyticsOverride={analyticsSample} />, 'vi');
    expect(roiVi).toContain('hr-analytics-channel-roi');
    expect(roiVi).toContain('hr-analytics-channel-row');
    expect(roiVi).toContain('TopCV');
    expect(roiVi).toContain('LinkedIn');

    const formVi = wrap(<CandidateForm candidate={sampleCandidate} openings={[sampleOpening]} onClose={() => undefined} />, 'vi');
    expect(formVi).toContain('hr-candidate-source-channel');
    expect(formVi).toContain('TopCV');

    cache.current.setQueryData(['org', 'get', {}], { role: 'owner' });
    const pageEn = wrap(<HrRecruitingPage />, 'en');
    expect(pageEn).toContain('hr-filter-source-channel');
    expect(pageEn).toContain('CareerViet');
  });

  it('keys HrRecruitingPage content by orgSlug so org switches remount cleanly', () => {
    routerState.slug = 'org-a';
    const treeA = HrRecruitingPage();
    expect(isValidElement(treeA) && treeA.key).toBe('org-a');

    routerState.slug = 'org-b';
    const treeB = HrRecruitingPage();
    expect(isValidElement(treeB) && treeB.key).toBe('org-b');
  });

  it('guards screenDraft onSuccess when includeNotes or candidate changes while in flight', async () => {
    let resolveDeferred!: (res: HrCandidateScreenResult) => void;
    screenDraftMock.mockImplementationOnce(
      () =>
        new Promise<HrCandidateScreenResult>((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    let capturedTree: ReactNode = null;
    function Probe({ candidateId }: { candidateId: string }) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      hookDriver.effectCursor = 0;
      try {
        capturedTree = CandidateScreenPanel({ candidateId, candidateVersion: 'v1' });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    const findByTestId = (node: ReactNode, testId: string): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findByTestId(item, testId);
          if (hit) return hit;
        }
        return null;
      }
      if (isValidElement(node)) {
        const el = node as ReactElement<Record<string, unknown>>;
        if (el.props['data-testid'] === testId) return el;
        return findByTestId(el.props.children as ReactNode, testId);
      }
      return null;
    };

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe candidateId={CANDIDATE_ID} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const runBtn = findByTestId(capturedTree, 'hr-candidate-screen-run')!;
    (runBtn.props.onClick as () => void)();
    const inFlight = hookDriver.mutations[0]?.inFlight;

    // Toggle includeNotes while screenDraft is still in flight.
    const includeNotesBox = findByTestId(capturedTree, 'hr-candidate-screen-include-notes')!;
    (includeNotesBox.props.onCheckedChange as (checked: boolean) => void)(true);
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe candidateId={CANDIDATE_ID} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    resolveDeferred(sampleScreenResult);
    await inFlight;

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe candidateId={CANDIDATE_ID} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(afterHtml).not.toContain('data-testid="hr-candidate-screen-result"');
  });
});
