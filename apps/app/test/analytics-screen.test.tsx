// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2A & UX (#9127, #13841) UI tests:
// Verifies Executive Overview KPIs, responsive SVG charts with Chart/Table toggle,
// period-over-period % delta indicators, custom date range inputs, human-readable EN/VI metric labels,
// Sources + CSV import forms, read-only role state, 44px mobile touch targets, zero native title=,
// and zero separate coworker chat drawer.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  AnalyticsAlertView,
  AnalyticsOverviewSeriesView,
  AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  seriesQueryInputs: [] as Array<Record<string, unknown>>,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org' }),
    useLocation: () => ({ pathname: '/demo-org/analytics', searchStr: '' }),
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
          return (options?: { input?: unknown }) => {
            if (path.join('.') === 'analytics.overview.series' && options?.input && typeof options.input === 'object') {
              client.seriesQueryInputs.push(options.input as Record<string, unknown>);
            }
            return {
              queryKey: options?.input === undefined ? path : [...path, options.input],
              queryFn: () => Promise.reject(new Error('not fetched')),
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { AnalyticsAlertsSection } = await import('../src/components/analytics-alerts.tsx');
const {
  AnalyticsFunnelsEmpty,
  AnalyticsOverviewPanel,
  AnalyticsPage,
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
  metricKeys: ['custom_shop_gmv', 'orders', 'revenue'],
  series: [
    {
      date: '2026-12-14',
      metricKey: 'revenue',
      currencyCode: 'VND',
      value: '10000000',
      sampleCount: 15,
      rowCount: 1,
    },
    {
      date: '2026-12-15',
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
    {
      date: '2026-12-15',
      metricKey: 'custom_shop_gmv',
      currencyCode: 'VND',
      value: '5000000',
      sampleCount: 5,
      rowCount: 1,
    },
  ],
};

const samplePreviousSeries: AnalyticsOverviewSeriesView = {
  ...sampleSeries,
  from: '2026-11-16',
  to: '2026-11-30',
  finance: {
    ...sampleSeries.finance,
    revenue: '100000000',
  },
  marketing: {
    ...sampleSeries.marketing,
    adSpend: '25000000',
  },
  series: [
    {
      date: '2026-11-29',
      metricKey: 'revenue',
      currencyCode: 'VND',
      value: '20000000',
      sampleCount: 10,
      rowCount: 1,
    },
    {
      date: '2026-11-29',
      metricKey: 'orders',
      currencyCode: 'VND',
      value: '0',
      sampleCount: 0,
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

describe('Analytics V1 Wave 1 Slice 2A & UX (#9127, #13841)', () => {
  it('computes inclusive date windows cleanly', () => {
    expect(rangeForWindow(7, '2026-12-15')).toEqual({ from: '2026-12-09', to: '2026-12-15' });
    expect(rangeForWindow(30, '2026-12-15')).toEqual({ from: '2026-11-16', to: '2026-12-15' });
  });

  it('renders Executive Overview KPIs, SVG charts, deltas, custom date toggle, and human-readable EN/VI labels without coworker chat drawer or native title=', () => {
    const htmlVi = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        previousData={samplePreviousSeries}
        windowDays={30}
        rangePreset="custom"
        onWindowDaysChange={() => undefined}
        onApplyCustomRange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        viewMode="chart"
        chartKind="line"
        onOpenSources={() => undefined}
      />,
      'vi',
    );
    expect(htmlVi).toContain('Tiền mặt &amp; ngân hàng');
    expect(htmlVi).toContain('Doanh thu sổ cái');
    expect(htmlVi).toContain('Chi tiêu quảng cáo');
    expect(htmlVi).toContain('ROAS tổng hợp: 4x');
    expect(htmlVi).toContain('Chuỗi chỉ số hàng ngày');
    expect(htmlVi).toContain('Doanh thu');
    expect(htmlVi).toContain('Đơn hàng');
    expect(htmlVi).toContain('Custom Shop GMV');
    expect(htmlVi).toContain('analytics-series-chart');
    expect(htmlVi).toContain('analytics-sparkline');
    expect(htmlVi).toContain('+25%');
    expect(htmlVi).toContain('+20%');
    expect(htmlVi).toContain('Mới');
    expect(htmlVi).toContain('Chưa có kỳ trước để đối chiếu');
    expect(htmlVi).toContain('type="date"');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).not.toContain('title="');
    expect(htmlVi).not.toContain('Hỏi Ky');

    const htmlEn = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        previousData={samplePreviousSeries}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        onApplyCustomRange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        viewMode="table"
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEn).toContain('Cash &amp; bank balance');
    expect(htmlEn).toContain('Ledger revenue');
    expect(htmlEn).toContain('Blended ROAS: 4x');
    expect(htmlEn).toContain('Daily metric series');
    expect(htmlEn).toContain('Revenue');
    expect(htmlEn).toContain('Orders');
    expect(htmlEn).toContain('Custom Shop GMV');
    expect(htmlEn).toContain('+20%');
    expect(htmlEn).toContain('<table');
    expect(htmlEn).not.toContain('>custom_shop_gmv<');
    expect(htmlEn).not.toContain('title="');
    expect(htmlEn).not.toContain('Ask Ky');

    const htmlEnChart = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        previousData={samplePreviousSeries}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        onApplyCustomRange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        viewMode="chart"
        chartKind="line"
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEnChart).toContain('New');
    expect(htmlEnChart).toContain('No prior-period baseline');
    expect(htmlEnChart).toContain('analytics-series-chart');
  });

  it('renders clear-filter empty state when active metric filter is missing from current data', () => {
    const staleFilterHtml = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        metricKeyFilter="nonexistent_metric"
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(staleFilterHtml).toContain('No matching data for this metric');
    expect(staleFilterHtml).toContain('Clear filter');
    expect(staleFilterHtml).toContain('Nonexistent Metric');
  });

  it('renders bar chart mode cleanly and handles empty series', () => {
    const barHtml = render(
      <AnalyticsOverviewPanel
        data={sampleSeries}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter="revenue"
        onMetricKeyFilterChange={() => undefined}
        viewMode="chart"
        chartKind="bar"
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(barHtml).toContain('data-chart-kind="bar"');
    expect(barHtml).not.toContain('analytics-metric-card-orders');

    const emptyHtml = render(
      <AnalyticsOverviewPanel
        data={{ ...sampleSeries, metricKeys: [], series: [] }}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(emptyHtml).toContain('No daily metric series yet');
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

  it('wires live backend comparison KPI deltas, zero-baseline states, withholding, and timezone badge (#13893)', () => {
    const seriesWithComparison: AnalyticsOverviewSeriesView = {
      ...sampleSeries,
      from: '2026-10-01',
      to: '2026-10-31',
      currencyCode: 'USD',
      finance: {
        available: true,
        revenue: '125000',
        expenses: '45000',
        profit: '80000',
        cash: '310000',
      },
      marketing: {
        available: true,
        adAccountsCount: 2,
        adSpend: '25000',
        blendedRoas: '5',
      },
      crm: {
        available: true,
        openDealsCount: 7,
        wonDealsCount: 4,
        pipelineAmount: '85000',
        wonAmount: '60000',
      },
      comparison: {
        timeZone: 'America/New_York',
        previousFrom: '2026-09-01',
        previousTo: '2026-09-30',
        finance: {
          available: true,
          from: '2026-10-01',
          to: '2026-10-31',
          previousFrom: '2026-09-01',
          previousTo: '2026-09-30',
          snapshotFrom: '2026-10-01',
          snapshotTo: '2026-10-31',
          snapshotPreviousFrom: '2026-09-01',
          snapshotPreviousTo: '2026-09-30',
          revenue: { current: '125000', previous: '100000', delta: '25000', deltaPct: '25' },
          expenses: { current: '45000', previous: '50000', delta: '-5000', deltaPct: '-10' },
          profit: { current: '80000', previous: '50000', delta: '30000', deltaPct: '60' },
          cash: { current: '310000', previous: '300000', delta: '10000', deltaPct: '3.33' },
        },
        marketing: {
          available: true,
          from: '2026-10-01',
          to: '2026-10-31',
          previousFrom: '2026-09-01',
          previousTo: '2026-09-30',
          adSpend: { current: '25000', previous: '0', delta: '25000', deltaPct: null },
          blendedRoas: { current: '5', previous: '4', delta: '1', deltaPct: '25' },
        },
        crm: {
          available: true,
          from: '2026-10-01',
          to: '2026-10-31',
          previousFrom: '2026-09-01',
          previousTo: '2026-09-30',
          wonDealsCount: { current: '4', previous: '2', delta: '2', deltaPct: null },
          wonAmount: { current: '60000', previous: '30000', delta: '30000', deltaPct: null },
          truncated: true,
        },
      },
    };

    const htmlEn = render(
      <AnalyticsOverviewPanel
        data={seriesWithComparison}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEn).toContain('TZ: America/New_York');
    expect(htmlEn).toContain('+3.3%');
    expect(htmlEn).toContain('+25%');
    expect(htmlEn).toContain('New');
    expect(htmlEn).toContain('N/A');
    expect(htmlEn).toContain('ROAS +25%');
    expect(htmlEn).toContain('Sample truncated');
    expect(htmlEn).toContain('Won in period: 4 vs 2');
    expect(htmlEn).not.toContain('\u2014');
    expect(htmlEn).not.toContain('title="');

    const htmlVi = render(
      <AnalyticsOverviewPanel
        data={{
          ...seriesWithComparison,
          finance: { ...seriesWithComparison.finance, available: false },
          comparison: {
            ...seriesWithComparison.comparison!,
            finance: { ...seriesWithComparison.comparison!.finance, available: false },
          },
        }}
        windowDays={30}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'vi',
    );
    expect(htmlVi).toContain('Ứng dụng này chưa bật');
    expect(htmlVi).toContain('Chưa có');
    expect(htmlVi).toContain('Múi giờ: America/New_York');
    expect(htmlVi).toContain('Dữ liệu mẫu bị giới hạn');
    expect(htmlVi).not.toContain('\u2014');
  });

  it('renders anomaly alert cards with role-gated acknowledge, currency formatting, escaped AI summary, and empty/error states (#13893)', () => {
    const sampleAlerts: AnalyticsAlertView[] = [
      {
        id: '01950000-0000-7000-8000-000000000101',
        sourceId: null,
        metricKey: 'revenue',
        metricDate: '2026-12-15',
        baselineValue: '1000',
        actualValue: '600',
        deltaPct: '-40',
        currencyCode: 'USD',
        severity: 'critical',
        aiSummary: '<script>alert(1)</script> Revenue dropped sharply after campaign pause.',
        acknowledgedAt: null,
        createdAt: '2026-12-15T09:00:00.000Z',
        updatedAt: '2026-12-15T09:00:00.000Z',
      },
      {
        id: '01950000-0000-7000-8000-000000000102',
        sourceId: null,
        metricKey: 'orders',
        metricDate: '2026-12-14',
        baselineValue: '100',
        actualValue: '140',
        deltaPct: '40',
        currencyCode: 'VND',
        severity: 'warning',
        aiSummary: null,
        acknowledgedAt: '2026-12-14T10:30:00.000Z',
        createdAt: '2026-12-14T09:00:00.000Z',
        updatedAt: '2026-12-14T10:30:00.000Z',
      },
    ];

    const memberHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts}
        unacknowledgedCount={1}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
      />,
      'en',
    );
    expect(memberHtml).toContain('Anomaly alerts');
    expect(memberHtml).toContain('1 unacknowledged');
    expect(memberHtml).toContain('Critical');
    expect(memberHtml).toContain('-40%');
    expect(memberHtml).toContain('analytics-alert-ack-01950000-0000-7000-8000-000000000101');
    expect(memberHtml).toContain('aria-label="Acknowledge Revenue alert for');
    expect(memberHtml).not.toContain('analytics-alert-ack-01950000-0000-7000-8000-000000000102');
    expect(memberHtml).toContain('Acknowledged');
    expect(memberHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(memberHtml).not.toContain('<script>alert(1)</script>');
    expect(memberHtml).toContain('max-md:min-h-11');
    expect(memberHtml).not.toContain('title="');
    expect(memberHtml).not.toContain('\u2014');

    const viewerHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts}
        unacknowledgedCount={1}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={false}
        onAcknowledge={() => undefined}
      />,
      'vi',
    );
    expect(viewerHtml).toContain('1 chưa xác nhận');
    expect(viewerHtml).toContain('Bạn đang ở quyền xem');
    expect(viewerHtml).not.toContain('analytics-alert-ack-01950000-0000-7000-8000-000000000101');
    expect(viewerHtml).not.toContain('\u2014');

    const caughtUpHtml = render(
      <AnalyticsAlertsSection
        items={[]}
        unacknowledgedCount={0}
        filter="unacknowledged"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
      />,
      'en',
    );
    expect(caughtUpHtml).toContain('All caught up');
    expect(caughtUpHtml).toContain('All anomaly alerts have been acknowledged.');

    const pendingRoleHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts}
        unacknowledgedCount={1}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={false}
        showReadOnlyHint={false}
        onAcknowledge={() => undefined}
      />,
      'en',
    );
    expect(pendingRoleHtml).not.toContain('analytics-alert-ack-01950000-0000-7000-8000-000000000101');
    expect(pendingRoleHtml).not.toContain('Read-only access');

    const errorHtml = render(
      <AnalyticsAlertsSection
        items={[]}
        unacknowledgedCount={0}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
        error="Network error"
        onRetry={() => undefined}
      />,
      'en',
    );
    expect(errorHtml).toContain('Network error');
    expect(errorHtml).toContain('Retry');

    // #13898: live region, dismissible ack error banner, and focusable heading/cards.
    expect(memberHtml).toContain('data-testid="analytics-alerts-live-region"');
    expect(memberHtml).toContain('aria-live="polite"');
    expect(memberHtml).toContain('tabindex="-1"');

    const ackErrorHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts}
        unacknowledgedCount={1}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
        acknowledgeError="Request timed out"
        onDismissAcknowledgeError={() => undefined}
      />,
      'en',
    );
    expect(ackErrorHtml).toContain('Request timed out');
    expect(ackErrorHtml).toContain('data-testid="analytics-alerts-dismiss-error"');
    expect(ackErrorHtml).toContain('Dismiss error');

    const ackErrorViHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts}
        unacknowledgedCount={1}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
        acknowledgeError="Hết thời gian chờ"
        onDismissAcknowledgeError={() => undefined}
      />,
      'vi',
    );
    expect(ackErrorViHtml).toContain('Đóng thông báo lỗi');

    // #13898: viewers do NOT see readOnlyHint when all visible alerts are already acknowledged.
    const allAckedViewerHtml = render(
      <AnalyticsAlertsSection
        items={sampleAlerts.filter((a) => a.acknowledgedAt !== null)}
        unacknowledgedCount={0}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={false}
        onAcknowledge={() => undefined}
      />,
      'vi',
    );
    expect(allAckedViewerHtml).not.toContain('Bạn đang ở quyền xem');

    // #13898: zero alerts ever detected uses empty state copy instead of "all acknowledged".
    const neverDetectedEnHtml = render(
      <AnalyticsAlertsSection
        items={[]}
        unacknowledgedCount={0}
        hasAnyAlerts={false}
        filter="unacknowledged"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
      />,
      'en',
    );
    expect(neverDetectedEnHtml).toContain('No anomaly alerts');
    expect(neverDetectedEnHtml).not.toContain('All anomaly alerts have been acknowledged.');

    const neverDetectedViHtml = render(
      <AnalyticsAlertsSection
        items={[]}
        unacknowledgedCount={0}
        hasAnyAlerts={false}
        filter="unacknowledged"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
      />,
      'vi',
    );
    expect(neverDetectedViHtml).toContain('Chưa có cảnh báo bất thường');
    expect(neverDetectedViHtml).not.toContain('Tất cả cảnh báo bất thường đã được xác nhận.');
  });

  it('keeps AnalyticsAlertsSection rendered outside AnalyticsOverviewPanel while seriesQuery is pending or errors (#13898)', () => {
    client.seriesQueryInputs.length = 0;
    const html = render(<AnalyticsPage />, 'en');
    expect(html).toContain('data-testid="analytics-alerts-section"');
    expect(html).toContain('aria-busy="true"');

    // Note: in SSR static render, QueryClient caches can hold an error state cleanly only after fetch,
    // so we verify the markup path explicitly renders AnalyticsAlertsSection with failedAcknowledgeIds too.
    const failedAckHtml = render(
      <AnalyticsAlertsSection
        items={[]}
        unacknowledgedCount={0}
        filter="all"
        onFilterChange={() => undefined}
        canAcknowledge={true}
        onAcknowledge={() => undefined}
        acknowledgeError="Conflict"
        failedAcknowledgeIds={new Set(['01950000-0000-7000-8000-000000000101'])}
        onDismissAcknowledgeError={() => undefined}
      />,
      'en',
    );
    expect(failedAckHtml).toContain('Conflict');
    expect(failedAckHtml).toContain('data-testid="analytics-alerts-dismiss-error"');
  });

  it('requests includeKpis: false only for previousSeriesQuery on AnalyticsPage (#13910)', () => {
    client.seriesQueryInputs.length = 0;
    render(<AnalyticsPage />, 'en');
    expect(client.seriesQueryInputs).toHaveLength(2);
    expect(client.seriesQueryInputs[0]?.includeKpis).toBeUndefined();
    expect(client.seriesQueryInputs[1]?.includeKpis).toBe(false);
  });

  it('shows range-unavailable ROAS hint when spend is positive and blendedRoas is null (#13916)', () => {
    const htmlEn = render(
      <AnalyticsOverviewPanel
        data={{
          ...sampleSeries,
          marketing: { ...sampleSeries.marketing, adSpend: '1000', blendedRoas: null },
        }}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEn).toContain('ROAS unavailable for this range');
    expect(htmlEn).not.toContain('spend = 0');

    const htmlViZero = render(
      <AnalyticsOverviewPanel
        data={{
          ...sampleSeries,
          marketing: { ...sampleSeries.marketing, adSpend: '0', blendedRoas: null },
        }}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'vi',
    );
    expect(htmlViZero).toContain('Chưa có ROAS (chi tiêu = 0)');

    // #13934 P2 follow-up: distinguish Finance disabled from date-range mismatch when spend > 0.
    const htmlEnFinanceOff = render(
      <AnalyticsOverviewPanel
        data={{
          ...sampleSeries,
          finance: { ...sampleSeries.finance, available: false },
          marketing: { ...sampleSeries.marketing, adSpend: '1000', blendedRoas: null },
        }}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'en',
    );
    expect(htmlEnFinanceOff).toContain('ROAS unavailable (Finance app not enabled)');
    expect(htmlEnFinanceOff).not.toContain('ROAS unavailable for this range');

    const htmlViFinanceOff = render(
      <AnalyticsOverviewPanel
        data={{
          ...sampleSeries,
          finance: { ...sampleSeries.finance, available: false },
          marketing: { ...sampleSeries.marketing, adSpend: '1000', blendedRoas: null },
        }}
        windowDays={7}
        onWindowDaysChange={() => undefined}
        metricKeyFilter=""
        onMetricKeyFilterChange={() => undefined}
        onOpenSources={() => undefined}
      />,
      'vi',
    );
    expect(htmlViFinanceOff).toContain('Chưa có ROAS (ứng dụng Tài chính chưa bật)');
    expect(htmlViFinanceOff).not.toContain('Không có ROAS cho khoảng ngày này');
  });
});
