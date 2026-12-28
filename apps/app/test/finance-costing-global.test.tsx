// SPDX-License-Identifier: AGPL-3.0-only
// Regression and mounted DOM tests for Wave 16-1 (#12437):
// FinanceCostingPage Global pack parity (US GAAP, UK GAAP, IFRS for SMEs), Vietnam TT133/TT99
// zero-regression, fail-closed orgMatchesSlug guard, state reset on [slug, legalEntityId],
// 44px touch targets, accounting-table-region, WCAG 2.5.3 Label in Name, and 1:1 i18n parity.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountingRegime, CostingProfitabilityReportOut } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_GLOBAL = '0190a000-0000-7000-8000-0000000000e1';
const ENTITY_VN = '0190a000-0000-7000-8000-0000000000e2';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme-global' as string | undefined,
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  org: {
    slug: 'acme-global',
    role: 'owner',
    localizationPack: 'global',
    baseCurrency: 'USD',
  } as Record<string, unknown> | undefined,
  orgPending: false,
  costingFetchCount: 0,
  report: undefined as CostingProfitabilityReportOut | undefined,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [{ id: testState.legalEntityId ?? ENTITY_GLOBAL, name: 'Active Entity', isDefault: true }],
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                if (joined === 'org.get') {
                  return testState.orgPending ? new Promise(() => undefined) : testState.org;
                }
                if (joined === 'financeCosting.profitability') {
                  testState.costingFetchCount += 1;
                  return testState.report;
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FinanceCostingPage } = await import('../src/routes/finance-costing.tsx');

function makeReport(
  regime: AccountingRegime,
  overrides: Partial<CostingProfitabilityReportOut> = {},
): CostingProfitabilityReportOut {
  const isIntl = regime === 'us_gaap' || regime === 'uk_gaap' || regime === 'ifrs_sme';
  return {
    month: '2026-10',
    priorMonth: '2026-09',
    legalEntityId: isIntl ? ENTITY_GLOBAL : ENTITY_VN,
    regime,
    stockClosePending: false,
    totals: isIntl
      ? {
          totalRevenue: '12000.25',
          totalCogs: '7200.15',
          totalGrossProfit: '4800.10',
          overallMarginPct: '40.00',
          priorOverallMarginPct: '35.00',
          overallMarginDeltaPct: '5.00',
          lossItemCount: 1,
          thinItemCount: 0,
        }
      : {
          totalRevenue: '30000000',
          totalCogs: '18000000',
          totalGrossProfit: '12000000',
          overallMarginPct: '40.00',
          priorOverallMarginPct: '35.00',
          overallMarginDeltaPct: '5.00',
          lossItemCount: 0,
          thinItemCount: 0,
        },
    bySku: isIntl
      ? [
          {
            key: 'sku-pro',
            code: 'PRO-01',
            label: 'Enterprise Widget',
            revenue: '9000.25',
            cogs: '4000.15',
            grossProfit: '5000.10',
            grossMarginPct: '55.55',
            priorGrossMarginPct: '50.00',
            marginDeltaPct: '5.55',
            status: 'healthy',
          },
          {
            key: 'sku-loss',
            code: 'STD-02',
            label: 'Starter Bundle',
            revenue: '3000.00',
            cogs: '3200.00',
            grossProfit: '-200.00',
            grossMarginPct: '-6.67',
            priorGrossMarginPct: '10.00',
            marginDeltaPct: '-16.67',
            status: 'loss',
          },
        ]
      : [
          {
            key: 'sku-vn',
            code: 'CF-01',
            label: 'Cà phê rang xay',
            revenue: '30000000',
            cogs: '18000000',
            grossProfit: '12000000',
            grossMarginPct: '40.00',
            priorGrossMarginPct: '35.00',
            marginDeltaPct: '5.00',
            status: 'healthy',
          },
        ],
    byCustomer: [
      {
        key: 'cust-1',
        code: null,
        label: isIntl ? 'Northwind Traders Inc' : 'Công ty Minh Anh',
        revenue: isIntl ? '12000.25' : '30000000',
        cogs: isIntl ? '7200.15' : '18000000',
        grossProfit: isIntl ? '4800.10' : '12000000',
        grossMarginPct: '40.00',
        priorGrossMarginPct: '35.00',
        marginDeltaPct: '5.00',
        status: 'healthy',
      },
    ],
    byChannel: [
      {
        key: 'direct',
        code: 'direct',
        label: 'direct',
        revenue: isIntl ? '12000.25' : '30000000',
        cogs: isIntl ? '7200.15' : '18000000',
        grossProfit: isIntl ? '4800.10' : '12000000',
        grossMarginPct: '40.00',
        priorGrossMarginPct: '35.00',
        marginDeltaPct: '5.00',
        status: 'healthy',
      },
    ],
    ...overrides,
  };
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function collectLeafValues(obj: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') values.push(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      values.push(...collectLeafValues(v as Record<string, unknown>));
    }
  }
  return values;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

async function flushDom(delayMs = 15): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, delayMs));
}

describe('FinanceCostingPage Global & VN parity (#12437)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.costingFetchCount = 0;
    testState.orgPending = false;
    testState.slug = 'acme-global';
    testState.legalEntityId = ENTITY_GLOBAL;
    testState.org = {
      slug: 'acme-global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.report = makeReport('us_gaap');
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  it.each([
    { regime: 'us_gaap' as const, currency: 'USD', expectedBadge: 'US GAAP', expectedShort: 'US GAAP' },
    { regime: 'uk_gaap' as const, currency: 'GBP', expectedBadge: 'UK GAAP (FRS 102 / FRS 105)', expectedShort: 'UK GAAP' },
    { regime: 'ifrs_sme' as const, currency: 'EUR', expectedBadge: 'IFRS for SMEs', expectedShort: 'IFRS for SMEs' },
  ])(
    'renders Global $regime badge, 4000/4100/5000/8900 copy, and $currency amounts with zero VN Circular 133/99 codes',
    async ({ regime, currency, expectedBadge, expectedShort }) => {
      const body = domHarness.installScopedDom();
      setActiveLocale('en');
      testState.org = {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: currency,
      };
      testState.report = makeReport(regime);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency={currency}>
              <I18nProvider>
                <FinanceCostingPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const text = body.textContent;
      expect(text).toContain(expectedBadge);
      expect(text).toContain('4000 / 4100 · 5000 · excl. 8900');
      expect(text).toContain(`${expectedShort} · 4000/4100`);
      expect(text).toContain(formatMoney('12000.25', 'en', currency));
      expect(text).toContain(formatMoney('7200.15', 'en', currency));
      expect(text).toContain(formatMoney('4800.10', 'en', currency));
      expect(text).toContain('Enterprise Widget');
      expect(text).not.toMatch(/TT133|TT99|\b511\b|\b521\b|\b632\b|\b911\b|₫/);
    },
  );

  it('preserves 100% Vietnam TT133 and TT99 rendering in VND without Global regime banner', async () => {
    for (const regime of ['tt133', 'tt99'] as const) {
      testState.qc.clear();
      const body = domHarness.installScopedDom();
      setActiveLocale('vi');
      testState.slug = 'hoa-mai-vn';
      testState.legalEntityId = ENTITY_VN;
      testState.org = {
        slug: 'hoa-mai-vn',
        role: 'owner',
        localizationPack: 'vn',
        baseCurrency: 'VND',
      };
      testState.report = makeReport(regime);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <OrgCurrencyProvider currency="VND">
              <I18nProvider>
                <FinanceCostingPage />
              </I18nProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });

      const text = body.textContent;
      expect(text).toContain(`Chế độ ${regime.toUpperCase()}`);
      expect(text).toContain(formatMoney('30000000', 'vi', 'VND'));
      expect(text).toContain('Cà phê rang xay');
      expect(body.querySelector('[data-testid="costing-global-regime-bar"]')).toBeNull();
      expect(text).not.toContain('4000 / 4100');

      await domHarness.teardownScopedDom();
    }
  });

  it('does not fetch costing query while org.get is pending (fail-closed initial load)', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('en');
    testState.orgPending = true;
    testState.org = undefined;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <OrgCurrencyProvider currency="VND">
            <I18nProvider>
              <FinanceCostingPage />
            </I18nProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
      await flushDom();
    });

    expect(testState.costingFetchCount).toBe(0);
    expect(body.querySelector('[data-testid="costing-stat-strip-skeleton"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-global-regime-bar"]')).toBeNull();
  });

  it('fails closed during org switch when org.data.slug does not match route slug and resets local filters on scope change', async () => {
    const body = domHarness.installScopedDom();
    setActiveLocale('en');
    testState.slug = 'acme-global';
    testState.legalEntityId = ENTITY_GLOBAL;
    testState.org = {
      slug: 'acme-global',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    };
    testState.report = makeReport('us_gaap');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const renderPage = () => (
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="VND">
          <I18nProvider>
            <FinanceCostingPage />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });

    // Verify Global data loaded (formatted in matched org's USD despite VND fallback context) and filter to "loss" status
    expect(body.querySelector('[data-testid="costing-global-regime-bar"]')).not.toBeNull();
    expect(body.textContent).toContain(formatMoney('12000.25', 'en', 'USD'));
    expect(body.querySelector('[data-testid="costing-row-sku-pro"]')).not.toBeNull();
    const lossBtn = body.querySelector('[data-testid="costing-status-loss"]') as FakeDomNode;
    await act(async () => {
      clickNode(lossBtn);
      await flushDom();
    });
    expect(lossBtn.getAttribute('aria-pressed')).toBe('true');
    expect(body.querySelector('[data-testid="costing-row-sku-pro"]')).toBeNull();
    expect(body.querySelector('[data-testid="costing-row-sku-loss"]')).not.toBeNull();

    const fetchesBeforeSwitch = testState.costingFetchCount;

    // Simulate route switch to VN org while stale Global org.get remains cached
    testState.slug = 'hoa-mai-vn';
    testState.legalEntityId = ENTITY_VN;

    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });

    // Fail-closed: skeletons shown, stale Global badge & rows hidden, CSV + Ask Vy disabled, no query fired
    expect(body.querySelector('[data-testid="costing-global-regime-bar"]')).toBeNull();
    expect(body.querySelector('[data-testid="costing-stat-strip-skeleton"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-table-skeleton"]')).not.toBeNull();
    expect(body.textContent).not.toContain('Enterprise Widget');
    expect(body.textContent).not.toContain('US GAAP');
    const csvBtn = body.querySelector('[data-testid="costing-csv-export"]') as FakeDomNode;
    const vyBtn = body.querySelector('[data-testid="costing-ask-vy"]') as FakeDomNode;
    expect(csvBtn.disabled).toBe(true);
    expect(vyBtn.disabled).toBe(true);
    expect(testState.costingFetchCount).toBe(fetchesBeforeSwitch);

    // Local filter state must have reset back to "all" on [slug, legalEntityId] change
    const allBtn = body.querySelector('[data-testid="costing-status-all"]') as FakeDomNode;
    expect(allBtn.getAttribute('aria-pressed')).toBe('true');
    expect((body.querySelector('[data-testid="costing-status-loss"]') as FakeDomNode).getAttribute('aria-pressed')).toBe('false');
  });

  it('satisfies 44px mobile touch targets, accounting-table-region containment, WCAG 2.5.3, Vy-only rule, and 1:1 en/vi i18n parity', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/routes/finance-costing.tsx'), 'utf8');

    // Touch targets and table containment
    expect(source).toContain('pointer-coarse:min-h-11');
    expect(source).toContain('className="accounting-table-region"');
    expect(source).not.toContain('\u2014');

    // Vy-only coworker rule: zero app-coworker chat buttons
    expect(source).not.toMatch(/Hỏi Ly|Ask Ly|coworker-chat/i);

    // Static SSR check: no button with aria-label diverging from visible text
    setActiveLocale('en');
    testState.qc.setQueryData(['org', 'get'], testState.org);
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="USD">
          <I18nProvider>
            <FinanceCostingPage />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
    // Static SSR check: no text button with aria-label diverging from visible text (icon-only InfoPopover triggers require aria-label)
    const htmlWithoutInfoTriggers = htmlEn.replace(/<button[^>]*data-slot="info-popover-trigger"[^>]*>[\s\S]*?<\/button>/g, '');
    expect(htmlWithoutInfoTriggers).not.toMatch(/<button[^>]*aria-label=/);

    // 1:1 en.ts / vi.ts financeCosting namespace parity and zero em dashes
    const enKeys = collectKeyPaths(en.financeCosting as unknown as Record<string, unknown>);
    const viKeys = collectKeyPaths(viMessages.financeCosting as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    for (const val of [
      ...collectLeafValues(en.financeCosting as unknown as Record<string, unknown>),
      ...collectLeafValues(viMessages.financeCosting as unknown as Record<string, unknown>),
    ]) {
      expect(val.trim().length).toBeGreaterThan(0);
      expect(val).not.toContain('\u2014');
    }
  });
});
