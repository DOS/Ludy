// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectWorkloadRebalanceAssistResult, ProjectWorkloadSummary } from '@ludy/kernel-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  formatShortDayMonth,
  formatWorkloadHours,
  parseMaxActiveTasks,
  parseTaskEstimateMinutes,
  parseWeeklyHoursToMinutes,
  removeWorkloadProposal,
  shiftWorkloadAnchor,
  workloadUsagePct,
} from '../src/lib/projects-workload.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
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
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    Link: ({
      children,
      to,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      'data-testid'?: string;
      className?: string;
    }) => createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const { ProjectsPage } = await import('../src/routes/projects.tsx');
const { ProjectWorkloadView } = await import('../src/components/project-workload-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

function makeSummary(): ProjectWorkloadSummary {
  const memberA = '10000000-0000-4000-8000-000000000001';
  const memberB = '10000000-0000-4000-8000-000000000002';
  const projA = '20000000-0000-4000-8000-000000000001';
  const seatA = '30000000-0000-4000-8000-000000000001';
  const agentSeat = '30000000-0000-4000-8000-000000000002';
  const agentId = '40000000-0000-4000-8000-000000000001';
  const taskOverload = '50000000-0000-4000-8000-000000000001';
  const taskUnassigned = '50000000-0000-4000-8000-000000000002';
  const taskAgent = '50000000-0000-4000-8000-000000000003';

  return {
    timeZone: 'Asia/Ho_Chi_Minh',
    today: '2026-12-02',
    horizon: '2w',
    window: {
      startDate: '2026-11-30',
      endDate: '2026-12-13',
      weeks: [
        { weekStart: '2026-11-30', weekEnd: '2026-12-06', isoWeek: 49, isoYear: 2026 },
        { weekStart: '2026-12-07', weekEnd: '2026-12-13', isoWeek: 50, isoYear: 2026 },
      ],
    },
    defaults: { weeklyMinutes: 2400, maxActiveTasks: 8 },
    canEditAnyCapacity: true,
    canEditOwnCapacity: true,
    canWriteTasks: true,
    viewerUserId: memberA,
    projects: [{ id: projA, name: 'Triển khai Pilot', status: 'active', visibility: 'org' }],
    seats: [
      {
        id: seatA,
        title: 'Kế toán trưởng',
        status: 'active',
        onProject: true,
        holder: { type: 'user', userId: memberA, displayName: 'Nguyễn Minh', email: 'minh@example.com' },
      },
    ],
    members: [
      {
        userId: memberA,
        role: 'owner',
        displayName: 'Nguyễn Minh',
        email: 'minh@example.com',
        positionIds: [seatA],
        positionTitles: ['Kế toán trưởng'],
        capacity: { weeklyMinutes: 2400, maxActiveTasks: 8, hasOverride: false, canEdit: true },
        weeks: [
          {
            weekStart: '2026-11-30',
            openTasks: 2,
            todoTasks: 1,
            inProgressTasks: 1,
            inReviewTasks: 0,
            waitingTasks: 0,
            blockedTasks: 1,
            estimatedMinutes: 2700,
            unestimatedTasks: 0,
            loggedMinutes: 120,
            storyPoints: 8,
            overloaded: true,
            overloadReasons: ['minutes'],
            tasks: [
              {
                id: taskOverload,
                projectId: projA,
                projectName: 'Triển khai Pilot',
                title: 'Đối soát sổ phụ ngân hàng',
                tainted: false,
                status: 'in_progress',
                assigneePositionId: seatA,
                assigneeUserId: memberA,
                startOn: null,
                due: '2026-12-04T16:59:00.000Z',
                dueDate: '2026-12-04',
                estimatedMinutes: 2700,
                storyPoints: 8,
                openBlockerCount: 1,
                isBlocked: true,
                isOverdue: false,
                checkedOut: false,
                revision: 1,
              },
            ],
          },
          {
            weekStart: '2026-12-07',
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
            overloaded: false,
            overloadReasons: [],
            tasks: [],
          },
        ],
        overdue: { openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, unestimatedTasks: 0, storyPoints: 0, tasks: [] },
        unscheduledCount: 0,
        unscheduledTasks: [],
      },
      {
        userId: memberB,
        role: 'member',
        displayName: 'Trần Lan',
        email: 'lan@example.com',
        positionIds: [],
        positionTitles: [],
        capacity: { weeklyMinutes: 1800, maxActiveTasks: null, hasOverride: true, canEdit: true },
        weeks: [
          {
            weekStart: '2026-11-30',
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
            overloaded: false,
            overloadReasons: [],
            tasks: [],
          },
          {
            weekStart: '2026-12-07',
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
            overloaded: false,
            overloadReasons: [],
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
      estimatedMinutes: 120,
      storyPoints: 0,
      weeks: [
        { weekStart: '2026-11-30', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
        { weekStart: '2026-12-07', openTasks: 0, blockedTasks: 0, estimatedMinutes: 0, storyPoints: 0, tasks: [] },
      ],
      tasks: [
        {
          id: taskUnassigned,
          projectId: projA,
          projectName: 'Triển khai Pilot',
          title: 'Kiểm tra biểu mẫu hóa đơn',
          tainted: false,
          status: 'todo',
          assigneePositionId: null,
          assigneeUserId: null,
          startOn: null,
          due: null,
          dueDate: null,
          estimatedMinutes: 120,
          storyPoints: null,
          openBlockerCount: 0,
          isBlocked: false,
          isOverdue: false,
          checkedOut: false,
          revision: 1,
        },
      ],
    },
    unscheduled: {
      totalCount: 1,
      unassignedCount: 1,
      estimatedMinutes: 120,
      tasks: [
        {
          id: taskUnassigned,
          projectId: projA,
          projectName: 'Triển khai Pilot',
          title: 'Kiểm tra biểu mẫu hóa đơn',
          tainted: false,
          status: 'todo',
          assigneePositionId: null,
          assigneeUserId: null,
          startOn: null,
          due: null,
          dueDate: null,
          estimatedMinutes: 120,
          storyPoints: null,
          openBlockerCount: 0,
          isBlocked: false,
          isOverdue: false,
          checkedOut: false,
          revision: 1,
        },
      ],
    },
    aiAgents: [
      {
        positionId: agentSeat,
        positionTitle: 'Trợ lý tổng hợp (AI)',
        agentId,
        agentName: 'Vy',
        openTasks: 1,
        overdueCount: 0,
        blockedCount: 0,
        estimatedMinutes: 60,
        tasks: [
          {
            id: taskAgent,
            projectId: projA,
            projectName: 'Triển khai Pilot',
            title: 'Tóm tắt nhật ký tuần',
            tainted: true,
            status: 'in_progress',
            assigneePositionId: agentSeat,
            assigneeUserId: null,
            startOn: null,
            due: '2026-12-05T10:00:00.000Z',
            dueDate: '2026-12-05',
            estimatedMinutes: 60,
            storyPoints: null,
            openBlockerCount: 0,
            isBlocked: false,
            isOverdue: false,
            checkedOut: false,
            revision: 1,
          },
        ],
      },
    ],
    totals: {
      membersCount: 2,
      overloadedMembersCount: 1,
      overloadedCellsCount: 1,
      openTasksInWindow: 2,
      overdueTasks: 0,
      blockedTasks: 1,
      unassignedTasks: 1,
      unscheduledTasks: 1,
      estimatedMinutesInWindow: 2700,
      loggedMinutesInWindow: 120,
      hiddenByEntityCount: 0,
    },
    truncated: false,
  };
}

describe('projects workload UI & helpers (#5461)', () => {
  it('formats hours, percentages, week navigation, and parses capacity/estimate inputs', () => {
    expect(formatWorkloadHours(0)).toBe('0');
    expect(formatWorkloadHours(90)).toBe('1.5');
    expect(formatWorkloadHours(2400)).toBe('40');
    expect(workloadUsagePct(1200, 2400)).toBe(50);
    expect(workloadUsagePct(3000, 2400)).toBe(100);
    expect(shiftWorkloadAnchor('2026-11-30', '1w', 1)).toBe('2026-12-07');
    expect(shiftWorkloadAnchor('2026-11-30', '2w', -1)).toBe('2026-11-16');
    expect(formatShortDayMonth('2026-12-04')).toBe('04/12');

    expect(parseWeeklyHoursToMinutes('40')).toBe(2400);
    expect(parseWeeklyHoursToMinutes('37.5')).toBe(2250);
    expect(parseWeeklyHoursToMinutes('0.5')).toBeNull();
    expect(parseWeeklyHoursToMinutes('85')).toBeNull();

    expect(parseMaxActiveTasks('')).toBeNull();
    expect(parseMaxActiveTasks('8')).toBe(8);
    expect(parseMaxActiveTasks('51')).toBeUndefined();

    expect(parseTaskEstimateMinutes('')).toBeNull();
    expect(parseTaskEstimateMinutes('120')).toBe(120);
    expect(parseTaskEstimateMinutes('10')).toBeUndefined();
  });

  it('renders the top-level Khối lượng / Workload tab inside /o/$slug/projects', () => {
    const viHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(viHtml).toContain('projects-workload-tab');
    expect(viHtml).toContain('Khối lượng');

    const enHtml = renderToStaticMarkup(wrap('en', <ProjectsPage />));
    expect(enHtml).toContain('projects-workload-tab');
    expect(enHtml).toContain('Workload');
  });

  it('renders workload grid, overloaded badge, unassigned bucket, AI agent strip, and 44px touch targets in vi & en', () => {
    const summary = makeSummary();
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
        />,
      ),
    );
    expect(viHtml).toContain('Khối lượng công việc nhóm');
    expect(viHtml).toContain('role="grid"');
    expect(viHtml).toContain('Quá tải');
    expect(viHtml).toContain('45h / 40h');
    expect(viHtml).toContain('tabular-nums');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Nguyễn Minh');
    expect(viHtml).toContain('Trần Lan');
    expect(viHtml).toContain('Đối soát sổ phụ ngân hàng');
    expect(viHtml).toContain('Kiểm tra biểu mẫu hóa đơn');
    expect(viHtml).toContain('Trợ lý tổng hợp (AI)');
    expect(viHtml).toContain('workload-mobile-cards');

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
        />,
      ),
    );
    expect(enHtml).toContain('Team workload');
    expect(enHtml).toContain('Overloaded');
    expect(enHtml).toContain('AI agent seat workload (read-only)');
    expect(viHtml).toContain('workload-ai-propose');
    expect(viHtml).toContain('Đề xuất');
    expect(viHtml).toContain('workload-export-csv');
    expect(viHtml).toContain('Xuất CSV');
    expect(enHtml).toContain('Suggest');
    expect(enHtml).toContain('Export CSV');
  });

  it('renders transient Vy proposal cards with Apply/Dismiss buttons and handles AI-off and viewer states (#5462)', () => {
    const summary = makeSummary();
    const proposalState: ProjectWorkloadRebalanceAssistResult = {
      ai: 'used',
      proposals: [
        {
          proposalId: '50000000-0000-4000-8000-000000000001',
          taskId: '50000000-0000-4000-8000-000000000001',
          projectId: '20000000-0000-4000-8000-000000000001',
          projectName: 'Triển khai Pilot',
          taskTitle: 'Đối soát sổ phụ ngân hàng',
          taskTainted: false,
          revision: 1,
          currentAssigneePositionId: '30000000-0000-4000-8000-000000000001',
          currentDueDate: '2026-12-04',
          estimatedMinutes: 2700,
          moveKind: 'both',
          targetAssigneePositionId: '30000000-0000-4000-8000-000000000009',
          targetUserId: '10000000-0000-4000-8000-000000000002',
          targetAssigneeLabel: 'Chuyên viên thuế (Trần Lan)',
          proposedDue: '2026-12-09',
          reason: 'Chuyển cho Trần Lan trong tuần 50 vì Nguyễn Minh đang quá tải.',
          tainted: true,
        },
      ],
    };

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
          initialAssistState={proposalState}
        />,
      ),
    );
    expect(viHtml).toContain('workload-assist-panel');
    expect(viHtml).toContain('border-proposal');
    expect(viHtml).toContain('workload-assist-apply-50000000-0000-4000-8000-000000000001');
    expect(viHtml).toContain('Áp dụng');
    expect(viHtml).toContain('workload-assist-dismiss-50000000-0000-4000-8000-000000000001');
    expect(viHtml).toContain('Bỏ qua');
    expect(viHtml).toContain('Chuyên viên thuế (Trần Lan)');
    expect(viHtml).toContain('09/12');

    const offHtml = renderToStaticMarkup(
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
          initialAssistState={{ ai: 'off', proposals: [] }}
        />,
      ),
    );
    expect(offHtml).toContain('workload-assist-unavailable-off');

    const viewerHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectWorkloadView
          slug="demo-org"
          summary={{ ...summary, canWriteTasks: false }}
          horizon="2w"
          selectedProjectId=""
          onHorizonChange={() => {}}
          onNavigateWeek={() => {}}
          onResetToday={() => {}}
          onProjectChange={() => {}}
          initialAssistState={{ ai: 'forbidden', proposals: [] }}
        />,
      ),
    );
    expect(viewerHtml).toContain('workload-assist-unavailable-forbidden');
    expect(viewerHtml).not.toContain('workload-assist-apply-');

    expect(removeWorkloadProposal(proposalState.proposals, '50000000-0000-4000-8000-000000000001')).toEqual([]);
  });
});
