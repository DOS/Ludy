// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 24 Slice 3 (#9478, Refs #9475):
//   1) OverviewOkrCard hidden cleanly when projects module missing, !goalsEnabled, or goals empty
//   2) Deferred query gating on bootstrapSettled & installedModules().includes('projects')
//   3) Prioritization (stale >7d, off_track, at_risk, active) capped at 4 items + canEdit gating + >= 44px touch targets
//   4) Lazy ProjectGoalCheckinDialog state (#9293), @Vy draft (AI + deterministic fallback), manual AI-off submit, and immediate cache refresh
//   5) Cross-org switch (#9331) & cache-epoch (#9364) isolation guards abort stale queries/mutations without leaking across orgs
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectGoalCheckinItem,
  ProjectGoalDraftCheckinOutput,
  ProjectGoalListResult,
  ProjectGoalMutateResult,
  ProjectGoalView,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  modules: ['kernel', 'projects', 'notes'] as string[],
  queryCalls: [] as Array<{ route: string; input: unknown }>,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  const invokeMutation = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({ ok: true });
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            const route = path.join('.');
            return {
              queryKey: key,
              queryFn: () => {
                state.queryCalls.push({ route, input: args?.input });
                const handler = state.queryHandlers.get(route);
                if (handler) return handler(args?.input);
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.resolve(null);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
          });
        }
        if (prop === 'call') return (vars?: unknown) => invokeMutation(path.join('.'), vars);
        if (prop === 'key' || prop === 'queryKey') {
          return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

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

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) => {
      const href = Object.entries(params ?? {}).reduce((acc, [k, v]) => acc.replace(`$${k}`, v), to);
      return createElement('a', { href, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', { role: 'dialog' }, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', rest, children),
    DialogHeader: pass('div'),
    DialogFooter: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 registers input/change handlers cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { OverviewOkrCard, prioritizeOverviewGoals } = await import('../src/components/projects/overview-okr-card.tsx');
const { ProjectGoalCheckinDialog } = await import('../src/components/project-goals-panel.tsx');

const GOAL_LIST_KEY = ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: false }];

function makeGoal(overrides: Partial<ProjectGoalView> & { id: string; title: string }): ProjectGoalView {
  return {
    parentGoalId: null,
    description: null,
    quarter: '2027-Q2',
    targetDate: '2027-06-30',
    status: 'active',
    health: 'on_track',
    progressMode: 'auto_tasks',
    metricType: 'percent',
    targetValue: null,
    currentValue: null,
    unit: null,
    manualProgressPct: '0',
    computedProgressPct: '50',
    visibleDoneCount: 1,
    visibleTotalCount: 2,
    childGoalCount: 0,
    lastCheckinNote: null,
    lastCheckinAt: null,
    lastCheckinBy: null,
    lastCheckinByName: null,
    staleCheckin: false,
    ownerUserId: '00000000-0000-4000-8000-000000000001',
    ownerName: 'Lan',
    hrOkrObjectiveId: null,
    hrOkrKeyResultId: null,
    hrAlignment: null,
    canEdit: true,
    canReassignOwner: true,
    links: [],
    createdAt: '2027-04-01T00:00:00.000Z',
    updatedAt: '2027-04-10T00:00:00.000Z',
    ...overrides,
  };
}

function seedGoals(goalsEnabled: boolean, goals: ProjectGoalView[]): void {
  const result: ProjectGoalListResult = {
    goalsEnabled,
    canToggleGoals: true,
    canCreateGoals: true,
    hrAvailable: false,
    hrOkrOptions: [],
    goals,
  };
  state.client.setQueryData(GOAL_LIST_KEY, result);
}

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Wave 24 Slice 3: OverviewOkrCard & ProjectGoalCheckinDialog (#9478)', () => {
  const domHarness = createScopedDomHarness();
  const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.modules = ['kernel', 'projects', 'notes'];
    state.queryCalls.length = 0;
    state.mutationCalls.length = 0;
    state.queryHandlers.clear();
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountCard(opts: { slug?: string; bootstrapSettled?: boolean; locale?: 'vi' | 'en' } = {}) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          opts.locale ?? 'vi',
          <OverviewOkrCard slug={opts.slug ?? 'org-a'} bootstrapSettled={opts.bootstrapSettled ?? true} />,
        ),
      );
    });
    return { container, root };
  }

  async function click(node: FakeDomNode | null) {
    expect(node).not.toBeNull();
    await act(async () => {
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  }

  async function typeValue(node: FakeDomNode | null, next: string) {
    expect(node).not.toBeNull();
    await act(async () => {
      if (!node) return;
      valueSetter.call(node, next);
      node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
  }

  async function selectOption(node: FakeDomNode | null, value: string) {
    expect(node).not.toBeNull();
    await act(async () => {
      if (!node) return;
      for (const opt of node.options) {
        opt.selected = opt.value === value;
      }
      node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
  }

  function findDialogForm(container: FakeDomNode): FakeDomNode {
    const dialog = container.querySelector('[data-testid="project-goal-checkin-dialog"]');
    expect(dialog).not.toBeNull();
    const form = dialog?.querySelector('form') ?? null;
    expect(form).not.toBeNull();
    return form!;
  }

  it('prioritizes stale (>7d), off_track, at_risk, and active goals cleanly capped at 4 items', () => {
    const gAchieved = makeGoal({ id: '00000000-0000-4000-8000-000000000001', title: 'Achieved Goal', status: 'achieved', health: 'on_track', updatedAt: '2027-04-16T00:00:00.000Z' });
    const gDraft = makeGoal({ id: '00000000-0000-4000-8000-000000000002', title: 'Draft Goal', status: 'draft', health: 'on_track', updatedAt: '2027-04-16T00:00:00.000Z' });
    const gActive = makeGoal({ id: '00000000-0000-4000-8000-000000000003', title: 'Active Goal', status: 'active', health: 'on_track', updatedAt: '2027-04-16T00:00:00.000Z' });
    const gAtRisk = makeGoal({ id: '00000000-0000-4000-8000-000000000004', title: 'At Risk Goal', status: 'active', health: 'at_risk', updatedAt: '2027-04-11T00:00:00.000Z' });
    const gOffTrack = makeGoal({ id: '00000000-0000-4000-8000-000000000005', title: 'Off Track Goal', status: 'active', health: 'off_track', updatedAt: '2027-04-10T00:00:00.000Z' });
    const gStaleOnTrack = makeGoal({ id: '00000000-0000-4000-8000-000000000006', title: 'Stale Active Goal', status: 'active', health: 'on_track', staleCheckin: true, updatedAt: '2027-04-02T00:00:00.000Z' });
    const gStaleOff = makeGoal({ id: '00000000-0000-4000-8000-000000000007', title: 'Stale Off Track Goal', status: 'active', health: 'off_track', staleCheckin: true, updatedAt: '2027-04-01T00:00:00.000Z' });
    const gArchived = makeGoal({ id: '00000000-0000-4000-8000-000000000008', title: 'Archived Goal', status: 'archived', health: 'off_track', staleCheckin: true });

    const prioritized = prioritizeOverviewGoals([
      gAchieved,
      gDraft,
      gActive,
      gAtRisk,
      gOffTrack,
      gStaleOnTrack,
      gStaleOff,
      gArchived,
    ]);

    expect(prioritized.map((g) => g.id)).toEqual([
      gStaleOff.id,
      gStaleOnTrack.id,
      gOffTrack.id,
      gAtRisk.id,
    ]);
  });

  it('stays hidden with zero queries when projects module is missing, !goalsEnabled, or goals list is empty', async () => {
    state.modules = ['kernel', 'notes'];
    const hiddenNoModule = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="org-a" bootstrapSettled />));
    expect(hiddenNoModule).toBe('');
    await mountCard({ slug: 'org-a', bootstrapSettled: true });
    await flushMicrotasks();
    expect(state.queryCalls).toHaveLength(0);

    // Module present, goalsEnabled false
    state.modules = ['kernel', 'projects'];
    seedGoals(false, [makeGoal({ id: '00000000-0000-4000-8000-000000000010', title: 'Disabled Goal' })]);
    const hiddenDisabled = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="org-a" bootstrapSettled />));
    expect(hiddenDisabled).toBe('');

    // goalsEnabled true, empty goals
    seedGoals(true, []);
    const hiddenEmpty = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="org-a" bootstrapSettled />));
    expect(hiddenEmpty).toBe('');
  });

  it('defers projects.goal.list until bootstrapSettled becomes true', async () => {
    const goal = makeGoal({
      id: '00000000-0000-4000-8000-000000000011',
      title: 'Tăng doanh thu Q2',
      staleCheckin: true,
    });
    state.queryHandlers.set('projects.goal.list', async () => ({
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [goal],
    }));

    const { container, root } = await mountCard({ slug: 'org-a', bootstrapSettled: false });
    await flushMicrotasks();
    expect(state.queryCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="overview-okr-card"]')).toBeNull();

    await act(async () => {
      root.render(wrap('vi', <OverviewOkrCard slug="org-a" bootstrapSettled={true} />));
    });
    await flushMicrotasks();

    expect(state.queryCalls).toHaveLength(1);
    expect(state.queryCalls[0]?.route).toBe('projects.goal.list');
    expect(container.querySelector('[data-testid="overview-okr-card"]')).not.toBeNull();
    expect(container.textContent).toContain('Tăng doanh thu Q2');
  });

  it('renders prioritized goals, stale nudge pill, progressbar, Projects OKRs link, >=44px targets, and hides Check-in when canEdit is false', () => {
    const objId = '00000000-0000-4000-8000-000000000020';
    const krStaleId = '00000000-0000-4000-8000-000000000021';
    const krReadOnlyId = '00000000-0000-4000-8000-000000000022';
    const g4Id = '00000000-0000-4000-8000-000000000023';
    const g5Id = '00000000-0000-4000-8000-000000000024';

    seedGoals(true, [
      makeGoal({ id: g5Id, title: 'Mục tiêu thứ 5 bị ẩn', status: 'achieved', computedProgressPct: '100' }),
      makeGoal({ id: objId, title: 'Mở rộng thị trường SME', status: 'active', health: 'on_track', computedProgressPct: '45' }),
      makeGoal({
        id: krStaleId,
        parentGoalId: objId,
        title: 'Đạt 200 khách hàng trả phí',
        status: 'active',
        health: 'off_track',
        staleCheckin: true,
        progressMode: 'metric',
        metricType: 'number',
        currentValue: '120',
        targetValue: '200',
        unit: 'khách',
        computedProgressPct: '60',
        canEdit: true,
      }),
      makeGoal({
        id: krReadOnlyId,
        parentGoalId: objId,
        title: 'Giữ tỷ lệ duy trì 95%',
        status: 'active',
        health: 'at_risk',
        staleCheckin: false,
        computedProgressPct: '80',
        canEdit: false,
      }),
      makeGoal({ id: g4Id, title: 'Tối ưu onboarding', status: 'active', health: 'on_track', computedProgressPct: '30' }),
    ]);

    state.currentOrg = 'acme-vn';
    const html = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled />));
    expect(html).toContain('data-testid="overview-okr-card"');
    expect(html).toContain('Mục tiêu &amp; Check-in tuần này');
    expect(html).toContain('href="/acme-vn/projects?tab=goals"');
    expect(html).toContain('&gt;7 ngày chưa cập nhật');
    expect(html).toContain(`data-testid="overview-okr-stale-${krStaleId}"`);
    expect(html).toContain(`data-testid="overview-okr-health-${krStaleId}"`);
    expect(html).toContain('Chậm tiến độ');
    expect(html).toContain('120 / 200 khách');
    expect(html).toContain('Thuộc: Mở rộng thị trường SME');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="60"');
    expect(html).toContain('min-h-11');
    expect(html).toContain(`data-testid="overview-okr-checkin-${krStaleId}"`);
    // canEdit: false hides Check-in button while preserving health/progress row
    expect(html).toContain(`data-testid="overview-okr-item-${krReadOnlyId}"`);
    expect(html).not.toContain(`data-testid="overview-okr-checkin-${krReadOnlyId}"`);
    // Capped at 4 items; 5th goal omitted with summary hint
    expect(html).not.toContain(`data-testid="overview-okr-item-${g5Id}"`);
    expect(html).toContain('data-testid="overview-okr-more-hint"');
    expect(html).toContain('Đang hiển thị 4 trên 5 mục tiêu chưa lưu trữ.');
  });

  it('lazy-mounts check-in dialog only when open, supports @Vy draft + manual AI-off submit, and refreshes Overview immediately', async () => {
    const goalId = '00000000-0000-4000-8000-000000000031';
    const initialGoal = makeGoal({
      id: goalId,
      title: 'Tăng đơn hàng tuần',
      status: 'active',
      health: 'at_risk',
      staleCheckin: true,
      progressMode: 'metric',
      metricType: 'number',
      currentValue: '40',
      targetValue: '100',
      unit: 'đơn',
      computedProgressPct: '40',
    });
    const updatedGoal: ProjectGoalView = {
      ...initialGoal,
      health: 'on_track',
      staleCheckin: false,
      currentValue: '75',
      computedProgressPct: '75',
      lastCheckinNote: 'Đã chốt thêm 35 đơn mới trong tuần.',
      lastCheckinAt: '2027-04-17T08:00:00.000Z',
    };

    seedGoals(true, [initialGoal]);
    state.queryHandlers.set('projects.goal.checkins', async () => ({
      goalId,
      checkins: [] as ProjectGoalCheckinItem[],
    }));
    state.mutationHandlers.set(
      'projects.goal.draftCheckin',
      async (): Promise<ProjectGoalDraftCheckinOutput> => ({
        goalId,
        suggestedHealth: 'at_risk',
        summary: 'Gợi ý dự thảo từ tiến độ công việc tuần qua.',
        usedAi: false,
        tainted: true,
      }),
    );
    state.mutationHandlers.set(
      'projects.goal.checkin',
      async (): Promise<ProjectGoalMutateResult> => ({
        goalId,
        goal: updatedGoal,
      }),
    );

    const { container } = await mountCard({ slug: 'org-a', bootstrapSettled: true });
    await flushMicrotasks();

    // Closed dialog: zero lazy checkins queries fired (#9293)
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).toBeNull();
    expect(state.queryCalls.some((c) => c.route === 'projects.goal.checkins')).toBe(false);

    // 1-click Check-in opens ProjectGoalCheckinDialog
    await click(container.querySelector(`[data-testid="overview-okr-checkin-${goalId}"]`));
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).not.toBeNull();
    expect(state.queryCalls.some((c) => c.route === 'projects.goal.checkins')).toBe(true);

    // Trigger @Vy draft (deterministic AI-off fallback)
    await click(container.querySelector('[data-testid="project-goal-checkin-vy-btn"]'));
    await flushMicrotasks();
    expect(state.mutationCalls.some((c) => c.route === 'projects.goal.draftCheckin')).toBe(true);
    expect(container.querySelector('[data-testid="project-goal-checkin-vy-disclosure"]')?.textContent).toContain(
      'Gợi ý tự động từ dữ liệu dự án',
    );
    expect((container.querySelector('[data-testid="project-goal-checkin-note"]') as FakeDomNode).value).toContain(
      'Gợi ý dự thảo từ tiến độ công việc tuần qua.',
    );

    // Override manually with AI-off inputs and submit
    await selectOption(container.querySelector('[data-testid="project-goal-checkin-health"]'), 'on_track');
    await typeValue(container.querySelector('[data-testid="project-goal-checkin-current-value"]'), '75');
    await typeValue(
      container.querySelector('[data-testid="project-goal-checkin-note"]'),
      'Đã chốt thêm 35 đơn mới trong tuần.',
    );

    // Update queryHandler for subsequent invalidation refetch
    state.queryHandlers.set('projects.goal.list', async () => ({
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [updatedGoal],
    }));

    const form = findDialogForm(container);
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    const checkinCall = state.mutationCalls.find((c) => c.route === 'projects.goal.checkin');
    expect(checkinCall?.input).toMatchObject({
      goalId,
      health: 'on_track',
      currentValue: '75',
      note: 'Đã chốt thêm 35 đơn mới trong tuần.',
    });

    // Dialog closes cleanly and Overview card immediately reflects updated health without stale pill
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).toBeNull();
    expect(container.querySelector(`[data-testid="overview-okr-stale-${goalId}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="overview-okr-health-${goalId}"]`)?.textContent).toContain(
      'Đúng tiến độ',
    );
    expect(container.querySelector(`[data-testid="overview-okr-pct-${goalId}"]`)?.textContent).toContain('75%');
  });

  it('aborts stale check-in and goal list responses across org switch and cache epoch bump (#9331, #9364)', async () => {
    const goalOrgA = makeGoal({
      id: '00000000-0000-4000-8000-000000000041',
      title: 'Org A Goal',
      staleCheckin: true,
      health: 'off_track',
    });
    const goalOrgB = makeGoal({
      id: '00000000-0000-4000-8000-000000000042',
      title: 'Org B Goal',
      staleCheckin: false,
      health: 'on_track',
    });

    seedGoals(true, [goalOrgA]);
    state.queryHandlers.set('projects.goal.checkins', async () => ({ goalId: goalOrgA.id, checkins: [] }));

    const deferredCheckin = createDeferred<ProjectGoalMutateResult>();
    state.mutationHandlers.set('projects.goal.checkin', () => deferredCheckin.promise);

    const { container, root } = await mountCard({ slug: 'org-a', bootstrapSettled: true });
    await click(container.querySelector(`[data-testid="overview-okr-checkin-${goalOrgA.id}"]`));
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).not.toBeNull();

    // Start check-in mutation in Org A
    const form = findDialogForm(container);
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // Switch to Org B before Org A's check-in resolves
    await act(async () => {
      state.currentOrg = 'org-b';
      state.client.clear();
      seedGoals(true, [goalOrgB]);
      root.render(wrap('vi', <OverviewOkrCard slug="org-b" bootstrapSettled />));
    });
    await flushMicrotasks();

    // Dialog closes immediately and Org B shows only Org B Goal
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).toBeNull();
    expect(container.textContent).toContain('Org B Goal');
    expect(container.textContent).not.toContain('Org A Goal');

    // Late resolution from Org A must NOT leak into Org B cache or UI
    await act(async () => {
      deferredCheckin.resolve({
        goalId: goalOrgA.id,
        goal: { ...goalOrgA, title: 'Org A Updated Leaked', staleCheckin: false, health: 'on_track' },
      });
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('Org B Goal');
    expect(container.textContent).not.toContain('Org A Updated Leaked');

    // In-flight projects.goal.list aborted when bumpCacheEpoch runs (#9364)
    const deferredList = createDeferred<ProjectGoalListResult>();
    state.queryHandlers.set('projects.goal.list', () => deferredList.promise);
    state.client.clear();
    await act(async () => {
      root.render(wrap('vi', <OverviewOkrCard slug="org-b" bootstrapSettled />));
    });

    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredList.resolve({
        goalsEnabled: true,
        canToggleGoals: true,
        canCreateGoals: true,
        hrAvailable: false,
        hrOkrOptions: [],
        goals: [makeGoal({ id: '00000000-0000-4000-8000-000000000099', title: 'Pre-epoch Leaked Goal' })],
      });
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('Pre-epoch Leaked Goal');
  });

  it('keeps ProjectGoalCheckinDialog open with updated goal when closeOnSuccess is false (ProjectGoalsPanel mode)', async () => {
    const goalId = '00000000-0000-4000-8000-000000000051';
    let currentGoal = makeGoal({ id: goalId, title: 'Panel Mode Goal', health: 'at_risk' });
    const updatedGoal: ProjectGoalView = {
      ...currentGoal,
      health: 'on_track',
      lastCheckinNote: 'Cập nhật ngay trong panel',
    };
    state.queryHandlers.set('projects.goal.checkins', async () => ({ goalId, checkins: [] }));
    state.mutationHandlers.set('projects.goal.checkin', async () => ({ goalId, goal: updatedGoal }));

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectGoalCheckinDialog
            goal={currentGoal}
            orgSlug="org-a"
            onClose={onClose}
            onGoalUpdated={(next) => {
              currentGoal = next;
            }}
          />,
        ),
      );
    });
    await flushMicrotasks();

    const form = findDialogForm(container);
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(onClose).not.toHaveBeenCalled();
    expect(currentGoal.health).toBe('on_track');
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).not.toBeNull();
  });

  it('does not close a newly opened dialog for Goal B when Goal A check-in resolves after closing Goal A', async () => {
    const goalA = makeGoal({
      id: '00000000-0000-4000-8000-000000000061',
      title: 'Goal A',
      staleCheckin: true,
      health: 'off_track',
    });
    const goalB = makeGoal({
      id: '00000000-0000-4000-8000-000000000062',
      title: 'Goal B',
      staleCheckin: false,
      health: 'at_risk',
    });
    const updatedGoalA: ProjectGoalView = {
      ...goalA,
      health: 'on_track',
      staleCheckin: false,
    };

    seedGoals(true, [goalA, goalB]);
    state.queryHandlers.set('projects.goal.checkins', async (input: unknown) => {
      const goalId = (input as { goalId?: string } | undefined)?.goalId ?? goalA.id;
      return { goalId, checkins: [] };
    });
    const deferredCheckinA = createDeferred<ProjectGoalMutateResult>();
    state.mutationHandlers.set('projects.goal.checkin', () => deferredCheckinA.promise);

    const { container } = await mountCard({ slug: 'org-a', bootstrapSettled: true });
    await click(container.querySelector(`[data-testid="overview-okr-checkin-${goalA.id}"]`));
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')?.textContent).toContain('Goal A');

    // Submit Goal A check-in (remains in flight)
    const formA = findDialogForm(container);
    await act(async () => {
      formA.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    // User cancels Goal A dialog and opens Goal B dialog with a draft note
    const dialogA = container.querySelector('[data-testid="project-goal-checkin-dialog"]');
    expect(dialogA).not.toBeNull();
    const cancelBtn = (dialogA?.querySelectorAll('button') ?? []).find((btn) => btn.textContent === 'Hủy') ?? null;
    await click(cancelBtn);
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')).toBeNull();

    await click(container.querySelector(`[data-testid="overview-okr-checkin-${goalB.id}"]`));
    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')?.textContent).toContain('Goal B');
    await typeValue(container.querySelector('[data-testid="project-goal-checkin-note"]'), 'Ghi chú đang nhập cho B');

    // Resolve Goal A check-in: cache patches Goal A, but Goal B dialog stays open with its note intact
    await act(async () => {
      deferredCheckinA.resolve({ goalId: goalA.id, goal: updatedGoalA });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="project-goal-checkin-dialog"]')?.textContent).toContain('Goal B');
    expect((container.querySelector('[data-testid="project-goal-checkin-note"]') as FakeDomNode).value).toBe(
      'Ghi chú đang nhập cho B',
    );
    expect(container.querySelector(`[data-testid="overview-okr-stale-${goalA.id}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="overview-okr-health-${goalA.id}"]`)?.textContent).toContain('Đúng tiến độ');
  });

  it('ignores unloaded/disabled goal list cache entries and patches filtered goal list queries on check-in', async () => {
    const goalId = '00000000-0000-4000-8000-000000000071';
    const initialGoal = makeGoal({ id: goalId, title: 'Filtered Goal', health: 'at_risk', staleCheckin: true });
    const updatedGoal: ProjectGoalView = {
      ...initialGoal,
      health: 'on_track',
      staleCheckin: false,
      lastCheckinNote: 'Cập nhật lọc theo quý',
    };
    const filteredKey = ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: true, quarter: '2027-Q2' }];
    state.client.setQueryData(filteredKey, {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [initialGoal],
    } satisfies ProjectGoalListResult);
    // Simulate disabled/unloaded overviewGoalsKey existing in QueryCache with data === undefined
    state.client.getQueryCache().build(state.client, { queryKey: GOAL_LIST_KEY });
    state.queryHandlers.set('projects.goal.checkins', async () => ({ goalId, checkins: [] }));
    state.mutationHandlers.set('projects.goal.checkin', async () => ({ goalId, goal: updatedGoal }));

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    let latestGoal = initialGoal;

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectGoalCheckinDialog
            goal={latestGoal}
            orgSlug="org-a"
            onClose={() => undefined}
            onGoalUpdated={(next) => {
              latestGoal = next;
            }}
          />,
        ),
      );
    });
    await flushMicrotasks();

    const form = findDialogForm(container);
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flushMicrotasks();

    expect(latestGoal.health).toBe('on_track');
    const cachedFiltered = state.client.getQueryData<ProjectGoalListResult>(filteredKey);
    expect(cachedFiltered?.goals[0]?.health).toBe('on_track');
    expect(cachedFiltered?.goals[0]?.staleCheckin).toBe(false);
  });
});
