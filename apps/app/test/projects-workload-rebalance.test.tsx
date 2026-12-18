// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for Wave 18B Slice 3 (#8568): deterministic AI-off fallback banner, leave/holiday conflict badges,
// explicit human Apply confirmation flow, and balanced AI-off state in VI and EN.
import type { ProjectWorkloadRebalanceAssistResult, ProjectWorkloadSummary } from '@ludy/kernel-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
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
              return mutationState.handler ? mutationState.handler(path, variables) : {};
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
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; className?: string }) =>
      createElement('a', { href: to, className: rest.className }, children),
  };
});

const { ProjectWorkloadView } = await import('../src/components/project-workload-panel.tsx');

const USER_A = '10000000-0000-4000-8000-000000000001';
const USER_B = '10000000-0000-4000-8000-000000000002';
const PROJ_A = '20000000-0000-4000-8000-000000000001';
const SEAT_A = '30000000-0000-4000-8000-000000000001';
const SEAT_B = '30000000-0000-4000-8000-000000000002';
const TASK_HOLIDAY = '50000000-0000-4000-8000-000000000001';
const TASK_LEAVE = '50000000-0000-4000-8000-000000000002';

function makeSummary(canWriteTasks = true): ProjectWorkloadSummary {
  return {
    timeZone: 'Asia/Ho_Chi_Minh',
    today: '2026-08-31',
    horizon: '2w',
    window: {
      startDate: '2026-08-31',
      endDate: '2026-09-13',
      weeks: [
        { weekStart: '2026-08-31', weekEnd: '2026-09-06', isoWeek: 36, isoYear: 2026 },
        { weekStart: '2026-09-07', weekEnd: '2026-09-13', isoWeek: 37, isoYear: 2026 },
      ],
      holidays: [
        { date: '2026-09-02', name: 'Quốc khánh', kind: 'holiday', source: 'vietnam_statutory' },
      ],
    },
    hrSyncStatus: 'synced',
    defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
    canEditAnyCapacity: canWriteTasks,
    canEditOwnCapacity: canWriteTasks,
    canWriteTasks,
    viewerUserId: USER_A,
    projects: [{ id: PROJ_A, name: 'Triển khai Pilot', status: 'active', visibility: 'org' }],
    seats: [
      {
        id: SEAT_A,
        title: 'Kế toán trưởng',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_A, displayName: 'Nguyễn Minh', email: 'minh@example.com' },
      },
      {
        id: SEAT_B,
        title: 'Chuyên viên thuế',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: USER_B, displayName: 'Trần Lan', email: 'lan@example.com' },
      },
    ],
    members: [
      {
        userId: USER_A,
        role: 'owner',
        displayName: 'Nguyễn Minh',
        email: 'minh@example.com',
        positionIds: [SEAT_A],
        positionTitles: ['Kế toán trưởng'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: canWriteTasks },
        weeks: [
          {
            weekStart: '2026-08-31',
            openTasks: 2,
            todoTasks: 1,
            inProgressTasks: 1,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 0,
            estimatedMinutes: 1800,
            unestimatedTasks: 0,
            loggedMinutes: 0,
            storyPoints: 0,
            effectiveWeeklyMinutes: 1440,
            utilizationPct: 125,
            heatBand: 'overloaded',
            holidayDays: 1,
            leaveDays: 1,
            leaveDates: ['2026-09-03'],
            holidayDates: ['2026-09-02'],
            hasLeaveConflict: false,
            hasHolidayConflict: false,
            overloaded: true,
            overloadReasons: ['minutes'],
            projectBreakdown: [{ projectId: PROJ_A, projectName: 'Triển khai Pilot', openTasks: 2, estimatedMinutes: 1800 }],
            tasks: [],
          },
          {
            weekStart: '2026-09-07',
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
        { weekStart: '2026-08-31', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
        { weekStart: '2026-09-07', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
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
      estimatedMinutesInWindow: 1800,
      loggedMinutesInWindow: 0,
      hiddenByEntityCount: 0,
      leaveConflictTasks: 0,
      holidayConflictTasks: 0,
    },
    truncated: false,
  };
}

const DETERMINISTIC_OFF_RESULT: ProjectWorkloadRebalanceAssistResult = {
  ai: 'off',
  proposals: [
    {
      proposalId: TASK_HOLIDAY,
      taskId: TASK_HOLIDAY,
      projectId: PROJ_A,
      projectName: 'Triển khai Pilot',
      taskTitle: 'Nộp báo cáo đối soát',
      taskTainted: false,
      revision: 1,
      currentAssigneePositionId: SEAT_A,
      currentDueDate: '2026-09-02',
      estimatedMinutes: 360,
      moveKind: 'shift_due',
      targetAssigneePositionId: null,
      targetUserId: null,
      targetAssigneeLabel: null,
      proposedDue: '2026-09-04',
      reason: 'Dời hạn từ 2026-09-02 sang 2026-09-04 để tránh ngày lễ.',
      tainted: true,
      source: 'deterministic',
      resolvesHolidayConflict: true,
    },
    {
      proposalId: TASK_LEAVE,
      taskId: TASK_LEAVE,
      projectId: PROJ_A,
      projectName: 'Triển khai Pilot',
      taskTitle: 'Kiểm tra chứng từ quý 3',
      taskTainted: false,
      revision: 2,
      currentAssigneePositionId: SEAT_A,
      currentDueDate: '2026-09-03',
      estimatedMinutes: 480,
      moveKind: 'move_assignee',
      targetAssigneePositionId: SEAT_B,
      targetUserId: USER_B,
      targetAssigneeLabel: 'Chuyên viên thuế (Trần Lan)',
      proposedDue: null,
      reason: 'Chuyển cho Chuyên viên thuế (Trần Lan) vì người phụ trách nghỉ phép ngày 2026-09-03.',
      tainted: true,
      source: 'deterministic',
      resolvesLeaveConflict: true,
    },
  ],
};

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

beforeEach(() => {
  queryClientState.current.clear();
  mutationState.calls = [];
  mutationState.handler = null;
});

describe('Projects Workload deterministic AI-off fallback UI (Wave 18B Slice 3, #8568)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders deterministic AI-off fallback banner, holiday/leave conflict badges, and 44px Apply buttons in VI & EN', () => {
    const summary = makeSummary(true);

    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWorkloadView
          slug="demo-org"
          summary={summary}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
          initialAssistState={DETERMINISTIC_OFF_RESULT}
        />,
      ),
    );
    expect(viHtml).toContain('workload-assist-deterministic-banner');
    expect(viHtml).toContain('workload-assist-deterministic-off');
    expect(viHtml).toContain('Theo quy tắc');
    expect(viHtml).toContain('workload-assist-conflict-holiday-' + TASK_HOLIDAY);
    expect(viHtml).toContain('Tránh ngày lễ');
    expect(viHtml).toContain('workload-assist-conflict-leave-' + TASK_LEAVE);
    expect(viHtml).toContain('Tránh ngày nghỉ');
    expect(viHtml).toContain('workload-assist-apply-' + TASK_HOLIDAY);
    expect(viHtml).toContain('Áp dụng');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectWorkloadView
          slug="demo-org"
          summary={summary}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
          initialAssistState={{ ...DETERMINISTIC_OFF_RESULT, ai: 'budget' }}
        />,
      ),
    );
    expect(enHtml).toContain('workload-assist-deterministic-budget');
    expect(enHtml).toContain('Rule-based');
    expect(enHtml).toContain('Avoids holiday');
    expect(enHtml).toContain('Avoids leave');
    expect(enHtml).toContain('Apply');
  });

  it('requests deterministic AI-off proposals and applies a move only after explicit human click', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    mutationState.handler = async (path) => {
      if (path.includes('workloadRebalanceAssist')) return DETERMINISTIC_OFF_RESULT;
      return { ok: true };
    };

    const summary = makeSummary(true);
    await act(async () => {
      root.render(
        <StrictMode>
          {wrap(
            'vi',
            <ProjectWorkloadView
              slug="demo-org"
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

    // Click Suggest button -> opens deterministic AI-off proposals without modifying any task.
    await act(async () => {
      container
        .querySelector('[data-testid="workload-ai-propose"]')!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(mutationState.calls.some((c) => c.path.includes('rebalanceTask'))).toBe(false);
    expect(container.querySelector('[data-testid="workload-assist-deterministic-off"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="workload-assist-proposal-${TASK_HOLIDAY}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="workload-assist-proposal-${TASK_LEAVE}"]`)).not.toBeNull();

    // Explicit human click on Apply for the holiday-shift proposal dispatches projects.rebalanceTask.
    await act(async () => {
      container
        .querySelector(`[data-testid="workload-assist-apply-${TASK_HOLIDAY}"]`)!
        .dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    const applyCall = mutationState.calls.find((c) => c.path.includes('rebalanceTask'));
    expect(applyCall).toBeDefined();
    expect(applyCall?.variables).toMatchObject({
      projectId: PROJ_A,
      taskId: TASK_HOLIDAY,
      expectedRevision: 1,
    });
    expect(container.querySelector('[data-testid="workload-assist-applied-notice"]')).not.toBeNull();
    // Applied proposal is removed while the second proposal remains for human review.
    expect(container.querySelector(`[data-testid="workload-assist-proposal-${TASK_HOLIDAY}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="workload-assist-proposal-${TASK_LEAVE}"]`)).not.toBeNull();
  });
});
