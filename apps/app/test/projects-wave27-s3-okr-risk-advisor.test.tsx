// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 27 Slice 3 (#9638, Refs #9635):
//   - Lazy-mount behavior (#9293): closed dialog renders null and triggers zero RPC calls
//   - Deterministic AI-off, AI-on tainted, viewer forbidden, HR-off, and healthy empty states in VI & EN
//   - Cross-org switch (#9331) and cache-epoch (#9364) guards discard stale async responses cleanly
//   - Strictly Vy (gm) only (zero "Hỏi Ly", zero "assistant"/"trợ lý", zero em dashes) + aiMeter feature label
//   - Focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px mobile touch targets
//   - Additive mounts on OverviewOkrCard and HrOkrPanel.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrOkrTreeResult,
  ProjectGoalListResult,
  ProjectOkrRiskBriefResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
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
  modules: ['kernel', 'projects', 'hr'] as string[],
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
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
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.client.getQueryData(key) ?? null),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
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

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

// Install scoped DOM before loading react-dom/client so React 19 registers event handlers cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { OkrDeliveryRiskDialog } = await import('../src/components/projects/okr-delivery-risk-dialog.tsx');
const { OverviewOkrCard } = await import('../src/components/projects/overview-okr-card.tsx');
const { HrOkrPanel, currentDefaultQuarter } = await import('../src/components/hr-okr-panel.tsx');

const SAMPLE_BRIEF: ProjectOkrRiskBriefResult = {
  asOfDate: '2026-07-13',
  language: 'vi',
  quarter: '2026-Q3',
  hrAvailable: true,
  aiState: 'off',
  source: 'deterministic',
  tainted: false,
  title: 'Tóm tắt rủi ro thực thi OKR công ty (2026-Q3, 13/07/2026)',
  bullets: [
    'Rủi ro thực thi OKR công ty (13/07/2026): 1/2 mục tiêu công ty bị ảnh hưởng (1/2 dự án liên kết chậm, 3 việc quá hạn, 1 mốc trễ hạn, 1 cảnh báo ngân sách).',
    '"Mở rộng 200 SME" (2026-Q3): 1/2 dự án chậm, 3 việc quá hạn, 1 mốc trễ, 1 cảnh báo ngân sách; tiến độ dự án 40% chậm hơn KR 70% (30 điểm %).',
  ],
  markdown: '# Tóm tắt rủi ro thực thi OKR công ty\n\n- Rủi ro thực thi OKR công ty',
  counts: {
    totalObjectives: 2,
    atRiskObjectives: 1,
    linkedProjects: 2,
    slippingProjects: 1,
    overdueTasks: 3,
    slippingMilestones: 1,
    budgetAlertProjects: 1,
  },
  atRiskOkrs: [
    {
      objectiveId: '11111111-1111-4111-8111-111111111111',
      title: 'Mở rộng 200 SME',
      quarter: '2026-Q3',
      scope: 'company',
      krProgressPct: '70',
      avgDeliveryPct: 40,
      progressGapPct: '30',
      deliveryLaggingBehindKr: true,
      linkedProjectCount: 2,
      slippingProjectCount: 1,
      overdueTaskCount: 3,
      slippingMilestoneCount: 1,
      budgetAlertCount: 1,
      slippingProjects: [
        {
          projectId: '22222222-2222-4222-8222-222222222222',
          name: 'Cổng thanh toán SME',
          healthStatus: 'off_track',
          completionPct: 40,
          overdueTasks: 3,
          slippingMilestones: 1,
          budgetStatus: 'over_100',
          targetOn: '2026-07-10',
          isSlipping: true,
        },
      ],
    },
  ],
  includesPrivateProjects: true,
  truncated: false,
};

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={state.client}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('Wave 27 Slice 3: OkrDeliveryRiskDialog, mounts, and i18n (#9638)', () => {
  beforeEach(() => {
    state.client.clear();
    state.currentOrg = 'org-a';
    state.modules = ['kernel', 'projects', 'hr'];
    state.mutationCalls = [];
    state.mutationHandlers.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maintains VI/EN i18n parity, Vy-only branding, zero em dashes, and aiMeter feature label', () => {
    expect(Object.keys(viMessages.projects.okrRisk).sort()).toEqual(Object.keys(en.projects.okrRisk).sort());
    expect(viMessages.aiMeter.features.projects_okr_delivery_brief).toContain('{gm}');
    expect(en.aiMeter.features.projects_okr_delivery_brief).toContain('{gm}');
    const raw = JSON.stringify({ vi: viMessages.projects.okrRisk, en: en.projects.okrRisk });
    expect(raw).not.toMatch(/[\u2013\u2014]/);
    expect(raw).not.toMatch(/Hỏi Ly|assistant|trợ lý/i);
  });

  it('lazy-mounts when closed (renders empty and fires zero RPC mutations)', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <OkrDeliveryRiskDialog slug="org-a" open={false} onOpenChange={() => {}} />),
    );
    expect(html).toBe('');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('renders deterministic, AI tainted, viewer forbidden, and HR-off states with accessible focusable scroll region and >=44px controls', () => {
    const detHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <OkrDeliveryRiskDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={SAMPLE_BRIEF}
        />,
      ),
    );
    expect(detHtml).toContain('data-testid="okr-risk-brief-dialog"');
    expect(detHtml).toContain('data-testid="okr-risk-brief-state-notice"');
    expect(detHtml).toContain('data-testid="okr-risk-brief-scroll-region"');
    expect(detHtml).toContain('tabindex="0"');
    expect(detHtml).toContain('role="region"');
    expect(detHtml).toContain('min-h-11');
    expect(detHtml).toContain('Mở rộng 200 SME');
    expect(detHtml).toContain('Cổng thanh toán SME');
    expect(detHtml).toContain('/org-a/projects?view=portfolio&amp;okr=11111111-1111-4111-8111-111111111111');
    expect(detHtml).toContain('Vy tóm tắt rủi ro thực thi OKR');
    expect(detHtml).not.toContain('Hỏi Ly');

    const aiHtml = renderToStaticMarkup(
      wrap(
        'en',
        <OkrDeliveryRiskDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={{ ...SAMPLE_BRIEF, language: 'en', aiState: 'used', source: 'ai', tainted: true }}
        />,
      ),
    );
    expect(aiHtml).toContain('data-testid="okr-risk-brief-tainted-notice"');
    expect(aiHtml).toContain('Vy AI');

    const forbiddenHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <OkrDeliveryRiskDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={{ ...SAMPLE_BRIEF, aiState: 'forbidden', atRiskOkrs: [] }}
        />,
      ),
    );
    expect(forbiddenHtml).toContain('không sử dụng hạn mức AI');

    const hrOffHtml = renderToStaticMarkup(
      wrap(
        'en',
        <OkrDeliveryRiskDialog
          slug="org-a"
          open
          onOpenChange={() => {}}
          initialBrief={{ ...SAMPLE_BRIEF, language: 'en', hrAvailable: false, aiState: 'hr_off', atRiskOkrs: [] }}
        />,
      ),
    );
    expect(hrOffHtml).toContain('currently disabled');
  });

  it('discards stale in-flight okrRiskBrief responses after org switch or cache epoch bump (#9331/#9364)', async () => {
    const deferred = createDeferred<ProjectOkrRiskBriefResult>();
    state.mutationHandlers.set('projects.okrRiskBrief', () => deferred.promise);

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap('vi', <OkrDeliveryRiskDialog slug="org-a" open onOpenChange={() => {}} />));
      });
      expect(state.mutationCalls).toHaveLength(1);

      // Simulate org switch + cache epoch bump before the Org A response resolves
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);

      await act(async () => {
        deferred.resolve(SAMPLE_BRIEF);
        await Promise.resolve();
      });

      // Org A secret data must NEVER render after epoch/org switch
      expect(container.textContent).not.toContain('Mở rộng 200 SME');
      expect(container.textContent).not.toContain('Cổng thanh toán SME');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('mounts Vy OKR risk trigger cleanly in OverviewOkrCard and HrOkrPanel (manager + projects ON only)', () => {
    const goalList: ProjectGoalListResult = {
      goalsEnabled: true,
      canToggleGoals: true,
      canCreateGoals: true,
      hrAvailable: true,
      hrOkrOptions: [],
      goals: [
        {
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          parentGoalId: null,
          title: 'Mục tiêu Q3',
          description: null,
          ownerUserId: null,
          ownerName: null,
          status: 'active',
          health: 'at_risk',
          quarter: '2026-Q3',
          targetDate: '2026-09-30',
          progressMode: 'manual',
          metricType: 'percent',
          manualProgressPct: '40',
          targetValue: null,
          currentValue: null,
          unit: null,
          computedProgressPct: '40',
          visibleDoneCount: 0,
          visibleTotalCount: 0,
          childGoalCount: 0,
          staleCheckin: false,
          lastCheckinAt: null,
          lastCheckinNote: null,
          lastCheckinBy: null,
          lastCheckinByName: null,
          hrOkrObjectiveId: null,
          hrOkrKeyResultId: null,
          hrAlignment: null,
          canEdit: true,
          canReassignOwner: true,
          links: [],
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-10T00:00:00.000Z',
        },
      ],
    };
    state.client.setQueryData(
      ['projects', 'goal', 'list', { includeArchived: false, includeHrOptions: false }],
      goalList,
    );
    const overviewHtml = renderToStaticMarkup(wrap('vi', <OverviewOkrCard slug="org-a" bootstrapSettled />));
    expect(overviewHtml).toContain('data-testid="overview-okr-vy-risk-btn"');
    expect(overviewHtml).toContain('Vy tóm tắt rủi ro OKR');

    const q = currentDefaultQuarter();
    const tree: HrOkrTreeResult = {
      quarter: q,
      availableQuarters: [q],
      projectsAvailable: true,
      canManageAny: true,
      selfEmployeeId: null,
      manageableDepartments: [],
      manageableEmployees: [],
      objectives: [],
    };
    state.client.setQueryData(['hr', 'okr', 'tree', { quarter: q }], tree);
    const hrMgrHtml = renderToStaticMarkup(wrap('vi', <HrOkrPanel mode="manager" />));
    expect(hrMgrHtml).toContain('data-testid="hr-okr-vy-risk-btn"');

    const hrSelfHtml = renderToStaticMarkup(wrap('vi', <HrOkrPanel mode="self" />));
    expect(hrSelfHtml).not.toContain('data-testid="hr-okr-vy-risk-btn"');
  });
});
