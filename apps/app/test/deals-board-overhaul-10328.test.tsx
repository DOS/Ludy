// SPDX-License-Identifier: AGPL-3.0-only
// Tests for #10328 Deals board UX overhaul: full-bleed path matching, dedicated Reports tab
// hosting SalesWeekCard + StatStrip (removed from board/list), inline stage + quick-add passing
// initialStageId into DealForm, and DealForm stage selector restricted to open stages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Board, Deal, DealAnalytics, DealForecast, PipelineStage } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  board: null as Board | null,
  stages: [] as PipelineStage[],
  dealsList: { items: [] as Deal[], next: null as unknown },
  createCalls: [] as Array<Record<string, unknown>>,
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
  CreateDealDialog: ({ open, initialStageId }: { open: boolean; initialStageId?: string | null }) =>
    open ? <div data-testid="stub-deal-create-dialog" data-initial-stage={initialStageId ?? ''} /> : null,
}));

vi.mock('../src/components/pipeline-stages-dialog.tsx', () => ({
  PipelineStagesDialog: ({
    open,
    slug,
    dealCountsByStage,
  }: {
    open: boolean;
    slug: string;
    dealCountsByStage?: ReadonlyMap<string, number>;
  }) =>
    open ? (
      <div
        data-testid="pipeline-stages-dialog"
        data-slug={slug}
        data-stage-new-count={String(dealCountsByStage?.get('stage-new') ?? '')}
      />
    ) : null,
}));

vi.mock('@ludy/ui/components/dropdown-menu', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    DropdownMenu: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DropdownMenuTrigger: ({ render: r, children }: { render?: unknown; children?: ReactNode }) => renderAs(r, {}, children),
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => h('div', { role: 'menu' }, children),
    DropdownMenuItem: ({ onClick, children }: { onClick?: () => void; children?: ReactNode }) => h('button', { type: 'button', onClick }, children),
    DropdownMenuSeparator: () => h('hr'),
    DropdownMenuRadioGroup: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DropdownMenuRadioItem: ({ children }: { children?: ReactNode }) => h('button', { type: 'button' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input === undefined ? path : [...path, opts.input],
              queryFn: async () => {
                if (route === 'org.get') return { role: 'owner', members: [] };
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
            queryFn: async () => state.dealsList,
            ...opts,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'crm.deals.create') {
                  state.createCalls.push(input);
                  return { id: '00000000-0000-4000-8000-000000000099' };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input === undefined ? path : [...path, opts.input]);
        }
        return node([...path, prop]);
      },
    });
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

const { DealsPage } = await import('../src/routes/deals.tsx');
const { DealBoard } = await import('../src/components/deal-board.tsx');
const { DealForm } = await import('../src/components/deal-form.tsx');

const stages: PipelineStage[] = [
  { id: 'stage-new', name: 'Mới', kind: 'open', position: 1, winProbability: 10 },
  { id: 'stage-quote', name: 'Báo giá', kind: 'open', position: 2, winProbability: 50 },
  { id: 'stage-won', name: 'Thắng', kind: 'won', position: 3, winProbability: 100 },
  { id: 'stage-lost', name: 'Thua', kind: 'lost', position: 4, winProbability: 0 },
];

const deal: Deal = {
  id: '00000000-0000-4000-8000-000000000001',
  actorOrigin: 'ui',
  tainted: false,
  partyId: '00000000-0000-4000-8000-000000000010',
  partyName: 'Công ty ABC',
  title: 'Gói kế toán năm',
  amount: '15000000.00',
  currency: 'VND',
  stageId: 'stage-new',
  stageKind: 'open',
  expectedClose: '2026-12-31',
  ownerUserId: null,
  lostReason: null,
  closedAt: null,
  version: 1,
  canDelete: true,
  followUp: null,
  partyDuplicateOf: null,
  referredByPartyId: null,
  referredByPartyName: null,
  referredByOrigin: 'ui',
  referralWonAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};

const sampleBoard: Board = {
  columns: [
    { stage: stages[0]!, count: 1, total: '15000000.00', truncated: false, cards: [deal] },
    { stage: stages[1]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: stages[2]!, count: 0, total: '0', truncated: false, cards: [] },
    { stage: stages[3]!, count: 0, total: '0', truncated: false, cards: [] },
  ],
};

const sampleForecast: DealForecast = {
  days: 90,
  ownerUserId: null,
  asOfDate: '2026-12-21',
  currency: 'VND',
  totals: {
    openCount: 1,
    openValue: '15000000',
    weightedOpenValue: '1500000',
    avgOpenDealSize: '15000000',
    overdueCount: 0,
    overdueValue: '0',
    wonCount: 0,
    wonValue: '0',
    lostCount: 0,
    lostValue: '0',
    winRatePct: null,
  },
  pipelineByStage: [
    { stageId: 'stage-new', name: 'Mới', position: 1, winProbability: 10, count: 1, rawValue: '15000000', weightedValue: '1500000' },
  ],
  forecastByMonth: [
    { key: 'overdue', kind: 'overdue', month: null, count: 0, rawValue: '0', weightedValue: '0' },
    { key: '2026-12', kind: 'month', month: '2026-12', count: 1, rawValue: '15000000', weightedValue: '1500000' },
    { key: 'unscheduled', kind: 'unscheduled', month: null, count: 0, rawValue: '0', weightedValue: '0' },
  ],
  ownerBreakdown: [],
};

const sampleAnalytics: DealAnalytics = {
  days: 90,
  totalDeals: 1,
  totalAmount: '15000000',
  openCount: 1,
  openAmount: '15000000',
  wonCount: 0,
  wonAmount: '0',
  lostCount: 0,
  lostAmount: '0',
  winRatePct: null,
  avgCycleDays: null,
  funnel: [
    {
      stageId: 'stage-new',
      name: 'Mới',
      kind: 'open',
      position: 1,
      currentCount: 1,
      currentAmount: '15000000',
      reachedCount: 1,
      reachedAmount: '15000000',
      conversionFromPrevPct: null,
      conversionFromTopPct: 100,
    },
  ],
  lostReasons: [],
};

function renderPageAt(search: string): string {
  const prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      location: { search, pathname: '/acme/deals', hash: '' },
      matchMedia: () => ({ matches: true }),
      history: { replaceState: () => undefined },
    },
  });
  try {
    state.client.clear();
    state.client.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'board', {}], sampleBoard);
    state.client.setQueryData(['crm', 'deals', 'list'], { pages: [{ items: [deal], next: null }], pageParams: [undefined] });
    state.client.setQueryData(['crm', 'deals', 'forecast', { days: 90, ownerUserId: null }], sampleForecast);
    state.client.setQueryData(['crm', 'deals', 'analytics', { days: 90 }], sampleAnalytics);
    return renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealsPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, 'window', prevDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>)['window'];
    }
  }
}

describe('Deals board UX overhaul (#10328)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.stages = stages;
    state.board = sampleBoard;
    state.dealsList = { items: [deal], next: null };
    state.createCalls = [];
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

  it('enables full-bleed workspace layout for /deals, /contacts, and /companies paths and ignores unrelated paths', () => {
    expect(isFullBleedWorkspacePath('/acme/deals')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/deals/')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/deals/123')).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/deals')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts/123')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts/import')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/companies')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/companies/123')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/companies-archive')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/deals-archive')).toBe(false);
  });

  it('hides SalesWeekCard and StatStrip on board and list views, and renders them inside the Analytics tab (with legacy ?tab=reports alias)', () => {
    const boardHtml = renderPageAt('?tab=board');
    expect(boardHtml).toContain('data-testid="deals-overview-tab"');
    expect(boardHtml).toContain('data-testid="deals-analytics-tab"');
    expect(boardHtml).toContain('>Phân tích<');
    expect(boardHtml).toContain('data-testid="deal-board"');
    expect(boardHtml).not.toContain('data-testid="deals-stat-strip"');
    expect(boardHtml).not.toContain('data-testid="crm-sales-week-card"');

    const listHtml = renderPageAt('?tab=list');
    expect(listHtml).not.toContain('data-testid="deals-stat-strip"');
    expect(listHtml).not.toContain('data-testid="crm-sales-week-card"');

    const reportsHtml = renderPageAt('?tab=reports');
    expect(reportsHtml).toContain('data-testid="deals-analytics-panel"');
    expect(reportsHtml).toContain('data-testid="crm-sales-week-card"');
    expect(reportsHtml).toContain('data-testid="deals-stat-strip"');
    expect(reportsHtml).toContain('data-testid="deals-stat-open"');
    expect(reportsHtml).toContain('data-testid="deals-stat-weighted"');
    expect(reportsHtml).toContain('data-testid="deals-stat-won"');
    expect(reportsHtml).toContain('data-testid="deals-stat-overdue"');
    expect(reportsHtml).not.toContain('data-testid="deal-board"');
  });

  it('calls onAdd with the clicked open stage id from the inline + button', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    const addedStages: Array<string | undefined> = [];
    state.client.setQueryData(['crm', 'deals', 'board', {}], sampleBoard);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealBoard
              members={[]}
              canEdit
              onAdd={(stageId) => addedStages.push(stageId)}
              onOpen={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    const addButtons = root.querySelectorAll('[data-testid="deal-column-add"]');
    // Only the 2 open stages render the inline + button (Thắng and Thua do not).
    expect(addButtons).toHaveLength(2);
    await act(async () => {
      addButtons[1]!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(addedStages).toEqual(['stage-quote']);
  });

  it('pre-selects initialStageId in DealForm and lists only open stages for creation', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealForm
            deal={null}
            initialStageId="stage-quote"
            stages={stages}
            members={[]}
            onDone={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="deal-form-stage"');
    expect(html).toContain('value="stage-new"');
    expect(html).toMatch(/value="stage-quote"[^>]*selected/);
    expect(html).not.toContain('value="stage-won"');
    expect(html).not.toContain('value="stage-lost"');
  });

  it('opens PipelineStagesDialog in-place from "Sửa giai đoạn" button with per-stage deal counts (#10660)', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    state.client.setQueryData(['org', 'get'], { role: 'owner', members: [] });
    state.client.setQueryData(['crm', 'pipeline', 'stages', {}], stages);
    state.client.setQueryData(['crm', 'deals', 'board', {}], sampleBoard);
    state.client.setQueryData(['crm', 'deals', 'list'], { pages: [{ items: [deal], next: null }], pageParams: [undefined] });

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <DealsPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    const editStagesBtn = root.querySelectorAll('[data-testid="deals-edit-stages-btn"]')[0]!;
    expect(editStagesBtn).toBeDefined();
    expect(root.querySelectorAll('[data-testid="pipeline-stages-dialog"]')).toHaveLength(0);

    await act(async () => {
      editStagesBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const dialog = root.querySelectorAll('[data-testid="pipeline-stages-dialog"]')[0]!;
    expect(dialog).toBeDefined();
    expect(dialog.getAttribute('data-slug')).toBe('acme');
    expect(dialog.getAttribute('data-stage-new-count')).toBe('1');
  });
});
