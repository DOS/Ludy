// SPDX-License-Identifier: AGPL-3.0-only
// SSR and component unit tests for Wave 15D Slice 2 (#7214, parent #7212):
// Objective -> nested Key Results hierarchy, health & stale badges, KPI progress display,
// key task link labels, and check-in history timeline.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectGoalCheckinItem,
  ProjectGoalLinkView,
  ProjectGoalListResult,
  ProjectGoalView,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <a href="#" data-testid={typeof props['data-testid'] === 'string' ? props['data-testid'] : undefined}>
      {children}
    </a>
  ),
}));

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
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

const {
  GoalCheckinHistoryList,
  GoalHealthBadge,
  ProjectGoalsPanel,
} = await import('../src/components/project-goals-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const OBJECTIVE_ID = '00000000-0000-4000-8000-000000000701';
const KR_METRIC_ID = '00000000-0000-4000-8000-000000000702';
const KR_TASK_ID = '00000000-0000-4000-8000-000000000703';
const PROJECT_ID = '00000000-0000-4000-8000-000000000710';
const TASK_ID = '00000000-0000-4000-8000-000000000720';

const TASK_LINK: ProjectGoalLinkView = {
  id: '00000000-0000-4000-8000-000000000730',
  goalId: KR_TASK_ID,
  projectId: PROJECT_ID,
  projectName: 'Core CRM',
  projectStatus: 'active',
  milestoneId: null,
  milestoneName: null,
  milestoneStatus: null,
  taskId: TASK_ID,
  taskTitle: 'Ship billing API',
  taskStatus: 'done',
  doneCount: 1,
  totalCount: 1,
  overdueCount: 0,
  progressPct: '100',
  canUnlink: true,
  createdAt: '2027-04-01T00:00:00.000Z',
};

const OBJECTIVE_GOAL: ProjectGoalView = {
  id: OBJECTIVE_ID,
  parentGoalId: null,
  title: 'Scale Vietnam SME Onboarding',
  description: 'Quarterly growth objective',
  quarter: '2027-Q2',
  targetDate: '2027-06-30',
  status: 'active',
  health: 'at_risk',
  progressMode: 'auto_children',
  metricType: 'percent',
  targetValue: null,
  currentValue: null,
  unit: null,
  manualProgressPct: '0',
  computedProgressPct: '80',
  visibleDoneCount: 1,
  visibleTotalCount: 2,
  childGoalCount: 2,
  lastCheckinNote: 'Need faster onboarding review',
  lastCheckinAt: '2027-04-10T00:00:00.000Z',
  lastCheckinBy: null,
  lastCheckinByName: 'Lan',
  staleCheckin: true,
  ownerUserId: null,
  ownerName: 'Lan',
  hrOkrObjectiveId: null,
  hrOkrKeyResultId: null,
  hrAlignment: null,
  canEdit: true,
  canReassignOwner: true,
  links: [],
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-10T00:00:00.000Z',
};

const KR_METRIC_GOAL: ProjectGoalView = {
  id: KR_METRIC_ID,
  parentGoalId: OBJECTIVE_ID,
  title: 'Activate 200 SME workspaces',
  description: null,
  quarter: '2027-Q2',
  targetDate: null,
  status: 'active',
  health: 'on_track',
  progressMode: 'metric',
  metricType: 'number',
  targetValue: '200',
  currentValue: '120',
  unit: 'khách',
  manualProgressPct: '0',
  computedProgressPct: '60',
  visibleDoneCount: 0,
  visibleTotalCount: 0,
  childGoalCount: 0,
  lastCheckinNote: null,
  lastCheckinAt: null,
  lastCheckinBy: null,
  lastCheckinByName: null,
  staleCheckin: false,
  ownerUserId: null,
  ownerName: null,
  hrOkrObjectiveId: null,
  hrOkrKeyResultId: null,
  hrAlignment: null,
  canEdit: true,
  canReassignOwner: true,
  links: [],
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-05T00:00:00.000Z',
};

const KR_TASK_GOAL: ProjectGoalView = {
  id: KR_TASK_ID,
  parentGoalId: OBJECTIVE_ID,
  title: 'Complete critical billing integration',
  description: null,
  quarter: '2027-Q2',
  targetDate: null,
  status: 'active',
  health: 'off_track',
  progressMode: 'auto_tasks',
  metricType: 'percent',
  targetValue: null,
  currentValue: null,
  unit: null,
  manualProgressPct: '0',
  computedProgressPct: '100',
  visibleDoneCount: 1,
  visibleTotalCount: 1,
  childGoalCount: 0,
  lastCheckinNote: null,
  lastCheckinAt: null,
  lastCheckinBy: null,
  lastCheckinByName: null,
  staleCheckin: false,
  ownerUserId: null,
  ownerName: null,
  hrOkrObjectiveId: null,
  hrOkrKeyResultId: null,
  hrAlignment: null,
  canEdit: true,
  canReassignOwner: true,
  links: [TASK_LINK],
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-05T00:00:00.000Z',
};

const CHECKIN_ITEMS: ProjectGoalCheckinItem[] = [
  {
    id: '101',
    occurredAt: '2027-04-10T08:00:00.000Z',
    actorId: '00000000-0000-4000-8000-000000000799',
    actorName: 'Lan',
    health: 'at_risk',
    progressPct: '60',
    currentValue: '120',
    note: 'Closed 20 new SMEs this week; onboarding queue needs help.',
  },
];

describe('Projects Wave 15D Slice 2: Objective -> KR Hierarchy, Health Badges & Check-ins (#7214)', () => {
  it('renders health badges cleanly in Vietnamese and English', () => {
    const viHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <div>
          <GoalHealthBadge health="on_track" testId="h-ok" />
          <GoalHealthBadge health="at_risk" testId="h-risk" />
          <GoalHealthBadge health="off_track" testId="h-off" />
        </div>,
      ),
    );
    expect(viHtml).toContain('Đúng tiến độ');
    expect(viHtml).toContain('Có rủi ro');
    expect(viHtml).toContain('Chậm tiến độ');

    const enHtml = renderToStaticMarkup(
      wrap(
        'en',
        <div>
          <GoalHealthBadge health="on_track" />
          <GoalHealthBadge health="at_risk" />
          <GoalHealthBadge health="off_track" />
        </div>,
      ),
    );
    expect(enHtml).toContain('On track');
    expect(enHtml).toContain('At risk');
    expect(enHtml).toContain('Off track');
  });

  it('renders Objective card with nested KRs, KPI progress, task link label, stale badge, and check-in trigger', () => {
    const listResult: ProjectGoalListResult = {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [OBJECTIVE_GOAL, KR_METRIC_GOAL, KR_TASK_GOAL],
    };
    queryClientState.current.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: true }],
      listResult,
    );

    const html = renderToStaticMarkup(wrap('vi', <ProjectGoalsPanel orgSlug="demo-co" />));
    expect(html).toContain(`project-goal-card-${OBJECTIVE_ID}`);
    expect(html).toContain(`project-goal-krs-${OBJECTIVE_ID}`);
    expect(html).toContain(`project-goal-add-kr-${OBJECTIVE_ID}`);
    expect(html).toContain('Thêm kết quả then chốt (KR)');
    expect(html).toContain(`project-goal-stale-${OBJECTIVE_ID}`);
    expect(html).toContain('Quá 7 ngày chưa cập nhật');
    expect(html).toContain('1/2 KR hoàn thành');
    expect(html).toContain(`project-goal-checkin-open-${OBJECTIVE_ID}`);
    expect(html).toContain('Cập nhật tiến độ');

    // Nested KRs render inside Objective card, not as top-level cards
    expect(html).toContain(`project-goal-kr-row-${KR_METRIC_ID}`);
    expect(html).not.toContain(`project-goal-card-${KR_METRIC_ID}`);
    expect(html).toContain('120 / 200 khách');
    expect(html).toContain(`project-goal-kr-row-${KR_TASK_ID}`);
    expect(html).toContain('Core CRM · Ship billing API');
  });

  it('renders check-in history timeline entries and empty state', () => {
    const emptyHtml = renderToStaticMarkup(wrap('vi', <GoalCheckinHistoryList checkins={[]} />));
    expect(emptyHtml).toContain('project-goal-checkin-history-empty');
    expect(emptyHtml).toContain('Chưa có lần cập nhật nào.');

    const timelineHtml = renderToStaticMarkup(wrap('en', <GoalCheckinHistoryList checkins={CHECKIN_ITEMS} />));
    expect(timelineHtml).toContain('project-goal-checkin-history');
    expect(timelineHtml).toContain('project-goal-checkin-item-101');
    expect(timelineHtml).toContain('At risk');
    expect(timelineHtml).toContain('60%');
    expect(timelineHtml).toContain('(120)');
    expect(timelineHtml).toContain('Lan');
    expect(timelineHtml).toContain('Closed 20 new SMEs this week');
  });
});
