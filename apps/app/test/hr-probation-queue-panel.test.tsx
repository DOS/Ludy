// SPDX-License-Identifier: AGPL-3.0-only
// SSR, i18n, and hookDriver mutation tests for Stage 21 Probation 30/60-day Queue Panel (#8267).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  formatHrChatNotificationText,
  type HrProbationDueQueueView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const sendRemindersMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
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
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: {
      hr: {
        probation: {
          sendReminders: sendRemindersMock,
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrProbationQueuePanel } = await import('../src/components/hr-probation-queue-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000951';
const EMP_OVERDUE = '00000000-0000-7000-8000-000000000101';
const EMP_WARN = '00000000-0000-7000-8000-000000000102';
const EMP_DAY30 = '00000000-0000-7000-8000-000000000103';

function sampleQueue(over: Partial<HrProbationDueQueueView> = {}): HrProbationDueQueueView {
  return {
    totalPending: 3,
    day30Count: 1,
    endWarningCount: 1,
    overdueCount: 1,
    adminChannelReady: true,
    items: [
      {
        employeeId: EMP_OVERDUE,
        employmentId: '00000000-0000-7000-8000-000000000201',
        employeeCode: 'NV-00000101',
        displayName: 'Nguyễn Văn Quá Hạn',
        departmentId: '00000000-0000-7000-8000-000000000301',
        departmentName: 'Kinh doanh',
        legalEntityId: ENTITY_ID,
        effectiveFrom: '2026-08-01',
        probationEndOn: '2026-09-29',
        milestone: 'due_or_overdue',
        milestoneDate: '2026-09-29',
        daysRemaining: -2,
        managerUserId: '00000000-0000-7000-8000-000000000401',
        hasManagerChatOptIn: true,
      },
      {
        employeeId: EMP_WARN,
        employmentId: '00000000-0000-7000-8000-000000000202',
        employeeCode: 'NV-00000102',
        displayName: 'Trần Thị Sắp Hết',
        departmentId: '00000000-0000-7000-8000-000000000302',
        departmentName: 'Vận hành',
        legalEntityId: ENTITY_ID,
        effectiveFrom: '2026-08-10',
        probationEndOn: '2026-10-08',
        milestone: 'end_7d_warning',
        milestoneDate: '2026-10-08',
        daysRemaining: 7,
        managerUserId: null,
        hasManagerChatOptIn: false,
      },
      {
        employeeId: EMP_DAY30,
        employmentId: '00000000-0000-7000-8000-000000000203',
        employeeCode: 'NV-00000103',
        displayName: 'Lê Văn Check-in',
        departmentId: null,
        departmentName: null,
        legalEntityId: ENTITY_ID,
        effectiveFrom: '2026-09-03',
        probationEndOn: '2026-11-02',
        milestone: 'day_30_checkin',
        milestoneDate: '2026-10-03',
        daysRemaining: 2,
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

describe('HR Stage 21 Probation Queue Panel UI & i18n (#8267)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    cache.current.clear();
    sendRemindersMock.mockReset();
  });

  it('has complete vi and en translations, command labels, and probation_milestone_reminder chat text without em/en dashes', () => {
    const viKeys = Object.keys(viMessages.hrEmployees.probationQueue).sort();
    const enKeys = Object.keys(en.hrEmployees.probationQueue).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.commands.hr.probation.due_queue).toBeTruthy();
    expect(en.commands.hr.probation.due_queue).toBeTruthy();
    expect(viMessages.commands.hr.probation.reminders.send).toBeTruthy();
    expect(en.commands.hr.probation.reminders.send).toBeTruthy();

    const combined = `${JSON.stringify(viMessages.hrEmployees.probationQueue)} ${JSON.stringify(en.hrEmployees.probationQueue)} ${JSON.stringify(viMessages.commands.hr.probation)} ${JSON.stringify(en.commands.hr.probation)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);

    const msgVi = formatHrChatNotificationText({
      lang: 'vi',
      kind: 'probation_milestone_reminder',
      summaryMeta: { date: '2026-10-08' },
      deepLinkUrl: 'https://app.ludy.test/o/demo/hr/employees?employeeId=1&tab=probation',
    });
    const msgEn = formatHrChatNotificationText({
      lang: 'en',
      kind: 'probation_milestone_reminder',
      summaryMeta: { date: '2026-10-08' },
      deepLinkUrl: 'https://app.ludy.test/o/demo/hr/employees?employeeId=1&tab=probation',
    });
    expect(msgVi).toContain('thu viec');
    expect(msgVi).toContain('tab=probation');
    expect(msgEn).toContain('Probation milestone');
    expect(msgEn).toContain('tab=probation');
  });

  it('renders milestone counts, badges, chat opt-in status, and 44px targets in vi & en', () => {
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrProbationQueuePanel queueOverride={sampleQueue()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-probation-queue-panel"');
    expect(htmlVi).toContain('data-testid="hr-probation-queue-send-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('Gửi nhắc thử việc (Zalo OA / Telegram)');
    expect(htmlVi).toContain('Nguyễn Văn Quá Hạn');
    expect(htmlVi).toContain('data-testid="hr-probation-badge-due_or_overdue"');
    expect(htmlVi).toContain('data-testid="hr-probation-badge-end_7d_warning"');
    expect(htmlVi).toContain('data-testid="hr-probation-badge-day_30_checkin"');
    expect(htmlVi).toContain('Quản lý đã bật nhận tin');
    expect(htmlVi).toContain('Kênh quản trị chung');
    expect(htmlVi).toContain('Đánh giá');

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrProbationQueuePanel queueOverride={sampleQueue({ adminChannelReady: false })} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlEn).toContain(en.hrEmployees.probationQueue.title);
    expect(htmlEn).toContain(en.hrEmployees.probationQueue.sendBtn);
    expect(htmlEn).toContain(en.hrEmployees.probationQueue.chatOptInManager);
    expect(htmlEn).toContain(en.hrEmployees.probationQueue.chatNoChannel);
    expect(htmlEn).toContain(en.hrEmployees.probationQueue.reviewBtn);
  });

  it('renders empty state and hides panel on 403 scope error', () => {
    setActiveLocale('vi');
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrProbationQueuePanel
            queueOverride={sampleQueue({
              totalPending: 0,
              day30Count: 0,
              endWarningCount: 0,
              overdueCount: 0,
              items: [],
            })}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain(viMessages.hrEmployees.probationQueue.emptyTitle);

    const hiddenHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrProbationQueuePanel
            entities={[]}
            errorOverride={{ status: 403, code: 'FORBIDDEN', message: 'FORBIDDEN' }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(hiddenHtml).toBe('');
  });

  it('dispatches reminders on 1-click send, renders Notice feedback, and triggers onReviewEmployee on click', async () => {
    sendRemindersMock.mockResolvedValueOnce({
      dryRun: false,
      dateVn: '2026-10-01',
      candidatesCount: 3,
      queuedCount: 2,
      deduplicatedCount: 1,
      skippedNoChannelCount: 0,
      items: [],
    });

    const onReviewEmployee = vi.fn();
    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrProbationQueuePanel({
          queueOverride: sampleQueue(),
          entities: [],
          onReviewEmployee,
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

    const reviewBtn = findByTestId(capturedTree, 'hr-probation-queue-review-btn')!;
    (reviewBtn.props.onClick as () => void)();
    expect(onReviewEmployee).toHaveBeenCalledWith(EMP_OVERDUE);

    const sendBtn = findByTestId(capturedTree, 'hr-probation-queue-send-btn')!;
    (sendBtn.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;

    expect(sendRemindersMock).toHaveBeenCalledWith({
      horizonDays: 14,
      dryRun: false,
    });

    const afterHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(afterHtml).toContain('data-testid="hr-probation-queue-dispatch-notice"');
    expect(afterHtml).toContain('role="status"');
    expect(afterHtml).toContain('Đã xếp hàng 2 nhắc nhở, trùng lặp bỏ qua 1, thiếu kênh 0.');
  });
});
