// SPDX-License-Identifier: AGPL-3.0-only
// Component unit tests for Wave 15D Slice 3 (#7215, Refs #7212):
// Vy AI Coworker Goal Check-in Draft button & disclosure badge, HR OKR drift indicator (>= 10%),
// and 1-click HR OKR link (/o/<orgSlug>/hr?tab=okr).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectGoalListResult, ProjectGoalView } from '@ludy/kernel-contract';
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
  GoalCheckinVyDraftBar,
  ProjectGoalsPanel,
  computeHrOkrDriftPct,
} = await import('../src/components/project-goals-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const GOAL_DRIFT_ID = '00000000-0000-4000-8000-000000000801';
const GOAL_ALIGNED_ID = '00000000-0000-4000-8000-000000000802';
const GOAL_RESTRICTED_ID = '00000000-0000-4000-8000-000000000803';
const HR_OBJ_ID = '00000000-0000-4000-8000-000000000810';
const HR_KR_ID = '00000000-0000-4000-8000-000000000811';

function makeGoal(overrides: Partial<ProjectGoalView> & { id: string; title: string }): ProjectGoalView {
  return {
    parentGoalId: null,
    description: null,
    quarter: '2026-Q4',
    targetDate: '2026-12-31',
    status: 'active',
    health: 'on_track',
    progressMode: 'auto_tasks',
    metricType: 'percent',
    targetValue: null,
    currentValue: null,
    unit: null,
    manualProgressPct: '0',
    computedProgressPct: '75',
    visibleDoneCount: 3,
    visibleTotalCount: 4,
    childGoalCount: 0,
    lastCheckinNote: null,
    lastCheckinAt: null,
    lastCheckinBy: null,
    lastCheckinByName: null,
    staleCheckin: false,
    ownerUserId: null,
    ownerName: 'Lan',
    hrOkrObjectiveId: HR_OBJ_ID,
    hrOkrKeyResultId: HR_KR_ID,
    hrAlignment: null,
    canEdit: true,
    canReassignOwner: true,
    links: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Wave 15D Slice 3: Vy check-in draft & HR OKR drift UI (#7215)', () => {
  it('computes HR OKR drift using decimal arithmetic and thresholds at >= 10%', () => {
    expect(computeHrOkrDriftPct('75', '60')).toBe('15');
    expect(computeHrOkrDriftPct('60.25', '70.25')).toBe('10');
    expect(computeHrOkrDriftPct('75', '65.5')).toBeNull();
    expect(computeHrOkrDriftPct('75', null)).toBeNull();
  });

  it('renders Vy draft button and AI / deterministic disclosure badges inside Check-in modal', () => {
    const htmlAi = renderToStaticMarkup(
      wrap(
        'vi',
        <GoalCheckinVyDraftBar
          pending={false}
          draftMeta={{ usedAi: true }}
          onDraft={() => undefined}
        />,
      ),
    );
    expect(htmlAi).toContain('data-testid="project-goal-checkin-vy-btn"');
    expect(htmlAi).toContain('Nhờ Vy soạn cập nhật');
    expect(htmlAi).toContain('data-testid="project-goal-checkin-vy-disclosure"');
    expect(htmlAi).toContain('Bản nháp từ Vy: hãy kiểm tra trước khi lưu');

    const htmlFallback = renderToStaticMarkup(
      wrap(
        'vi',
        <GoalCheckinVyDraftBar
          pending={false}
          draftMeta={{ usedAi: false }}
          onDraft={() => undefined}
        />,
      ),
    );
    expect(htmlFallback).toContain('Gợi ý tự động từ dữ liệu dự án: hãy kiểm tra trước khi lưu');
  });

  it('shows HR OKR drift badge when abs(delta) >= 10 and renders 1-click HR OKR link', () => {
    const goalWithDrift = makeGoal({
      id: GOAL_DRIFT_ID,
      title: 'Goal With Drift',
      computedProgressPct: '82',
      hrAlignment: {
        objectiveId: HR_OBJ_ID,
        keyResultId: HR_KR_ID,
        accessible: true,
        objectiveTitle: 'Tang truong Q4',
        quarter: '2026-Q4',
        scope: 'company',
        keyResultTitle: 'Dat 100 khach hang',
        keyResultProgressPct: '65',
      },
    });
    const payload: ProjectGoalListResult = {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [goalWithDrift],
    };
    queryClientState.current.clear();
    queryClientState.current.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: true }],
      payload,
    );

    const html = renderToStaticMarkup(wrap('vi', <ProjectGoalsPanel orgSlug="acme-vn" />));
    expect(html).toContain('data-testid="project-goal-hr-drift-badge"');
    expect(html).toContain('Lệch 17% so với HR OKR');
    expect(html).toContain(`data-testid="project-goal-open-hr-okr-${GOAL_DRIFT_ID}"`);
    expect(html).toContain('href="/o/acme-vn/hr?tab=okr"');
    expect(html).toContain('Mở HR OKR');
  });

  it('hides HR OKR drift badge when delta < 10 or HR alignment is inaccessible', () => {
    const alignedGoal = makeGoal({
      id: GOAL_ALIGNED_ID,
      title: 'Goal Aligned',
      computedProgressPct: '74',
      hrAlignment: {
        objectiveId: HR_OBJ_ID,
        keyResultId: HR_KR_ID,
        accessible: true,
        objectiveTitle: 'Tang truong Q4',
        quarter: '2026-Q4',
        scope: 'company',
        keyResultTitle: 'Dat 100 khach hang',
        keyResultProgressPct: '68',
      },
    });
    const restrictedGoal = makeGoal({
      id: GOAL_RESTRICTED_ID,
      title: 'Goal Restricted HR',
      computedProgressPct: '90',
      hrAlignment: {
        objectiveId: HR_OBJ_ID,
        keyResultId: HR_KR_ID,
        accessible: false,
        objectiveTitle: null,
        quarter: null,
        scope: null,
        keyResultTitle: null,
        keyResultProgressPct: null,
      },
    });
    const payload: ProjectGoalListResult = {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [alignedGoal, restrictedGoal],
    };
    queryClientState.current.clear();
    queryClientState.current.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: true }],
      payload,
    );

    const html = renderToStaticMarkup(wrap('vi', <ProjectGoalsPanel orgSlug="acme-vn" />));
    expect(html).not.toContain('data-testid="project-goal-hr-drift-badge"');
    expect(html).toContain(`data-testid="project-goal-open-hr-okr-${GOAL_ALIGNED_ID}"`);
    expect(html).not.toContain(`data-testid="project-goal-open-hr-okr-${GOAL_RESTRICTED_ID}"`);
  });
});
