// SPDX-License-Identifier: AGPL-3.0-only
// Regime-aware UX parity Wave 2 tests for International Accounting Standards (US GAAP, UK GAAP, IFRS for SMEs)
// across Month-End Hub, Sales Invoices, and Bank Reconciliation (Refs #12017).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACCOUNTING_STANDARD_META,
  type EInvoiceDraftSummary,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { VN_ONLY_SHELL_ROUTES } from '../src/lib/apps.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'acme-global',
  legalEntityId: '0190a000-0000-7000-8000-000000000001' as string | undefined,
  recordedQueries: [] as Array<{ queryKey: unknown; enabled: unknown }>,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: Parameters<typeof actual.useQuery>[0], clientArg?: Parameters<typeof actual.useQuery>[1]) => {
      testState.recordedQueries.push({ queryKey: options.queryKey, enabled: options.enabled });
      return actual.useQuery(options, clientArg);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
            retryOnMount: false,
          });
        }
        if (prop === 'infiniteOptions') {
          return (opts?: {
            input?: (pageParam: unknown) => unknown;
            initialPageParam?: unknown;
            getNextPageParam?: (lastPage: unknown) => unknown;
          }) => {
            const initialInput = opts?.input ? opts.input(opts.initialPageParam) : undefined;
            return {
              queryKey: initialInput === undefined ? path : [...path, initialInput],
              initialPageParam: opts?.initialPageParam,
              getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
              queryFn: () => Promise.reject(new Error(`unseeded:${path.join('.')}`)),
              retryOnMount: false,
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    apiFetch: vi.fn(),
    getCurrentOrg: () => testState.slug,
    errorMessage: String,
    isStepUpRequired: () => false,
    uploadFiles: vi.fn(),
    uploadAgreement: vi.fn(),
    ClientError: Error,
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: testState.legalEntityId, ready: true, entities: [] }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => 60_000,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['finance'],
  useModulesVersion: () => 1,
}));

const { InternationalMonthEndHubView, MonthEndHubView } = await import('../src/routes/month-end-hub.tsx');
const { CoworkerBox, InternationalSalesInvoiceBanner, SalesInvoicesPage } = await import('../src/routes/sales-invoices.tsx');
const { BankPage, InternationalBankCoaBanner, StatementImport } = await import('../src/routes/bank.tsx');
const { BankInternalTransferLine } = await import('../src/components/bank-internal-transfer-line.tsx');

const VN_JARGON =
  /(?:Thông tư\s*(?:133|200|99|91|94|80|103|45)|Circular\s*(?:133|200|99|91|94|80|103|45)|Nghị định\s*(?:123|70|181|441)|Decree\s*(?:123|70|181|441)|HTKK|01\/GTGT|01\/NTNN|04\/SS-HĐĐT|TK\s*111|TK\s*112|TK\s*131|TK\s*331|TK\s*511|\b1121\b|\bCQT\b|Vietcombank|Techcombank|\bVCB\b|\bTCB\b|\bACB\b|\bMB\b|Chờ cơ quan thuế|Waiting for the tax authority)/i;
const COWORKER_CHAT_JARGON = /(?:hỏi\s+ly|ask\s+ly)/i;
const VENDOR_BRANDING = /(?:An\s*Nh[aâ]n|\bDOS\b)/;
// Strip HTML markup/attributes (such as Tailwind class="mb-4") before matching VN_JARGON against rendered text.
const visibleText = (html: string): string => html.replace(/<[^>]+>/g, ' ');

const SAMPLE_DRAFT: EInvoiceDraftSummary = {
  id: '0190a000-0000-7000-8000-000000000201',
  state: 'issued',
  date: '2026-05-15',
  buyerName: 'Northwind Trading LLC',
  buyerIdentity: null,
  total: '1250.00',
  currency: 'USD',
  issueCount: 0,
  issuedNumber: 'INV-2026-001',
  issuedAt: '2026-05-15T09:00:00.000Z',
  eodTransmissionState: 'pending_eod',
  eodTransmittedAt: null,
  errorCode: null,
  evidenceStored: true,
  updatedAt: '2026-05-15T09:00:00.000Z',
  buyerKind: 'business',
  buyerHasTaxCode: true,
  seriesSymbol: '1C26TAA',
  seriesKind: 'standard_coded',
  correction: null,
  correctedBy: null,
  replaced: false,
};

async function renderInOrgRouter(
  locale: 'vi' | 'en',
  node: ReactNode,
  opts: { path?: string; currency?: string } = {},
): Promise<string> {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    const root = createRootRoute();
    const orgScreen = createRoute({
      getParentRoute: () => root,
      path: '/$slug/$section',
      component: () => (
        <QueryClientProvider client={testState.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency={opts.currency ?? 'USD'}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                {node}
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([orgScreen]),
      history: createMemoryHistory({ initialEntries: [opts.path ?? `/${testState.slug}/bank`] }),
    });
    await router.load();
    return renderToString(<RouterProvider router={router} />);
  } finally {
    setActiveLocale(prevLocale);
  }
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out.push(...collectLeafEntries(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

beforeEach(() => {
  testState.qc.clear();
  testState.recordedQueries.length = 0;
  testState.slug = 'acme-global';
  testState.legalEntityId = '0190a000-0000-7000-8000-000000000001';
});

describe('International accounting UX parity Wave 2 (#12017)', () => {
  describe('Month-End Hub', () => {
    it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)(
      'renders InternationalMonthEndHubView for %s in en & vi with 4-digit COA hints and zero VN jargon',
      async (regime: InternationalAccountingRegime) => {
        const meta = ACCOUNTING_STANDARD_META[regime];
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInOrgRouter(
            locale,
            <InternationalMonthEndHubView
              slug="acme-global"
              month="2026-05"
              monthOptions={['2026-05', '2026-04']}
              onMonthChange={() => undefined}
              countryCode={regime === 'uk_gaap' ? 'GB' : 'US'}
              baseCurrency={regime === 'uk_gaap' ? 'GBP' : 'USD'}
              regime={regime}
              fiscalYearEndMonth={meta.defaultFiscalYearEndMonth}
              chartVersion="2026.1"
              onExportExcel={() => undefined}
            />,
            { path: '/acme-global/month-end' },
          );
          expect(html).toContain('data-testid="intl-month-end-hub"');
          expect(html).toContain(meta.displayLabel);
          expect(html).toContain(meta.statementTitles.balanceSheet);
          expect(html).toContain(meta.statementTitles.incomeStatement);
          expect(html).toContain(meta.statementTitles.cashFlow);
          expect(html).toContain('1000/1010');
          expect(html).toContain('1100');
          expect(html).toContain('2000');
          expect(html).toContain('4000');
          expect(html).toContain('5000');
          expect(html).toContain('data-testid="intl-month-end-step-bank"');
          expect(html).toContain('data-testid="intl-month-end-step-fx"');
          expect(html).toContain('/acme-global/accounting#books');
          expect(html).toContain('data-testid="intl-month-end-step-trial-balance"');
          expect(html).toContain('data-testid="intl-month-end-step-statements"');
          expect(html).toContain('data-testid="intl-month-end-export-xlsx"');
          expect(html).toContain('data-testid="intl-month-end-ai-off-note"');
          expect(html).toContain('min-h-11');
          expect(visibleText(html)).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
          expect(html).not.toMatch(VENDOR_BRANDING);
        }
      },
    );

    it('unblocks /$slug/accounting/month-end from VN_ONLY_SHELL_ROUTES and enforces org-switch guard on MonthEndHubView', async () => {
      expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/month-end')).toBe(false);

      // Org-switch guard: cached org belongs to another slug -> neither VN nor Global queries fire.
      testState.qc.setQueryData(['org', 'get', {}], {
        slug: 'other-org',
        role: 'owner',
        localizationPack: 'global',
      });
      const switchingHtml = await renderInOrgRouter('en', <MonthEndHubView slug="acme-global" />, {
        path: '/acme-global/month-end',
      });
      expect(switchingHtml).not.toContain('data-testid="intl-month-end-hub"');
      expect(switchingHtml).not.toContain('data-testid="month-end-stat-strip"');
      const nonOrgQueries = testState.recordedQueries.filter(
        (q) => Array.isArray(q.queryKey) && q.queryKey[0] !== 'org' && q.queryKey[0] !== 'ai',
      );
      expect(nonOrgQueries.length).toBeGreaterThan(0);
      for (const q of nonOrgQueries) {
        expect(q.enabled).toBe(false);
      }
    });

    it('renders unconfigured-standard fallback with Accounting Settings link when regime is null', async () => {
      for (const locale of ['en', 'vi'] as const) {
        const html = await renderInOrgRouter(
          locale,
          <>
            <InternationalMonthEndHubView
              slug="acme-global"
              month="2026-05"
              monthOptions={['2026-05']}
              onMonthChange={() => undefined}
              regime={null}
              fiscalYearEndMonth={12}
            />
            <InternationalSalesInvoiceBanner slug="acme-global" regime={null} />
            <InternationalBankCoaBanner slug="acme-global" regime={null} />
          </>,
          { path: '/acme-global/month-end' },
        );
        expect(html).toContain('data-testid="intl-month-end-configure-standard-link"');
        expect(html).toContain('data-testid="sales-invoices-intl-settings-link"');
        expect(html).toContain('/acme-global/settings/accounting#books-regime');
        expect(visibleText(html)).not.toMatch(VN_JARGON);
        expect(html).not.toMatch(COWORKER_CHAT_JARGON);
      }
    });
  });

  describe('Sales Invoices', () => {
    it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)(
      'renders InternationalSalesInvoiceBanner for %s in en & vi with 1100/4000 hints and zero VN jargon',
      async (regime: InternationalAccountingRegime) => {
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInOrgRouter(
            locale,
            <InternationalSalesInvoiceBanner slug="acme-global" regime={regime} />,
            { path: '/acme-global/sales-invoices' },
          );
          expect(html).toContain('data-testid="sales-invoices-intl-banner"');
          expect(html).toContain(ACCOUNTING_STANDARD_META[regime].displayLabel);
          expect(html).toContain('1100');
          expect(html).toContain('4000');
          expect(html).toContain('1010');
          expect(html).toContain('min-h-11');
          expect(visibleText(html)).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
          expect(html).not.toMatch(VENDOR_BRANDING);
        }
      },
    );

    it('hides VN CQT/MTT/Decree 123 badges and gates VN e-invoice provider queries on SalesInvoicesPage for Global orgs', async () => {
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        countryCode: 'US',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }], {
        regime: 'ifrs_sme',
        version: '2026.1',
        fiscalYearEndMonth: 12,
        countryPreset: { countryCode: 'SG', defaultCurrency: 'SGD' },
      });
      const vndDraftInUsdOrg: EInvoiceDraftSummary = {
        ...SAMPLE_DRAFT,
        id: '0190a000-0000-7000-8000-000000000202',
        buyerName: 'Legacy VND Customer',
        total: '1000000',
        currency: 'VND',
      };
      testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: testState.legalEntityId }], {
        pages: [{ items: [SAMPLE_DRAFT, vndDraftInUsdOrg], truncated: false, nextCursor: null }],
        pageParams: [undefined],
      });

      const html = await renderInOrgRouter('en', <SalesInvoicesPage />, {
        path: '/acme-global/sales-invoices',
        currency: 'USD',
      });
      expect(html).toContain('data-testid="sales-invoices-intl-banner"');
      expect(html).toContain('IFRS for SMEs');
      expect(html).toContain('1100');
      expect(html).toContain('4000');
      expect(html).toContain('$1,250.00');
      // A VND draft living in a USD Global org formats in VND, never mislabelled as $1,000,000.00.
      expect(html).toContain('1,000,000');
      expect(html).not.toContain('$1,000,000');
      expect(html).not.toContain('data-testid="invoice-quick-retail"');
      expect(html).not.toContain('data-testid="invoice-no-series"');
      expect(html).not.toContain('data-testid="invoice-draft-series"');
      expect(html).not.toContain('data-testid="invoice-eod-badge"');
      expect(html).not.toContain('data-testid="invoice-notice-open"');
      expect(html).not.toContain('data-testid="invoice-correct-adjustment"');
      expect(visibleText(html)).not.toMatch(VN_JARGON);
      expect(html).not.toMatch(COWORKER_CHAT_JARGON);

      // VN-only e-invoice status, series, and providers queries are disabled for Global orgs.
      for (const pathKey of [
        ['einvoice', 'status'],
        ['einvoice', 'series', 'list'],
        ['einvoice', 'providers'],
      ]) {
        const match = testState.recordedQueries.find(
          (q) => Array.isArray(q.queryKey) && q.queryKey.join('.') === pathKey.join('.'),
        );
        expect(match?.enabled, pathKey.join('.')).toBe(false);
      }
    });

    it('keeps Vietnam TT133 SalesInvoicesPage series badges, MTT quick retail, and VND formatting intact', async () => {
      testState.slug = 'acme-vn';
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-vn',
        role: 'owner',
        localizationPack: 'vn',
      });
      testState.qc.setQueryData(['einvoice', 'status'], { sandbox: false });
      testState.qc.setQueryData(['einvoice', 'series', 'list'], [
        { id: 's1', legalEntityId: testState.legalEntityId, provider: 'sandbox', templateNo: '1', symbol: '1C26TAA', description: 'Main', isDefault: true },
      ]);
      testState.qc.setQueryData(['einvoice', 'providers'], []);
      testState.qc.setQueryData(['einvoice', 'drafts', 'listPage', { legalEntityId: testState.legalEntityId }], {
        pages: [{ items: [SAMPLE_DRAFT], truncated: false, nextCursor: null }],
        pageParams: [undefined],
      });

      const html = await renderInOrgRouter('vi', <SalesInvoicesPage />, {
        path: '/acme-vn/sales-invoices',
        currency: 'VND',
      });
      expect(html).not.toContain('data-testid="sales-invoices-intl-banner"');
      expect(html).toContain('data-testid="invoice-quick-retail"');
      expect(html).toContain('data-testid="invoice-draft-series"');
      expect(html).toContain('1C26TAA');
    });

    it('renders international CoworkerBox without "Ask Ly" or "Hỏi Ly" phrasing', async () => {
      for (const locale of ['en', 'vi'] as const) {
        const html = await renderInOrgRouter(
          locale,
          <CoworkerBox
            date="2026-05-15"
            room={10}
            legalEntityId={testState.legalEntityId}
            invoiceSource={null}
            buyerPartyId={null}
            text=""
            onText={() => undefined}
            onProposal={() => undefined}
            isInternational
          />,
          { path: '/acme-global/sales-invoices' },
        );
        expect(html).not.toMatch(COWORKER_CHAT_JARGON);
        expect(visibleText(html)).not.toMatch(VN_JARGON);
      }
    });
  });

  describe('Bank Reconciliation', () => {
    it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)(
      'renders InternationalBankCoaBanner for %s in en & vi with 1000/1010/1100/2000 hints and zero VN jargon',
      async (regime: InternationalAccountingRegime) => {
        for (const locale of ['en', 'vi'] as const) {
          const html = await renderInOrgRouter(
            locale,
            <InternationalBankCoaBanner slug="acme-global" regime={regime} />,
            { path: '/acme-global/bank' },
          );
          expect(html).toContain('data-testid="bank-intl-coa-banner"');
          expect(html).toContain(ACCOUNTING_STANDARD_META[regime].displayLabel);
          expect(html).toContain('1000');
          expect(html).toContain('1010');
          expect(html).toContain('1100');
          expect(html).toContain('2000');
          expect(html).toContain('min-h-11');
          expect(visibleText(html)).not.toMatch(VN_JARGON);
          expect(html).not.toMatch(COWORKER_CHAT_JARGON);
          expect(html).not.toMatch(VENDOR_BRANDING);
        }
      },
    );

    it('renders BankPage with 1010 bank account, international import hint, and gated VietQR query for Global orgs', async () => {
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        countryCode: 'US',
        baseCurrency: 'USD',
      });
      testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }], {
        regime: 'us_gaap',
        version: '2026.1',
        fiscalYearEndMonth: 12,
        countryPreset: { countryCode: 'US', defaultCurrency: 'USD' },
      });
      testState.qc.setQueryData(['accounts', 'list', { legalEntityId: testState.legalEntityId }], [
        { code: '1000', name: 'Cash on Hand', parentCode: null, rootCode: '1000', active: true, custom: false },
        { code: '1010', name: 'Cash in Bank', parentCode: null, rootCode: '1010', active: true, custom: false },
      ]);
      testState.qc.setQueryData(
        ['bank', 'lines', { bankAccount: '1010', period: '2026-05', legalEntityId: testState.legalEntityId }],
        {
          lines: [
            {
              id: 'line-in-1',
              date: '2026-05-10',
              description: 'Wire from Northwind LLC',
              amount: '500.00',
              balance: '1500.00',
              reference: 'WIRE-100',
              ambiguous: false,
              state: { status: 'open' },
            },
          ],
          moneyIn: '500.00',
          moneyOut: '0.00',
        },
      );

      const html = await renderInOrgRouter('en', <BankPage />, {
        path: '/acme-global/bank?month=2026-05',
        currency: 'USD',
      });
      expect(html).toContain('data-testid="bank-intl-coa-banner"');
      expect(html).toContain('US GAAP');
      expect(html).toContain('1010 Cash in Bank');
      expect(html).toContain('Wire from Northwind LLC');
      expect(html).toContain('$500.00');
      expect(html).toContain('1000');
      expect(html).toContain('1100');
      expect(html).toContain('2000');
      expect(visibleText(html)).not.toMatch(VN_JARGON);
      expect(html).not.toMatch(COWORKER_CHAT_JARGON);

      // VN-only VietQR signDepositMatches query is disabled for Global orgs even with an active open inflow line.
      const signDepositQuery = testState.recordedQueries.find(
        (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'bank' && q.queryKey[1] === 'signDepositMatches',
      );
      expect(signDepositQuery?.queryKey).toEqual(['bank', 'signDepositMatches', { bankLineIds: ['line-in-1'] }]);
      expect(signDepositQuery?.enabled).toBe(false);
    });

    it('renders 1000/1010 cash transfer badges in BankInternalTransferLine for Global orgs without 111/112', async () => {
      for (const locale of ['en', 'vi'] as const) {
        const html = await renderInOrgRouter(
          locale,
          <BankInternalTransferLine
            line={{
              id: 'line-cash-1',
              importId: 'imp-1',
              date: '2026-05-12',
              description: 'Cash deposit',
              amount: '250.00',
              balance: '1750.00',
              reference: 'DEP-1',
              ambiguous: false,
              state: { status: 'open' },
            }}
            match={{
              bankLineId: 'line-cash-1',
              pairs: [],
              cashTransfer: {
                kind: 'cash_deposit',
                counterAccount: '1000',
                counterAccountName: 'Cash on Hand',
                amount: '250.00',
              },
            }}
            isInternational
            onPreparePair={() => undefined}
            onPrepareCash={() => undefined}
          />,
          { path: '/acme-global/bank?month=2026-05', currency: 'USD' },
        );
        expect(html).toContain('1000 -&gt; 1010');
        expect(html).not.toContain('111');
        expect(html).not.toContain('112');
        expect(visibleText(html)).not.toMatch(VN_JARGON);
      }
    });

    it('renders international empty-account state referencing 1010 (not 112/Vietcombank) when Global org has no 1010 yet', async () => {
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
      });
      testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }], {
        regime: 'uk_gaap',
        version: '2026.1',
        fiscalYearEndMonth: 3,
        countryPreset: { countryCode: 'GB', defaultCurrency: 'GBP' },
      });
      testState.qc.setQueryData(['accounts', 'list', { legalEntityId: testState.legalEntityId }], []);

      const html = await renderInOrgRouter('en', <BankPage />, { path: '/acme-global/bank', currency: 'GBP' });
      expect(html).toContain('1010');
      expect(html).toContain('data-testid="bank-intl-open-accounting-settings"');
      expect(visibleText(html)).not.toMatch(VN_JARGON);
    });

    it('never falls back to Vietnam 112 accounts when a Global org has not configured an international standard yet', async () => {
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
      });
      testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: testState.legalEntityId }], {
        regime: 'tt133',
        version: '2016',
        fiscalYearEndMonth: 12,
        countryPreset: { countryCode: 'US', defaultCurrency: 'USD' },
      });
      testState.qc.setQueryData(['accounts', 'list', { legalEntityId: testState.legalEntityId }], [
        { code: '112', name: 'Tiền gửi ngân hàng', rootCode: '112', active: true },
        { code: '1121', name: 'Tiền Việt Nam', rootCode: '112', active: true },
      ]);

      const html = await renderInOrgRouter('en', <BankPage />, { path: '/acme-global/bank', currency: 'USD' });
      expect(html).toContain('data-testid="bank-intl-open-accounting-settings"');
      expect(html).not.toContain('data-testid="bank-import-card"');
      expect(html).not.toContain('1121');
      expect(visibleText(html)).not.toMatch(VN_JARGON);
    });

    it('keeps Vietnam TT133 BankPage 1121 Vietcombank accounts and VCB/TCB/ACB/MB import copy intact', async () => {
      testState.slug = 'acme-vn';
      testState.qc.setQueryData(['org', 'get'], {
        slug: 'acme-vn',
        role: 'owner',
        localizationPack: 'vn',
      });
      testState.qc.setQueryData(['accounts', 'list'], [
        { code: '1121', name: 'Vietcombank', parentCode: '112', rootCode: '112', active: true, custom: false },
      ]);

      const vnPageHtml = await renderInOrgRouter('vi', <BankPage />, { path: '/acme-vn/bank', currency: 'VND' });
      expect(vnPageHtml).not.toContain('data-testid="bank-intl-coa-banner"');
      expect(vnPageHtml).toContain('1121 Vietcombank');
      expect(vnPageHtml).toContain('VCB, TCB, ACB, MB');

      const intlImportHtml = await renderInOrgRouter(
        'en',
        <StatementImport bankAccount="1010" slug="acme-global" isInternational onImported={() => undefined} />,
        { path: '/acme-global/bank', currency: 'USD' },
      );
      expect(visibleText(intlImportHtml)).not.toMatch(VN_JARGON);
    });
  });

  describe('Bilingual i18n parity', () => {
    it('maintains 1:1 keys and placeholders between en and vi for all Wave 2 intl namespaces', () => {
      const pairs: ReadonlyArray<[string, unknown, unknown]> = [
        ['financeMonthEndHub.intl', enMessages.financeMonthEndHub.intl, viMessages.financeMonthEndHub.intl],
        ['salesInvoices.intl', enMessages.salesInvoices.intl, viMessages.salesInvoices.intl],
        ['bank.intl', enMessages.bank.intl, viMessages.bank.intl],
      ];
      for (const [name, enNode, viNode] of pairs) {
        const enEntries = collectLeafEntries(enNode);
        const viEntries = collectLeafEntries(viNode);
        expect(enEntries.map(([k]) => k), name).toEqual(viEntries.map(([k]) => k));
        const viMap = new Map(viEntries);
        for (const [key, enVal] of enEntries) {
          const viVal = viMap.get(key) ?? '';
          expect(placeholdersOf(viVal), `${name}.${key}`).toEqual(placeholdersOf(enVal));
          expect(enVal, `${name}.${key} en em-dash`).not.toContain('\u2014');
          expect(viVal, `${name}.${key} vi em-dash`).not.toContain('\u2014');
          expect(enVal, `${name}.${key} en VN jargon`).not.toMatch(VN_JARGON);
          expect(viVal, `${name}.${key} vi VN jargon`).not.toMatch(VN_JARGON);
          expect(enVal, `${name}.${key} en coworker chat`).not.toMatch(COWORKER_CHAT_JARGON);
          expect(viVal, `${name}.${key} vi coworker chat`).not.toMatch(COWORKER_CHAT_JARGON);
        }
      }
    });
  });
});
