// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 19C Slice 3 (#8920, Refs #8915):
// Project Calendar View (Month & Week), timezone-safe helpers, startOn clamping,
// drag-and-drop & keyboard rescheduling, unscheduled panel, quick date create,
// read-only/checkedOut locks, and @Vy schedule risk assist human-clicked Apply.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useState,
  act,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectMilestone,
  ProjectScheduleAssistResult,
  ProjectSeat,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { taskDueDay } from '../src/lib/agents.ts';
import {
  buildProjectSnapshotIcs,
  downloadProjectCalendarIcs,
  projectCalendarFeedHttpsUrl,
  projectCalendarFeedWebcalUrl,
} from '../src/lib/project-calendar-ics.ts';
import {
  addCalendarDays,
  bucketCalendarItems,
  buildMonthGrid,
  buildReschedulePayload,
  buildWeekGrid,
  formatCalendarRangeLabel,
  resolveRescheduleDates,
  shiftCalendarAnchor,
} from '../src/lib/project-calendar.ts';
import { DEFAULT_PROJECT_DISPLAY_PREFS } from '../src/lib/project-display-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  scheduleAssistResult: null as ProjectScheduleAssistResult | null,
  scheduleAssistCalls: [] as Array<Record<string, unknown>>,
  calendarFeed: null as {
    id: string;
    projectId: string;
    privacyMasked: boolean;
    includeMilestones: boolean;
    includeTasks: boolean;
    createdAt: string;
    updatedAt: string;
  } | null,
  calendarFeedSeq: 0,
  calendarFeedCalls: [] as Array<{ op: string; input: Record<string, unknown> }>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

  function Popover({
    open: controlledOpen,
    onOpenChange,
    defaultOpen = false,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    defaultOpen?: boolean;
    children?: ReactNode;
  }) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
    const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
  }

  function PopoverTrigger({
    render,
    children,
    onClick,
    disabled,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) {
    const { open, setOpen } = useContext(PopoverCtx);
    const handleClick = (e: unknown) => {
      if (disabled) return;
      onClick?.(e);
      setOpen(!open);
    };
    if (render && isValidElement(render)) {
      return cloneElement(render, { ...rest, disabled, onClick: handleClick }, children);
    }
    return (
      <button type="button" disabled={disabled} onClick={handleClick} {...rest}>
        {children}
      </button>
    );
  }

  function PopoverContent({
    children,
    ...rest
  }: {
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    const { open } = useContext(PopoverCtx);
    if (!open) return null;
    return <div {...rest}>{children}</div>;
  }

  function PopoverTitle({
    children,
    ...rest
  }: {
    children?: ReactNode;
    [key: string]: unknown;
  }) {
    return <h3 {...rest}>{children}</h3>;
  }

  return { Popover, PopoverTrigger, PopoverContent, PopoverTitle };
});

vi.mock('@ludy/ui/components/switch', () => ({
  Switch: ({
    checked = false,
    disabled = false,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } },
  });
  const makeNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'projects.scheduleAssist') {
                testState.scheduleAssistCalls.push(opts?.input ?? {});
                return testState.scheduleAssistResult;
              }
              if (joined === 'projects.calendarFeed.get') {
                testState.calendarFeedCalls.push({ op: 'get', input: opts?.input ?? {} });
                return testState.calendarFeed;
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: Record<string, unknown> }) => [...path, ...(opts?.input ? [opts.input] : [])];
        return makeNode([...path, prop]);
      },
      apply: (_t, _thisArg, argArray: unknown[]) => {
        const joined = path.join('.');
        const input = (argArray[0] ?? {}) as Record<string, unknown>;
        if (joined === 'projects.calendarFeed.upsert') {
          testState.calendarFeedCalls.push({ op: 'upsert', input });
          const created = testState.calendarFeed === null;
          testState.calendarFeed = {
            id: testState.calendarFeed?.id ?? '00000000-0000-4000-8000-000000000901',
            projectId: String(input.projectId ?? ''),
            privacyMasked:
              typeof input.privacyMasked === 'boolean'
                ? input.privacyMasked
                : (testState.calendarFeed?.privacyMasked ?? true),
            includeMilestones:
              typeof input.includeMilestones === 'boolean'
                ? input.includeMilestones
                : (testState.calendarFeed?.includeMilestones ?? true),
            includeTasks:
              typeof input.includeTasks === 'boolean'
                ? input.includeTasks
                : (testState.calendarFeed?.includeTasks ?? true),
            createdAt: testState.calendarFeed?.createdAt ?? '2026-12-15T08:00:00.000Z',
            updatedAt: '2026-12-15T08:05:00.000Z',
          };
          const token = created
            ? `${'a'.repeat(42)}${String(++testState.calendarFeedSeq).slice(-1)}`
            : null;
          return Promise.resolve({ feed: testState.calendarFeed, token });
        }
        if (joined === 'projects.calendarFeed.rotate') {
          testState.calendarFeedCalls.push({ op: 'rotate', input });
          testState.calendarFeed = {
            id: '00000000-0000-4000-8000-000000000902',
            projectId: String(input.projectId ?? ''),
            privacyMasked:
              typeof input.privacyMasked === 'boolean'
                ? input.privacyMasked
                : (testState.calendarFeed?.privacyMasked ?? true),
            includeMilestones:
              typeof input.includeMilestones === 'boolean'
                ? input.includeMilestones
                : (testState.calendarFeed?.includeMilestones ?? true),
            includeTasks:
              typeof input.includeTasks === 'boolean'
                ? input.includeTasks
                : (testState.calendarFeed?.includeTasks ?? true),
            createdAt: '2026-12-15T08:10:00.000Z',
            updatedAt: '2026-12-15T08:10:00.000Z',
          };
          return Promise.resolve({
            feed: testState.calendarFeed,
            token: `${'b'.repeat(42)}${String(++testState.calendarFeedSeq).slice(-1)}`,
          });
        }
        if (joined === 'projects.calendarFeed.revoke') {
          testState.calendarFeedCalls.push({ op: 'revoke', input });
          const had = testState.calendarFeed !== null;
          testState.calendarFeed = null;
          return Promise.resolve({ revoked: had });
        }
        return Promise.resolve({});
      },
    });
  return {
    client: makeNode([]),
    clientForOrg: () => makeNode([]),
    orpc: makeNode([]),
    queryClient: testState.queryClient,
    errorMessage: (err: unknown) => String(err),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCalendarView } = await import('../src/components/projects/project-calendar-view.tsx');
const { ProjectWorkToolbar } = await import('../src/components/project-work-toolbar.tsx');
const { ProjectDisplayPopover } = await import('../src/components/project-display-popover.tsx');

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const SEAT_ID = '00000000-0000-4000-8000-000000000010';
const TASK_A_ID = '00000000-0000-4000-8000-000000000101';
const TASK_B_ID = '00000000-0000-4000-8000-000000000102';
const TASK_LOCKED_ID = '00000000-0000-4000-8000-000000000103';
const TASK_UNSCHED_ID = '00000000-0000-4000-8000-000000000104';
const MILESTONE_ID = '00000000-0000-4000-8000-000000000201';
const TZ = 'Asia/Ho_Chi_Minh';
const TODAY = '2026-12-15';

const SEAT: ProjectSeat = {
  id: SEAT_ID,
  title: 'Kỹ sư Frontend',
  status: 'active',
  onProject: true,
  holder: { type: 'user', userId: 'u1', displayName: 'Minh Anh', email: 'minh@example.com' },
};

function makeTask(overrides: Partial<ProjectTaskCard> = {}): ProjectTaskCard {
  return {
    id: TASK_A_ID,
    title: 'Hoàn thiện báo giá khách hàng',
    description: null,
    status: 'in_progress',
    columnId: null,
    assigneePositionId: SEAT_ID,
    startOn: '2026-12-10',
    due: '2026-12-16T16:59:00.000Z', // 2026-12-16 23:59 +07:00
    checklist: [],
    tainted: false,
    checkedOut: false,
    commentCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    addedAt: '2026-12-01T00:00:00.000Z',
    priority: 'high',
    issueType: 'feature',
    milestoneId: null,
    milestoneName: null,
    labels: [],
    taskKey: 'LUD-12',
    ...overrides,
  };
}

function makeMilestone(overrides: Partial<ProjectMilestone> = {}): ProjectMilestone {
  return {
    id: MILESTONE_ID,
    projectId: PROJECT_ID,
    name: 'Ra mắt bản thử nghiệm',
    description: null,
    targetOn: '2026-12-18',
    status: 'open',
    sortKey: 'a0',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    taskCount: 3,
    doneTaskCount: 1,
    ...overrides,
  };
}

const SAMPLE_ASSIST_RESULT: ProjectScheduleAssistResult = {
  projectId: PROJECT_ID,
  today: TODAY,
  summary: 'Phát hiện 1 công việc quá hạn và 1 việc gấp chưa có hạn.',
  counts: {
    overdue: 1,
    milestoneSlip: 0,
    dayOverload: 0,
    unscheduledUrgent: 1,
    totalRisks: 2,
  },
  suggestions: [
    {
      taskId: TASK_A_ID,
      taskTitle: 'Hoàn thiện báo giá khách hàng',
      riskKind: 'overdue',
      currentDue: '2026-12-12',
      suggestedDue: '2026-12-17',
      reason: 'Công việc đang mở đã quá hạn 3 ngày.',
    },
    {
      taskId: TASK_LOCKED_ID,
      taskTitle: 'Việc đang bị khóa xử lý',
      riskKind: 'unscheduled_urgent',
      currentDue: null,
      suggestedDue: '2026-12-18',
      reason: 'Ưu tiên khẩn cấp nhưng chưa có hạn hoàn thành.',
    },
  ],
  source: 'deterministic',
  fallbackReason: 'ai_off',
  tainted: false,
};

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={testState.queryClient}>
      <IntlProvider locale={locale} timeZone={TZ} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

async function typeInto(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    valueSetter.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

describe('project-calendar pure date, grid, bucketing & startOn clamping helpers', () => {
  it('builds Monday-first 42-cell Month grid and 7-day Week grid with accurate flags', () => {
    // 2026-12-01 is a Tuesday, so Monday-first grid starts on 2026-11-30.
    const monthCells = buildMonthGrid('2026-12-15', '2026-12-15');
    expect(monthCells).toHaveLength(42);
    expect(monthCells[0]?.date).toBe('2026-11-30');
    expect(monthCells[0]?.inCurrentMonth).toBe(false);
    expect(monthCells[0]?.weekdayIndex).toBe(0);
    expect(monthCells[1]?.date).toBe('2026-12-01');
    expect(monthCells[1]?.inCurrentMonth).toBe(true);
    expect(monthCells.find((c) => c.date === '2026-12-15')?.isToday).toBe(true);
    expect(monthCells[5]?.isWeekend).toBe(true); // Saturday
    expect(monthCells[6]?.isWeekend).toBe(true); // Sunday
    expect(monthCells[41]?.date).toBe('2027-01-10');

    // Week containing 2026-12-15 (Tuesday): Monday 2026-12-14 -> Sunday 2026-12-20.
    const weekCells = buildWeekGrid('2026-12-15', '2026-12-15');
    expect(weekCells).toHaveLength(7);
    expect(weekCells[0]?.date).toBe('2026-12-14');
    expect(weekCells[6]?.date).toBe('2026-12-20');
    expect(weekCells[1]?.isToday).toBe(true);
  });

  it('shifts anchors safely across months, leap years, and weeks', () => {
    expect(shiftCalendarAnchor('2026-12-15', 'month', 1)).toBe('2027-01-01');
    expect(shiftCalendarAnchor('2026-01-31', 'month', 1)).toBe('2026-02-01');
    expect(shiftCalendarAnchor('2026-01-15', 'month', -1)).toBe('2025-12-01');
    expect(shiftCalendarAnchor('2026-12-15', 'week', 1)).toBe('2026-12-22');
    expect(shiftCalendarAnchor('2026-12-15', 'week', -1)).toBe('2026-12-08');
    expect(addCalendarDays('2028-02-28', 1)).toBe('2028-02-29'); // leap year

    const viMonthLabel = formatCalendarRangeLabel('2026-12-15', 'month', 'vi');
    expect(viMonthLabel).toBe('Tháng 12, 2026');
    expect(viMonthLabel).not.toContain('\u2014');
    const weekLabel = formatCalendarRangeLabel('2026-12-15', 'week', 'vi');
    expect(weekLabel).toBe('14/12 - 20/12/2026');
    expect(weekLabel).not.toContain('\u2014');
  });

  it('buckets tasks timezone-safely, places open milestones on targetOn, and separates open unscheduled tasks', () => {
    const tasks: ProjectTaskCard[] = [
      // 2026-12-14T17:00:00.000Z is 2026-12-15 00:00 in Asia/Ho_Chi_Minh (+07:00) -> must bucket on 2026-12-15!
      makeTask({ id: TASK_A_ID, due: '2026-12-14T17:00:00.000Z', priority: 'urgent' }),
      makeTask({ id: TASK_B_ID, due: '2026-12-15T05:00:00.000Z', priority: 'low', status: 'done' }),
      makeTask({ id: TASK_UNSCHED_ID, due: null, status: 'todo', priority: 'high' }),
      // Completed task without due should not clutter unscheduled panel.
      makeTask({ id: '00000000-0000-4000-8000-000000000199', due: null, status: 'done' }),
    ];
    const milestones: ProjectMilestone[] = [
      makeMilestone({ id: MILESTONE_ID, targetOn: '2026-12-18', status: 'open' }),
      makeMilestone({ id: '00000000-0000-4000-8000-000000000202', targetOn: '2026-12-18', status: 'archived' }),
    ];

    const bucketed = bucketCalendarItems(tasks, milestones, { timeZone: TZ, showCompleted: true });
    expect(bucketed.byDate.get('2026-12-15')?.tasks.map((t) => t.id)).toEqual([TASK_A_ID, TASK_B_ID]);
    expect(bucketed.byDate.get('2026-12-14')).toBeUndefined();
    expect(bucketed.byDate.get('2026-12-18')?.milestones.map((m) => m.id)).toEqual([MILESTONE_ID]);
    expect(bucketed.unscheduled.map((t) => t.id)).toEqual([TASK_UNSCHED_ID]);

    const hideCompleted = bucketCalendarItems(tasks, milestones, {
      timeZone: TZ,
      showCompleted: false,
      showMilestones: false,
    });
    expect(hideCompleted.byDate.get('2026-12-15')?.tasks.map((t) => t.id)).toEqual([TASK_A_ID]);
    expect(hideCompleted.byDate.get('2026-12-18')).toBeUndefined();
  });

  it('clamps startOn when rescheduling before startOn, preserves startOn when valid, and keeps null when unset', () => {
    expect(resolveRescheduleDates({ startOn: '2026-12-10' }, '2026-12-15')).toEqual({
      startOn: '2026-12-10',
      dueDay: '2026-12-15',
    });
    expect(resolveRescheduleDates({ startOn: '2026-12-20' }, '2026-12-15')).toEqual({
      startOn: '2026-12-15',
      dueDay: '2026-12-15',
    });
    expect(resolveRescheduleDates({ startOn: null }, '2026-12-15')).toEqual({
      startOn: null,
      dueDay: '2026-12-15',
    });
    expect(resolveRescheduleDates({ startOn: '2026-12-10' }, null)).toEqual({
      startOn: '2026-12-10',
      dueDay: null,
    });

    const payload = buildReschedulePayload({ startOn: '2026-12-20' }, '2026-12-15', TZ);
    expect(payload.startOn).toBe('2026-12-15');
    expect(payload.due).not.toBeNull();
    expect(taskDueDay(payload.due, TZ)).toBe('2026-12-15');
  });
});

describe('ProjectWorkToolbar & ProjectDisplayPopover calendar mode integration', () => {
  it('renders calendar toggle tab, keeps inline search enabled on calendar, and supports calendar display popover', () => {
    const toolbarHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkToolbar
          view="calendar"
          onViewChange={() => undefined}
          search=""
          onSearchChange={() => undefined}
          savedViews={[]}
          activeSavedViewId={null}
          onSelectSavedView={() => undefined}
          filterSlot={<span />}
          displaySlot={
            <ProjectDisplayPopover
              prefs={DEFAULT_PROJECT_DISPLAY_PREFS}
              actions={{
                setGroupBy: () => undefined,
                setSwimlaneBy: () => undefined,
                setShowEmptyCols: () => undefined,
                setShowSubIssues: () => undefined,
                setShowCompleted: () => undefined,
                toggleProperty: () => undefined,
                reset: () => undefined,
              }}
              view="calendar"
              defaultOpen
            />
          }
          canEdit
          onOpenWeeklyStatus={() => undefined}
          showExportCsv={false}
          exportCsvDisabled={false}
          onExportCsv={() => undefined}
        />,
      ),
    );

    expect(toolbarHtml).toContain('data-testid="view-toggle-calendar"');
    expect(toolbarHtml).toContain('data-testid="view-toggle-timeline"');
    expect(toolbarHtml).toContain('data-testid="project-inline-search"');
    expect(toolbarHtml).toContain('data-testid="display-prop-milestone"');
    expect(toolbarHtml).toContain('data-testid="display-toggle-completed"');
    expect(toolbarHtml).not.toContain('data-testid="display-group-by"');
  });
});

describe('ProjectCalendarView mounted DOM interactions & @Vy schedule assist', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.scheduleAssistCalls = [];
    testState.scheduleAssistResult = SAMPLE_ASSIST_RESULT;
    testState.calendarFeed = null;
    testState.calendarFeedSeq = 0;
    testState.calendarFeedCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('supports drag-and-drop reschedule with startOn clamping, keyboard quick-reschedule, unscheduled scheduling, and quick date create', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const rescheduleCalls: Array<{ taskId: string; startOn?: string | null | undefined; due: string | null }> = [];
    const createCalls: Array<{ title: string; due: string }> = [];
    const editedIds: string[] = [];

    const tasks: ProjectTaskCard[] = [
      // startOn 2026-12-18 > target 2026-12-15 -> must clamp startOn to 2026-12-15!
      makeTask({
        id: TASK_A_ID,
        title: 'Hoàn thiện báo giá khách hàng',
        startOn: '2026-12-18',
        due: '2026-12-19T16:59:00.000Z',
      }),
      makeTask({
        id: TASK_UNSCHED_ID,
        title: 'Gửi hợp đồng mẫu',
        startOn: null,
        due: null,
      }),
    ];

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectCalendarView
            projectId={PROJECT_ID}
            tasks={tasks}
            milestones={[makeMilestone()]}
            seats={[SEAT]}
            displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
            canWrite={true}
            savingTaskId={null}
            creatingTask={false}
            onRescheduleTask={(input, onSuccess) => {
              rescheduleCalls.push(input);
              onSuccess?.();
            }}
            onCreateTaskOnDate={(input, onSuccess) => {
              createCalls.push(input);
              onSuccess?.();
            }}
            onEditTask={(task) => editedIds.push(task.id)}
            todayOverride={TODAY}
            timeZoneOverride={TZ}
          />,
        ),
      );
    });

    // Milestone chip renders on its targetOn cell.
    expect(container.querySelector(`[data-testid="calendar-milestone-${MILESTONE_ID}"]`)).not.toBeNull();

    // 1. HTML5 drag-and-drop reschedule from 2026-12-19 to 2026-12-15 -> clamps startOn from 2026-12-18 to 2026-12-15.
    const taskChip = container.querySelector(`[data-testid="calendar-task-${TASK_A_ID}"]`);
    const targetDayCell = container.querySelector('[data-testid="calendar-day-2026-12-15"]');
    expect(taskChip).not.toBeNull();
    expect(targetDayCell).not.toBeNull();

    const transferStore = new Map<string, string>();
    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: (type: string, val: string) => transferStore.set(type, val),
      getData: (type: string) => transferStore.get(type) ?? '',
    };

    await act(async () => {
      taskChip?.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer });
      targetDayCell?.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer });
      targetDayCell?.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer });
    });

    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.taskId).toBe(TASK_A_ID);
    expect(rescheduleCalls[0]?.startOn).toBe('2026-12-15');
    expect(taskDueDay(rescheduleCalls[0]?.due, TZ)).toBe('2026-12-15');

    // 2. Accessible keyboard quick-reschedule popover -> Tomorrow (2026-12-16).
    await clickNode(container.querySelector(`[data-testid="calendar-reschedule-trigger-${TASK_A_ID}"]`));
    await clickNode(container.querySelector('[data-testid="calendar-quick-date-tomorrow"]'));
    expect(rescheduleCalls).toHaveLength(2);
    expect(rescheduleCalls[1]?.startOn).toBe('2026-12-16');
    expect(taskDueDay(rescheduleCalls[1]?.due, TZ)).toBe('2026-12-16');

    // 3. Unscheduled panel toggle -> schedule unscheduled task onto Today.
    await clickNode(container.querySelector('[data-testid="calendar-unscheduled-toggle"]'));
    expect(container.querySelector(`[data-testid="calendar-unscheduled-task-${TASK_UNSCHED_ID}"]`)).not.toBeNull();
    await clickNode(container.querySelector(`[data-testid="calendar-schedule-trigger-${TASK_UNSCHED_ID}"]`));
    await clickNode(container.querySelector('[data-testid="calendar-quick-date-today"]'));
    expect(rescheduleCalls).toHaveLength(3);
    expect(rescheduleCalls[2]?.taskId).toBe(TASK_UNSCHED_ID);
    expect(rescheduleCalls[2]?.startOn).toBeNull();
    expect(taskDueDay(rescheduleCalls[2]?.due, TZ)).toBe(TODAY);

    // 4. Quick "+" date create popover -> creates task with exact due date.
    await clickNode(container.querySelector('[data-testid="calendar-add-task-2026-12-17"]'));
    const createPopover = container.querySelector('[data-testid="calendar-quick-create-popover"]');
    expect(createPopover).not.toBeNull();
    const titleInput = createPopover!.querySelector('[data-testid="calendar-quick-create-title"]');
    await typeInto(titleInput, 'Kiểm tra công nợ cuối tháng');
    const createForm = createPopover!.querySelector('form');
    expect(createForm).not.toBeNull();
    await act(async () => {
      createForm!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.title).toBe('Kiểm tra công nợ cuối tháng');
    expect(taskDueDay(createCalls[0]?.due, TZ)).toBe('2026-12-17');

    // 5. Switch to Week view and click task title -> opens edit dialog.
    await clickNode(container.querySelector('[data-testid="calendar-mode-week"]'));
    expect(container.querySelector('[data-testid="calendar-week-grid"]')).not.toBeNull();
    const taskCard = container.querySelector(`[data-testid="calendar-task-${TASK_A_ID}"]`);
    expect(taskCard).not.toBeNull();
    const taskTitleBtn = taskCard!.querySelector('button');
    await clickNode(taskTitleBtn);
    expect(editedIds).toEqual([TASK_A_ID]);
  });

  it('enforces read-only and checkedOut locks and requires explicit human click for @Vy schedule assist Apply', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const rescheduleCalls: Array<{ taskId: string; startOn?: string | null | undefined; due: string | null }> = [];

    const tasks: ProjectTaskCard[] = [
      makeTask({
        id: TASK_A_ID,
        title: 'Hoàn thiện báo giá khách hàng',
        startOn: '2026-12-20',
        due: '2026-12-12T16:59:00.000Z',
        checkedOut: false,
      }),
      makeTask({
        id: TASK_LOCKED_ID,
        title: 'Việc đang bị khóa xử lý',
        startOn: null,
        due: '2026-12-15T16:59:00.000Z',
        checkedOut: true,
      }),
    ];

    // Writer view with checkedOut task + @Vy Schedule Assist panel
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectCalendarView
            projectId={PROJECT_ID}
            tasks={tasks}
            milestones={[]}
            seats={[SEAT]}
            displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
            canWrite={true}
            savingTaskId={null}
            creatingTask={false}
            onRescheduleTask={(input, onSuccess) => {
              rescheduleCalls.push(input);
              onSuccess?.();
            }}
            onCreateTaskOnDate={() => undefined}
            onEditTask={() => undefined}
            todayOverride={TODAY}
            timeZoneOverride={TZ}
            initialScheduleAssistResult={SAMPLE_ASSIST_RESULT}
          />,
        ),
      );
    });

    // Checked-out task is not draggable and its quick-reschedule trigger is disabled.
    const lockedChip = container.querySelector(`[data-testid="calendar-task-${TASK_LOCKED_ID}"]`);
    expect(lockedChip?.getAttribute('draggable')).toBe('false');
    const lockedTrigger = container.querySelector(
      `[data-testid="calendar-reschedule-trigger-${TASK_LOCKED_ID}"]`,
    );
    expect(lockedTrigger?.disabled).toBe(true);

    // Open @Vy schedule risk panel -> never auto-applies!
    await clickNode(container.querySelector('[data-testid="calendar-vy-schedule-btn"]'));
    expect(container.querySelector('[data-testid="project-schedule-assist-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="schedule-assist-deterministic-notice"]')).not.toBeNull();
    expect(rescheduleCalls).toHaveLength(0);

    // Checked-out suggestion Apply button is disabled.
    const lockedApplyBtn = container.querySelector(`[data-testid="schedule-assist-apply-${TASK_LOCKED_ID}"]`);
    expect(lockedApplyBtn?.disabled).toBe(true);

    // Explicit human click on Apply for unlocked task -> reschedules & clamps startOn (2026-12-20 -> 2026-12-17).
    const unlockedApplyBtn = container.querySelector(`[data-testid="schedule-assist-apply-${TASK_A_ID}"]`);
    expect(unlockedApplyBtn?.disabled).toBe(false);
    await clickNode(unlockedApplyBtn);
    expect(rescheduleCalls).toHaveLength(1);
    expect(rescheduleCalls[0]?.taskId).toBe(TASK_A_ID);
    expect(rescheduleCalls[0]?.startOn).toBe('2026-12-17');
    expect(taskDueDay(rescheduleCalls[0]?.due, TZ)).toBe('2026-12-17');

    // Read-only viewer: no quick-create buttons, no reschedule triggers, not draggable, Apply disabled.
    const readOnlyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectCalendarView
          projectId={PROJECT_ID}
          tasks={tasks}
          milestones={[]}
          seats={[SEAT]}
          displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
          canWrite={false}
          savingTaskId={null}
          creatingTask={false}
          onRescheduleTask={() => undefined}
          onCreateTaskOnDate={() => undefined}
          onEditTask={() => undefined}
          todayOverride={TODAY}
          timeZoneOverride={TZ}
          initialVyPanelOpen={true}
          initialScheduleAssistResult={{ ...SAMPLE_ASSIST_RESULT, tainted: true, source: 'ai' }}
        />,
      ),
    );
    expect(readOnlyHtml).not.toContain('data-testid="calendar-add-task-');
    expect(readOnlyHtml).not.toContain('data-testid="calendar-reschedule-trigger-');
    expect(readOnlyHtml).toContain('data-testid="schedule-assist-tainted-notice"');
    expect(readOnlyHtml).toMatch(
      new RegExp(`data-testid="schedule-assist-apply-${TASK_A_ID}"[^>]*disabled|disabled[^>]*data-testid="schedule-assist-apply-${TASK_A_ID}"`),
    );
  });

  it('fetches orpc.projects.scheduleAssist on demand when opening the @Vy panel without initialResult', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'en',
          <ProjectCalendarView
            projectId={PROJECT_ID}
            tasks={[makeTask({ id: TASK_A_ID, startOn: '2026-12-10', due: '2026-12-12T16:59:00.000Z' })]}
            milestones={[]}
            seats={[SEAT]}
            displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
            canWrite={true}
            savingTaskId={null}
            creatingTask={false}
            onRescheduleTask={() => undefined}
            onCreateTaskOnDate={() => undefined}
            onEditTask={() => undefined}
            todayOverride={TODAY}
            timeZoneOverride={TZ}
          />,
        ),
      );
    });

    expect(testState.scheduleAssistCalls).toHaveLength(0);
    await clickNode(container.querySelector('[data-testid="calendar-vy-schedule-btn"]'));
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    });

    expect(testState.scheduleAssistCalls).toHaveLength(1);
    expect(testState.scheduleAssistCalls[0]).toEqual({
      projectId: PROJECT_ID,
      today: TODAY,
      locale: 'en',
    });
    expect(container.querySelector('[data-testid="schedule-assist-summary"]')?.textContent).toBe(
      SAMPLE_ASSIST_RESULT.summary,
    );
  });

  it('derives webcal/https URLs, builds & downloads 1-click .ics snapshots, and manages Đồng bộ lịch Popover lifecycle', async () => {
    const https = projectCalendarFeedHttpsUrl('https://app.ludy.vn/', 'abc_DEF-123');
    expect(https).toBe('https://app.ludy.vn/cal/abc_DEF-123.ics');
    expect(projectCalendarFeedWebcalUrl(https)).toBe('webcal://app.ludy.vn/cal/abc_DEF-123.ics');

    const emptySnap = buildProjectSnapshotIcs({
      projectId: PROJECT_ID,
      tasks: [makeTask({ due: null }), makeTask({ id: TASK_B_ID, status: 'cancelled' })],
      milestones: [makeMilestone({ status: 'archived' })],
    });
    expect(emptySnap).toEqual({ ics: null, count: 0 });

    const snap = buildProjectSnapshotIcs({
      projectId: PROJECT_ID,
      projectName: 'Dự án Q4',
      orgSlug: 'acme',
      tasks: [makeTask({ title: 'Chốt hợp đồng' })],
      milestones: [makeMilestone({ name: 'Mốc ký kết' })],
      origin: 'https://app.ludy.vn',
      locale: 'vi',
    });
    expect(snap.count).toBe(2);
    expect(snap.ics).toContain('Chốt hợp đồng');
    expect(snap.ics).toContain('Mốc ký kết');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const createdBlobs: Blob[] = [];
    const clickedAnchors: Array<{ download?: string | undefined; href?: string | undefined }> = [];
    document.createElement = ((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        click?: () => void;
        download?: string;
        href?: string;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          clickedAnchors.push({ download: node.download, href: node.href });
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement;
    URL.createObjectURL = ((obj: Blob) => {
      createdBlobs.push(obj);
      return 'blob:ludy-test-ics';
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn();

    try {
      await act(async () => {
        root.render(
          wrap(
            'vi',
            <ProjectCalendarView
              projectId={PROJECT_ID}
              projectName="Dự án Q4"
              orgSlug="acme"
              tasksTruncated={true}
              tasks={[makeTask()]}
              milestones={[makeMilestone()]}
              seats={[SEAT]}
              displayPrefs={DEFAULT_PROJECT_DISPLAY_PREFS}
              canWrite={false}
              savingTaskId={null}
              creatingTask={false}
              onRescheduleTask={() => undefined}
              onCreateTaskOnDate={() => undefined}
              onEditTask={() => undefined}
              todayOverride={TODAY}
              timeZoneOverride={TZ}
            />,
          ),
        );
      });

      expect(container.querySelector('[data-testid="calendar-truncated-notice"]')).not.toBeNull();

      // 1-click .ics snapshot download works even for read-only viewers and uses FakeDom anchor click stub.
      const downloadDirect = downloadProjectCalendarIcs({
        projectId: PROJECT_ID,
        projectName: 'Dự án Q4',
        orgSlug: 'acme',
        tasks: [makeTask()],
        milestones: [makeMilestone()],
        origin: 'https://web.ludy.test',
      });
      expect(downloadDirect).toEqual({ exported: true, count: 2 });
      expect(createdBlobs.length).toBeGreaterThanOrEqual(1);
      expect(clickedAnchors).toHaveLength(1);
      expect(clickedAnchors[0]?.download).toMatch(/^ludy-project-.*\.ics$/);

      await clickNode(container.querySelector('[data-testid="calendar-export-ics-btn"]'));
      expect(createdBlobs.length).toBeGreaterThanOrEqual(2);
      expect(clickedAnchors).toHaveLength(2);

      // Open Đồng bộ lịch Popover -> privacy masking defaults ON.
      await clickNode(container.querySelector('[data-testid="calendar-sync-popover-trigger"]'));
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
      const privacySwitch = container.querySelector('[data-testid="calendar-sync-privacy-switch"]');
      const milestonesSwitch = container.querySelector('[data-testid="calendar-sync-milestones-switch"]');
      const tasksSwitch = container.querySelector('[data-testid="calendar-sync-tasks-switch"]');
      expect(privacySwitch?.attrs.get('aria-checked')).toBe('true');
      expect(milestonesSwitch?.attrs.get('aria-checked')).toBe('true');
      expect(tasksSwitch?.attrs.get('aria-checked')).toBe('true');

      // Disabling both Milestones and Tasks disables Create Link until at least one is enabled again.
      await clickNode(milestonesSwitch);
      await clickNode(tasksSwitch);
      const disabledCreateBtn = container.querySelector('[data-testid="calendar-sync-create-btn"]');
      expect(disabledCreateBtn?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="calendar-sync-empty-filter-hint"]')).not.toBeNull();
      await clickNode(tasksSwitch);
      expect(container.querySelector('[data-testid="calendar-sync-create-btn"]')?.disabled).toBe(false);

      // Toggle draft preferences -> Create webcal:// link -> verify Create button vanishes immediately & links display.
      await clickNode(container.querySelector('[data-testid="calendar-sync-create-btn"]'));
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });

      expect(container.querySelector('[data-testid="calendar-sync-create-btn"]')).toBeNull();
      expect(container.querySelector('[data-testid="calendar-sync-links"]')).not.toBeNull();
      const webcalInput = container.querySelector('[data-testid="calendar-sync-webcal-input"]');
      expect(webcalInput?.value).toMatch(/^webcal:\/\/app\.ludy\.vn\/cal\/a{42}1\.ics$/);

      // Toggle privacy masking on live feed -> sends ONLY changed privacyMasked field (no stale sibling fields).
      await clickNode(container.querySelector('[data-testid="calendar-sync-privacy-switch"]'));
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
      const lastUpsert = [...testState.calendarFeedCalls].reverse().find((c) => c.op === 'upsert');
      expect(lastUpsert?.input).toEqual({ projectId: PROJECT_ID, privacyMasked: false });

      // Rotate with confirmation -> issues new token.
      await clickNode(container.querySelector('[data-testid="calendar-sync-rotate-btn"]'));
      expect(container.querySelector('[data-testid="calendar-sync-confirm-box"]')).not.toBeNull();
      await clickNode(container.querySelector('[data-testid="calendar-sync-confirm-btn"]'));
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
      expect(container.querySelector('[data-testid="calendar-sync-webcal-input"]')?.value).toMatch(
        /^webcal:\/\/app\.ludy\.vn\/cal\/b{42}2\.ics$/,
      );

      // Revoke with confirmation -> clears live feed & returns to create state.
      await clickNode(container.querySelector('[data-testid="calendar-sync-revoke-btn"]'));
      await clickNode(container.querySelector('[data-testid="calendar-sync-confirm-btn"]'));
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      });
      expect(container.querySelector('[data-testid="calendar-sync-links"]')).toBeNull();
      expect(container.querySelector('[data-testid="calendar-sync-create-btn"]')).not.toBeNull();
      expect(testState.calendarFeedCalls.map((c) => c.op)).toContain('revoke');
    } finally {
      document.createElement = origCreateElement;
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
