// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for Wave 18B Slice 2 (#8567): Vietnamese holiday column headers, member leave-day pills,
// effective vs base capacity display, task leave/holiday conflict badges, and HR sync indicator in VI & EN.
import type { ProjectWorkloadSummary } from '@ludy/kernel-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import {
  formatWorkloadDays,
  summarizeWeekHolidays,
  workloadUsagePct,
} from '../src/lib/projects-workload.ts';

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
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async () => ({}),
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
    errorMessage: String,
  };
});

vi.mock('@ludy/ui/components/dialog', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogContent: ({ closeLabel: _c, children, ...rest }: { closeLabel?: string; children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'dialog-content', ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'dialog-header' }, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h2', { 'data-slot': 'dialog-title' }, children),
    DialogDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-slot': 'dialog-description' }, children),
    DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      createElement('div', { 'data-slot': 'dialog-footer', className }, children),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className: rest.className }, children),
  };
});

const { ProjectWorkloadView, RebalanceTaskDialog } = await import('../src/components/project-workload-panel.tsx');

beforeEach(() => {
  queryClientState.current.clear();
});

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

function makeAvailabilitySummary(hrSyncStatus: ProjectWorkloadSummary['hrSyncStatus'] = 'synced'): ProjectWorkloadSummary {
  const memberA = '10000000-0000-4000-8000-000000000011';
  const projA = '20000000-0000-4000-8000-000000000011';
  const seatA = '30000000-0000-4000-8000-000000000011';
  const taskLeave = '50000000-0000-4000-8000-000000000011';
  const taskHoliday = '50000000-0000-4000-8000-000000000012';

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
        { date: '2026-05-01', name: 'Ngày Quốc tế Lao động', kind: 'holiday', source: 'vietnam_statutory' },
        { date: '2026-05-09', name: 'Làm bù lễ 30/4', kind: 'compensatory_workday', source: 'hr_override' },
      ],
    },
    hrSyncStatus,
    defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
    canEditAnyCapacity: true,
    canEditOwnCapacity: true,
    canWriteTasks: true,
    viewerUserId: memberA,
    projects: [{ id: projA, name: 'Triển khai Q2', status: 'active', visibility: 'org' }],
    seats: [
      {
        id: seatA,
        title: 'Kỹ sư chính',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: memberA, displayName: 'Lê Hoàng', email: 'hoang@example.com' },
      },
    ],
    members: [
      {
        userId: memberA,
        role: 'owner',
        displayName: 'Lê Hoàng',
        email: 'hoang@example.com',
        positionIds: [seatA],
        positionTitles: ['Kỹ sư chính'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: true },
        weeks: [
          {
            weekStart: '2026-04-27',
            openTasks: 2,
            todoTasks: 1,
            inProgressTasks: 1,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 1200,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 5,
            effectiveWeeklyMinutes: 960,
            utilizationPct: 125,
            heatBand: 'overloaded',
            holidayDays: 2,
            leaveDays: 1,
            leaveDates: ['2026-04-28'],
            holidayDates: ['2026-04-30', '2026-05-01'],
            hasLeaveConflict: true,
            hasHolidayConflict: true,
            overloaded: true,
            overloadReasons: ['minutes'],
            projectBreakdown: [{ projectId: projA, projectName: 'Triển khai Q2', openTasks: 2, estimatedMinutes: 1200 }],
            tasks: [
              {
                id: taskLeave,
                projectId: projA,
                projectName: 'Triển khai Q2',
                title: 'Kiểm thử luồng thanh toán',
                tainted: false,
                status: 'in_progress',
                assigneePositionId: seatA,
                assigneeUserId: memberA,
                startOn: null,
                due: '2026-04-28T10:00:00.000Z',
                dueDate: '2026-04-28',
                estimatedMinutes: 600,
                storyPoints: 3,
                openBlockerCount: 0,
                isBlocked: false,
                isOverdue: false,
                checkedOut: false,
                revision: 1,
                onLeaveConflict: true,
                onHolidayConflict: false,
              },
              {
                id: taskHoliday,
                projectId: projA,
                projectName: 'Triển khai Q2',
                title: 'Chốt báo cáo cuối tháng',
                tainted: false,
                status: 'todo',
                assigneePositionId: seatA,
                assigneeUserId: memberA,
                startOn: null,
                due: '2026-04-30T10:00:00.000Z',
                dueDate: '2026-04-30',
                estimatedMinutes: 600,
                storyPoints: 2,
                openBlockerCount: 0,
                isBlocked: false,
                isOverdue: false,
                checkedOut: false,
                revision: 1,
                onLeaveConflict: false,
                onHolidayConflict: true,
              },
            ],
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
      totalOpenTasks: 0,
      overdueCount: 0,
      unscheduledCount: 0,
      blockedCount: 0,
      estimatedMinutes: 0,
      storyPoints: 0,
      weeks: [
        { weekStart: '2026-04-27', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
        { weekStart: '2026-05-04', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
      ],
      tasks: [],
    },
    unscheduled: { totalCount: 0, unassignedCount: 0, estimatedMinutes: 0, tasks: [] },
    aiAgents: [],
    totals: {
      membersCount: 1,
      overloadedMembersCount: 1,
      overloadedCellsCount: 1,
      openTasksInWindow: 2,
      overdueTasks: 0,
      blockedTasks: 0,
      unassignedTasks: 0,
      unscheduledTasks: 0,
      estimatedMinutesInWindow: 1200,
      loggedMinutesInWindow: 0,
      hiddenByEntityCount: 0,
      leaveConflictTasks: 1,
      holidayConflictTasks: 1,
    },
    truncated: false,
  };
}

describe('projects workload UI: VN holidays & HR leave sync (#8567)', () => {
  it('formats leave days, computes 0-capacity usage %, and groups consecutive multi-day holidays', () => {
    expect(formatWorkloadDays(0)).toBe('0');
    expect(formatWorkloadDays(0.5)).toBe('0.5');
    expect(formatWorkloadDays(2)).toBe('2');
    expect(workloadUsagePct(60, 0)).toBe(100);
    expect(workloadUsagePct(0, 0)).toBe(0);

    const grouped = summarizeWeekHolidays(
      [
        { date: '2026-02-16', name: 'Tết Nguyên đán', kind: 'holiday', source: 'vietnam_statutory' },
        { date: '2026-02-17', name: 'Tết Nguyên đán', kind: 'holiday', source: 'vietnam_statutory' },
        { date: '2026-02-18', name: 'Tết Nguyên đán', kind: 'holiday', source: 'vietnam_statutory' },
      ],
      '2026-02-16',
      '2026-02-22',
    );
    expect(grouped).toHaveLength(1);
    expect(grouped[0]!.dateRangeLabel).toBe('16/02-18/02');
    expect(grouped[0]!.name).toBe('Tết Nguyên đán');
  });

  it('renders VN holiday column badges, leave-day pills, effective vs base capacity, conflict badges, and HR sync indicator in VI & EN', () => {
    const syncedSummary = makeAvailabilitySummary('synced');
    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkloadView
          slug="demo-org"
          summary={syncedSummary}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
        />,
      ),
    );
    expect(viHtml).toContain('workload-hr-sync-badge');
    expect(viHtml).toContain('Đã đồng bộ nghỉ phép từ Nhân sự');
    expect(viHtml).toContain('30/04 · Ngày Giải phóng miền Nam');
    expect(viHtml).toContain('01/05 · Ngày Quốc tế Lao động');
    expect(viHtml).toContain('Làm bù 09/05 · Làm bù lễ 30/4');
    expect(viHtml).toContain('20h / 16h');
    expect(viHtml).toContain('Khả dụng 16g / 40g');
    expect(viHtml).toContain('Nghỉ 1 ngày');
    expect(viHtml).toContain('Lễ 2 ngày');
    expect(viHtml).toContain('Trùng ngày nghỉ');
    expect(viHtml).toContain('Trùng ngày lễ');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectWorkloadView
          slug="demo-org"
          summary={syncedSummary}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
        />,
      ),
    );
    expect(enHtml).toContain('Synced approved leaves from HR');
    expect(enHtml).toContain('Available 16h / 40h');
    expect(enHtml).toContain('1d leave');
    expect(enHtml).toContain('2d holiday');
    expect(enHtml).toContain('On leave');
    expect(enHtml).toContain('Public holiday');

    const hrOffHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkloadView
          slug="demo-org"
          summary={makeAvailabilitySummary('hr_unavailable')}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
        />,
      ),
    );
    expect(hrOffHtml).toContain('Lịch lễ Việt Nam');

    // Rebalance dialog surfaces leave & holiday conflict notices.
    const conflictTask = syncedSummary.members[0]!.weeks[0]!.tasks[0]!;
    const dialogHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <RebalanceTaskDialog
          task={conflictTask}
          seats={syncedSummary.seats}
          timeZone={syncedSummary.timeZone}
          today={syncedSummary.today}
          canWrite
          onClose={() => {}}
        />,
      ),
    );
    expect(dialogHtml).toContain(viMessages.projects.workload.rebalanceLeaveConflictNotice);
    expect(enMessages.projects.workload.rebalanceLeaveConflictNotice).toBeTruthy();
    expect(viMessages.commands.hr.workload.availability).toBeTruthy();
    expect(enMessages.commands.hr.workload.availability).toBeTruthy();
  });
});
