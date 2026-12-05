// SPDX-License-Identifier: AGPL-3.0-only
// SSR and unit rendering checks for Wave 13 Slice 1 (#6619, ADR-0066): Unified Goals, Org Toggle, and Alignment Controls.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectGoalAlignmentBadge, ProjectMilestone } from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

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
  GoalOwnerSelectField,
  MilestoneGoalAlignment,
  ProjectGoalsPanel,
  ProjectHeaderGoalAlignment,
  ProjectsGoalsToggleControl,
} = await import('../src/components/project-goals-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000010';
const GOAL_BADGE: ProjectGoalAlignmentBadge = {
  id: '00000000-0000-4000-8000-000000000020',
  linkId: '00000000-0000-4000-8000-000000000021',
  title: 'Launch Enterprise Plan',
  quarter: '2027-Q2',
  status: 'active',
  progressMode: 'auto_tasks',
  computedProgressPct: '66.67',
};
const MILESTONE: ProjectMilestone = {
  id: '00000000-0000-4000-8000-000000000030',
  projectId: PROJECT_ID,
  name: 'Alpha Cut',
  description: null,
  targetOn: '2027-06-30',
  status: 'open',
  sortKey: '0001',
  createdAt: '2027-04-01T00:00:00.000Z',
  updatedAt: '2027-04-01T00:00:00.000Z',
  taskCount: 3,
  doneTaskCount: 2,
  goals: [GOAL_BADGE],
};

describe('Projects Wave 13 Slice 1 Goals UI (#6619)', () => {
  it('renders org toggle bar only for owner/admin with clear state badges in vi and en', () => {
    const offVi = renderToStaticMarkup(
      wrap('vi', <ProjectsGoalsToggleControl goalsEnabled={false} canToggle={true} />),
    );
    expect(offVi).toContain('projects-goals-toggle');
    expect(offVi).toContain('Đang tắt');

    const onEn = renderToStaticMarkup(
      wrap('en', <ProjectsGoalsToggleControl goalsEnabled={true} canToggle={true} />),
    );
    expect(onEn).toContain('Goals');
    expect(onEn).toContain('On');

    const hiddenNonAdmin = renderToStaticMarkup(
      wrap('vi', <ProjectsGoalsToggleControl goalsEnabled={false} canToggle={false} />),
    );
    expect(hiddenNonAdmin).toBe('');
  });

  it('renders project header and milestone alignment badges cleanly when enabled and hides them when disabled', () => {
    const hiddenHeader = renderToStaticMarkup(
      wrap('vi', <ProjectHeaderGoalAlignment projectId={PROJECT_ID} alignedGoals={[GOAL_BADGE]} goalsEnabled={false} canManage={true} />),
    );
    expect(hiddenHeader).toBe('');

    const visibleHeader = renderToStaticMarkup(
      wrap('en', <ProjectHeaderGoalAlignment projectId={PROJECT_ID} alignedGoals={[GOAL_BADGE]} goalsEnabled={true} canManage={true} />),
    );
    expect(visibleHeader).toContain('Launch Enterprise Plan');
    expect(visibleHeader).toContain('66.67%');
    expect(visibleHeader).toContain('project-header-goal-alignment');
    expect(visibleHeader).toContain(`project-header-goal-badge-${GOAL_BADGE.id}`);
    expect(visibleHeader).toContain(`project-header-goal-unlink-${GOAL_BADGE.id}`);
    expect(visibleHeader).not.toContain('project-header-goal-badge-unlink-');

    const visibleMilestone = renderToStaticMarkup(
      wrap('vi', <MilestoneGoalAlignment projectId={PROJECT_ID} milestone={MILESTONE} goalsEnabled={true} canManage={true} />),
    );
    expect(visibleMilestone).toContain(`milestone-goal-alignment-${MILESTONE.id}`);
    expect(visibleMilestone).toContain(`milestone-goal-badge-${MILESTONE.id}-${GOAL_BADGE.id}`);
    expect(visibleMilestone).toContain(`milestone-goal-unlink-${MILESTONE.id}-${GOAL_BADGE.id}`);
    expect(visibleMilestone).not.toContain(`milestone-goal-badge-${MILESTONE.id}-unlink-`);
    expect(visibleMilestone).toContain('Launch Enterprise Plan');
  });

  it('renders loading fallback cleanly for ProjectGoalsPanel SSR', () => {
    const html = renderToStaticMarkup(wrap('vi', <ProjectGoalsPanel />));
    expect(html).toContain('project-goals-loading');
  });

  it('locks goal owner reassignment control with explanatory hint when canReassign is false', () => {
    const members = [
      { userId: '00000000-0000-4000-8000-000000000001', email: 'lan@example.com', displayName: 'Lan' },
      { userId: '00000000-0000-4000-8000-000000000002', email: 'minh@example.com', displayName: 'Minh' },
    ];
    const lockedVi = renderToStaticMarkup(
      wrap(
        'vi',
        <GoalOwnerSelectField
          ownerUserId={members[0]!.userId}
          onChange={() => undefined}
          canReassign={false}
          members={members}
        />,
      ),
    );
    expect(lockedVi).toContain('disabled=""');
    expect(lockedVi).toContain('project-goal-owner-locked-hint');
    expect(lockedVi).toContain('Chỉ người tạo mục tiêu hoặc quản trị viên mới chuyển quyền phụ trách.');

    const unlockedEn = renderToStaticMarkup(
      wrap(
        'en',
        <GoalOwnerSelectField
          ownerUserId={members[0]!.userId}
          onChange={() => undefined}
          canReassign={true}
          members={members}
        />,
      ),
    );
    expect(unlockedEn).not.toContain('disabled=""');
    expect(unlockedEn).not.toContain('project-goal-owner-locked-hint');
  });
});
