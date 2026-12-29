// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for VN Tax Compliance & Balance Flux panel (Wave 33-4, Refs #13541):
// - Pure helpers: severity counts, severity/search filtering, decimal.js balance flux rows,
//   exact unusual-entry delta, percent formatting, and bitemporal legal citation resolution.
// - SSR renders in VI and EN: compliance alerts with severity badges + legal citation buttons,
//   responsive desktop <table> and mobile stacked cards (375px), unusual-entry mark-reviewed gating
//   (owner/admin/member visible, viewer hidden), loading/empty/error states, and Global org gating.
// - DESIGN.md 1.1: zero "Hỏi Ly" / "Ask Ly" / "Nhờ Ly" buttons, zero chat drawers.
// - Accessibility & copy parity: min-h-11 touch targets, 1:1 en/vi parity, zero em dashes.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  FinanceExpenseVariance,
  FinanceUnusualEntries,
  TaxRiskAuditOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  SERVER_FINDING_CODE_ALIASES,
  buildBalanceFluxRows,
  computeDecimalDelta,
  countFindingsBySeverity,
  filterComplianceFindings,
  formatFluxPercent,
  resolveComplianceCitationDate,
  resolveComplianceCitationId,
} from '../src/lib/vn-compliance-flux.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationKey: path,
            mutationFn: () => Promise.reject(new Error('not executed')),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ENTITY_ID, entities: [{ id: ENTITY_ID, kind: 'company' }] }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

const { VnComplianceFluxPanel } = await import('../src/components/finance/vn-compliance-flux-panel.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');
const { COWORKERS } = await import('../src/i18n/brand.ts');

const ENTITY_ID = '0190a000-0000-7000-8000-0000000000e1';
const ENTRY_ID = '0190a000-0000-7000-8000-000000000301';
const TODAY = '2026-12-20';

const SAMPLE_AUDIT: TaxRiskAuditOut = {
  month: '2026-11',
  legalEntityId: ENTITY_ID,
  regime: 'tt133',
  score: 26,
  riskBand: 'needs_review',
  counts: { high: 1, medium: 1, low: 1, hardBlockers: 1 },
  pairs: [],
  findings: [
    {
      pair: 'cash_threshold_unusual',
      code: 'cash_voucher_above_threshold',
      severity: 'high',
      hardBlocker: true,
      count: 2,
      amount: '15000000',
      legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
      asOfDate: '2026-11-18',
    },
    {
      pair: 'invoices_vat',
      code: 'portal_invoice_mismatch',
      severity: 'medium',
      hardBlocker: false,
      count: 1,
      amount: '2500000',
    },
    {
      pair: 'bank_cash_arap',
      code: 'open_staff_advances_141',
      severity: 'low',
      hardBlocker: false,
      count: 3,
      amount: null,
    },
  ],
};

const SAMPLE_VARIANCE: FinanceExpenseVariance = {
  month: '2026-11',
  legalEntityId: ENTITY_ID,
  regime: 'tt133',
  chartVersion: 'tt133-2016',
  thresholds: { amount: '5000000', percent: '30' },
  booksStart: '2026-01-01',
  previousMonth: '2026-10',
  averageMonths: ['2026-08', '2026-09', '2026-10'],
  missing: { previous: false, average: false },
  empty: false,
  moreFlagged: 0,
  lines: [
    {
      code: '6422',
      name: 'Chi phí quản lý doanh nghiệp',
      amount: '42000000',
      previous: {
        basis: '28000000',
        change: '14000000',
        percent: '50.0',
        flagged: true,
      },
      average: {
        basis: '30000000',
        change: '12000000',
        percent: '40.0',
        flagged: true,
      },
      direction: 'up',
      against: 'previous',
      isNew: false,
      vouchers: 6,
      contributors: [],
    },
    {
      code: '6421',
      name: 'Chi phí bán hàng',
      amount: '9000000',
      previous: {
        basis: '0',
        change: '9000000',
        percent: null,
        flagged: true,
      },
      average: {
        basis: '0',
        change: '9000000',
        percent: null,
        flagged: true,
      },
      direction: 'up',
      against: 'previous',
      isNew: true,
      vouchers: 2,
      contributors: [],
    },
  ],
};

const SAMPLE_UNUSUAL: FinanceUnusualEntries = {
  month: '2026-11',
  legalEntityId: ENTITY_ID,
  regime: 'tt133',
  chartVersion: 'tt133-2016',
  thresholds: {
    amountFactor: 3,
    amountMinDiff: '5000000',
    madFactor: 5,
    historyMonths: 6,
    minHistory: 6,
    offDayMinAmount: '10000000',
  },
  historyFrom: '2026-05-01',
  empty: false,
  moreHits: 0,
  reviewed: 2,
  reviewedHits: [],
  hits: [
    {
      rule: 'amount_outlier',
      entryId: ENTRY_ID,
      entryDate: '2026-11-15',
      sourceKind: 'invoice',
      description: 'Hóa đơn dịch vụ quảng cáo bất thường',
      amount: '24000000',
      partyId: null,
      partyName: 'Công ty ABC',
      accountCode: '6421',
      accountName: 'Chi phí bán hàng',
      groupAmount: '24000000',
      usual: '6000000',
      historyCount: 8,
      ratio: '4.0',
      direction: 'high',
      basis: null,
      day: null,
      control: null,
      invoiceNumber: null,
      otherEntryId: null,
      otherEntryDate: null,
    },
  ],
};

async function renderPanel(opts: {
  locale?: 'vi' | 'en';
  slug?: string;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  countryCode?: string;
  localizationPack?: 'vietnam' | 'global';
  isGlobalOrg?: boolean;
  audit?: TaxRiskAuditOut | null;
  variance?: FinanceExpenseVariance | null;
  unusual?: FinanceUnusualEntries | null;
}) {
  const locale = opts.locale ?? 'vi';
  const slug = opts.slug ?? 'acme';
  const pack = opts.localizationPack ?? (opts.isGlobalOrg ? 'global' : 'vietnam');
  cache.current.clear();
  cache.current.setQueryData(['org', 'get'], {
    slug,
    role: opts.role ?? 'owner',
    baseCurrency: pack === 'global' ? 'USD' : 'VND',
    countryCode: opts.countryCode ?? (pack === 'global' ? 'US' : 'VN'),
    localizationPack: pack,
    permissions: [],
  });
  if (opts.audit !== null) {
    cache.current.setQueryData(['financeMonthEnd', 'crossAudit'], opts.audit ?? SAMPLE_AUDIT);
  }
  if (opts.variance !== null) {
    cache.current.setQueryData(['financeExpenseVariance', 'get'], opts.variance ?? SAMPLE_VARIANCE);
  }
  if (opts.unusual !== null) {
    cache.current.setQueryData(['financeUnusualEntries', 'get'], opts.unusual ?? SAMPLE_UNUSUAL);
  }

  const rootRoute = createRootRoute({
    component: () => (
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <QueryClientProvider client={cache.current}>
          <VnComplianceFluxPanel
            slug={slug}
            isGlobalOrg={opts.isGlobalOrg ?? false}
            today={TODAY}
          />
        </QueryClientProvider>
      </IntlProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

function flatKeys(node: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...flatKeys(v as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

describe('vn-compliance-flux pure helpers (#13541)', () => {
  it('counts and filters compliance findings deterministically by severity and query', () => {
    expect(countFindingsBySeverity(SAMPLE_AUDIT.findings)).toEqual({
      all: 3,
      high: 1,
      medium: 1,
      low: 1,
    });
    expect(filterComplianceFindings(SAMPLE_AUDIT.findings, 'high').map((f) => f.code)).toEqual([
      'cash_voucher_above_threshold',
    ]);
    expect(filterComplianceFindings(SAMPLE_AUDIT.findings, 'all', '181-2025', '2026-11').map((f) => f.code)).toEqual([
      'cash_voucher_above_threshold',
    ]);
    expect(filterComplianceFindings(SAMPLE_AUDIT.findings, 'all', '181/2025', '2026-11').map((f) => f.code)).toEqual([
      'cash_voucher_above_threshold',
    ]);
    expect(filterComplianceFindings(SAMPLE_AUDIT.findings, 'all', 'Điều 26', '2026-11').map((f) => f.code)).toEqual([
      'cash_voucher_above_threshold',
    ]);
  });

  it('maps every aliased server tax-risk code and payroll payable code to localized EN/VI copy', () => {
    const enCodes = en.financeMonthEndHub.crossAudit.findingCodes as Record<string, string>;
    const viCodes = viMessages.financeMonthEndHub.crossAudit.findingCodes as Record<string, string>;
    for (const [serverCode, i18nKey] of Object.entries(SERVER_FINDING_CODE_ALIASES)) {
      expect(enCodes[i18nKey], `en missing ${serverCode} -> ${i18nKey}`).toBeTruthy();
      expect(viCodes[i18nKey], `vi missing ${serverCode} -> ${i18nKey}`).toBeTruthy();
    }
    expect(en.vnComplianceFlux.findingCodes.payroll_334_unpaid_balance).toContain('334');
    expect(viMessages.vnComplianceFlux.findingCodes.payroll_334_unpaid_balance).toContain('334');
    expect(en.vnComplianceFlux.findingCodes.payroll_338_outstanding_payable).toContain('338');
    expect(viMessages.vnComplianceFlux.findingCodes.payroll_338_outstanding_payable).toContain('338');
  });

  it('builds exact decimal.js balance flux rows and unusual deltas without float drift', () => {
    const rows = buildBalanceFluxRows(SAMPLE_VARIANCE);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      code: '6422',
      prior: '28000000',
      current: '42000000',
      delta: '14000000',
      percent: '50.0',
      direction: 'up',
      isNew: false,
    });
    expect(computeDecimalDelta('0.3', '0.1')).toBe('0.2');
    expect(computeDecimalDelta('24000000', '6000000')).toBe('18000000');
    expect(computeDecimalDelta('24000000', null)).toBeNull();
    expect(formatFluxPercent('50.0', 'up', 'vi')).toBe('+50,0%');
    expect(formatFluxPercent('12.5', 'down', 'en')).toBe('-12.5%');
    expect(formatFluxPercent('0.0', 'up', 'vi')).toBe('0,0%');
    expect(formatFluxPercent('5.0', 'flat', 'en')).toBe('5.0%');
    expect(formatFluxPercent(null, 'up', 'vi')).toBeNull();

    // Basis mismatch guard: when against === 'average' has opposite sign from previous-month delta,
    // direction and isNew must still match the previous-month columns shown in the table.
    const mixedRows = buildBalanceFluxRows({
      lines: [
        {
          code: '6422',
          name: 'Admin',
          amount: '20000000',
          previous: { basis: '10000000', change: '10000000', percent: '100.0', flagged: true },
          average: { basis: '40000000', change: '-20000000', percent: '50.0', flagged: true },
          direction: 'down',
          against: 'average',
          isNew: false,
          vouchers: 4,
          contributors: [],
        },
      ],
    });
    expect(mixedRows[0]).toMatchObject({
      direction: 'up',
      delta: '10000000',
      percent: '100.0',
      isNew: false,
    });
  });

  it('resolves pre/post 2025-07-01 non-cash legal citation ids accurately', () => {
    expect(resolveComplianceCitationDate({ asOfDate: '2026-11-18' }, '2026-11')).toBe('2026-11-18');
    expect(resolveComplianceCitationDate({}, '2026-02')).toBe('2026-02-28');
    expect(
      resolveComplianceCitationId({ code: 'non_cash_invoice_unchecked' }, '2025-06-30'),
    ).toBe('vn/tt/219-2013-btc/art-15');
    expect(
      resolveComplianceCitationId({ code: 'non_cash_invoice_unchecked' }, '2025-07-01'),
    ).toBe('vn/nd/181-2025-nd-cp/art-26');
  });
});

describe('VnComplianceFluxPanel SSR rendering (#13541)', () => {
  it('renders VN compliance alerts, legal citation chips, desktop table, mobile cards, and mark-reviewed action in VI', async () => {
    const html = await renderPanel({ locale: 'vi', role: 'member' });
    expect(html).toContain('data-testid="vn-compliance-flux-panel"');
    expect(html).toContain('data-testid="vn-compliance-alerts-section"');
    expect(html).toContain('data-testid="vn-compliance-filter-all"');
    expect(html).toContain('data-testid="vn-compliance-filter-high"');
    expect(html).toContain('data-testid="vn-compliance-finding-cash_voucher_above_threshold"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Tạm ứng nhân viên (TK 141) chưa hoàn (3)');
    expect(html).not.toContain('Finding open_staff_advances_141');
    expect(html).toContain('15.000.000');
    expect(html).toContain('data-testid="vn-flux-desktop-table"');
    expect(html).toContain('data-testid="vn-flux-mobile-cards"');
    expect(html).toContain('42.000.000');
    expect(html).toContain('28.000.000');
    expect(html).toContain('+50,0%');
    expect(html).toContain(`data-testid="vn-unusual-review-btn-amount_outlier-${ENTRY_ID}"`);
    expect(html).toContain('min-h-11');
    // DESIGN.md 1.1: zero "Hỏi Ly" / "Ask Ly" / "Nhờ Ly" buttons or chat switchers.
    expect(html).not.toContain(`Hỏi ${COWORKERS.finance}`);
    expect(html).not.toContain(`Ask ${COWORKERS.finance}`);
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('Nhờ Ly');
  });

  it('hides mark-reviewed button for viewer role and hides VN compliance alerts on Global orgs even without prop', async () => {
    const viewerHtml = await renderPanel({ locale: 'en', role: 'viewer', localizationPack: 'global' });
    expect(viewerHtml).not.toContain('data-testid="vn-compliance-alerts-section"');
    expect(viewerHtml).not.toContain(`data-testid="vn-unusual-review-btn-amount_outlier-${ENTRY_ID}"`);
    expect(viewerHtml).toContain('Balance Flux');
  });

  it('shows overflow counts and distinguishes empty books from clean rules', async () => {
    const overflowHtml = await renderPanel({
      locale: 'en',
      variance: { ...SAMPLE_VARIANCE, moreFlagged: 3 },
      unusual: { ...SAMPLE_UNUSUAL, moreHits: 4 },
    });
    expect(overflowHtml).toContain('data-testid="vn-flux-more-notice"');
    expect(overflowHtml).toContain('data-testid="vn-unusual-more-notice"');
    expect(overflowHtml).toContain('>5<');

    const emptyBooksHtml = await renderPanel({
      locale: 'en',
      unusual: { ...SAMPLE_UNUSUAL, empty: true, hits: [], reviewed: 0 },
    });
    expect(emptyBooksHtml).toContain('No posted entries this period');
  });

  it('renders errorHint on KPI cards instead of loadingHint when a query fails', async () => {
    cache.current.clear();
    cache.current.setQueryData(['org', 'get'], {
      slug: 'acme',
      role: 'owner',
      baseCurrency: 'VND',
      countryCode: 'VN',
      localizationPack: 'vietnam',
      permissions: [],
    });
    cache.current
      .getQueryCache()
      .build(cache.current, { queryKey: ['financeMonthEnd', 'crossAudit'] })
      .setState({ status: 'error', error: new Error('boom'), fetchStatus: 'idle' });
    cache.current
      .getQueryCache()
      .build(cache.current, { queryKey: ['financeExpenseVariance', 'get'] })
      .setState({ status: 'error', error: new Error('boom'), fetchStatus: 'idle' });
    cache.current
      .getQueryCache()
      .build(cache.current, { queryKey: ['financeUnusualEntries', 'get'] })
      .setState({ status: 'error', error: new Error('boom'), fetchStatus: 'idle' });

    const rootRoute = createRootRoute({
      component: () => (
        <IntlProvider locale="en" messages={catalog('en')}>
          <QueryClientProvider client={cache.current}>
            <VnComplianceFluxPanel slug="acme" today={TODAY} />
          </QueryClientProvider>
        </IntlProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await router.load();
    const html = renderToString(<RouterProvider router={router} />);
    expect(html).toContain('Not available');
    expect(html).not.toContain('Loading figures');
  });

  it('renders loading skeletons and clean empty states safely', async () => {
    const loadingHtml = await renderPanel({
      locale: 'vi',
      audit: null,
      variance: null,
      unusual: null,
    });
    expect(loadingHtml).toContain('data-testid="vn-compliance-alerts-skeleton"');
    expect(loadingHtml).toContain('data-testid="vn-flux-skeleton"');
    expect(loadingHtml).toContain('data-testid="vn-unusual-skeleton"');

    const emptyHtml = await renderPanel({
      locale: 'en',
      audit: { ...SAMPLE_AUDIT, score: 0, riskBand: 'low_risk', counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 }, findings: [] },
      variance: { ...SAMPLE_VARIANCE, empty: true, lines: [] },
      unusual: { ...SAMPLE_UNUSUAL, empty: false, hits: [], reviewed: 0 },
    });
    expect(emptyHtml).toContain('No compliance alerts');
    expect(emptyHtml).toContain('No material account flux');
    expect(emptyHtml).toContain('No unreviewed unusual entries');

    const noDataHtml = await renderPanel({
      locale: 'en',
      audit: {
        ...SAMPLE_AUDIT,
        hasData: false,
        score: 0,
        riskBand: 'no_data',
        counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
        findings: [],
        pairs: SAMPLE_AUDIT.pairs.map((p) => ({ ...p, status: 'not_applicable', highestSeverity: null, findings: [] })),
      },
      variance: { ...SAMPLE_VARIANCE, empty: true, lines: [] },
      unusual: { ...SAMPLE_UNUSUAL, empty: true, hits: [], reviewed: 0 },
    });
    expect(noDataHtml).toContain('data-testid="vn-compliance-no-data"');
    expect(noDataHtml).toContain('--/100');
    expect(noDataHtml).toContain('No data yet');
    expect(noDataHtml).not.toContain('All 7 cross-audit checks are clean');
    expect(noDataHtml).toContain('data-testid="vn-compliance-cta-inbox"');
    expect(noDataHtml).toContain('data-testid="vn-compliance-cta-bank"');
    expect(noDataHtml).toContain('data-testid="vn-compliance-cta-portal-invoices"');
  });

  it('maintains 1:1 en/vi key parity and zero em dashes in vnComplianceFlux copy', () => {
    const enKeys = flatKeys(en.vnComplianceFlux);
    const viKeys = flatKeys(viMessages.vnComplianceFlux);
    expect(enKeys).toEqual(viKeys);
    for (const val of Object.values(en.vnComplianceFlux)) {
      expect(JSON.stringify(val)).not.toContain('\u2014');
    }
    for (const val of Object.values(viMessages.vnComplianceFlux)) {
      expect(JSON.stringify(val)).not.toContain('\u2014');
    }
  });
});
