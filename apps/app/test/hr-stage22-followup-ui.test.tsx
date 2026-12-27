// SPDX-License-Identifier: AGPL-3.0-only
// SSR, i18n, and hookDriver tests for Stage 22 VN SME JD templates, follow-up queue panel,
// and ?candidateId=<uuid> deep-link auto-open (#8389).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_SME_JD_ROLE_KEYS,
  HR_SME_JD_TEMPLATES,
  formatHrChatNotificationText,
  type HrCandidateView,
  type HrRecruitingFollowUpQueueView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { describeError } from '../src/lib/errors.ts';
import { translatorFor } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const jdDraftMock = vi.hoisted(() => vi.fn());
const sendRemindersMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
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
  useParams: () => ({ slug: 'acme' }),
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
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      onMutate?: (variables: unknown) => Promise<unknown> | unknown;
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null });
      }
      const slot = hookDriver.mutations[idx]!;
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
              await options.onMutate?.(variables);
              const data = await options.mutationFn?.(variables);
              await options.onSuccess?.(data, variables);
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

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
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
    client: {
      hr: {
        recruiting: {
          openings: { add: vi.fn(), edit: vi.fn(), close: vi.fn() },
          candidates: {
            add: vi.fn(),
            edit: vi.fn(),
            moveStage: vi.fn(),
            scheduleInterview: vi.fn(),
            cancelInterview: vi.fn(),
            hire: vi.fn(),
            erase: vi.fn(),
          },
          jdDraft: jdDraftMock,
          sendFollowUpReminders: sendRemindersMock,
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrRecruitingFollowUpPanel } = await import('../src/components/hr-recruiting-followup-panel.tsx');
const { HrRecruitingContent, OpeningForm } = await import('../src/routes/hr-recruiting.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000951';
const CAND_OVERDUE = '00000000-0000-7000-8000-000000000201';
const CAND_UPCOMING = '00000000-0000-7000-8000-000000000202';
const CAND_READY = '00000000-0000-7000-8000-000000000203';

function sampleQueue(over: Partial<HrRecruitingFollowUpQueueView> = {}): HrRecruitingFollowUpQueueView {
  return {
    totalPending: 3,
    interviewUpcomingCount: 1,
    scorecardOverdueCount: 1,
    offerReadyToHireCount: 1,
    adminChannelReady: true,
    items: [
      {
        candidateId: CAND_OVERDUE,
        candidateCode: 'UV-00000201',
        displayName: 'Trần Quá Hạn Chấm Phiếu',
        legalEntityId: ENTITY_ID,
        openingId: '00000000-0000-7000-8000-000000000301',
        openingTitle: 'Kế toán tổng hợp',
        departmentId: '00000000-0000-7000-8000-000000000401',
        departmentName: 'Kế toán',
        stage: 'interview',
        milestone: 'scorecard_overdue',
        interviewStartsAt: '2026-10-10T02:00:00.000Z',
        interviewerUserId: '00000000-0000-7000-8000-000000000501',
        interviewerName: 'Lê Quản Lý',
        hasAcceptedOffer: false,
        hasSubmittedPreboarding: false,
        milestoneAt: '2026-10-10T02:00:00.000Z',
        hoursDelta: 30,
        managerUserId: '00000000-0000-7000-8000-000000000501',
        hasManagerChatOptIn: true,
      },
      {
        candidateId: CAND_READY,
        candidateCode: 'UV-00000203',
        displayName: 'Phạm Sẵn Sàng Nhận Việc',
        legalEntityId: ENTITY_ID,
        openingId: '00000000-0000-7000-8000-000000000302',
        openingTitle: 'Kỹ sư Phần mềm',
        departmentId: null,
        departmentName: null,
        stage: 'offer',
        milestone: 'offer_ready_to_hire',
        interviewStartsAt: null,
        interviewerUserId: null,
        interviewerName: null,
        hasAcceptedOffer: true,
        hasSubmittedPreboarding: false,
        milestoneAt: '2026-10-11T04:00:00.000Z',
        hoursDelta: 4,
        managerUserId: null,
        hasManagerChatOptIn: false,
      },
      {
        candidateId: CAND_UPCOMING,
        candidateCode: 'UV-00000202',
        displayName: 'Nguyễn Sắp Phỏng Vấn',
        legalEntityId: ENTITY_ID,
        openingId: '00000000-0000-7000-8000-000000000303',
        openingTitle: 'Nhân viên Kinh doanh & CSKH',
        departmentId: '00000000-0000-7000-8000-000000000402',
        departmentName: 'Kinh doanh',
        stage: 'interview',
        milestone: 'interview_upcoming',
        interviewStartsAt: '2026-10-12T07:00:00.000Z',
        interviewerUserId: null,
        interviewerName: null,
        hasAcceptedOffer: false,
        hasSubmittedPreboarding: false,
        milestoneAt: '2026-10-12T07:00:00.000Z',
        hoursDelta: 14,
        managerUserId: null,
        hasManagerChatOptIn: false,
      },
    ],
    ...over,
  };
}

function findByTestId(
  node: ReactNode,
  testId: string,
): ReactElement<Record<string, unknown>> | null {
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
}

describe('HR Stage 22 Recruiting Follow-up Queue, SME JD Templates & Deep-Link UI (#8389)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.refs = [];
    hookDriver.refCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    cache.current.clear();
    jdDraftMock.mockReset();
    sendRemindersMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('has complete vi/en translations, SME JD templates, command labels, error codes, and chat notification text without em/en dashes', () => {
    expect(HR_SME_JD_TEMPLATES).toHaveLength(6);
    expect(HR_SME_JD_TEMPLATES.map((tpl) => tpl.roleKey)).toEqual([...HR_SME_JD_ROLE_KEYS]);
    for (const tpl of HR_SME_JD_TEMPLATES) {
      expect(tpl.vi.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
      expect(tpl.vi.evaluationCriteria.length).toBeLessThanOrEqual(4);
      expect(tpl.en.evaluationCriteria.length).toBeGreaterThanOrEqual(3);
      expect(tpl.en.evaluationCriteria.length).toBeLessThanOrEqual(4);
      expect(tpl.suggestedMinWage).toMatch(/^\d+(\.\d{1,2})?$/);
      expect(tpl.suggestedMaxWage).toMatch(/^\d+(\.\d{1,2})?$/);
      expect(JSON.stringify(tpl)).not.toMatch(/[\u2013\u2014]/);
    }

    expect(Object.keys(viMessages.hrRecruiting.smeTemplates).sort()).toEqual(
      Object.keys(en.hrRecruiting.smeTemplates).sort(),
    );
    expect(Object.keys(viMessages.hrRecruiting.followUpQueue).sort()).toEqual(
      Object.keys(en.hrRecruiting.followUpQueue).sort(),
    );
    expect(viMessages.commands.hr.recruiting.follow_up_queue).toBeTruthy();
    expect(en.commands.hr.recruiting.follow_up_queue).toBeTruthy();
    expect(viMessages.commands.hr.recruiting.jd_templates).toBeTruthy();
    expect(en.commands.hr.recruiting.jd_templates).toBeTruthy();
    expect(viMessages.commands.hr.recruiting.reminders.send).toBeTruthy();
    expect(en.commands.hr.recruiting.reminders.send).toBeTruthy();

    for (const code of ['HR_LEGAL_ENTITY_NOT_FOUND', 'HR_CHAT_DEEP_LINK_INVALID'] as const) {
      const err = { code, status: 422, message: viMessages.kernelErrors.codes[code] };
      expect(describeError(err, translatorFor('vi'), 'vi')).toBe(viMessages.kernelErrors.codes[code]);
      expect(describeError(err, translatorFor('en'), 'en')).toBe(en.kernelErrors.codes[code]);
    }

    const combined = `${JSON.stringify(viMessages.hrRecruiting.smeTemplates)} ${JSON.stringify(en.hrRecruiting.smeTemplates)} ${JSON.stringify(viMessages.hrRecruiting.followUpQueue)} ${JSON.stringify(en.hrRecruiting.followUpQueue)} ${JSON.stringify(viMessages.commands.hr.recruiting)} ${JSON.stringify(en.commands.hr.recruiting)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);

    const msgVi = formatHrChatNotificationText({
      lang: 'vi',
      kind: 'recruiting_follow_up_reminder',
      summaryMeta: { date: '2026-10-12' },
      deepLinkUrl: `https://app.ludy.test/acme/hr/recruiting?candidateId=${CAND_OVERDUE}`,
    });
    const msgEn = formatHrChatNotificationText({
      lang: 'en',
      kind: 'recruiting_follow_up_reminder',
      summaryMeta: { date: '2026-10-12' },
      deepLinkUrl: `https://app.ludy.test/acme/hr/recruiting?candidateId=${CAND_OVERDUE}`,
    });
    expect(msgVi).toContain('ung vien tuyen dung');
    expect(msgVi).toContain(`candidateId=${CAND_OVERDUE}`);
    expect(msgEn).toContain('Recruiting candidate follow-up reminder');
    expect(msgEn).toContain(`candidateId=${CAND_OVERDUE}`);
  });

  it('renders milestone badges, channel status, and 44px touch targets in vi and en, plus empty and 403 hide states', () => {
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrRecruitingFollowUpPanel queueOverride={sampleQueue()} />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(htmlVi).toContain('data-testid="hr-recruiting-followup-panel"');
    expect(htmlVi).toContain('data-testid="hr-recruiting-followup-send-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain(viMessages.hrRecruiting.followUpQueue.title);
    expect(htmlVi).toContain('Trần Quá Hạn Chấm Phiếu');
    expect(htmlVi).toContain('data-testid="hr-recruiting-followup-badge-scorecard_overdue"');
    expect(htmlVi).toContain('data-testid="hr-recruiting-followup-badge-offer_ready_to_hire"');
    expect(htmlVi).toContain('data-testid="hr-recruiting-followup-badge-interview_upcoming"');
    expect(htmlVi).toContain('Quản lý đã bật nhận tin');
    expect(htmlVi).toContain('Kênh quản trị chung');
    expect(htmlVi).toContain(viMessages.hrRecruiting.followUpQueue.reviewBtn);

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrRecruitingFollowUpPanel queueOverride={sampleQueue({ adminChannelReady: false })} />
        </I18nProvider>
      </QueryClientProvider>,
    ).replaceAll('&amp;', '&');
    expect(htmlEn).toContain(en.hrRecruiting.followUpQueue.title);
    expect(htmlEn).toContain(en.hrRecruiting.followUpQueue.sendBtn);
    expect(htmlEn).toContain(en.hrRecruiting.followUpQueue.chatOptInManager);
    expect(htmlEn).toContain(en.hrRecruiting.followUpQueue.chatNoChannel);
    expect(htmlEn).toContain(en.hrRecruiting.followUpQueue.reviewBtn);

    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrRecruitingFollowUpPanel
            queueOverride={sampleQueue({
              totalPending: 0,
              interviewUpcomingCount: 0,
              scorecardOverdueCount: 0,
              offerReadyToHireCount: 0,
              items: [],
            })}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain(en.hrRecruiting.followUpQueue.emptyTitle);

    const hiddenHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrRecruitingFollowUpPanel
            entities={[]}
            errorOverride={{ status: 403, code: 'FORBIDDEN', message: 'FORBIDDEN' }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(hiddenHtml).toBe('');
  });

  it('dispatches reminders on 1-click send, renders feedback Notice, and triggers onReviewCandidate', async () => {
    sendRemindersMock.mockResolvedValueOnce({
      dryRun: false,
      dateVn: '2026-10-12',
      candidatesCount: 3,
      queuedCount: 2,
      deduplicatedCount: 1,
      skippedNoChannelCount: 0,
      items: [],
    });

    const onReviewCandidate = vi.fn();
    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrRecruitingFollowUpPanel({
          queueOverride: sampleQueue(),
          entities: [],
          onReviewCandidate,
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const reviewBtn = findByTestId(capturedTree, 'hr-recruiting-followup-review-btn')!;
    (reviewBtn.props.onClick as () => void)();
    expect(onReviewCandidate).toHaveBeenCalledWith(CAND_OVERDUE);

    const sendBtn = findByTestId(capturedTree, 'hr-recruiting-followup-send-btn')!;
    (sendBtn.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;

    expect(sendRemindersMock).toHaveBeenCalledWith({
      horizonDays: 3,
      dryRun: false,
    });

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(afterHtml).toContain('data-testid="hr-recruiting-followup-dispatch-notice"');
    expect(afterHtml).toContain('Đã xếp hàng 2 nhắc nhở, trùng lặp bỏ qua 1, thiếu kênh 0.');

    const filterGroup = findByTestId(capturedTree, 'hr-recruiting-followup-filters')!;
    expect(findByTestId(filterGroup, 'hr-recruiting-followup-filter-interview_upcoming')).not.toBeNull();
    (filterGroup.props.onValueChange as (next: string) => void)('interview_upcoming');
    const filteredHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(filteredHtml).toContain('role="radiogroup"');
    expect(filteredHtml).toContain('Nguyễn Sắp Phỏng Vấn');
    expect(filteredHtml).not.toContain('Trần Quá Hạn Chấm Phiếu');
  });

  it('populates OpeningForm deterministically when picking an SME JD template and keeps Ly JD draft available', () => {
    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = OpeningForm({
          departments: [],
          entities: [],
          onClose: vi.fn(),
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const selectEl = findByTestId(capturedTree, 'hr-opening-sme-template-select')!;
    (selectEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'accountant' },
    });

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(afterHtml).toContain('Kế toán tổng hợp');
    expect(afterHtml).toContain('12000000');
    expect(afterHtml).toContain('20000000');
    expect(afterHtml).toContain('data-testid="hr-opening-sme-template-criteria"');
    expect(afterHtml).toContain('Nắm vững nghiệp vụ hạch toán và kê khai thuế GTGT/TNCN');
    expect(afterHtml).toContain('data-testid="hr-opening-ly-jd-draft"');
  });

  it('passes selected milestoneFilter to server followUpQueue query so slices beyond top-100 render', () => {
    const overdueOnlyItem = sampleQueue().items[0]!;
    const slicedUpcomingItem = sampleQueue().items[2]!;
    cache.current.setQueryData(
      ['hr', 'recruiting', 'followUpQueue', { horizonDays: 3 }],
      sampleQueue({
        totalPending: 105,
        scorecardOverdueCount: 103,
        offerReadyToHireCount: 0,
        interviewUpcomingCount: 2,
        items: [overdueOnlyItem],
      }),
    );
    cache.current.setQueryData(
      ['hr', 'recruiting', 'followUpQueue', { milestone: 'interview_upcoming', horizonDays: 3 }],
      sampleQueue({
        totalPending: 105,
        scorecardOverdueCount: 103,
        offerReadyToHireCount: 0,
        interviewUpcomingCount: 2,
        items: [slicedUpcomingItem],
      }),
    );

    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrRecruitingFollowUpPanel({ entities: [] });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    const initialHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(initialHtml).toContain('Trần Quá Hạn Chấm Phiếu');
    expect(initialHtml).not.toContain('Nguyễn Sắp Phỏng Vấn');

    const filterGroup = findByTestId(capturedTree, 'hr-recruiting-followup-filters')!;
    expect(findByTestId(filterGroup, 'hr-recruiting-followup-filter-interview_upcoming')).not.toBeNull();
    (filterGroup.props.onValueChange as (next: string) => void)('interview_upcoming');

    const filteredHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(filteredHtml).toContain('Nguyễn Sắp Phỏng Vấn');
    expect(filteredHtml).not.toContain('Trần Quá Hạn Chấm Phiếu');
    const queryKeys = cache.current.getQueryCache().findAll().map((q) => q.queryKey);
    expect(queryKeys).toContainEqual([
      'hr',
      'recruiting',
      'followUpQueue',
      { milestone: 'interview_upcoming', horizonDays: 3 },
    ]);
  });

  it('ignores a late Ly JD draft response when an SME template is applied while the draft request is in flight', async () => {
    let resolveDraft!: (value: unknown) => void;
    jdDraftMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveDraft = resolve;
      }),
    );

    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = OpeningForm({
          departments: [],
          entities: [],
          onClose: vi.fn(),
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const titleEl = findByTestId(capturedTree, 'hr-opening-title')!;
    (titleEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Kế toán trưởng' },
    });
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const draftBtn = findByTestId(capturedTree, 'hr-opening-ly-jd-draft')!;
    expect(draftBtn.props.disabled).toBe(false);
    (draftBtn.props.onClick as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(jdDraftMock).toHaveBeenCalledTimes(1);

    const selectEl = findByTestId(capturedTree, 'hr-opening-sme-template-select')!;
    (selectEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'accountant' },
    });

    resolveDraft({
      fullText: 'STALE LY DRAFT TEXT THAT MUST NOT OVERWRITE TEMPLATE',
      ai: { used: true, reason: 'ok' },
    });
    await hookDriver.mutations[0]?.inFlight;

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    const accountantTpl = HR_SME_JD_TEMPLATES.find((tpl) => tpl.roleKey === 'accountant')!;
    expect(afterHtml).toContain(accountantTpl.vi.description);
    expect(afterHtml).not.toContain('STALE LY DRAFT TEXT THAT MUST NOT OVERWRITE TEMPLATE');
    expect(afterHtml).not.toContain(viMessages.hrRecruiting.stage7f.jdDraftProposalBadge);
  });

  it('auto-opens CandidateDetailPanel when ?candidateId=<uuid> is present in window.location.search', () => {
    vi.stubGlobal('window', { location: { search: `?candidateId=${CAND_OVERDUE}` } });
    const deepCandidate: HrCandidateView = {
      id: CAND_OVERDUE,
      legalEntityId: ENTITY_ID,
      openingId: null,
      openingTitle: 'Kế toán tổng hợp',
      departmentId: null,
      departmentName: 'Kế toán',
      displayName: 'Trần Quá Hạn Chấm Phiếu',
      email: 'overdue@example.com',
      phone: '0000000111',
      stage: 'interview',
      source: 'direct',
      sourceChannel: null,
      referredByEmployeeId: null,
      referredByEmployeeName: null,
      appliedViaCareers: false,
      pdplConsentedAt: null,
      hasCv: false,
      cvFilename: null,
      cvSizeBytes: null,
      yearsExperience: 3,
      matchedSkills: ['MISA'],
      expectedWage: '15000000',
      agreedWage: null,
      plannedStartOn: null,
      notes: null,
      interviewEventId: null,
      interviewStartsAt: '2026-10-10T02:00:00.000Z',
      interviewEndsAt: '2026-10-10T03:00:00.000Z',
      interviewerUserId: null,
      interviewerName: null,
      hiredEmployeeId: null,
      hiredAt: null,
      erasedAt: null,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    };
    cache.current.setQueryData(['hr', 'recruiting', 'candidates', 'get', { candidateId: CAND_OVERDUE }], deepCandidate);
    cache.current.setQueryData(['org', 'get'], { role: 'owner', slug: 'acme' });

    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrRecruitingContent />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="hr-candidate-detail"');
    expect(html).toContain('Trần Quá Hạn Chấm Phiếu');
  });
});
