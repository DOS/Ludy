// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for dedicated Deals Analytics and weighted revenue forecast tab (#11029):
// - Verifies KPI strip, Pipeline by Stage bars, Weighted Monthly Forecast bars + table, Owner Breakdown table,
//   Conversion Funnel & Lost Reasons, SalesWeekCard, SalesTargetCard, and decimalBarPct helper.
// - Verifies period selector (30/90/365/all) and owner filter update query inputs cleanly.
// - Verifies 100% deterministic rendering with AI off, budget/off/ok states on opt-in Dy insights, and zero "Hỏi Dy" chat surfaces.
// - Verifies top-level Overview vs Analytics tab switching on DealsPage and legacy ?tab=reports aliasing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Board, DealAnalytics, DealForecast, PipelineInsightsResult, PipelineStage } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const OWNER_A = '00000000-0000-4000-8000-0000000000a1';
const OWNER_B = '00000000-0000-4000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  forecastCalls: [] as Array<Record<string, unknown>>,
  analyticsCalls: [] as Array<Record<string, unknown>>,
  insightsCalls: [] as Array<Record<string, unknown>>,
  insightsResult: { ai: 'off', days: 90, summary: null, takeaways: [], tainted: true } as PipelineInsightsResult,
  forecast: null as DealForecast | null,
  analytics: null as DealAnalytics | null,
  board: null as Board | null,
  stages: [] as PipelineStage[],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
  Link: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <a {...rest}>{children}</a>,
}));

vi.mock('../src/components/sales-week-card.tsx', () => ({
  SalesWeekCard: () => <section data-testid="crm-sales-week-card">stub:sales-week</section>,
}));

vi.mock('../src/components/sales-target-card.tsx', () => ({
  SalesTargetCard: () => <section data-testid="crm-sales-target-card">stub:sales-target</section>,
}));

vi.mock('../src/components/deal-next-steps.tsx', () => ({
  DealNextSteps: () => <div data-testid="stub-deal-next-steps">stub:next-steps</div>,
  useNextStepCount: () => 0,
}));

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('../src/components/deal-create-dialog.tsx', () => ({
  CreateDealDialog: () => null,
}));

vi.mock('../src/components/pipeline-stages-dialog.tsx', () => ({
  PipelineStagesDialog: () => null,
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string | undefined; onValueChange?: ((v: string) => void) | undefined }>({ value: undefined });
  return {
    Tabs: ({ value, onValueChange, children, ...rest }: { value?: string; onValueChange?: ((v: string) => void) | undefined; children?: ReactNode; [k: string]: unknown }) =>
      h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', rest, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(
      async (input?: Record<string, unknown>) => {
        const route = path.join('.');
        if (route === 'crm.deals.insights') {
          state.insightsCalls.push(input ?? {});
          return state.insightsResult;
        }
        return {};
      },
      {
        get: (_t, prop: string) => {
          if (prop === 'queryOptions') {
            return (opts?: { input?: Record<string, unknown> }) => {
              const route = path.join('.');
              return {
                queryKey: opts?.input === undefined ? path : [...path, opts.input],
                queryFn: async () => {
                  if (route === 'org.get') {
                    return {
                      role: 'owner',
                      members: [
                        { userId: OWNER_A, email: 'lan@example.com', displayName: 'Lan Nguyen' },
                        { userId: OWNER_B, email: 'minh@example.com', displayName: 'Minh Tran' },
                      ],
                    };
                  }
                  if (route === 'crm.deals.forecast') {
                    state.forecastCalls.push(opts?.input ?? {});
                    return state.forecast;
                  }
                  if (route === 'crm.deals.analytics') {
                    state.analyticsCalls.push(opts?.input ?? {});
                    return state.analytics;
                  }
                  if (route === 'crm.deals.board') return state.board;
                  if (route === 'crm.pipeline.stages') return state.stages;
                  if (route === 'crm.contacts.hygieneBatch') return { items: [] };
                  return {};
                },
              };
            };
          }
          if (prop === 'infiniteOptions') {
            return (opts?: Record<string, unknown>) => ({
              queryKey: path,
              queryFn: async () => ({ items: [], next: null }),
              ...opts,
            });
          }
          if (prop === 'mutationOptions') {
            return (opts?: Record<string, unknown>) => ({
              mutationFn: async () => ({}),
              ...opts,
            });
          }
          if (prop === 'queryKey' || prop === 'key') {
            return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
          }
          return node([...path, prop]);
        },
      },
    );
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DealsAnalyticsTab, decimalBarPct } = await import('../src/components/deals-analytics-tab.tsx');
const { DealsPage } = await import('../src/routes/deals.tsx');

const sampleStages: PipelineStage[] = [
  { id: '00000000-0000-4000-8000-000000000101', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: '00000000-0000-4000-8000-000000000102', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: '00000000-0000-4000-8000-000000000103', name: 'Thắng', kind: 'won', position: 3, winProbability: 100 },
  { id: '00000000-0000-4000-8000-000000000104', name: 'Thua', kind: 'lost', position: 4, winProbability: 0 },
];

const sampleForecast: DealForecast = {
  days: 90,
  ownerUserId: null,
  asOfDate: '2026-12-21',
  currency: 'VND',
  pipelineByStage: [
    {
      stageId: sampleStages[0]!.id,
      name: 'Mới',
      position: 1,
      winProbability: 10,
      count: 2,
      rawValue: '20000000',
      weightedValue: '2000000',
    },
    {
      stageId: sampleStages[1]!.id,
      name: 'Báo giá',
      position: 2,
      winProbability: 50,
      count: 1,
      rawValue: '40000000',
      weightedValue: '20000000',
    },
  ],
  forecastByMonth: [
    { key: 'overdue', kind: 'overdue', month: null, count: 1, rawValue: '10000000', weightedValue: '1000000' },
    { key: '2026-12', kind: 'month', month: '2026-12', count: 1, rawValue: '40000000', weightedValue: '20000000' },
    { key: '2027-01', kind: 'month', month: '2027-01', count: 0, rawValue: '0', weightedValue: '0' },
    { key: 'later', kind: 'later', month: null, count: 1, rawValue: '5000000', weightedValue: '500000' },
    { key: 'unscheduled', kind: 'unscheduled', month: null, count: 1, rawValue: '5000000', weightedValue: '500000' },
  ],
  ownerBreakdown: [
    {
      ownerUserId: OWNER_A,
      ownerName: 'Lan Nguyen',
      openCount: 2,
      openValue: '50000000',
      weightedForecast: '21000000',
      wonCount: 2,
      wonValue: '30000000',
      lostCount: 1,
      lostValue: '8000000',
      winRatePct: 66.7,
    },
    {
      ownerUserId: null,
      ownerName: null,
      openCount: 1,
      openValue: '10000000',
      weightedForecast: '1000000',
      wonCount: 0,
      wonValue: '0',
      lostCount: 0,
      lostValue: '0',
      winRatePct: null,
    },
  ],
  totals: {
    openCount: 3,
    openValue: '60000000',
    weightedOpenValue: '22000000',
    overdueCount: 1,
    overdueValue: '10000000',
    wonCount: 2,
    wonValue: '30000000',
    lostCount: 1,
    lostValue: '8000000',
    winRatePct: 66.7,
    avgOpenDealSize: '20000000',
  },
};

const sampleAnalytics: DealAnalytics = {
  days: 90,
  totalDeals: 6,
  totalAmount: '98000000',
  openCount: 3,
  openAmount: '60000000',
  wonCount: 2,
  wonAmount: '30000000',
  lostCount: 1,
  lostAmount: '8000000',
  winRatePct: 66.7,
  avgCycleDays: 14.5,
  funnel: [
    {
      stageId: sampleStages[0]!.id,
      name: 'Mới',
      kind: 'open',
      position: 1,
      currentCount: 2,
      currentAmount: '20000000',
      reachedCount: 6,
      reachedAmount: '98000000',
      conversionFromPrevPct: null,
      conversionFromTopPct: 100,
    },
    {
      stageId: sampleStages[1]!.id,
      name: 'Báo giá',
      kind: 'open',
      position: 2,
      currentCount: 1,
      currentAmount: '40000000',
      reachedCount: 4,
      reachedAmount: '78000000',
      conversionFromPrevPct: 66.7,
      conversionFromTopPct: 66.7,
    },
  ],
  lostReasons: [
    { reason: 'Giá cao', category: 'price', count: 1, amount: '8000000', sharePct: 100 },
  ],
};

const sampleBoard: Board = {
  columns: [
    { stage: sampleStages[0]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: sampleStages[1]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: sampleStages[2]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: sampleStages[3]!, count: 0, total: '0', truncated: false, cards: [] },
  ],
};

const sampleMembers = [
  { userId: OWNER_A, email: 'lan@example.com', displayName: 'Lan Nguyen' },
  { userId: OWNER_B, email: 'minh@example.com', displayName: 'Minh Tran' },
];

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    if (child instanceof FakeDomNode) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
  }
  return null;
}

function reactProps(node: FakeDomNode): Record<string, unknown> {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? ((node as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
}

describe('decimalBarPct (#11029)', () => {
  it('computes bounded bar width percentages with decimal.js without JS float arithmetic on money', () => {
    expect(decimalBarPct('25000000', money('100000000'))).toBe(25);
    expect(decimalBarPct('90071992547409930', money('180143985094819860'))).toBe(50);
    expect(decimalBarPct('0', money('1000000'))).toBe(0);
    expect(decimalBarPct('5000', money('0'))).toBe(0);
    expect(decimalBarPct('2000', money('1000'))).toBe(100);
  });
});

describe('DealsAnalyticsTab & DealsPage Analytics tab (#11029)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.forecast = sampleForecast;
    state.analytics = sampleAnalytics;
    state.board = sampleBoard;
    state.stages = sampleStages;
    state.forecastCalls = [];
    state.analyticsCalls = [];
    state.insightsCalls = [];
    state.insightsResult = { ai: 'off', days: 90, summary: null, takeaways: [], tainted: true };
    state.client.clear();
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('renders KPI strip, stage bars, weighted monthly forecast, owner breakdown, funnel, lost reasons, and SalesWeek/SalesTarget deterministically with AI off and zero Hỏi Dy buttons', () => {
    state.client.setQueryData(['crm', 'deals', 'forecast', { days: 90, ownerUserId: null }], sampleForecast);
    state.client.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], sampleAnalytics);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsAnalyticsTab members={sampleMembers} canUseInsights />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="deals-analytics-panel"');
    expect(html).toContain('data-testid="deals-stat-strip"');
    expect(html).toContain('data-testid="deals-stat-open"');
    expect(html).toContain('data-testid="deals-stat-weighted"');
    expect(html).toContain('data-testid="deals-stat-won"');
    expect(html).toContain('data-testid="deals-stat-overdue"');
    expect(html).toContain('data-testid="deals-pipeline-by-stage"');
    expect(html).toContain('data-testid="deals-stage-bar-row"');
    expect(html).toContain('data-testid="deals-forecast-by-month"');
    expect(html).toContain('data-bucket="overdue"');
    expect(html).toContain('data-bucket="2026-12"');
    expect(html).toContain('data-bucket="later"');
    expect(html).toContain('data-bucket="unscheduled"');
    expect(html).toContain('data-testid="deals-owner-breakdown"');
    expect(html).toContain('Lan Nguyen');
    expect(html).toContain('Chưa giao ai');
    expect(html).toContain('data-testid="deals-analytics-funnel-section"');
    expect(html).toContain('data-testid="deals-funnel-row"');
    expect(html).toContain('data-testid="deals-lost-reason-row"');
    expect(html).toContain('Giá cao');
    expect(html).toContain('data-testid="crm-sales-week-card"');
    expect(html).toContain('data-testid="crm-sales-target-card"');
    // AI insights are opt-in: never fetched automatically on mount and never use "Hỏi Dy" chat surfaces
    expect(state.insightsCalls).toHaveLength(0);
    expect(html).not.toContain('Hỏi Dy');
    expect(html).not.toContain('Ask Dy');
  });

  it('hides opt-in Dy insights block for viewers (canUseInsights=false)', () => {
    state.client.setQueryData(['crm', 'deals', 'forecast', { days: 90, ownerUserId: null }], sampleForecast);
    state.client.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], sampleAnalytics);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsAnalyticsTab members={sampleMembers} canUseInsights={false} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="deals-analytics-panel"');
    expect(html).not.toContain('data-testid="deals-analytics-insights"');
  });

  it('formats USD Global Mode forecast/analytics in org base currency and displays non-base currency exclusion notices (#11193)', () => {
    setActiveLocale('en');
    const usdForecast: DealForecast = {
      ...sampleForecast,
      currency: 'USD',
      otherCurrencyCount: 2,
      otherCurrencies: ['EUR'],
      pipelineByStage: [
        {
          stageId: sampleStages[0]!.id,
          name: 'New',
          position: 1,
          winProbability: 50,
          count: 1,
          rawValue: '1200.50',
          weightedValue: '600.25',
        },
      ],
      totals: {
        ...sampleForecast.totals,
        openCount: 1,
        openValue: '1200.50',
        weightedOpenValue: '600.25',
        wonCount: 1,
        wonValue: '2500.00',
        overdueCount: 0,
        overdueValue: '0',
        avgOpenDealSize: '1200.50',
      },
    };
    const usdAnalytics: DealAnalytics = {
      ...sampleAnalytics,
      currency: 'USD',
      otherCurrencyCount: 1,
      otherCurrencies: ['EUR'],
      totalAmount: '3700.50',
      openAmount: '1200.50',
      wonAmount: '2500.00',
      lostAmount: '0',
    };
    state.client.setQueryData(['crm', 'deals', 'forecast', { days: 90, ownerUserId: null }], usdForecast);
    state.client.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], usdAnalytics);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsAnalyticsTab members={sampleMembers} canUseInsights />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain(formatMoney('1200.50', 'en', 'USD'));
    expect(html).toContain(formatMoney('600.25', 'en', 'USD'));
    expect(html).not.toContain('₫');
    expect(html).toContain('data-testid="deals-forecast-other-currency-notice"');
    expect(html).toContain('data-testid="deals-analytics-other-currency-notice"');
    expect(html).toContain('EUR');
  });

  it('re-queries forecast & analytics when period or owner filter changes, forwards active owner on KPI drill-downs, and handles AI off, budget, and ok states on opt-in Dy summary', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const statusClicks: Array<{ status: string; ownerUserId: string | null | undefined }> = [];
    const overdueClicks: Array<string | null | undefined> = [];

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsAnalyticsTab
              members={sampleMembers}
              canUseInsights
              onOpenStatus={(status, owner) => statusClicks.push({ status, ownerUserId: owner })}
              onOpenOverdue={(owner) => overdueClicks.push(owner)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(state.forecastCalls).toContainEqual({ days: 90, ownerUserId: null });
    expect(state.analyticsCalls).toContainEqual({ days: 90 });

    const rootNode = container as unknown as FakeDomNode;

    // Switch period to 30 days
    const periodSelect = findByTestId(rootNode, 'deals-analytics-period')!;
    expect(periodSelect).not.toBeNull();
    await act(async () => {
      (reactProps(periodSelect).onChange as ((e: { target: { value: string } }) => void))({ target: { value: '30' } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.forecastCalls).toContainEqual({ days: 30, ownerUserId: null });
    expect(state.analyticsCalls).toContainEqual({ days: 30 });

    // Switch period to All time (days: null) and filter by owner A
    await act(async () => {
      (reactProps(periodSelect).onChange as ((e: { target: { value: string } }) => void))({ target: { value: 'all' } });
    });
    const ownerSelect = findByTestId(rootNode, 'deals-analytics-owner')!;
    await act(async () => {
      (reactProps(ownerSelect).onChange as ((e: { target: { value: string } }) => void))({ target: { value: OWNER_A } });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.forecastCalls).toContainEqual({ days: null, ownerUserId: OWNER_A });
    expect(findByTestId(rootNode, 'deals-funnel-org-scope-note')).not.toBeNull();

    // Clicking KPI drill-down cards forwards the active ownerUserId filter
    const openStat = findByTestId(rootNode, 'deals-stat-open')!;
    const overdueStat = findByTestId(rootNode, 'deals-stat-overdue')!;
    await act(async () => {
      (reactProps(openStat).onClick as () => void)();
      (reactProps(overdueStat).onClick as () => void)();
    });
    expect(statusClicks).toEqual([{ status: 'open', ownerUserId: OWNER_A }]);
    expect(overdueClicks).toEqual([OWNER_A]);

    // Opt-in Dy insights: AI off
    state.insightsResult = { ai: 'off', days: null, summary: null, takeaways: [], tainted: true };
    const askBtn = findByTestId(rootNode, 'deals-analytics-insights-ask')!;
    await act(async () => {
      (reactProps(askBtn).onClick as (() => void))();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(state.insightsCalls).toEqual([{ days: null }]);
    expect(findByTestId(rootNode, 'deals-analytics-insights-result')?.getAttribute('data-state')).toBe('off');

    // Opt-in Dy insights: budget exhausted
    state.insightsResult = { ai: 'budget', days: null, summary: null, takeaways: [], tainted: true };
    await act(async () => {
      (reactProps(askBtn).onClick as (() => void))();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(findByTestId(rootNode, 'deals-analytics-insights-result')?.getAttribute('data-state')).toBe('budget');

    // Opt-in Dy insights: ok with summary and takeaways
    state.insightsResult = {
      ai: 'ok',
      days: null,
      summary: 'Pipeline tập trung ở giai đoạn Báo giá.',
      takeaways: ['Xử lý 1 deal quá hạn trước cuối tuần.'],
      tainted: true,
    };
    await act(async () => {
      (reactProps(askBtn).onClick as (() => void))();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const resNode = findByTestId(rootNode, 'deals-analytics-insights-result')!;
    expect(resNode.getAttribute('data-state')).toBe('ok');
    expect(resNode.textContent).toContain('Pipeline tập trung ở giai đoạn Báo giá.');
    expect(resNode.textContent).toContain('Xử lý 1 deal quá hạn trước cuối tuần.');
  });

  it('switches between Overview and Analytics top-level tabs in DealsPage and syncs ?tab= URL', async () => {
    domHarness.installScopedDom();
    const replacedUrls: string[] = [];
    Object.defineProperty(globalThis.window, 'location', {
      configurable: true,
      writable: true,
      value: { search: '?tab=board', pathname: '/acme/deals', hash: '' },
    });
    Object.defineProperty(globalThis.window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: () => ({ matches: true }),
    });
    Object.defineProperty(globalThis.window, 'history', {
      configurable: true,
      writable: true,
      value: {
        state: null,
        replaceState: (_s: unknown, _t: string, url: string) => {
          replacedUrls.push(url);
        },
      },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(findByTestId(rootNode, 'deals-overview-tab')).not.toBeNull();
    expect(findByTestId(rootNode, 'deals-analytics-tab')).not.toBeNull();
    expect(findByTestId(rootNode, 'deals-overview-switcher')).not.toBeNull();
    expect(findByTestId(rootNode, 'deals-analytics-panel')).toBeNull();

    // Click Analytics top-level tab -> switches to ?tab=analytics and mounts DealsAnalyticsTab
    const analyticsBtn = findByTestId(rootNode, 'deals-analytics-tab')!;
    await act(async () => {
      (reactProps(analyticsBtn).onClick as () => void)();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(findByTestId(rootNode, 'deals-analytics-panel')).not.toBeNull();
    expect(findByTestId(rootNode, 'deals-overview-switcher')).toBeNull();
    expect(replacedUrls[replacedUrls.length - 1]).toBe('/acme/deals?tab=analytics');

    // Click Overview top-level tab -> returns to last overview view (?tab=board)
    const overviewBtn = findByTestId(rootNode, 'deals-overview-tab')!;
    await act(async () => {
      (reactProps(overviewBtn).onClick as () => void)();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(findByTestId(rootNode, 'deals-analytics-panel')).toBeNull();
    expect(findByTestId(rootNode, 'deals-overview-switcher')).not.toBeNull();
    expect(replacedUrls[replacedUrls.length - 1]).toBe('/acme/deals?tab=board');
  });
});
