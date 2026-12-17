// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted FakeDomNode tests for Wave 27 Slice 2 (#9637, Refs #9635):
//   1) HrOkrPanel renders clickable project chips under Objectives & KRs with completionPct%, done/total, and slipping indicator
//   2) Explicit 1-click "Cập nhật tiến độ KR từ dự án" metric-safe prefill across ALL metricType variants:
//      - percent -> prefills deliveryProgressPct (NEVER auto-saves)
//      - project_tasks -> prefills String(completedTasks) and notes totalTasks
//      - number | currency | boolean -> preserves currentValue UNTOUCHED and prefills editable check-in note
//   3) OverviewOkrCard Company OKR alignment strip: deferred on bootstrapSettled, requires hr+projects,
//      works with projects_goals_enabled=false AND true, degrades cleanly on FORBIDDEN/MODULE_OFF,
//      and enforces cross-org (#9331) + cache-epoch (#9364) guards
//   4) refreshProjectQueries() invalidates hr.okr.tree cache cleanly
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrOkrAlignedProject,
  HrOkrKeyResultView,
  HrOkrMetricType,
  HrOkrObjectiveView,
  HrOkrTreeResult,
  ProjectGoalListResult,
  ProjectGoalView,
} from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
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
  currentOrg: 'acme-vn' as string | null,
  modules: ['kernel', 'hr', 'projects', 'notes'] as string[],
  queryCalls: [] as Array<{ route: string; input: unknown }>,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  checkinCalls: [] as unknown[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, refetchOnMount: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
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
            mutationFn: () => Promise.resolve({ ok: true }),
          });
        }
        if (prop === 'call') return () => Promise.resolve({ ok: true });
        if (prop === 'key' || prop === 'queryKey') {
          return (args?: { input?: unknown }) => (args && 'input' in args ? [...path, args.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        okr: {
          draftCheckin: vi.fn(),
          objective: { create: vi.fn(), update: vi.fn(), updateStatus: vi.fn() },
          kr: {
            add: vi.fn(),
            update: vi.fn(),
            remove: vi.fn(),
            syncProjects: vi.fn(),
            checkin: vi.fn(async (input: unknown) => {
              state.checkinCalls.push(input);
              return {
                keyResultId: 'kr-1',
                objectiveId: 'obj-1',
                currentValue: '0',
                targetValue: '100',
                progressPct: '0',
                completedLinkedTasks: 0,
                totalLinkedTasks: 0,
                projectsAvailable: true,
                projectAccessible: false,
              };
            }),
          },
        },
      },
    },
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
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
    decimal: (v: string) => v,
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrOkrPanel, currentDefaultQuarter } = await import('../src/components/hr-okr-panel.tsx');
const { OverviewOkrCard, selectOverviewCompanyOkrs } = await import('../src/components/projects/overview-okr-card.tsx');
const { refreshProjectQueries } = await import('../src/components/project-task-dialog.tsx');

const GOAL_LIST_KEY = ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: false }];
const COMPANY_OKR_KEY = ['hr', 'okr', 'tree', { scope: 'company', includeArchived: false }];

const ALIGNED_SLIPPING_PROJ: HrOkrAlignedProject = {
  projectId: '11111111-1111-4111-8111-111111111111',
  name: 'Triển khai SME Q2',
  status: 'active',
  visibility: 'org',
  healthStatus: 'at_risk',
  sources: ['direct'],
  completedTasks: 2,
  totalTasks: 3,
  overdueTasks: 1,
  slippingMilestones: 0,
  completionPct: 67,
  targetOn: '2027-06-30',
  budgetStatus: 'healthy',
  isSlipping: true,
};

const ALIGNED_HEALTHY_PROJ: HrOkrAlignedProject = {
  projectId: '22222222-2222-4222-8222-222222222222',
  name: 'Cổng khách hàng tự phục vụ',
  status: 'active',
  visibility: 'org',
  healthStatus: 'on_track',
  sources: ['direct'],
  completedTasks: 2,
  totalTasks: 3,
  overdueTasks: 0,
  slippingMilestones: 0,
  completionPct: 67,
  targetOn: '2027-06-30',
  budgetStatus: 'none',
  isSlipping: false,
};

function makeKr(over: Partial<HrOkrKeyResultView> & { id: string; metricType: HrOkrMetricType }): HrOkrKeyResultView {
  return {
    objectiveId: '00000000-0000-4000-8000-000000000101',
    title: `KR ${over.metricType}`,
    targetValue: '100',
    currentValue: '0',
    unit: null,
    linkedProjectId: null,
    linkedProjectName: null,
    linkedProjectAccessible: false,
    linkedTaskIds: [],
    linkedTasks: [],
    completedLinkedTasks: 0,
    totalLinkedTasks: 0,
    progressPct: '0',
    alignedProjects: [ALIGNED_SLIPPING_PROJ, ALIGNED_HEALTHY_PROJ],
    alignedDeliverySummary: {
      visibleProjectCount: 2,
      slippingProjectCount: 1,
      completedTasks: 4,
      totalTasks: 6,
      overdueTasks: 1,
      slippingMilestones: 0,
      deliveryProgressPct: '66.67',
    },
    lastCheckinNote: null,
    lastCheckinAt: null,
    lastCheckinBy: null,
    lastCheckinByName: null,
    canCheckin: true,
    canEdit: true,
    createdAt: '2027-04-01T00:00:00.000Z',
    updatedAt: '2027-04-10T00:00:00.000Z',
    ...over,
  };
}

function makeObjective(over: Partial<HrOkrObjectiveView> & { id: string }): HrOkrObjectiveView {
  return {
    legalEntityId: '00000000-0000-4000-8000-000000000001',
    quarter: currentDefaultQuarter(),
    scope: 'company',
    title: 'Mở rộng 200 doanh nghiệp SME',
    ownerEmployeeId: null,
    ownerEmployeeName: null,
    departmentId: null,
    departmentName: null,
    parentObjectiveId: null,
    status: 'active',
    progressPct: '45',
    alignedProjects: [ALIGNED_SLIPPING_PROJ, ALIGNED_HEALTHY_PROJ],
    alignedDeliverySummary: {
      visibleProjectCount: 2,
      slippingProjectCount: 1,
      completedTasks: 4,
      totalTasks: 6,
      overdueTasks: 1,
      slippingMilestones: 0,
      deliveryProgressPct: '66.67',
    },
    keyResults: [],
    canManage: true,
    createdAt: '2027-04-01T00:00:00.000Z',
    updatedAt: '2027-04-10T00:00:00.000Z',
    ...over,
  };
}

function makeTree(objectives: HrOkrObjectiveView[]): HrOkrTreeResult {
  const quarter = currentDefaultQuarter();
  return {
    quarter,
    availableQuarters: [quarter],
    projectsAvailable: true,
    canManageAny: true,
    selfEmployeeId: null,
    manageableDepartments: [],
    manageableEmployees: [],
    objectives,
  };
}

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

describe('Wave 27 Slice 2: HR OKR Linked Projects Rollup, Metric-Safe Prefill & Overview Company OKR Strip (#9637)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    state.currentOrg = 'acme-vn';
    state.modules = ['kernel', 'hr', 'projects', 'notes'];
    state.queryCalls.length = 0;
    state.checkinCalls.length = 0;
    state.queryHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(locale, node));
    });
    return { container, root };
  }

  async function click(node: FakeDomNode | null) {
    expect(node).not.toBeNull();
    await act(async () => {
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  }

  it('renders clickable project chips under Objective & KR with completionPct, done/total, slipping badge, and hides prefill when read-only or unlinked', () => {
    const q = currentDefaultQuarter();
    const krEditable = makeKr({ id: 'kr-edit', metricType: 'percent', canCheckin: true });
    const krReadOnly = makeKr({ id: 'kr-ro', metricType: 'percent', canCheckin: false });
    const krUnlinked = makeKr({
      id: 'kr-unlinked',
      metricType: 'percent',
      canCheckin: true,
      alignedProjects: [],
      alignedDeliverySummary: undefined,
    });
    const obj = makeObjective({ id: 'obj-1', keyResults: [krEditable, krReadOnly, krUnlinked] });

    state.client.setQueryData(['hr', 'okr', 'tree', { quarter: q }], makeTree([obj]));

    const html = renderToStaticMarkup(wrap('vi', <HrOkrPanel mode="manager" slug="acme-vn" />));
    expect(html).toContain('data-testid="hr-okr-aligned-projects-objective-obj-1"');
    expect(html).toContain('data-testid="hr-okr-aligned-projects-kr-kr-edit"');
    expect(html).toContain(`href="/acme-vn/projects/${ALIGNED_SLIPPING_PROJ.projectId}"`);
    expect(html).toContain('Triển khai SME Q2');
    expect(html).toContain('67% (2/3)');
    expect(html).toContain('Chậm tiến độ');
    expect(html).toContain('data-slipping="true"');
    expect(html).toContain('data-testid="hr-okr-prefill-projects-kr-edit"');
    expect(html).toContain('Cập nhật tiến độ KR từ dự án');
    expect(html).not.toContain('data-testid="hr-okr-prefill-projects-kr-ro"');
    expect(html).not.toContain('data-testid="hr-okr-prefill-projects-kr-unlinked"');
  });

  it('prefills Check-in form metric-safely across percent, project_tasks, number, currency, and boolean without auto-saving until human clicks Save', async () => {
    const q = currentDefaultQuarter();
    const cases: Array<{
      id: string;
      metricType: HrOkrMetricType;
      initialCurrent: string;
      targetValue: string;
      expectedPrefillCurrent: string;
      expectedNoteSnippet: string;
    }> = [
      {
        id: 'kr-pct',
        metricType: 'percent',
        initialCurrent: '10',
        targetValue: '100',
        expectedPrefillCurrent: '66.67',
        expectedNoteSnippet: '66.67% (4/6 việc)',
      },
      {
        id: 'kr-tasks',
        metricType: 'project_tasks',
        initialCurrent: '1',
        targetValue: '6',
        expectedPrefillCurrent: '4',
        expectedNoteSnippet: '4/6 công việc (66.67%)',
      },
      {
        id: 'kr-num',
        metricType: 'number',
        initialCurrent: '120',
        targetValue: '200',
        expectedPrefillCurrent: '120',
        expectedNoteSnippet: '66.67% (4/6 việc xong)',
      },
      {
        id: 'kr-cur',
        metricType: 'currency',
        initialCurrent: '500000000',
        targetValue: '1000000000',
        expectedPrefillCurrent: '500000000',
        expectedNoteSnippet: '66.67% (4/6 việc xong)',
      },
      {
        id: 'kr-bool',
        metricType: 'boolean',
        initialCurrent: '0',
        targetValue: '1',
        expectedPrefillCurrent: '0',
        expectedNoteSnippet: '66.67% (4/6 việc xong)',
      },
    ];

    const obj = makeObjective({
      id: 'obj-metrics',
      keyResults: cases.map((c) =>
        makeKr({
          id: c.id,
          metricType: c.metricType,
          currentValue: c.initialCurrent,
          targetValue: c.targetValue,
          // Simulate a legacy linkedProjectAccessible=true as well to ensure prefill sets syncFromProjects=false
          linkedProjectId: ALIGNED_SLIPPING_PROJ.projectId,
          linkedProjectName: ALIGNED_SLIPPING_PROJ.name,
          linkedProjectAccessible: true,
        }),
      ),
    });

    const treeData = makeTree([obj]);
    state.client.setQueryData(['hr', 'okr', 'tree', { quarter: q }], treeData);
    state.queryHandlers.set('hr.okr.tree', async () => treeData);

    const { container } = await mountNode(<HrOkrPanel mode="manager" slug="acme-vn" />);

    for (const c of cases) {
      const callsBefore = state.checkinCalls.length;
      await click(container.querySelector(`[data-testid="hr-okr-prefill-projects-${c.id}"]`));

      // MUST NEVER auto-save on prefill click
      expect(state.checkinCalls.length).toBe(callsBefore);

      const form = container.querySelector('[data-testid="hr-okr-checkin-form"]');
      expect(form).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-okr-checkin-prefill-banner"]')).not.toBeNull();

      const currentInput = container.querySelector('[data-testid="hr-okr-checkin-current-input"]') as FakeDomNode | null;
      expect(currentInput).not.toBeNull();
      expect(currentInput?.value).toBe(c.expectedPrefillCurrent);

      const noteInput = container.querySelector('[data-testid="hr-okr-checkin-note-input"]') as FakeDomNode | null;
      expect(noteInput).not.toBeNull();
      const noteValue =
        noteInput?.value ||
        (noteInput as unknown as { defaultValue?: string } | null)?.defaultValue ||
        noteInput?.textContent ||
        '';
      expect(noteValue).toContain(c.expectedNoteSnippet);
      expect(noteValue).toContain(ALIGNED_SLIPPING_PROJ.name);
      expect(noteValue).toContain('1 dự án đang chậm tiến độ');

      // Explicit human Save submits hr.okr.kr.checkin with reviewed values
      await act(async () => {
        form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await flushMicrotasks();

      expect(state.checkinCalls.length).toBe(callsBefore + 1);
      expect(state.checkinCalls[callsBefore]).toMatchObject({
        keyResultId: c.id,
        currentValue: c.expectedPrefillCurrent,
        syncFromProjects: false,
      });
      expect((state.checkinCalls[callsBefore] as { note?: string | null })?.note ?? '').toContain(
        c.expectedNoteSnippet,
      );
    }
  });

  it('renders OverviewOkrCard Company OKR strip when hr+projects installed (even with goals OFF) and alongside Project Goals when ON', () => {
    const slippingObj = makeObjective({
      id: 'obj-slip',
      title: 'Tăng tốc triển khai SME',
      updatedAt: '2027-04-05T00:00:00.000Z',
    });
    const healthyObj = makeObjective({
      id: 'obj-ok',
      title: 'Chuẩn hóa quy trình vận hành',
      updatedAt: '2027-04-12T00:00:00.000Z',
      alignedProjects: [ALIGNED_HEALTHY_PROJ],
      alignedDeliverySummary: {
        visibleProjectCount: 1,
        slippingProjectCount: 0,
        completedTasks: 2,
        totalTasks: 3,
        overdueTasks: 0,
        slippingMilestones: 0,
        deliveryProgressPct: '66.67',
      },
    });
    const unlinkedObj = makeObjective({
      id: 'obj-unlinked',
      title: 'Mục tiêu chưa gắn dự án',
      alignedProjects: [],
      alignedDeliverySummary: undefined,
    });
    const completedObj = makeObjective({
      id: 'obj-done',
      title: 'Mục tiêu đã hoàn thành',
      status: 'completed',
    });

    // Slipping Company OKR prioritized ahead of healthy; unlinked & completed excluded
    const selected = selectOverviewCompanyOkrs([unlinkedObj, completedObj, healthyObj, slippingObj]);
    expect(selected.map((o) => o.id)).toEqual(['obj-slip', 'obj-ok']);

    // Case 1: projects_goals_enabled = false, Company OKRs with linked projects -> renders card cleanly with <h2>
    state.client.setQueryData(GOAL_LIST_KEY, {
      goalsEnabled: false,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [],
    } satisfies ProjectGoalListResult);
    state.client.setQueryData(COMPANY_OKR_KEY, makeTree([slippingObj, healthyObj, unlinkedObj]));

    const standaloneHtml = renderToStaticMarkup(
      wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled canReadHr canManageHr />),
    );
    expect(standaloneHtml).toContain('data-testid="overview-okr-card"');
    expect(standaloneHtml).toContain('data-testid="overview-company-okr-strip"');
    expect(standaloneHtml).toContain('<h2 ');
    expect(standaloneHtml).toContain('href="/acme-vn/hr/employees"');
    expect(standaloneHtml).toContain('OKR Công ty &amp; Dự án liên kết');
    expect(standaloneHtml).toContain('Tăng tốc triển khai SME');
    expect(standaloneHtml).toContain(`href="/acme-vn/projects/${ALIGNED_SLIPPING_PROJ.projectId}"`);
    expect(standaloneHtml).toContain('Dự án 66.67% (4/6 việc)');
    expect(standaloneHtml).toContain('1 chậm tiến độ');
    expect(standaloneHtml).not.toContain('Mục tiêu chưa gắn dự án');

    // Non-manager staff member links to /hr/my (never admin-only /hr/employees)
    const memberHtml = renderToStaticMarkup(
      wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled canReadHr canManageHr={false} />),
    );
    expect(memberHtml).toContain('href="/acme-vn/hr/my"');
    expect(memberHtml).not.toContain('href="/acme-vn/hr/employees"');

    // Case 2: projects_goals_enabled = true -> preserves Project Goals <h2> and renders Company OKR strip with <h3>
    state.client.setQueryData(GOAL_LIST_KEY, {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [makeGoal({ id: 'goal-1', title: 'Mục tiêu dự án Q2' })],
    } satisfies ProjectGoalListResult);

    const combinedHtml = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled />));
    expect(combinedHtml).toContain('data-testid="overview-okr-item-goal-1"');
    expect(combinedHtml).toContain('data-testid="overview-company-okr-strip"');
    expect(combinedHtml).toContain('<h3 ');
    expect(combinedHtml).toContain('Tăng tốc triển khai SME');

    // Case 3: hr module uninstalled -> Company OKR strip hidden and goals-OFF card renders null
    state.modules = ['kernel', 'projects'];
    state.client.setQueryData(GOAL_LIST_KEY, {
      goalsEnabled: false,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: false,
      hrOkrOptions: [],
      goals: [],
    } satisfies ProjectGoalListResult);
    expect(renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled />))).toBe('');
  });

  it('defers Overview Company OKR query on bootstrapSettled, degrades on FORBIDDEN, and blocks stale cross-org/epoch responses (#9331, #9364)', async () => {
    const objA = makeObjective({ id: 'obj-org-a', title: 'Org A Company OKR' });
    state.queryHandlers.set('projects.goal.list', async () => ({
      goalsEnabled: false,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [],
    }));

    // 0. Viewer (canReadHr=false) fires ZERO hr.okr.tree requests
    state.queryHandlers.set('hr.okr.tree', async () => makeTree([objA]));
    const viewerMount = await mountNode(<OverviewOkrCard slug="acme-vn" bootstrapSettled={true} canReadHr={false} />);
    await flushMicrotasks();
    expect(state.queryCalls.some((c) => c.route === 'hr.okr.tree')).toBe(false);
    expect(viewerMount.container.querySelector('[data-testid="overview-company-okr-strip"]')).toBeNull();
    await domHarness.teardownScopedDom();
    state.queryCalls.length = 0;

    // 1. Viewer FORBIDDEN fallback on hr.okr.tree -> degrades cleanly to null with zero crash
    state.queryHandlers.set('hr.okr.tree', async () => {
      throw Object.assign(new Error('Forbidden'), { code: 'FORBIDDEN', status: 403 });
    });
    const { container, root } = await mountNode(<OverviewOkrCard slug="acme-vn" bootstrapSettled={false} />);
    await flushMicrotasks();
    expect(state.queryCalls).toHaveLength(0);

    await act(async () => {
      root.render(wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled={true} />));
    });
    await flushMicrotasks();
    expect(state.queryCalls.some((c) => c.route === 'hr.okr.tree')).toBe(true);
    expect(container.querySelector('[data-testid="overview-okr-card"]')).toBeNull();

    // 2. Stale in-flight hr.okr.tree response aborted after bumpCacheEpoch (#9364)
    const deferredTree = createDeferred<HrOkrTreeResult>();
    state.queryHandlers.set('hr.okr.tree', () => deferredTree.promise);
    state.client.clear();
    await act(async () => {
      root.render(wrap('vi', <OverviewOkrCard slug="acme-vn" bootstrapSettled={true} />));
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredTree.resolve(makeTree([objA]));
    });
    await flushMicrotasks();
    expect(container.textContent).not.toContain('Org A Company OKR');
  });

  it('invalidates cached hr.okr.tree queries when refreshProjectQueries runs', async () => {
    const key = ['hr', 'okr', 'tree', { quarter: currentDefaultQuarter() }];
    state.client.setQueryData(key, makeTree([]));
    expect(state.client.getQueryState(key)?.isInvalidated).toBe(false);

    await refreshProjectQueries();
    expect(state.client.getQueryState(key)?.isInvalidated).toBe(true);
  });
});
