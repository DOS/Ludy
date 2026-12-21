// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for Wave 29C Slice 2 (#9778, Epic #9776): Interactive Cross-Project Team Capacity Heatmap,
// WCAG AA non-color indicators, lazy-mounted cell drill-down drawer (#9293), quick filters, URL hydration,
// HTML5 drag-to-reassign confirmation & seat guards, viewer read-only safety, and org/epoch guards (#9331/#9364).
import type { ProjectWorkloadSummary } from '@ludy/kernel-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import {
  evaluateWorkloadDrop,
  filterWorkloadMembers,
  heatmapCellTone,
  pickDropTargetDueDate,
  readWorkloadUrlParams,
} from '../src/lib/projects-workload.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const orgState = vi.hoisted(() => ({ current: 'org-alpha' as string | null }));
const mutationState = vi.hoisted(() => ({
  calls: [] as Array<{ path: string[]; variables: unknown }>,
  handler: null as null | ((path: string[], variables: unknown) => Promise<unknown>),
}));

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
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (variables: unknown) => {
              mutationState.calls.push({ path, variables });
              return mutationState.handler ? mutationState.handler(path, variables) : { ok: true };
            },
            ...opts,
          });
        }
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: queryClientState.current,
    getCurrentOrg: () => orgState.current,
    errorMessage: String,
  };
});

vi.mock('@ludy/ui/components/dialog', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogContent: ({
      closeLabel: _closeLabel,
      children,
      ...rest
    }: {
      closeLabel?: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => createElement('div', { 'data-slot': 'dialog-content', ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-slot': 'dialog-header' }, children),
    DialogTitle: ({ children }: { children?: ReactNode }) =>
      createElement('h2', { 'data-slot': 'dialog-title' }, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-slot': 'dialog-description' }, children),
    DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { 'data-slot': 'dialog-footer', className }, children),
  };
});

vi.mock('@ludy/ui/components/sheet', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({
      closeLabel: _closeLabel,
      children,
      ...rest
    }: {
      closeLabel?: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => createElement('div', { 'data-slot': 'sheet-content', ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) =>
      createElement('div', { 'data-slot': 'sheet-header' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) =>
      createElement('h2', { 'data-slot': 'sheet-title' }, children),
    SheetDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-slot': 'sheet-description' }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { 'data-slot': 'sheet-body', className }, children),
    SheetFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { 'data-slot': 'sheet-footer', className }, children),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'org-alpha', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className: rest.className }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectWorkloadView } = await import('../src/components/project-workload-panel.tsx');
const { WorkloadCellDrillDownDrawer } = await import('../src/components/projects/project-workload-heatmap.tsx');

const USER_OVERLOADED = '10000000-0000-4000-8000-000000000101';
const USER_CLEAN = '10000000-0000-4000-8000-000000000102';
const USER_NO_SEAT = '10000000-0000-4000-8000-000000000103';
const USER_MULTI_SEAT = '10000000-0000-4000-8000-000000000104';

const PROJ_A = '20000000-0000-4000-8000-000000000101';
const PROJ_B = '20000000-0000-4000-8000-000000000102';

const SEAT_OVERLOADED = '30000000-0000-4000-8000-000000000101';
const SEAT_CLEAN = '30000000-0000-4000-8000-000000000102';
const SEAT_MULTI_1 = '30000000-0000-4000-8000-000000000103';
const SEAT_MULTI_2 = '30000000-0000-4000-8000-000000000104';

const TASK_LEAVE_CONFLICT = '50000000-0000-4000-8000-000000000101';
const TASK_SECOND_PROJ = '50000000-0000-4000-8000-000000000102';
const TASK_UNASSIGNED = '50000000-0000-4000-8000-000000000103';
const TASK_CHECKED_OUT = '50000000-0000-4000-8000-000000000104';

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function typeInto(node: FakeDomNode | null, value: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    valueSetter.call(node, value);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

function makeDragTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: 'move',
    dropEffect: 'move',
    setData: (type: string, val: string) => store.set(type, val),
    getData: (type: string) => store.get(type) ?? '',
  };
}

function makeHeatmapSummary(canWriteTasks = true): ProjectWorkloadSummary {
  return {
    timeZone: 'Asia/Ho_Chi_Minh',
    today: '2026-04-27',
    horizon: '2w',
    window: {
      startDate: '2026-04-27',
      endDate: '2026-05-10',
      weeks: [
        { weekStart: '2026-04-27', weekEnd: '2026-05-03', isoWeek: 18, isoYear: 2026 },
        { weekStart: '2026-05-04', weekEnd: '2026-05-10', isoWeek: 19, isoYear: 2026 },
      ],
      holidays: [
        { date: '2026-04-30', name: 'Ngày Giải phóng miền Nam', kind: 'holiday', source: 'vietnam_statutory' },
      ],
    },
    hrSyncStatus: 'synced',
    defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
    canEditAnyCapacity: canWriteTasks,
    canEditOwnCapacity: canWriteTasks,
    canWriteTasks,
    viewerUserId: USER_OVERLOADED,
    projects: [
      { id: PROJ_A, name: 'Triển khai ERP', status: 'active', visibility: 'org' },
      { id: PROJ_B, name: 'Kiểm toán Q2', status: 'active', visibility: 'org' },
    ],
    seats: [
      {
        id: SEAT_OVERLOADED,
        title: 'Kỹ sư chính',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_OVERLOADED, displayName: 'Lê Hoàng', email: 'hoang@example.com' },
      },
      {
        id: SEAT_CLEAN,
        title: 'Chuyên viên triển khai',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_CLEAN, displayName: 'Trần Lan', email: 'lan@example.com' },
      },
      {
        id: SEAT_MULTI_1,
        title: 'Kế toán tổng hợp',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_MULTI_SEAT, displayName: 'Phạm Dũng', email: 'dung@example.com' },
      },
      {
        id: SEAT_MULTI_2,
        title: 'Kiểm soát nội bộ',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_MULTI_SEAT, displayName: 'Phạm Dũng', email: 'dung@example.com' },
      },
    ],
    members: [
      {
        userId: USER_OVERLOADED,
        role: 'owner',
        displayName: 'Lê Hoàng',
        email: 'hoang@example.com',
        positionIds: [SEAT_OVERLOADED],
        positionTitles: ['Kỹ sư chính'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: canWriteTasks },
        weeks: [
          {
            weekStart: '2026-04-27',
            openTasks: 2,
            todoTasks: 1,
            inProgressTasks: 1,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 1800,
            unestimatedTasks: 0,
            loggedMinutes: 120,
            storyPoints: 5,
            effectiveWeeklyMinutes: 1440,
            utilizationPct: 125,
            heatBand: 'overloaded',
            holidayDays: 1,
            leaveDays: 1,
            leaveDates: ['2026-04-28'],
            holidayDates: ['2026-04-30'],
            hasLeaveConflict: true,
            hasHolidayConflict: false,
            overloaded: true,
            overloadReasons: ['minutes'],
            projectBreakdown: [
              { projectId: PROJ_A, projectName: 'Triển khai ERP', openTasks: 1, estimatedMinutes: 1200 },
              { projectId: PROJ_B, projectName: 'Kiểm toán Q2', openTasks: 1, estimatedMinutes: 600 },
            ],
            tasks: [
              {
                id: TASK_LEAVE_CONFLICT,
                projectId: PROJ_A,
                projectName: 'Triển khai ERP',
                title: 'Cấu hình sổ cái tự động',
                tainted: false,
                status: 'in_progress',
                assigneePositionId: SEAT_OVERLOADED,
                assigneeUserId: USER_OVERLOADED,
                startOn: null,
                due: '2026-04-28T10:00:00.000Z',
                dueDate: '2026-04-28',
                estimatedMinutes: 1200,
                storyPoints: 3,
                openBlockerCount: 0,
                isBlocked: false,
                isOverdue: false,
                checkedOut: false,
                revision: 2,
                onLeaveConflict: true,
                onHolidayConflict: false,
              },
              {
                id: TASK_SECOND_PROJ,
                projectId: PROJ_B,
                projectName: 'Kiểm toán Q2',
                title: 'Đối chiếu công nợ phải thu',
                tainted: false,
                status: 'todo',
                assigneePositionId: SEAT_OVERLOADED,
                assigneeUserId: USER_OVERLOADED,
                startOn: null,
                due: '2026-04-29T10:00:00.000Z',
                dueDate: '2026-04-29',
                estimatedMinutes: 600,
                storyPoints: 2,
                openBlockerCount: 0,
                isBlocked: false,
                isOverdue: false,
                checkedOut: false,
                revision: 1,
                onLeaveConflict: false,
                onHolidayConflict: false,
              },
            ],
          },
          {
            weekStart: '2026-05-04',
            openTasks: 1,
            todoTasks: 1,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 2040,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 3,
            effectiveWeeklyMinutes: 2400,
            utilizationPct: 85,
            heatBand: 'near_limit',
            holidayDays: 0,
            leaveDays: 1,
            leaveDates: ['2026-05-06'],
            holidayDates: [],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [
              { projectId: PROJ_A, projectName: 'Triển khai ERP', openTasks: 1, estimatedMinutes: 2040 },
            ],
            tasks: [
              {
                id: TASK_CHECKED_OUT,
                projectId: PROJ_A,
                projectName: 'Triển khai ERP',
                title: 'Rà soát chứng từ AI đang xử lý',
                tainted: false,
                status: 'in_progress',
                assigneePositionId: SEAT_OVERLOADED,
                assigneeUserId: USER_OVERLOADED,
                startOn: null,
                due: '2026-05-05T10:00:00.000Z',
                dueDate: '2026-05-05',
                estimatedMinutes: 2040,
                storyPoints: 3,
                openBlockerCount: 0,
                isBlocked: false,
                isOverdue: false,
                checkedOut: true,
                revision: 4,
                onLeaveConflict: false,
                onHolidayConflict: false,
              },
            ],
          },
        ],
        overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
        unscheduledCount: 0,
        unscheduledTasks: [],
      },
      {
        userId: USER_CLEAN,
        role: 'member',
        displayName: 'Trần Lan',
        email: 'lan@example.com',
        positionIds: [SEAT_CLEAN],
        positionTitles: ['Chuyên viên triển khai'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: canWriteTasks },
        weeks: [
          {
            weekStart: '2026-04-27',
            openTasks: 1,
            todoTasks: 1,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 960,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 2,
            effectiveWeeklyMinutes: 1920,
            utilizationPct: 50,
            heatBand: 'healthy',
            holidayDays: 1,
            leaveDays: 0,
            leaveDates: [],
            holidayDates: ['2026-04-30'],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [
              { projectId: PROJ_A, projectName: 'Triển khai ERP', openTasks: 1, estimatedMinutes: 960 },
            ],
            tasks: [],
          },
          {
            weekStart: '2026-05-04',
            openTasks: 0,
            todoTasks: 0,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 0,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 2400,
            utilizationPct: 0,
            heatBand: 'idle',
            holidayDays: 0,
            leaveDays: 0,
            leaveDates: [],
            holidayDates: [],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [],
            tasks: [],
          },
        ],
        overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
        unscheduledCount: 0,
        unscheduledTasks: [],
      },
      {
        userId: USER_NO_SEAT,
        role: 'member',
        displayName: 'Ngô Minh',
        email: 'minh@example.com',
        positionIds: [],
        positionTitles: [],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: false },
        weeks: [
          {
            weekStart: '2026-04-27',
            openTasks: 0,
            todoTasks: 0,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 0,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 0,
            utilizationPct: 0,
            heatBand: 'unavailable',
            holidayDays: 1,
            leaveDays: 4,
            leaveDates: ['2026-04-27', '2026-04-28', '2026-04-29', '2026-05-01'],
            holidayDates: ['2026-04-30'],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [],
            tasks: [],
          },
          {
            weekStart: '2026-05-04',
            openTasks: 0,
            todoTasks: 0,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 0,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 2400,
            utilizationPct: 0,
            heatBand: 'idle',
            holidayDays: 0,
            leaveDays: 0,
            leaveDates: [],
            holidayDates: [],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [],
            tasks: [],
          },
        ],
        overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
        unscheduledCount: 0,
        unscheduledTasks: [],
      },
      {
        userId: USER_MULTI_SEAT,
        role: 'member',
        displayName: 'Phạm Dũng',
        email: 'dung@example.com',
        positionIds: [SEAT_MULTI_1, SEAT_MULTI_2],
        positionTitles: ['Kế toán tổng hợp', 'Kiểm soát nội bộ'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: canWriteTasks },
        weeks: [
          {
            weekStart: '2026-04-27',
            openTasks: 0,
            todoTasks: 0,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 0,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 1920,
            utilizationPct: 0,
            heatBand: 'idle',
            holidayDays: 1,
            leaveDays: 0,
            leaveDates: [],
            holidayDates: ['2026-04-30'],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [],
            tasks: [],
          },
          {
            weekStart: '2026-05-04',
            openTasks: 0,
            todoTasks: 0,
            inProgressTasks: 0,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 0,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 2400,
            utilizationPct: 0,
            heatBand: 'idle',
            holidayDays: 0,
            leaveDays: 0,
            leaveDates: [],
            holidayDates: [],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: false,
            overloadReasons: [],
            projectBreakdown: [],
            tasks: [],
          },
        ],
        overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
        unscheduledCount: 0,
        unscheduledTasks: [],
      },
    ],
    unassigned: {
      totalOpenTasks: 1,
      overdueCount: 0,
      unscheduledCount: 1,
      blockedCount: 0,
      estimatedMinutes: 240,
      storyPoints: 2,
      weeks: [
        { weekStart: '2026-04-27', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
        { weekStart: '2026-05-04', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
      ],
      tasks: [
        {
          id: TASK_UNASSIGNED,
          projectId: PROJ_A,
          projectName: 'Triển khai ERP',
          title: 'Hoàn thiện bảng phân bổ chi phí',
          tainted: false,
          status: 'todo',
          assigneePositionId: null,
          assigneeUserId: null,
          startOn: null,
          due: null,
          dueDate: null,
          estimatedMinutes: 240,
          storyPoints: 2,
          openBlockerCount: 0,
          isBlocked: false,
          isOverdue: false,
          checkedOut: false,
          revision: 3,
          onLeaveConflict: false,
          onHolidayConflict: false,
        },
      ],
    },
    unscheduled: { totalCount: 0, unassignedCount: 0, estimatedMinutes: 0, tasks: [] },
    aiAgents: [],
    totals: {
      membersCount: 4,
      overloadedMembersCount: 1,
      overloadedCellsCount: 1,
      openTasksInWindow: 4,
      overdueTasks: 0,
      blockedTasks: 0,
      unassignedTasks: 1,
      unscheduledTasks: 0,
      estimatedMinutesInWindow: 4800,
      loggedMinutesInWindow: 120,
      hiddenByEntityCount: 0,
      leaveConflictTasks: 1,
      holidayConflictTasks: 0,
    },
    truncated: false,
  };
}

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

beforeEach(() => {
  queryClientState.current.clear();
  orgState.current = 'org-alpha';
  mutationState.calls = [];
  mutationState.handler = null;
});

describe('projects-workload heatmap pure helpers (#9778)', () => {
  it('maps heatBand to semantic @ludy/ui tones and parses URL view/filter params', () => {
    expect(heatmapCellTone('idle').surfaceClass).toBe('bg-muted/30');
    expect(heatmapCellTone('healthy').surfaceClass).toBe('bg-success/15');
    expect(heatmapCellTone('near_limit').surfaceClass).toBe('bg-warning/20');
    expect(heatmapCellTone('overloaded').surfaceClass).toBe('bg-destructive/20');
    expect(heatmapCellTone('unavailable').surfaceClass).toBe('bg-muted/50');

    expect(readWorkloadUrlParams('?tab=workload&view=heatmap&filter=overloaded')).toEqual({
      view: 'heatmap',
      filter: 'overloaded',
    });
    expect(readWorkloadUrlParams('?view=detail&filter=leave_conflict')).toEqual({
      view: 'detail',
      filter: 'leave_conflict',
    });
    expect(readWorkloadUrlParams('?view=unknown&filter=bogus')).toEqual({
      view: null,
      filter: null,
    });
  });

  it('picks a safe non-holiday, non-leave weekday inside a dropped week and clamps to today when provided', () => {
    const week = { weekStart: '2026-04-27', weekEnd: '2026-05-03' };
    expect(pickDropTargetDueDate(week, ['2026-04-27', '2026-04-30'], ['2026-04-28'])).toBe('2026-04-29');
    // Clamps to >= today (Wednesday 2026-04-29) so drops into the current week never create past/overdue due dates.
    expect(pickDropTargetDueDate(week, ['2026-04-30'], [], '2026-04-29')).toBe('2026-04-29');
    expect(pickDropTargetDueDate(week, ['2026-04-30'], ['2026-04-29'], '2026-04-29')).toBe('2026-05-01');
    // All Mon-Fri blocked by holidays except Fri -> picks Fri.
    expect(
      pickDropTargetDueDate(week, ['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30'], []),
    ).toBe('2026-05-01');
    // All weekdays on leave -> falls back to weekStart.
    expect(
      pickDropTargetDueDate(
        week,
        [],
        ['2026-04-27', '2026-04-28', '2026-04-29', '2026-04-30', '2026-05-01'],
      ),
    ).toBe('2026-04-27');
  });

  it('filters members by diacritic-folded search, overloaded, and leave_conflict', () => {
    const summary = makeHeatmapSummary();
    expect(filterWorkloadMembers(summary.members, { search: 'hoang' }).map((m) => m.userId)).toEqual([
      USER_OVERLOADED,
    ]);
    expect(filterWorkloadMembers(summary.members, { search: 'triển khai' }).map((m) => m.userId)).toEqual([
      USER_CLEAN,
    ]);
    expect(filterWorkloadMembers(summary.members, { quickFilter: 'overloaded' }).map((m) => m.userId)).toEqual([
      USER_OVERLOADED,
    ]);
    expect(filterWorkloadMembers(summary.members, { quickFilter: 'leave_conflict' }).map((m) => m.userId)).toEqual([
      USER_OVERLOADED,
    ]);
  });

  it('evaluates drag-to-reassign decisions for no-seat, multi-seat, leave-conflict, overloaded, and clean 1-seat moves', () => {
    const summary = makeHeatmapSummary();
    const task = summary.unassigned.tasks[0]!;
    const week2 = summary.window.weeks[1]!;

    // No active seat -> reject.
    const noSeat = evaluateWorkloadDrop({
      task,
      member: summary.members[2]!,
      cell: summary.members[2]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
    });
    expect(noSeat.kind).toBe('reject_no_seat');

    // Multi-seat -> confirm dialog.
    const multiSeat = evaluateWorkloadDrop({
      task,
      member: summary.members[3]!,
      cell: summary.members[3]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
    });
    expect(multiSeat.kind).toBe('confirm_dialog');
    expect(multiSeat.reason).toBe('multi_seat');

    // Dropping a multi-seat member's task back onto its own cell -> noop.
    const sameMultiSeatCell = evaluateWorkloadDrop({
      task: { ...task, assigneePositionId: SEAT_MULTI_2, dueDate: '2026-05-05' },
      member: summary.members[3]!,
      cell: summary.members[3]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
    });
    expect(sameMultiSeatCell.kind).toBe('noop');

    // Leave in target week -> confirm dialog with safe weekday prefilled.
    const leaveWeek = evaluateWorkloadDrop({
      task,
      member: summary.members[0]!,
      cell: summary.members[0]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
    });
    expect(leaveWeek.kind).toBe('confirm_dialog');
    expect(leaveWeek.reason).toBe('leave_conflict');
    expect(leaveWeek.targetDueDate).toBe('2026-05-04');

    // Clean 1-seat move -> direct_move.
    const clean = evaluateWorkloadDrop({
      task,
      member: summary.members[1]!,
      cell: summary.members[1]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
      today: '2026-05-06',
    });
    expect(clean).toEqual({
      kind: 'direct_move',
      targetSeatId: SEAT_CLEAN,
      targetDueDate: '2026-05-06',
    });

    // Reassigning a task already due Friday inside the target week preserves its Friday due date.
    const preserveSameWeekDue = evaluateWorkloadDrop({
      task: { ...task, assigneePositionId: SEAT_OVERLOADED, dueDate: '2026-05-08', due: '2026-05-08T10:00:00.000Z' },
      member: summary.members[1]!,
      cell: summary.members[1]!.weeks[1]!,
      week: week2,
      seats: summary.seats,
      today: '2026-05-04',
    });
    expect(preserveSameWeekDue).toEqual({
      kind: 'direct_move',
      targetSeatId: SEAT_CLEAN,
      targetDueDate: '2026-05-08',
    });
  });
});

describe('ProjectWorkloadHeatmap SSR, WCAG non-color indicators & lazy drill-down (#9778)', () => {
  it('renders heatmap bands, non-color text indicators, 6w horizon, leaveConflictTasks KPI badge, mobile cards & zero uppercase in VI & EN', () => {
    const summary = makeHeatmapSummary();
    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkloadView
          slug="org-alpha"
          summary={summary}
          horizon="2w"
          selectedProjectId=""
          initialViewMode="heatmap"
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
        />,
      ),
    );
    expect(viHtml).toContain('workload-heatmap-grid');
    expect(viHtml).toContain('workload-heatmap-legend');
    expect(viHtml).toContain('bg-destructive/20');
    expect(viHtml).toContain('bg-warning/20');
    expect(viHtml).toContain('bg-success/15');
    expect(viHtml).toContain('bg-muted/30');
    expect(viHtml).toContain('bg-card dark:bg-card');
    expect(viHtml).toContain('125%');
    expect(viHtml).toContain('30h / 24h');
    expect(viHtml).toContain('2 việc');
    expect(viHtml).toContain('Nghỉ 1 ngày');
    expect(viHtml).toContain('Trùng ngày nghỉ');
    expect(viHtml).toContain('workload-horizon-6w');
    expect(viHtml).toContain('6 tuần');
    expect(viHtml).toContain('workload-kpi-leave-conflicts');
    expect(viHtml).toContain('1 việc trùng phép');
    expect(viHtml).toContain('workload-mobile-cards');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toContain('workload-heatmap-drilldown-drawer');
    expect(viHtml).not.toMatch(/\buppercase\b/);

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectWorkloadView
          slug="org-alpha"
          summary={summary}
          horizon="2w"
          selectedProjectId=""
          initialViewMode="heatmap"
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
        />,
      ),
    );
    expect(enHtml).toContain('Heatmap');
    expect(enHtml).toContain('Detailed');
    expect(enHtml).toContain('6 weeks');
    expect(enHtml).toContain('Leave / holiday conflicts');
    expect(enHtml).toContain('1 on leave');
  });

  it('lazy-mounts WorkloadCellDrillDownDrawer (#9293) and shows per-project breakdown & leave dates without leave reason', () => {
    const summary = makeHeatmapSummary();
    const member = summary.members[0]!;
    const cell = member.weeks[0]!;
    const week = summary.window.weeks[0]!;

    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <WorkloadCellDrillDownDrawer
          open={false}
          member={member}
          cell={cell}
          week={week}
          canWriteTasks
          onClose={() => {}}
          onSelectTask={() => {}}
        />,
      ),
    );
    expect(closedHtml).toBe('');

    const openHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <WorkloadCellDrillDownDrawer
          open
          member={member}
          cell={cell}
          week={week}
          canWriteTasks
          onClose={() => {}}
          onSelectTask={() => {}}
        />,
      ),
    );
    expect(openHtml).toContain('workload-heatmap-drilldown-drawer');
    expect(openHtml).toContain(`workload-drilldown-project-${PROJ_A}`);
    expect(openHtml).toContain(`workload-drilldown-project-${PROJ_B}`);
    expect(openHtml).toContain('Triển khai ERP');
    expect(openHtml).toContain('Kiểm toán Q2');
    expect(openHtml).toContain('workload-drilldown-leave-dates');
    expect(openHtml).toContain('28/04');
    expect(openHtml).toContain('Cấu hình sổ cái tự động');
    expect(openHtml).toContain('data-draggable="true"');
  });
});

describe('ProjectWorkloadHeatmap mounted interactions: URL hydration, drill-down, drag-to-reassign & guards (#9778)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('hydrates ?view=heatmap&filter=overloaded from window.location.search, filters members, and opens cell drill-down', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { search: '?tab=workload&view=heatmap&filter=overloaded' };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const summary = makeHeatmapSummary();
      await act(async () => {
        root.render(
          <StrictMode>
            {wrap(
              'vi',
              <ProjectWorkloadView
                slug="org-alpha"
                summary={summary}
                horizon="2w"
                selectedProjectId=""
                onHorizonChange={() => {}}
                onNavigateWeek={() => {}}
                onResetToday={() => {}}
                onProjectChange={() => {}}
              />,
            )}
          </StrictMode>,
        );
      });

      // Hydrated into heatmap mode filtered to overloaded member only.
      expect(container.querySelector('[data-testid="workload-heatmap-grid"]')).not.toBeNull();
      expect(container.querySelector(`[data-testid="workload-member-row-${USER_OVERLOADED}"]`)).not.toBeNull();
      expect(container.querySelector(`[data-testid="workload-member-row-${USER_CLEAN}"]`)).toBeNull();

      // Click heatmap cell -> opens lazy-mounted drill-down drawer with per-project breakdown.
      await act(async () => {
        container
          .querySelector(`[data-testid="workload-heatmap-cell-${USER_OVERLOADED}-2026-04-27"]`)!
          .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      });
      const drawer = container.querySelector('[data-testid="workload-heatmap-drilldown-drawer"]');
      expect(drawer).not.toBeNull();
      expect(drawer!.querySelector(`[data-testid="workload-drilldown-project-${PROJ_A}"]`)).not.toBeNull();
      expect(drawer!.querySelector(`[data-testid="workload-drilldown-project-${PROJ_B}"]`)).not.toBeNull();

      // Reset filter to All -> drag task pill directly from non-blocking drill-down drawer onto Trần Lan's Week 19 cell.
      await act(async () => {
        container
          .querySelector('[data-testid="workload-filter-all"]')!
          .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      });
      expect(container.querySelector(`[data-testid="workload-member-row-${USER_CLEAN}"]`)).not.toBeNull();

      const drawerPill = container
        .querySelector('[data-testid="workload-heatmap-drilldown-drawer"]')!
        .querySelector(`[data-testid="workload-task-pill-${TASK_LEAVE_CONFLICT}"]`);
      const cleanWeek2Cell = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_CLEAN}-2026-05-04"]`);
      const dtDrawer = makeDragTransfer();
      await act(async () => {
        drawerPill!.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dtDrawer });
        cleanWeek2Cell!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dtDrawer });
      });
      expect(mutationState.calls).toHaveLength(1);
      expect(mutationState.calls[0]?.variables).toMatchObject({
        projectId: PROJ_A,
        taskId: TASK_LEAVE_CONFLICT,
        assigneePositionId: SEAT_CLEAN,
        expectedRevision: 2,
      });

      await typeInto(container.querySelector('[data-testid="workload-member-search"]'), 'lan');
      expect(container.querySelector(`[data-testid="workload-member-row-${USER_CLEAN}"]`)).not.toBeNull();
      expect(container.querySelector(`[data-testid="workload-member-row-${USER_OVERLOADED}"]`)).toBeNull();
    } finally {
      if (savedLocation === undefined) delete (globalThis as { location?: unknown }).location;
      else (globalThis as { location?: unknown }).location = savedLocation;
    }
  });

  it('handles HTML5 drag-to-reassign: direct 1-seat move, no-seat rejection, leave-conflict confirmation, viewer read-only, and org/epoch guards', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const summary = makeHeatmapSummary(true);
    await act(async () => {
      root.render(
        <StrictMode>
          {wrap(
            'vi',
            <ProjectWorkloadView
              slug="org-alpha"
              summary={summary}
              horizon="2w"
              selectedProjectId=""
              initialViewMode="heatmap"
              onHorizonChange={() => {}}
              onNavigateWeek={() => {}}
              onResetToday={() => {}}
              onProjectChange={() => {}}
            />,
          )}
        </StrictMode>,
      );
    });

    // 1. Clean 1-seat drag from Unassigned task onto Trần Lan's Week 19 -> executes rebalanceTask with CAS & idempotencyKey.
    const pill = container.querySelector(`[data-testid="workload-task-pill-${TASK_UNASSIGNED}"]`);
    const cleanTarget = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_CLEAN}-2026-05-04"]`);
    const dt1 = makeDragTransfer();
    await act(async () => {
      pill!.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt1 });
      cleanTarget!.dispatchEvent({ type: 'dragover', bubbles: true, cancelable: true, dataTransfer: dt1 });
      cleanTarget!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt1 });
    });
    expect(mutationState.calls).toHaveLength(1);
    expect(mutationState.calls[0]?.path).toContain('rebalanceTask');
    expect(mutationState.calls[0]?.variables).toMatchObject({
      projectId: PROJ_A,
      taskId: TASK_UNASSIGNED,
      assigneePositionId: SEAT_CLEAN,
      expectedRevision: 3,
    });
    expect(
      (mutationState.calls[0]?.variables as { idempotencyKey?: string } | undefined)?.idempotencyKey,
    ).toBeTruthy();
    expect(container.querySelector('[data-testid="workload-drop-notice"]')).not.toBeNull();

    // 2. Drop onto member without active seat (Ngô Minh) -> rejects with error alert, no mutation.
    const noSeatTarget = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_NO_SEAT}-2026-05-04"]`);
    const dt2 = makeDragTransfer();
    await act(async () => {
      pill!.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt2 });
      noSeatTarget!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt2 });
    });
    expect(mutationState.calls).toHaveLength(1);
    expect(container.querySelector('[data-testid="workload-drop-error"]')).not.toBeNull();

    // 3. Drop onto week with approved leave (Lê Hoàng Week 19) -> opens pre-filled RebalanceTaskDialog, no immediate mutation.
    const leaveTarget = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_OVERLOADED}-2026-05-04"]`);
    const dt3 = makeDragTransfer();
    await act(async () => {
      pill!.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt3 });
      leaveTarget!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt3 });
    });
    expect(mutationState.calls).toHaveLength(1);
    const dialog = container.querySelector('[data-testid="workload-rebalance-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector('[data-testid="workload-rebalance-drop-notice"]')).not.toBeNull();

    // 4. Org & cache-epoch staleness guard (#9331/#9364): in-flight drop settles after org switch + epoch bump -> ignored.
    let resolveInFlight: ((value: unknown) => void) | null = null;
    mutationState.handler = () =>
      new Promise((resolve) => {
        resolveInFlight = resolve;
      });
    await act(async () => {
      root.render(
        <StrictMode>
          {wrap(
            'vi',
            <ProjectWorkloadView
              key="fresh-guard-test"
              slug="org-alpha"
              summary={makeHeatmapSummary(true)}
              horizon="2w"
              selectedProjectId=""
              initialViewMode="heatmap"
              onHorizonChange={() => {}}
              onNavigateWeek={() => {}}
              onResetToday={() => {}}
              onProjectChange={() => {}}
            />,
          )}
        </StrictMode>,
      );
    });
    const freshPill = container.querySelector(`[data-testid="workload-task-pill-${TASK_UNASSIGNED}"]`);
    const freshTarget = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_CLEAN}-2026-05-04"]`);
    const dt4 = makeDragTransfer();
    await act(async () => {
      freshPill!.dispatchEvent({ type: 'dragstart', bubbles: true, cancelable: true, dataTransfer: dt4 });
      freshTarget!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt4 });
    });
    expect(resolveInFlight).not.toBeNull();
    orgState.current = 'org-beta';
    bumpCacheEpoch(queryClientState.current);
    await act(async () => {
      resolveInFlight!({ ok: true });
    });
    expect(container.querySelector('[data-testid="workload-drop-notice"]')).toBeNull();

    // 5. Viewer read-only (canWriteTasks: false): pills not draggable and drop is ignored.
    mutationState.calls = [];
    mutationState.handler = null;
    orgState.current = 'org-alpha';
    await act(async () => {
      root.render(
        <StrictMode>
          {wrap(
            'vi',
            <ProjectWorkloadView
              key="viewer-test"
              slug="org-alpha"
              summary={makeHeatmapSummary(false)}
              horizon="2w"
              selectedProjectId=""
              initialViewMode="heatmap"
              onHorizonChange={() => {}}
              onNavigateWeek={() => {}}
              onResetToday={() => {}}
              onProjectChange={() => {}}
            />,
          )}
        </StrictMode>,
      );
    });
    const viewerPill = container.querySelector(`[data-testid="workload-task-pill-${TASK_UNASSIGNED}"]`);
    expect(viewerPill!.getAttribute('data-draggable')).toBe('false');
    const viewerTarget = container.querySelector(`[data-testid="workload-heatmap-cell-${USER_CLEAN}-2026-05-04"]`);
    const dt5 = makeDragTransfer();
    dt5.setData('text/plain', TASK_UNASSIGNED);
    await act(async () => {
      viewerTarget!.dispatchEvent({ type: 'drop', bubbles: true, cancelable: true, dataTransfer: dt5 });
    });
    expect(mutationState.calls).toHaveLength(0);
    expect(container.querySelector('[data-testid="workload-rebalance-dialog"]')).toBeNull();
  });
});
