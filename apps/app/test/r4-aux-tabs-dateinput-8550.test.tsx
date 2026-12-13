// SPDX-License-Identifier: AGPL-3.0-only
// Focused UI tests for Accounting Deep Audit Round 4 - Package 5 (#8550):
// - @ludy/ui <Tabs> ARIA roles & slots in PortalListPage and FinanceCostingPage
// - <DateInput> (dd/mm/yyyy + hidden native picker) across CashCountCard, MarketplaceVatRateCard, MisaAmisPreviewPanel
// - Locale date display via useFormat().date(...) in Form01TndnPage and MarketplaceVatRateCard
// - Visibility-gated MISA preview polling guard
// - PeriodLockPanel unlock submit Button loading prop wired to unlock.isPending
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CostingProfitabilityReportOut, Form01TndnContractReport } from '@ludy/kernel-contract';
import { NO_FORM } from '../src/components/date-input.tsx';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({ direction: 'purchase', period: '2026-10' }),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, className, 'data-testid': testId }: { children?: ReactNode; to: string; className?: string; 'data-testid'?: string }) =>
      createElement('a', { href: to, className, 'data-testid': testId }, children),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ENTITY_ID, entities: [{ id: ENTITY_ID, name: 'Acme Co', isDefault: true }] }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ taxPortalSync: false }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: String, uploadFiles: vi.fn() };
});

const { PortalListPage } = await import('../src/routes/portal-list.tsx');
const { FinanceCostingPage } = await import('../src/routes/finance-costing.tsx');
const { Form01TndnPage } = await import('../src/routes/form-01-tndn.tsx');
const { MarketplaceVatRateCard } = await import('../src/routes/marketplace-vat-rate.tsx');
const { CashCountCard } = await import('../src/components/cash-count-card.tsx');
const { MisaAmisPreviewPanel, isPreviewPollingPaused } = await import('../src/components/misa-amis-preview-panel.tsx');

function renderVi(node: ReactNode): string {
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('Round 4 Package 5 - @ludy/ui Tabs, DateInput, locale dates, visibility guard & unlock spinner (#8550)', () => {
  beforeEach(() => cache.current.clear());

  it('renders PortalListPage with @ludy/ui <Tabs> slots and ARIA tablist/tab/tabpanel semantics', () => {
    cache.current.setQueryData(['org', 'get'], { role: 'owner' });
    const html = renderVi(<PortalListPage />);
    expect(html).toContain('data-slot="tabs"');
    expect(html).toContain('data-slot="tabs-list"');
    expect(html).toContain('data-slot="tabs-trigger"');
    expect(html).toContain('data-slot="tabs-content"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
  });

  it('renders FinanceCostingPage with @ludy/ui <Tabs> slots and ARIA tablist/tab/tabpanel semantics', () => {
    const sampleCosting: CostingProfitabilityReportOut = {
      month: '2026-10',
      priorMonth: '2026-09',
      legalEntityId: ENTITY_ID,
      regime: 'tt133',
      stockClosePending: false,
      totals: {
        totalRevenue: '100000000',
        totalCogs: '60000000',
        totalGrossProfit: '40000000',
        overallMarginPct: '40.00',
        priorOverallMarginPct: '38.00',
        overallMarginDeltaPct: '2.00',
        lossItemCount: 0,
        thinItemCount: 0,
      },
      bySku: [
        {
          key: 'sku-1',
          code: 'SP01',
          label: 'Cà phê rang xay',
          revenue: '100000000',
          cogs: '60000000',
          grossProfit: '40000000',
          grossMarginPct: '40.00',
          priorGrossMarginPct: '38.00',
          marginDeltaPct: '2.00',
          status: 'healthy',
        },
      ],
      byCustomer: [],
      byChannel: [],
    };
    cache.current.setQueryData(['financeCosting', 'profitability'], sampleCosting);

    const html = renderVi(<FinanceCostingPage />);
    expect(html).toContain('data-slot="tabs"');
    expect(html).toContain('data-slot="tabs-list"');
    expect(html).toContain('data-slot="tabs-trigger"');
    expect(html).toContain('data-slot="tabs-content"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab"');
    expect(html).toContain('role="tabpanel"');
    expect(html).toContain('data-testid="costing-tab-sku"');
    expect(html).toContain('data-testid="costing-table-sku"');
  });

  it('formats purchaseDate and period dates as dd/mm/yyyy via useFormat().date in Form01TndnPage', () => {
    const sampleForm01: Form01TndnContractReport = {
      legalEntityId: ENTITY_ID,
      from: '2026-11-01',
      to: '2026-11-30',
      rowCount: 1,
      totalAmount: '2500000',
      missingSellerInfoCount: 0,
      truncated: false,
      rows: [
        {
          index: 1,
          documentId: '0190a000-0000-7000-8000-000000000077',
          purchaseDate: '2026-11-15',
          sellerName: 'Nguyễn Văn A',
          sellerAddressOrId: '012345678901',
          description: 'Mua nông sản tươi',
          quantity: '10',
          unitPrice: '250000',
          totalAmount: '2500000',
          missingSellerInfo: false,
        },
      ],
    };
    cache.current.setQueryData(['org', 'get'], { name: 'Công ty TNHH Acme' });
    cache.current.setQueryData(['financeTax', 'form01Tndn'], sampleForm01);

    const html = renderVi(<Form01TndnPage />);
    expect(html).toContain('15/11/2026');
    expect(html).toContain('01/11/2026');
    expect(html).toContain('30/11/2026');
    expect(html).not.toContain('>2026-11-15<');
  });

  it('uses DateInput and formats effectiveFrom/period-end dates as dd/mm/yyyy in MarketplaceVatRateCard', () => {
    cache.current.setQueryData(['legalEntities', 'list'], [{ id: ENTITY_ID, name: 'Acme Co', isDefault: true }]);
    cache.current.setQueryData(['marketplace', 'vatRates', 'list'], {
      rows: [{ effectiveFrom: '2026-03-01', method: 'deduction', vatPercent: '8' }],
    });

    const html = renderVi(<MarketplaceVatRateCard role="owner" />);
    expect(html).toContain('01/03/2026');
    expect(html).not.toContain('2026-03-01');
    expect(html).toContain(`form="${NO_FORM}"`);
    expect(html).toContain('inputMode="numeric"');
  });

  it('renders DateInput with dd/mm/yyyy in CashCountCard and MisaAmisPreviewPanel', () => {
    const cashHtml = renderVi(<CashCountCard slug="acme" legalEntityId={ENTITY_ID} ready today={new Date(2026, 10, 5)} />);
    expect(cashHtml).toMatch(/id="cc-date"[^>]*value="05\/11\/2026"/);
    expect(cashHtml).toContain(`form="${NO_FORM}"`);

    const misaHtml = renderVi(<MisaAmisPreviewPanel legalEntityId={ENTITY_ID} />);
    const pickerMatches = misaHtml.match(new RegExp(`form="${NO_FORM}"`, 'g')) ?? [];
    expect(pickerMatches).toHaveLength(2);
  });

  it('pauses MISA preview polling when document.visibilityState is hidden', () => {
    expect(isPreviewPollingPaused({ visibilityState: 'hidden' })).toBe(true);
    expect(isPreviewPollingPaused({ visibilityState: 'visible' })).toBe(false);
    expect(isPreviewPollingPaused(undefined)).toBe(false);
  });

  it('passes loading={unlock.isPending} to the PeriodLockPanel unlock submit Button', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../src/components/period-lock.tsx'), 'utf8');
    expect(source).toMatch(/<Button[^>]*type="submit"[^>]*loading=\{unlock\.isPending\}[^>]*>/);
  });
});
