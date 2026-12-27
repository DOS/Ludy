// SPDX-License-Identifier: AGPL-3.0-only
// Frontend UI & i18n parity tests for Cross-Channel Attribution and UTM-to-Revenue Funnel Report (#12390, Wave F4):
// - Deep VI/EN key parity for reports.attribution.*, aiMeter.features.crm_attribution_brief, commands.crm.attribution.*.
// - Strictly uses {marketing} placeholder (never literal "Uy"), zero em/en dashes, zero "Hỏi Uy" / "Ask Uy" chat triggers.
// - SSR render verification for owner (brief button visible, multi-currency funnel rows) vs viewer (read-only notice, no trigger).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AttributionReport } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

function collectLeafKeys(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectLeafKeys(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function collectLeafValues(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (!node || typeof node !== 'object') return [];
  return Object.values(node as Record<string, unknown>).flatMap((v) => collectLeafValues(v));
}

let mockedRole: 'owner' | 'viewer' = 'owner';
let mockedReport: AttributionReport | undefined;

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: unknown; [k: string]: unknown }) => (
    <a data-to={String(rest.to ?? '')}>{children as string}</a>
  ),
}));
vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    org: {
      get: {
        queryOptions: () => ({
          queryKey: ['org', 'get', mockedRole],
          queryFn: async () => ({ role: mockedRole }),
          initialData: { role: mockedRole },
        }),
      },
    },
    crm: {
      attribution: {
        report: {
          queryOptions: ({ input }: { input: unknown }) => ({
            queryKey: ['crm', 'attribution', 'report', input],
            queryFn: async () => mockedReport,
            initialData: mockedReport,
          }),
        },
      },
    },
  },
  client: {
    crm: {
      attribution: {
        brief: vi.fn(),
      },
    },
  },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock('../src/lib/coworker-names.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/lib/coworker-names.ts')>();
  return { ...original, useCoworkerNames: () => original.DEFAULT_COWORKER_NAMES };
});

const { AttributionReportPanel } = await import('../src/components/attribution-report-panel.tsx');

const SAMPLE_REPORT: AttributionReport = {
  days: 30,
  model: 'first',
  from: '2027-01-01',
  to: '2027-01-31',
  hasConnectedAds: true,
  truncated: false,
  totals: {
    leads: 15,
    deals: 6,
    wonDeals: 3,
    conversionPct: '20.0',
    revenueByCurrency: [
      { currency: 'VND', revenue: '30000000', wonDeals: 2 },
      { currency: 'USD', revenue: '1200.00', wonDeals: 1 },
    ],
    adSpendByCurrency: [{ currency: 'VND', spend: '10000000' }],
  },
  rows: [
    {
      sourceKind: 'landing_page',
      utmSource: 'facebook',
      utmMedium: 'cpc',
      utmCampaign: 'tet_2027',
      leads: 10,
      deals: 4,
      wonDeals: 2,
      conversionPct: '20.0',
      revenueByCurrency: [{ currency: 'VND', revenue: '30000000', wonDeals: 2 }],
      adSpendByCurrency: [{ currency: 'VND', spend: '10000000' }],
      roasByCurrency: [{ currency: 'VND', roas: '3.00' }],
    },
    {
      sourceKind: 'booking',
      utmSource: 'google',
      utmMedium: 'organic',
      utmCampaign: null,
      leads: 5,
      deals: 2,
      wonDeals: 1,
      conversionPct: '20.0',
      revenueByCurrency: [{ currency: 'USD', revenue: '1200.00', wonDeals: 1 }],
      adSpendByCurrency: [],
      roasByCurrency: [],
    },
  ],
};

function renderPanel(locale: 'vi' | 'en') {
  setActiveLocale(locale);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <AttributionReportPanel slug="acme" />
        </IntlProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const RUNNER_TZ = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Asia/Ho_Chi_Minh';
});
afterAll(() => {
  if (RUNNER_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = RUNNER_TZ;
});

describe('Cross-Channel Attribution UI & i18n (#12390)', () => {
  it('maintains deep VI/EN key parity, {marketing} placeholder discipline, and zero coworker chat triggers', () => {
    expect(collectLeafKeys(viMessages.reports.attribution)).toEqual(collectLeafKeys(en.reports.attribution));
    expect(collectLeafKeys(viMessages.commands.crm.attribution)).toEqual(collectLeafKeys(en.commands.crm.attribution));
    expect(viMessages.aiMeter.features.crm_attribution_brief).toContain('{marketing}');
    expect(en.aiMeter.features.crm_attribution_brief).toContain('{marketing}');

    const allStrings = [
      ...collectLeafValues(viMessages.reports.attribution),
      ...collectLeafValues(en.reports.attribution),
      ...collectLeafValues(viMessages.commands.crm.attribution),
      ...collectLeafValues(en.commands.crm.attribution),
      viMessages.aiMeter.features.crm_attribution_brief,
      en.aiMeter.features.crm_attribution_brief,
    ];
    for (const s of allStrings) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
      expect(s).not.toMatch(/\bUy\b/);
    }
  });

  it('renders multi-currency funnel rows, ROAS, and Uy brief trigger for owner without coworker chat buttons', () => {
    mockedRole = 'owner';
    mockedReport = SAMPLE_REPORT;
    const html = renderPanel('vi');
    expect(html).toContain('Nguồn khách &amp; ROI');
    expect(html).toContain('tet_2027');
    expect(html).toContain('3.00x (VND)');
    expect(html).toContain('attribution-brief-generate');
    expect(html).not.toContain('Hỏi Uy');
    expect(html).not.toContain('attribution-brief-viewer-notice');
  });

  it('hides the paid AI brief button and displays a read-only viewer notice for viewers', () => {
    mockedRole = 'viewer';
    mockedReport = SAMPLE_REPORT;
    const html = renderPanel('en');
    expect(html).toContain('Sources &amp; ROI');
    expect(html).toContain('attribution-brief-viewer-notice');
    expect(html).not.toContain('attribution-brief-generate');
    expect(html).not.toContain('Ask Uy');
  });

  it('renders zero-setup empty state when no touches exist yet', () => {
    mockedRole = 'owner';
    mockedReport = {
      days: 30,
      model: 'first',
      from: '2027-01-01',
      to: '2027-01-31',
      hasConnectedAds: false,
      truncated: false,
      totals: {
        leads: 0,
        deals: 0,
        wonDeals: 0,
        conversionPct: '0.0',
        revenueByCurrency: [],
        adSpendByCurrency: [],
      },
      rows: [],
    };
    const html = renderPanel('vi');
    expect(html).toContain('Chưa có dữ liệu nguồn khách trong giai đoạn này');
  });
});
