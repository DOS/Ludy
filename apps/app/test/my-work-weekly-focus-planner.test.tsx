// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for Wave 29A Slice 3 (#9784, Epic #9780):
// Weekly Focus Planner tab inside MyWorkVyPlannerPanel, deterministic AI-off badge & usability,
// grouped-by-day editable slots, projected capacity impact, 1-click timeblockBatch apply,
// strictly @Vy (coworker="gm") attribution, >= 44px mobile touch targets, and org/epoch guards (#9331/#9364).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRef, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MyWorkDayCapacity, WeeklyFocusPlanResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';

interface DrivenMutationSlot {
  isPending: boolean;
  error: unknown;
  variables: unknown;
  inFlight: Promise<void> | null;
}

const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as DrivenMutationSlot[],
  mutationCursor: 0,
}));

const apiMocks = vi.hoisted(() => ({
  currentOrg: 'demo-org' as string | null,
  notesTodoPlan: vi.fn(),
  notesWeeklyFocusPlan: vi.fn(),
  todosTimeblockBatch: vi.fn(),
  todosReschedule: vi.fn(async (input: { todoIds: string[] }) => ({
    updated: input.todoIds.length,
    todoIds: input.todoIds,
  })),
  todosGet: vi.fn(),
  todosUpdate: vi.fn(),
  todosTimeblock: vi.fn(),
  toast: vi.fn(),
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
    useQuery: ((options: { queryKey: readonly unknown[] }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useQuery(options as Parameters<typeof actual.useQuery>[0]);
      }
      const data = queryClientState.current.getQueryData(options.queryKey);
      return {
        data,
        isSuccess: data !== undefined,
        error: null,
        isPending: false,
      };
    }) as typeof actual.useQuery,
    useMutation: ((options: {
      onMutate?: (variables: unknown) => Promise<unknown> | unknown;
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
      onError?: (err: unknown, variables: unknown) => Promise<unknown> | unknown;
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
              await options.onError?.(err, variables);
              slot.isPending = false;
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: apiMocks.toast,
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({ closeLabel, children, ...rest }: { closeLabel: string; children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'sheet-header' }, children),
    SheetBody: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h2', { 'data-slot': 'sheet-title' }, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => createElement('p', { 'data-slot': 'sheet-description' }, children),
  };
});

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const orgClient = {
    notes: {
      todoPlan: apiMocks.notesTodoPlan,
      weeklyFocusPlan: apiMocks.notesWeeklyFocusPlan,
      todos: {
        reschedule: apiMocks.todosReschedule,
        get: apiMocks.todosGet,
        update: apiMocks.todosUpdate,
        timeblock: apiMocks.todosTimeblock,
        timeblockBatch: apiMocks.todosTimeblockBatch,
      },
    },
  };
  return {
    client: node([]),
    clientForOrg: () => orgClient,
    getCurrentOrg: () => apiMocks.currentOrg,
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
  };
});

import { DateInput } from '../src/components/date-input.tsx';
import { TimeInput } from '../src/components/time-input.tsx';
import {
  MyWorkVyPlannerPanel,
  buildWeeklyBlockDrafts,
  computeProjectedDayCapacity,
  weeklyBlockKey,
} from '../src/components/my-work-vy-planner.tsx';
import { orpc } from '../src/lib/api.ts';

function collectElements(
  node: ReactNode,
  pred: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const item of node) collectElements(item, pred, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (pred(el)) out.push(el);
  if (el.props.children !== undefined) collectElements(el.props.children as ReactNode, pred, out);
  return out;
}

function requireByTestId(node: ReactNode, testId: string): ReactElement<Record<string, unknown>> {
  const found = collectElements(node, (el) => el.props['data-testid'] === testId)[0];
  if (!found) throw new Error(`missing testId ${testId}`);
  return found;
}

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={queryClientState.current}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const TODO_ID = '30000000-0000-4000-8000-000000000011';
const TASK_ID = '40000000-0000-4000-8000-000000000022';

const SAMPLE_DAYS: MyWorkDayCapacity[] = [
  {
    day: '2026-05-04',
    holidayName: null,
    workingMinutes: 480,
    externalBusyMinutes: 120,
    plannedTodoMinutes: 60,
    availableFocusMinutes: 300,
    utilizationPct: 38,
    status: 'free',
    freeWindows: [{ startMinute: 540, endMinute: 720, startTime: '09:00', endTime: '12:00', minutes: 180 }],
  },
  {
    day: '2026-05-05',
    holidayName: null,
    workingMinutes: 480,
    externalBusyMinutes: 240,
    plannedTodoMinutes: 0,
    availableFocusMinutes: 240,
    utilizationPct: 50,
    status: 'balanced',
    freeWindows: [{ startMinute: 840, endMinute: 1020, startTime: '14:00', endTime: '17:00', minutes: 180 }],
  },
];

const SAMPLE_WEEKLY_OFF: WeeklyFocusPlanResult = {
  ai: 'off',
  tainted: false,
  runId: null,
  today: '2026-05-04',
  startDay: '2026-05-04',
  toDay: '2026-05-08',
  timeZone: 'Asia/Ho_Chi_Minh',
  days: SAMPLE_DAYS,
  summary: 'Đã xếp 2 khung giờ tập trung trên 2 ngày trống theo năng suất làm việc.',
  blocks: [
    {
      kind: 'todo',
      id: TODO_ID,
      title: 'Chốt báo cáo tuần',
      day: '2026-05-04',
      startTime: '09:00',
      durationMinutes: 60,
      reason: 'Việc ưu tiên cao (P1): xếp khung giờ tập trung 60 phút.',
      priority: 1,
      dueOn: '2026-05-04',
      overdue: false,
      revision: 3,
      projectId: null,
      projectName: null,
    },
    {
      kind: 'task',
      id: TASK_ID,
      title: 'Hoàn thiện quy trình kho',
      day: '2026-05-05',
      startTime: '14:00',
      durationMinutes: 60,
      reason: 'Việc nhóm (Triển khai ERP): vừa khung giờ trống.',
      priority: null,
      dueOn: '2026-05-06',
      overdue: false,
      revision: null,
      projectId: '50000000-0000-4000-8000-000000000001',
      projectName: 'Triển khai ERP',
    },
  ],
  reschedules: [],
  dropped: 0,
};

describe('Wave 29A Slice 3: MyWorkVyPlannerPanel weekly focus planner (#9784)', () => {
  beforeEach(() => {
    const qc = queryClientState.current;
    qc.clear();
    apiMocks.currentOrg = 'demo-org';
    apiMocks.notesTodoPlan.mockReset();
    apiMocks.notesWeeklyFocusPlan.mockReset();
    apiMocks.todosTimeblockBatch.mockReset();
    apiMocks.todosReschedule.mockReset();
    apiMocks.toast.mockReset();
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.refs = [];
    hookDriver.refCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;

    qc.setQueryData(orpc.me.get.queryOptions().queryKey, {
      userId: 'u1',
      email: 'u1@example.com',
      displayName: null,
      orgs: [{ orgId: 'o1', slug: 'demo-org', name: 'Demo', role: 'member' }],
    });
    // AI explicitly OFF so tests prove weekly mode works 100% deterministically without AI!
    qc.setQueryData(orpc.notes.vyStatus.queryOptions({ input: {} }).queryKey, {
      available: false,
      reason: 'off',
      resetOn: null,
    });
    qc.setQueryData(orpc.ai.meter.queryOptions({ input: { module: 'notes' } }).queryKey, {
      aiOn: false,
      state: 'none' as const,
      percent: 0,
      scope: null,
      resetAt: '2026-12-01',
    });
  });

  it('computes weekly drafts and projected daily capacity impact accurately', () => {
    const drafts = buildWeeklyBlockDrafts(SAMPLE_WEEKLY_OFF);
    expect(Object.keys(drafts)).toEqual([`todo:${TODO_ID}`, `task:${TASK_ID}`]);

    const day1Impact = computeProjectedDayCapacity(SAMPLE_DAYS[0], SAMPLE_WEEKLY_OFF.blocks, drafts);
    // Base 180m + 60m = 240 / 480 = 50%
    expect(day1Impact).toEqual({
      addedMinutes: 60,
      basePct: 38,
      projectedPct: 50,
      overloaded: false,
    });

    // Unselecting block removes projected impact.
    const deselected = {
      ...drafts,
      [`todo:${TODO_ID}`]: { ...drafts[`todo:${TODO_ID}`]!, selected: false },
    };
    expect(computeProjectedDayCapacity(SAMPLE_DAYS[0], SAMPLE_WEEKLY_OFF.blocks, deselected).addedMinutes).toBe(0);
  });

  it('renders Weekly tab in deterministic AI-off mode with @Vy-only attribution, 44px touch targets, and grouped day blocks', () => {
    const ref = createRef<HTMLButtonElement>();
    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <MyWorkVyPlannerPanel
          slug="demo-org"
          open
          viewerTz="Asia/Ho_Chi_Minh"
          triggerRef={ref}
          onClose={() => {}}
          defaultMode="weekly"
          initialWeeklyResult={SAMPLE_WEEKLY_OFF}
        />,
      ),
    );

    expect(viHtml).toContain('my-work-vy-mode-toggle');
    expect(viHtml).toContain('Hôm nay');
    expect(viHtml).toContain('Tuần này');
    expect(viHtml).toContain('my-work-vy-ai-off-badge');
    expect(viHtml).toContain('Gợi ý tự động (AI tắt)');
    expect(viHtml).toContain('data-testid="coworker-attribution"');
    expect(viHtml).toContain('Chốt báo cáo tuần');
    expect(viHtml).toContain('Hoàn thiện quy trình kho');
    expect(viHtml).toContain('Việc nhóm · Triển khai ERP');
    expect(viHtml).toContain('my-work-weekly-day-capacity-2026-05-04');
    expect(viHtml).toContain('Áp dụng các khung giờ đã chọn (2)');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toContain('Hỏi Ly');
    expect(viHtml).not.toContain('trợ lý');
    expect(viHtml).not.toContain('uppercase');

    // Also verify English deterministic badge.
    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <MyWorkVyPlannerPanel
          slug="demo-org"
          open
          viewerTz="Asia/Ho_Chi_Minh"
          triggerRef={ref}
          onClose={() => {}}
          defaultMode="weekly"
          initialWeeklyResult={SAMPLE_WEEKLY_OFF}
        />,
      ),
    );
    expect(enHtml).toContain('Deterministic plan (AI off)');
    expect(enHtml).toContain('Apply selected focus blocks (2)');
    expect(enHtml).not.toContain('Ask Ly');
    expect(enHtml).not.toContain('assistant');

    // Source-level guardrail check: strictly coworker="gm", zero Hỏi Ly, zero em dash.
    const src = readFileSync(new URL('../src/components/my-work-vy-planner.tsx', import.meta.url), 'utf8');
    expect(src).toContain('coworker="gm"');
    expect(src).not.toContain('Hỏi Ly');
    expect(src).not.toContain('uppercase');
    expect(src).not.toContain('\u2014');
  });

  it('edits a weekly slot and calls notes.todos.timeblockBatch atomically on 1-click apply', async () => {
    const ref = createRef<HTMLButtonElement>();
    let capturedTree: ReactNode = null;
    function Probe(props: Parameters<typeof MyWorkVyPlannerPanel>[0]) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        const rendered = MyWorkVyPlannerPanel(props);
        capturedTree = rendered;
        return rendered;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }
    const renderProbe = () =>
      renderToStaticMarkup(
        wrap(
          'vi',
          <Probe
            slug="demo-org"
            open
            viewerTz="Asia/Ho_Chi_Minh"
            triggerRef={ref}
            onClose={() => {}}
            defaultMode="weekly"
            initialWeeklyResult={SAMPLE_WEEKLY_OFF}
          />,
        ),
      );

    renderProbe();

    // Edit first block's day, time, and duration.
    const dateInputs = collectElements(capturedTree, (el) => el.type === DateInput);
    const timeInputs = collectElements(capturedTree, (el) => el.type === TimeInput);
    (dateInputs[0]!.props.onChange as (v: string) => void)('2026-05-06');
    (timeInputs[0]!.props.onChange as (v: string) => void)('10:30');
    const todoKey = weeklyBlockKey(SAMPLE_WEEKLY_OFF.blocks[0]!);
    (requireByTestId(capturedTree, `my-work-weekly-block-duration-${todoKey}`).props.onChange as (e: {
      target: { value: string };
    }) => void)({ target: { value: '120' } });

    renderProbe();

    apiMocks.todosTimeblockBatch.mockResolvedValueOnce({
      applied: [
        {
          todoId: TODO_ID,
          revision: 4,
          calendarEventId: '60000000-0000-4000-8000-000000000001',
          dueOn: '2026-05-06',
          dueTime: '10:30',
          durationMinutes: 120,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
      createdFocusTodos: [
        {
          todoId: '70000000-0000-4000-8000-000000000001',
          taskId: TASK_ID,
          revision: 1,
          calendarEventId: '60000000-0000-4000-8000-000000000002',
          dueOn: '2026-05-05',
          dueTime: '14:00',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
      skipped: [],
    });

    (requireByTestId(capturedTree, 'my-work-weekly-apply-batch').props.onClick as () => void)();
    // Index 5 = applyWeeklyBatch (indices 0..3 preserved for daily planner, index 4 = weeklyPlanMutation).
    await hookDriver.mutations[5]!.inFlight;

    expect(apiMocks.todosTimeblockBatch).toHaveBeenCalledWith({
      items: [
        {
          todoId: TODO_ID,
          revision: 3,
          dueOn: '2026-05-06',
          dueTime: '10:30',
          durationMinutes: 120,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
      taskFocusBlocks: [
        {
          taskId: TASK_ID,
          title: 'Hoàn thiện quy trình kho',
          dueOn: '2026-05-05',
          dueTime: '14:00',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
    });
    expect(apiMocks.toast).toHaveBeenCalledWith('Đã xếp 2 khung giờ tập trung vào lịch.', 'success');

    const afterHtml = renderProbe();
    expect(afterHtml).toContain(`my-work-weekly-block-applied-todo:${TODO_ID}`);
    expect(afterHtml).toContain(`my-work-weekly-block-applied-task:${TASK_ID}`);
  });

  it('applies weekly blocks then separate overdue reschedules cleanly without revision conflict', async () => {
    const overdueOnlyId = '30000000-0000-4000-8000-000000000099';
    const planWithReschedule: WeeklyFocusPlanResult = {
      ...SAMPLE_WEEKLY_OFF,
      reschedules: [
        {
          todoId: overdueOnlyId,
          title: 'Việc quá hạn chưa đủ khung giờ',
          currentDueOn: '2026-05-01',
          dueOn: '2026-05-06',
          reason: 'Dời sang ngày làm việc trống gần nhất.',
          revision: 2,
        },
      ],
    };

    const ref = createRef<HTMLButtonElement>();
    let capturedTree: ReactNode = null;
    function Probe(props: Parameters<typeof MyWorkVyPlannerPanel>[0]) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        const rendered = MyWorkVyPlannerPanel(props);
        capturedTree = rendered;
        return rendered;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }
    const renderProbe = () =>
      renderToStaticMarkup(
        wrap(
          'vi',
          <Probe
            slug="demo-org"
            open
            viewerTz="Asia/Ho_Chi_Minh"
            triggerRef={ref}
            onClose={() => {}}
            defaultMode="weekly"
            initialWeeklyResult={planWithReschedule}
          />,
        ),
      );

    renderProbe();

    apiMocks.todosTimeblockBatch.mockResolvedValueOnce({
      applied: [
        {
          todoId: TODO_ID,
          revision: 4,
          calendarEventId: '60000000-0000-4000-8000-000000000010',
          dueOn: '2026-05-04',
          dueTime: '09:00',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
      createdFocusTodos: [
        {
          todoId: '70000000-0000-4000-8000-000000000010',
          taskId: TASK_ID,
          revision: 1,
          calendarEventId: '60000000-0000-4000-8000-000000000011',
          dueOn: '2026-05-05',
          dueTime: '14:00',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
      ],
      skipped: [],
    });

    (requireByTestId(capturedTree, 'my-work-weekly-apply-batch').props.onClick as () => void)();
    await hookDriver.mutations[5]!.inFlight;
    renderProbe();

    apiMocks.todosReschedule.mockResolvedValueOnce({
      updated: 1,
      todoIds: [overdueOnlyId],
    });
    (requireByTestId(capturedTree, 'my-work-weekly-reschedule-apply-all').props.onClick as () => void)();
    await hookDriver.mutations[6]!.inFlight;

    expect(apiMocks.todosReschedule).toHaveBeenCalledWith({
      todoIds: [overdueOnlyId],
      dueOn: '2026-05-06',
      expectedRevision: 2,
    });
  });

  it('discards stale in-flight weekly plan response if org context or cache epoch changed (#9331/#9364)', async () => {
    const ref = createRef<HTMLButtonElement>();
    let capturedTree: ReactNode = null;
    function Probe(props: Parameters<typeof MyWorkVyPlannerPanel>[0]) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        const rendered = MyWorkVyPlannerPanel(props);
        capturedTree = rendered;
        return rendered;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }
    const renderProbe = () =>
      renderToStaticMarkup(
        wrap(
          'vi',
          <Probe
            slug="demo-org"
            open
            viewerTz="Asia/Ho_Chi_Minh"
            triggerRef={ref}
            onClose={() => {}}
            defaultMode="weekly"
            initialWeeklyResult={SAMPLE_WEEKLY_OFF}
          />,
        ),
      );

    renderProbe();

    let resolvePlan!: (res: WeeklyFocusPlanResult) => void;
    let markPlanStarted!: () => void;
    const planStarted = new Promise<void>((resolve) => {
      markPlanStarted = resolve;
    });
    apiMocks.notesWeeklyFocusPlan.mockImplementationOnce(() => {
      markPlanStarted();
      return new Promise<WeeklyFocusPlanResult>((resolve) => {
        resolvePlan = resolve;
      });
    });

    (requireByTestId(capturedTree, 'my-work-weekly-rerun-btn').props.onClick as () => void)();
    await planStarted;
    // Simulate cache clear / org switch while request is in flight.
    bumpCacheEpoch(queryClientState.current);
    apiMocks.currentOrg = 'other-org';

    resolvePlan({
      ...SAMPLE_WEEKLY_OFF,
      summary: 'SHOULD_NOT_APPEAR_AFTER_ORG_SWITCH',
    });
    await hookDriver.mutations[4]!.inFlight;

    const html = renderProbe();
    expect(html).not.toContain('SHOULD_NOT_APPEAR_AFTER_ORG_SWITCH');
  });
});
