// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-2 (#12438): Inventory Capital Health Workbench Global pack labels,
// decimal provision drafting (5000/1290), stock.tsx default stockAccount (1200 vs 156), and fail-closed orgMatchesSlug guards.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INTERNATIONAL_ACCOUNTING_REGIMES,
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  JOURNAL_VOUCHER_COMMAND,
  type FinanceInventoryHealthOut,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_ID = '0195b000-0000-7000-8000-0000000000e1';
const ITEM_DEAD_ID = '0195b000-0000-7000-8000-000000000101';
const PROPOSAL_ID = '0195b000-0000-7000-8000-000000000999';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme-us',
  org: null as {
    slug: string;
    localizationPack?: string;
    baseCurrency?: string;
    role?: string;
  } | null,
  booksRegime: null as { regime: string } | null,
  workbench: null as FinanceInventoryHealthOut | null,
  requests: [] as Array<unknown>,
  savedStockItems: [] as Array<unknown>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    search,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    search?: Record<string, string>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: state.slug }),
  useLocation: () => ({ pathname: `/${state.slug}/stock`, search: '', hash: '' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off', resetAt: null, percent: null }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: ENTITY_ID, ready: true }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'financeInventoryHealth.workbench') return state.workbench;
              if (joined === 'org.get') return state.org;
              if (joined === 'booksRegime.effective') return state.booksRegime;
              if (joined === 'stock.items.list') return [];
              if (joined === 'stock.unassigned') return [];
              if (joined === 'stock.warehouses.list') return { warehouses: [] };
              if (joined === 'stock.report') return [];
              if (joined === 'stock.periods') return [];
              if (joined === 'stock.low') return [];
              if (joined === 'stock.counts.list') return [];
              if (joined === 'stock.settings.get') return { leadDays: 7 };
              if (joined === 'marketplace.orders') return [];
              if (joined === 'marketplace.unassigned') return [];
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      inbox: {
        request: async (payload: unknown) => {
          state.requests.push(payload);
          return { proposalId: PROPOSAL_ID };
        },
      },
      stock: {
        items: {
          save: async (payload: unknown) => {
            state.savedStockItems.push(payload);
            return { id: '0195b000-0000-7000-8000-000000000777' };
          },
          setActive: async () => ({ active: true }),
        },
      },
    },
    queryClient: state.qc,
    apiFetch: vi.fn(),
    getCurrentOrg: () => state.slug,
    isStepUpRequired: () => false,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({
      children,
      variant: _variant,
      ...rest
    }: {
      children?: ReactNode;
      variant?: string;
      [k: string]: unknown;
    }) => h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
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
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return ctx.value === value
        ? h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children)
        : null;
    },
  };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({
    children,
    finalFocus: _finalFocus,
    closeLabel: _closeLabel,
    'data-peek-sheet': peekId,
    ...rest
  }: {
    children: ReactNode;
    finalFocus?: unknown;
    closeLabel?: string;
    'data-peek-sheet'?: string;
  } & Record<string, unknown>) => (
    <div data-peek-sheet={peekId} {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => (
    <p id={id}>{children}</p>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  GLOBAL_INVENTORY_STOCK_ACCOUNTS,
  InventoryHealthWorkbench,
  VN_INVENTORY_STOCK_ACCOUNTS,
  buildInventoryProvisionDraft,
  inventoryDisplayAccountsFor,
  isBalancedProvisionDraft,
  normalizeProvisionTarget,
} = await import('../src/components/finance/inventory-health-workbench.tsx');

const {
  GLOBAL_DEFAULT_STOCK_ACCOUNT,
  StockPage,
  VN_DEFAULT_STOCK_ACCOUNT,
  blankItem,
  defaultStockAccountForOrg,
} = await import('../src/routes/stock.tsx');

function globalWorkbench(
  regime: InternationalAccountingRegime = 'us_gaap',
  overrides: Partial<FinanceInventoryHealthOut> = {},
): FinanceInventoryHealthOut {
  return {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    flowTo: '2026-11-30',
    asOf: '2026-11-30',
    legalEntityId: ENTITY_ID,
    regime,
    costingMethod: 'monthly_weighted_average',
    gl: {
      gl152: '400.00',
      gl153: '100.00',
      gl155: '500.00',
      gl156: '2000.00',
      glInventoryGross: '3000.00',
      existingProvision2294: '25.25',
      negative2294Anomaly: false,
      glInventoryNet: '2974.75',
      waitingShortage1381: '0',
      subledger156Value: '2000.00',
      subledgerTotalValue: '3000.00',
      reconciliationGap156: '0',
      glSubledgerMismatch: false,
      periodCogs: '1800.00',
      periodDays: 30,
      dioDays: '50.0',
    },
    aging: {
      buckets: {
        active_0_59: { skuCount: 8, closingValue: '2200.00', sharePct: '73.33' },
        slow_60_89: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        stagnant_90_179: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        dead_180_plus: { skuCount: 1, closingValue: '800.00', sharePct: '26.67' },
        unknown_age: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
      },
      positiveSkuCount: 9,
      positiveStockValue: '3000.00',
      slowDeadTotalCount: 1,
      slowDeadReturnedCount: 1,
      slowDeadTruncated: false,
      slowDeadTotalValue: '800.00',
      stagnantAndDeadValue: '800.00',
      dead180PlusValue: '800.00',
      neverSoldCount: 1,
      neverSoldValue: '800.00',
    },
    slowDeadSkus: [
      {
        itemId: ITEM_DEAD_ID,
        code: 'US-DEAD-01',
        name: 'Legacy Widget 2025',
        unit: 'pcs',
        stockAccount: '1200',
        closingQuantity: '8',
        closingValue: '800.00',
        unitCost: '100.00',
        lastOutDate: null,
        lastInDate: '2026-04-01',
        daysIdle: 243,
        neverSold: true,
        bucket: 'dead_180_plus',
      },
    ],
    negativeStockSkus: [],
    unpricedSkus: [],
    cogsHealth: {
      status: 'healthy',
      negativeStockCount: 0,
      negativeStockReturnedCount: 0,
      negativeStockTruncated: false,
      totalEstimatedUnderstatedCogsVnd: '0',
      unpricedCount: 0,
      unpricedReturnedCount: 0,
      unpricedTruncated: false,
      lastClosedMonth: '2026-10',
      unclosedMonths: [],
      unpostedProvisionalCogsVnd: '0',
    },
    provisionHint: {
      legalCitationId: INVENTORY_PROVISION_LEGAL_CITATION_ID,
      existing2294Balance: '25.25',
      stagnantAndDeadValue: '800.00',
      dead180PlusValue: '800.00',
      prerequisites: {
        hasNegativeStock: false,
        hasUnpricedMoves: false,
        hasUnclosedPriorPeriods: false,
        waitingShortage1381: '0',
        hasWaitingShortage1381: false,
        periodLockedForAsOf: false,
        negative2294Anomaly: false,
        readyForProposal: true,
      },
      proposalTag: '[DPHTK:2026-11-30]',
      pendingProposalId: null,
      accounts: {
        expense: '5000',
        provision: '1290',
      },
      requiresHumanApproval: true,
    },
    itemsScanned: 9,
    itemsTruncated: false,
    ...overrides,
  };
}

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeyPaths(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode, value: string): void {
  (node as unknown as { value: string }).value = value;
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? ((node as unknown as Record<string, unknown>)[propsKey] as {
        onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
      })
    : undefined;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

beforeEach(() => {
  state.qc?.clear();
  state.slug = 'acme-us';
  state.org = null;
  state.booksRegime = null;
  state.workbench = null;
  state.requests.length = 0;
  state.savedStockItems.length = 0;
});

describe('Inventory Capital Health Global pack helpers & stock.tsx defaults (#12438)', () => {
  it('resolves regime-aware stock account sets and display accounts cleanly', () => {
    expect([...GLOBAL_INVENTORY_STOCK_ACCOUNTS].sort()).toEqual(['1200', '1210', '1220', '1230']);
    expect([...VN_INVENTORY_STOCK_ACCOUNTS].sort()).toEqual(['152', '153', '155', '156']);

    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      const disp = inventoryDisplayAccountsFor(regime, true);
      expect(disp.isInternational).toBe(true);
      expect(disp.merchandise).toBe('1200');
      expect(disp.rawMaterials).toBe('1210');
      expect(disp.toolsOrWip).toBe('1220');
      expect(disp.finishedGoods).toBe('1230');
      expect(disp.provision).toBe('1290');
      expect(disp.shortage).toBe('1120');
      expect(disp.cogs).toBe('5000');
    }

    const vnDisp = inventoryDisplayAccountsFor('tt99', false);
    expect(vnDisp.isInternational).toBe(false);
    expect(vnDisp.merchandise).toBe('156');
    expect(vnDisp.provision).toBe('2294');
    expect(vnDisp.cogs).toBe('632');
  });

  it('defaults stockAccount to 1200 on Global/international orgs and 156 on VN orgs', () => {
    expect(GLOBAL_DEFAULT_STOCK_ACCOUNT).toBe('1200');
    expect(VN_DEFAULT_STOCK_ACCOUNT).toBe('156');
    expect(defaultStockAccountForOrg({ isGlobalOrg: true })).toBe('1200');
    expect(defaultStockAccountForOrg({ isGlobalOrg: false })).toBe('156');
    expect(defaultStockAccountForOrg({ isGlobalOrg: false, regime: 'us_gaap' })).toBe('1200');
    expect(defaultStockAccountForOrg({ isGlobalOrg: false, regime: 'uk_gaap' })).toBe('1200');
    expect(defaultStockAccountForOrg({ isGlobalOrg: false, regime: 'ifrs_sme' })).toBe('1200');
    expect(defaultStockAccountForOrg({ isGlobalOrg: true, regime: 'tt133' })).toBe('156');
    expect(defaultStockAccountForOrg({ isGlobalOrg: true, regime: 'tt99' })).toBe('156');
    expect(blankItem('1200').stockAccount).toBe('1200');
    expect(blankItem().stockAccount).toBe('156');
  });

  it('validates decimal currency provision targets per locale and builds balanced 5000/1290 drafts', () => {
    expect(normalizeProvisionTarget('1,250.50', 'en', 'USD')).toBe('1250.5');
    expect(normalizeProvisionTarget('1.250,50', 'vi', 'EUR')).toBe('1250.5');
    expect(normalizeProvisionTarget('125.755', 'en', 'USD')).toBeNull();
    expect(normalizeProvisionTarget('-10.00', 'en', 'USD')).toBeNull();
    expect(normalizeProvisionTarget('15.000.000', 'vi', 'VND')).toBe('15000000');
    expect(normalizeProvisionTarget('15.5', 'en', 'VND')).toBeNull();

    const draft = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '25.25',
      negative2294Anomaly: false,
      targetProvisionText: '125.75',
      note: 'Q4 NRV review',
      accounts: { expense: '5000', provision: '1290' },
      locale: 'en',
      bookCurrency: 'USD',
      isGlobalPack: true,
    });
    expect(draft.ok).toBe(true);
    if (draft.ok) {
      expect(draft.direction).toBe('top_up');
      expect(draft.amount).toBe('100.5');
      expect(draft.lines[0]).toMatchObject({ account: '5000', debit: '100.5', credit: '0' });
      expect(draft.lines[1]).toMatchObject({ account: '1290', debit: '0', credit: '100.5' });
      expect(draft.description).not.toMatch(/Circular 48|TT 48|TK 2294|TK 632|VND/);
      expect(isBalancedProvisionDraft(draft, '[DPHTK:2026-11-30]', 'USD')).toBe(true);
    }
  });

  it('keeps 100% VI/EN i18n parity and zero em dashes under stock.health', () => {
    expect(collectKeyPaths(viMessages.stock.health)).toEqual(collectKeyPaths(en.stock.health));
    expect(JSON.stringify(viMessages.stock.health)).not.toContain('—');
    expect(JSON.stringify(en.stock.health)).not.toContain('—');
  });
});

describe('InventoryHealthWorkbench Global SSR & interactive DOM parity (#12438)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('renders Global accounts (1200-1230, 1290) and hides VN Circular 48 / TK labels across US GAAP, UK GAAP, and IFRS for SMEs', () => {
    const cases: Array<{ regime: InternationalAccountingRegime; label: string; currency: string }> = [
      { regime: 'us_gaap', label: 'US GAAP', currency: 'USD' },
      { regime: 'uk_gaap', label: 'UK GAAP', currency: 'GBP' },
      { regime: 'ifrs_sme', label: 'IFRS for SMEs', currency: 'EUR' },
    ];

    for (const c of cases) {
      const wb = globalWorkbench(c.regime, {
        gl: {
          ...globalWorkbench(c.regime).gl,
          subledger156Value: '1900.00',
          reconciliationGap156: '100.00',
          glSubledgerMismatch: true,
        },
        cogsHealth: {
          ...globalWorkbench(c.regime).cogsHealth,
          status: 'warning',
        },
      });
      for (const locale of ['en', 'vi'] as const) {
        state.qc.clear();
        state.qc.setQueryData(['financeInventoryHealth', 'workbench'], wb);
        state.qc.setQueryData(['org', 'get'], {
          slug: 'global-co',
          localizationPack: 'global',
          baseCurrency: c.currency,
          role: 'owner',
        });

        const html = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency={c.currency}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <InventoryHealthWorkbench
                  slug="global-co"
                  legalEntityId={ENTITY_ID}
                  ready
                  role="owner"
                  orgLoaded
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );

        expect(html).toContain(c.label);
        expect(html).toContain('1200');
        expect(html).toContain('1210');
        expect(html).toContain('1220');
        expect(html).toContain('1230');
        expect(html).toContain('1290');
        expect(html).toContain('account=1200');
        expect(html).toContain('data-testid="inventory-health-intl-nrv-badge"');
        expect(html).not.toContain('data-testid="inventory-health-legal-citation-btn"');
        expect(html).not.toContain('account=156');
        expect(html).not.toMatch(/TK\s*15[2356]|TK\s*2294|TK\s*632|TK\s*1381|TT\s*48|Circular\s*48|TT133|TT99/);
        expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
      }
    }
  });

  it('submits balanced USD decimal provision proposal on 5000/1290 to Approval Queue', async () => {
    state.workbench = globalWorkbench('us_gaap');
    state.org = {
      slug: 'acme-us',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <InventoryHealthWorkbench
                slug="acme-us"
                legalEntityId={ENTITY_ID}
                ready
                role="owner"
                orgLoaded
              />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.requests).toHaveLength(0);

    const openBtn = container.querySelector('[data-testid="inventory-health-open-provision-btn"]')!;
    await act(async () => {
      clickNode(openBtn);
      await Promise.resolve();
    });

    const targetInput = container.querySelector(
      '[data-testid="inventory-health-target-provision-input"]',
    )!;
    await act(async () => {
      typeInput(targetInput, '125.75');
      await Promise.resolve();
    });

    expect(
      container.querySelector('[data-testid="inventory-health-draft-direction-badge"]')?.textContent,
    ).toContain('Dr 5000 / Cr 1290');

    const submitBtn = container.querySelector('[data-testid="inventory-health-submit-provision-btn"]')!;
    await act(async () => {
      clickNode(submitBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.requests).toHaveLength(1);
    const submitted = state.requests[0] as {
      command: string;
      input: { lines: Array<{ account: string; debit: string; credit: string }> };
    };
    expect(submitted.command).toBe(JOURNAL_VOUCHER_COMMAND);
    expect(submitted.input.lines[0]).toMatchObject({ account: '5000', debit: '100.5', credit: '0' });
    expect(submitted.input.lines[1]).toMatchObject({ account: '1290', debit: '0', credit: '100.5' });
  });

  it('opens StockPage ItemForm with default stockAccount 1200 on Global org', async () => {
    state.qc.clear();
    state.slug = 'acme-us';
    state.org = { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' };
    state.booksRegime = { regime: 'us_gaap' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <StockPage />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const globalNewBtn = container.querySelector('[data-testid="stock-new"]')!;
    await act(async () => {
      clickNode(globalNewBtn);
      await Promise.resolve();
    });
    const globalAccountInput = container.querySelector('#stock-item-account') as unknown as {
      value?: string;
      getAttribute?: (k: string) => string | null;
    } | null;
    expect(globalAccountInput?.value ?? globalAccountInput?.getAttribute?.('value')).toBe('1200');
  });

  it('opens StockPage ItemForm with default stockAccount 156 on VN org', async () => {
    state.qc.clear();
    state.slug = 'vn-co';
    state.org = { slug: 'vn-co', localizationPack: 'vn', baseCurrency: 'VND', role: 'owner' };
    state.booksRegime = { regime: 'tt133' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="VND">
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <StockPage />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const vnNewBtn = container.querySelector('[data-testid="stock-new"]')!;
    await act(async () => {
      clickNode(vnNewBtn);
      await Promise.resolve();
    });
    const vnAccountInput = container.querySelector('#stock-item-account') as unknown as {
      value?: string;
      getAttribute?: (k: string) => string | null;
    } | null;
    expect(vnAccountInput?.value ?? vnAccountInput?.getAttribute?.('value')).toBe('156');
  });

  it('fails closed on StockPage when cached org slug does not match active route slug', async () => {
    state.qc.clear();
    state.slug = 'acme-us';
    state.org = { slug: 'other-vn-org', localizationPack: 'vn', baseCurrency: 'VND', role: 'owner' };
    state.booksRegime = { regime: 'tt133' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <StockPage />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="stock-new"]')).toBeNull();
  });

  it('keeps stock-new disabled until booksRegime.effective resolves so pack/regime mismatches never open with the wrong account', async () => {
    state.qc.clear();
    state.slug = 'vn-co';
    state.org = { slug: 'vn-co', localizationPack: 'vn', baseCurrency: 'VND', role: 'owner' };
    // Pre-seed org.get so canWrite is true while booksRegime.effective stays pending on first render
    state.qc.setQueryData(['org', 'get'], state.org);
    state.booksRegime = { regime: 'us_gaap' };

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="VND">
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <StockPage />
          </IntlProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
    const newBtn = /<button[^>]*data-testid="stock-new"[^>]*>/.exec(html)?.[0] ?? '';
    expect(newBtn).not.toBe('');
    expect(newBtn).toMatch(/\sdisabled(?:=""|(?=[\s>]))/);
  });
});
