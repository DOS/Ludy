// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2A UI tests (issue #9127, docs/plan/analytics-v1.md):
// Verifies Executive Overview KPIs, daily metric series table, Sources + CSV import forms,
// read-only role state, 44px mobile touch targets, VI/EN i18n parity, and zero separate coworker chat drawer.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { AnalyticsOverviewSeriesView, AnalyticsSourceView } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org' }),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const {
  AnalyticsFunnelsEmpty,
  AnalyticsOverviewPanel,
  AnalyticsSavedViewsEmpty,
  AnalyticsSourcesPanel,
  rangeForWindow,
} = await import('../src/routes/analytics.tsx');

function render(node: ReactNode, locale: 'en' | 'vi' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const sampleSeries: AnalyticsOverviewSeriesView = {
  from: '2026-12-01',
  to: '2026-12-15',
  currencyCode: 'VND',
  sources: { total: 2, active: 2 },
  finance: {
    available: true,
    revenue: '120000000',
    expenses: '45000000',
    profit: '75000000',
    cash: '310000000',
  },
  crm: {
    available: true,
    openDealsCount: 7,
    wonDealsCount: 4,
    pipelineAmount: '85000000',
    wonAmount: '60000000',
  },
  marketing: {
    available: true,
    adAccountsCount: 2,
    adSpend: '30000000',
    blendedRoas: '4',
  },
  alerts: { unacknowledgedCount: 0 },
  metricKeys: ['orders', 'revenue'],
  series: [
    {
      date: '2026-12-14',
      metricKey: 'revenue',
      currencyCode: 'VND',
      value: '15000000',
      sampleCount: 20,
      rowCount: 2,
    },
    {
      date: '2026-12-15',
      metricKey: 'orders',
      currencyCode: 'VND',
      value: '18',
      sampleCount: 18,
      rowCount: 1,
    },
  ],
};

const sampleSource: AnalyticsSourceView = {
  id: '01950000-0000-7000-8000-000000000001',
  kind: 'csv',
  layer: 'fallback',
  name: 'Shopee Revenue CSV',
  status: 'active',
  refreshCadence: 'daily',
  configJson: {},
  lastSyncedAt: '2026-12-15T08:00:00.000Z',
  lastError: null,
  createdBy: '01950000-0000-7000-8000-000000000002',
  createdAt: '2026-12-10T08:00:00.000Z',
  updatedAt: '2026-12-15T08:00:00.000Z',
};

describe('Analytics V1 Wave 1 Slice 2A screen (#9127)', () => {
  it('computes inclusive date windows cleanly', () => {
    expect(rangeForWindow(7, '2026-12-15')).toEqual({ from: '2026-12-09', to: '2026-12-15' });
    expect(rangeForWindow(30, '2026-12-15')).toEqual({ from: '2026-11-16', to: '2026-12-15' });
  });

  it('renders Executive Overview KPIs and daily metric series in Vietnamese and English with 44px mobile targets and no coworker chat drawer', () => {
    const htmlVi = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'vi',
    );
    expect(htmlVi).toContain('Tiền mặt &amp; ngân hàng');
    expect(htmlVi).toContain('Doanh thu sổ cái');
    expect(htmlVi).toContain('Chi tiêu quảng cáo');
    expect(htmlVi).toContain('ROAS tổng hợp: 4x');
    expect(htmlVi).toContain('Chuỗi chỉ số hàng ngày');
    expect(htmlVi).toContain('revenue');
    expect(htmlVi).toContain('orders');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).not.toContain('Hỏi Ky');

    const htmlEn = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEn).toContain('Cash &amp; bank balance');
    expect(htmlEn).toContain('Ledger revenue');
    expect(htmlEn).toContain('Blended ROAS: 4x');
    expect(htmlEn).toContain('Daily metric series');
    expect(htmlEn).not.toContain('Ask Ky');
  });

  it('renders Sources list, create form, and CSV import for managers, and read-only notice for viewers', () => {
    const managerHtml = render(
      <AnalyticsSourcesPanel
        sources={[sampleSource]}
        canManage={true}
        onCreateSource={() => undefined}
        isCreating={false}
        createError={null}
        createdName={null}
        onImportCsv={() => undefined}
        isImporting={false}
        importError={null}
        importResult={{
          sourceId: sampleSource.id,
          rowsProcessed: 10,
          rowsUpserted: 8,
          metricKeys: ['revenue'],
          dateRange: { from: '2026-12-01', to: '2026-12-10' },
        }}
      />,
      'en',
    );
    expect(managerHtml).toContain('Ludy Internal (Finance, CRM, Marketing)');
    expect(managerHtml).toContain('Shopee Revenue CSV');
    expect(managerHtml).toContain('Add a data source');
    expect(managerHtml).toContain('Import daily metrics from CSV');
    expect(managerHtml).toContain('Processed 10 rows and upserted 8 records');

    const viewerHtml = render(
      <AnalyticsSourcesPanel
        sources={[sampleSource]}
        canManage={false}
        onCreateSource={() => undefined}
        isCreating={false}
        createError={null}
        createdName={null}
        onImportCsv={() => undefined}
        isImporting={false}
        importError={null}
        importResult={null}
      />,
      'vi',
    );
    expect(viewerHtml).toContain('Bạn đang ở quyền xem');
    expect(viewerHtml).not.toContain('Thêm nguồn dữ liệu mới');
  });

  it('renders Funnels & Retention and Saved Views empty states in VI and EN', () => {
    const funnelsVi = render(<AnalyticsFunnelsEmpty onOpenSources={() => undefined} />, 'vi');
    expect(funnelsVi).toContain('Phễu chuyển đổi');
    expect(funnelsVi).toContain('D1/D7/D30');

    const savedEn = render(<AnalyticsSavedViewsEmpty onOpenOverview={() => undefined} />, 'en');
    expect(savedEn).toContain('No saved views yet');
    expect(savedEn).toContain('Back to Overview');
  });
});
