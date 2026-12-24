// SPDX-License-Identifier: AGPL-3.0-only
// Global pack UI, currency precision, and fail-closed org-guard regression tests for Cash Count and Cash Forecast (#12342).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { zCashForecastItemSet, type CashCountWorksheet, type CashForecast } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  CASH_SHORTAGE_ACCOUNT,
  CASH_SURPLUS_ACCOUNT,
  GLOBAL_CASH_SHORTAGE_ACCOUNT,
  GLOBAL_CASH_SURPLUS_ACCOUNT,
  buildCashCountCsv,
  cashCountCsvFilename,
  cashCountMinorUnits,
  cashGapEntry,
  cashGapVoucher,
  denominationProblems,
  denominationTotal,
  isValidCashCountAmount,
  parseCashCountAmount,
  resolveCashGapAccounts,
} from '../src/lib/cash-count.ts';
import {
  journalAmount,
  journalCopyOf,
  journalFormProblem,
  journalLineProblem,
  journalTotals,
} from '../src/lib/journal-voucher.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    hash,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    hash?: string;
    className?: string;
    'data-testid'?: string;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, encodeURIComponent(v));
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} data-testid={testId}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: {}, errorMessage: (e: unknown) => String(e) };
});

// FormPanel portals via Sheet to document.body, which renderToStaticMarkup omits; render its body inline for SSR assertions.
vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: { title: string; description?: ReactNode; footer: ReactNode | ((close: () => void) => ReactNode); children: ReactNode }) =>
      createElement(
        'form',
        { 'aria-label': p.title },
        p.description ? createElement('p', null, p.description) : null,
        p.children,
        typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer,
      ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0192f0aa-1111-7222-8333-944445555777',
    entities: [{ id: '0192f0aa-1111-7222-8333-944445555777', name: 'Acme US LLC', isDefault: true }],
  }),
}));

const { CashCountCard } = await import('../src/components/cash-count-card.tsx');
const { CashForecastView } = await import('../src/components/cash-forecast-card.tsx');
const { draftErrors: forecastItemDraftErrors } = await import('../src/components/cash-forecast-items.tsx');
const { JournalVoucherFormPanel } = await import('../src/routes/journal-voucher.tsx');

const ENTITY_ID = '0192f0aa-1111-7222-8333-944445555777';
const day = (n: number) => new Date(Date.UTC(2026, 11, 1 + n)).toISOString().slice(0, 10);

function renderWithContext(
  node: ReactNode,
  opts: {
    locale?: 'en' | 'vi';
    currency?: string;
    org?: Record<string, unknown>;
    worksheet?: CashCountWorksheet;
    accounts?: Array<{ code: string; name: string; parentCode: string | null; rootCode: string; active: boolean; custom: boolean }>;
    booksRegime?: { regime: string; chartVersion: string };
  } = {},
): string {
  const locale = opts.locale ?? 'en';
  setActiveLocale(locale);
  const qc = new QueryClient();
  if (opts.org) qc.setQueryData(['org', 'get'], opts.org);
  if (opts.worksheet) qc.setQueryData(['cashCount', 'worksheet'], opts.worksheet);
  if (opts.accounts) qc.setQueryData(['accounts', 'list'], opts.accounts);
  if (opts.booksRegime) qc.setQueryData(['booksRegime', 'effective'], opts.booksRegime);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency={opts.currency ?? 'VND'}>
          {node}
        </OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const GLOBAL_FORECAST: CashForecast = {
  legalEntityId: ENTITY_ID,
  asOf: '2026-12-01',
  openingCash: '10000.50',
  empty: false,
  series: Array.from({ length: 91 }, (_, i) => ({ date: day(i), balance: i === 10 ? '-500.25' : '10000.50' })),
  checkpoints: [
    { days: 30, date: day(30), balance: '8500.25', receipts: '3000.00', payments: '4500.25' },
    { days: 60, date: day(60), balance: '9200.75', receipts: '6000.50', payments: '6800.25' },
    { days: 90, date: day(90), balance: '11500.00', receipts: '9500.00', payments: '8000.50' },
  ],
  low: { date: day(10), balance: '-500.25' },
  topItems: [],
  overdueReceiptsNotCounted: '0',
  unlinkedReceivablesNotCounted: '0',
  payableTermsDays: 30,
  notIncluded: ['payroll', 'insurance', 'tax'],
  taxMarkers: [{ obligation: 'vat_return', period: '2026-11', dueDate: '2026-12-20' }],
  taxEstimates: [],
  includeTaxEstimates: false,
  cashDipAlert: {
    date: day(10),
    projectedBalance: '-500.25',
    shortfall: '500.25',
    obligations: { payroll: '4000.00', tax: '0', total: '4000.00' },
    actionLinks: ['overdue_ar', 'ap_batch'],
  },
  recurringExpenses: [
    {
      templateId: '0192f0aa-1111-7222-8333-944445555111',
      category: 'payroll_bhxh',
      period: '2026-12',
      dueDate: '2026-12-15',
      amount: '4000.00',
      source: 'recurring_template',
    },
  ],
  payrollEstimate: {
    baselinePeriod: '2026-11',
    payDayOfMonth: 5,
    monthlyNetPay: '3200.25',
    monthlyStatutoryInsurance: '800.25',
    monthlyTotal: '4000.50',
    occurrences: [
      {
        period: '2026-12',
        dueDate: '2026-12-05',
        netPayAmount: '3200.25',
        statutoryInsuranceAmount: '800.25',
        totalAmount: '4000.50',
        source: 'payroll_estimate',
      },
    ],
  },
  projectInflows: {
    available: true,
    currency: 'USD',
    total30: '1500.00',
    total60: '1500.00',
    total90: '1500.00',
    itemCount: 1,
    byConfidence: { high: '1500.00', medium: '0', projected: '0' },
    excludedAlreadyInvoicedCount: 2,
    otherCurrenciesCount: 0,
    orgScopedNote: true,
    truncated: false,
    items: [
      {
        expectedDate: '2026-12-10',
        amount: '1500.00',
        confidence: 'high',
        sourceKind: 'accepted_unbilled',
        periodKey: null,
      },
    ],
  },
  includeProjectInflows: true,
  truncated: false,
};

describe('Global Cash Count decimal currency & suspense logic (#12342)', () => {
  it('preserves 2-decimal precision for USD/EUR/SGD and uses 1120/2390 suspense accounts on 1000 accounts', () => {
    expect(GLOBAL_CASH_SHORTAGE_ACCOUNT).toBe('1120');
    expect(GLOBAL_CASH_SURPLUS_ACCOUNT).toBe('2390');
    expect(cashCountMinorUnits('USD')).toBe(2);
    expect(cashCountMinorUnits('EUR')).toBe(2);
    expect(cashCountMinorUnits('SGD')).toBe(2);
    expect(cashCountMinorUnits('KWD')).toBe(3);
    expect(cashCountMinorUnits('VND')).toBe(0);
    expect(cashCountMinorUnits('JPY')).toBe(0);

    expect(cashGapEntry('1000', '12.50', { currency: 'USD', isGlobalPack: true })).toEqual([
      { account: '1120', debit: '12.50', credit: '0' },
      { account: '1000', debit: '0', credit: '12.50' },
    ]);
    expect(cashGapEntry('1000.PETTY', '-7.25', { currency: 'EUR', isGlobalPack: true })).toEqual([
      { account: '1000.PETTY', debit: '7.25', credit: '0' },
      { account: '2390', debit: '0', credit: '7.25' },
    ]);
    expect(cashGapEntry('1000', '12.345', { currency: 'SGD' })).toEqual([
      { account: '1120', debit: '12.35', credit: '0' },
      { account: '1000', debit: '0', credit: '12.35' },
    ]);
    expect(cashGapEntry('1000', '0.004', { currency: 'USD' })).toEqual([]);
    expect(cashGapEntry('1000', '0.01', { currency: 'USD' })).toEqual([
      { account: '1120', debit: '0.01', credit: '0' },
      { account: '1000', debit: '0', credit: '0.01' },
    ]);
    expect(cashGapEntry('1000', '1.255', { currency: 'KWD' })).toEqual([
      { account: '1120', debit: '1.255', credit: '0' },
      { account: '1000', debit: '0', credit: '1.255' },
    ]);
  });

  it('preserves 100% Vietnam TT133/TT99 whole-dong 1381/3381 behavior', () => {
    expect(cashGapEntry('1111', '200000')).toEqual([
      { account: CASH_SHORTAGE_ACCOUNT, debit: '200000', credit: '0' },
      { account: '1111', debit: '0', credit: '200000' },
    ]);
    expect(cashGapEntry('111', '-100000', { currency: 'VND', isGlobalPack: false })).toEqual([
      { account: '111', debit: '100000', credit: '0' },
      { account: CASH_SURPLUS_ACCOUNT, debit: '0', credit: '100000' },
    ]);
    expect(cashGapEntry('1111', '0.4', { currency: 'VND' })).toEqual([]);
    expect(resolveCashGapAccounts({ account: '1111', isGlobalPack: false })).toEqual({
      shortage: '1381',
      surplus: '3381',
    });
  });

  it('prepares human-approved journal voucher copy for Global decimal cash gaps without auto-posting', () => {
    const voucher = cashGapVoucher(
      '1000',
      '12.50',
      '2026-12-01',
      { description: 'Cash count difference on 01/12/2026', note: 'Starts in 1120' },
      { currency: 'USD', isGlobalPack: true },
    );
    expect(voucher).toEqual({
      description: 'Cash count difference on 01/12/2026',
      date: '2026-12-01',
      note: 'Starts in 1120',
      lines: [
        { account: '1120', debit: '12.50', credit: '' },
        { account: '1000', debit: '', credit: '12.50' },
      ],
    });
    // Verify JournalVoucherFormPanel validation & totals accept decimal USD and 3-decimal KWD gap proposals across locales.
    expect(journalAmount('12.50', 'USD', 'en')).toBe('12.5');
    expect(journalAmount('12,50', 'USD', 'vi')).toBe('12.5');
    expect(journalAmount('1.255', 'KWD', 'en')).toBe('1.255');
    expect(journalAmount('1,255', 'KWD', 'vi')).toBe('1.255');
    const formLines = [
      { account: '1120', partyId: '', debit: '12.50', credit: '' },
      { account: '1000', partyId: '', debit: '', credit: '12.50' },
    ];
    expect(journalTotals(formLines, 'USD', 'en')).toEqual({ debit: '12.5', credit: '12.5' });
    expect(journalLineProblem(formLines[0]!, 'USD', 'en', 'us_gaap')).toBeNull();
    expect(
      journalFormProblem(
        { date: '2026-12-01', description: 'Cash count difference', lines: formLines },
        'USD',
        'en',
        'us_gaap',
      ),
    ).toBeNull();
    expect(
      journalFormProblem(
        {
          date: '2026-12-01',
          description: 'Cash count difference',
          lines: [
            { account: '1120', partyId: '', debit: '12,50', credit: '' },
            { account: '1000', partyId: '', debit: '', credit: '12,50' },
          ],
        },
        'USD',
        'vi',
        'us_gaap',
      ),
    ).toBeNull();
    // Copying a posted numeric(20,4) voucher strips trailing fractional zeros so USD/KWD amounts stay valid.
    expect(
      journalCopyOf({
        description: 'Posted USD entry',
        lines: [
          { lineNo: 1, accountCode: '1120', debit: '12.5000', credit: '0.0000' },
          { lineNo: 2, accountCode: '1000', debit: '0.0000', credit: '12.5000' },
        ],
      }),
    ).toEqual({
      description: 'Posted USD entry',
      lines: [
        { account: '1120', debit: '12.5', credit: '' },
        { account: '1000', debit: '', credit: '12.5' },
      ],
    });
    expect(
      journalCopyOf({
        description: 'Posted KWD entry',
        lines: [
          { lineNo: 1, accountCode: '1120', debit: '1.2550', credit: '0.0000' },
          { lineNo: 2, accountCode: '1000', debit: '0.0000', credit: '1.2550' },
        ],
      }).lines,
    ).toEqual([
      { account: '1120', debit: '1.255', credit: '' },
      { account: '1000', debit: '', credit: '1.255' },
    ]);
    // International AR/AP control accounts (1100/2000) require a party when chart regime is international.
    expect(journalLineProblem({ account: '1100', partyId: '', debit: '12.50', credit: '' }, 'USD', 'en', 'us_gaap')).toBe('party');
    expect(journalLineProblem({ account: '2000', partyId: '', debit: '', credit: '12.50' }, 'USD', 'en', 'us_gaap')).toBe('party');
  });

  it('validates decimal amounts and coin denominations per currency & locale, rejects fractional JPY/KRW/VND, and formats Global CSV filename', () => {
    expect(isValidCashCountAmount('12.50', 'USD', 'en')).toBe(true);
    expect(parseCashCountAmount('12,50', 'USD', 'vi')).toBe('12.5');
    expect(parseCashCountAmount('1,255', 'KWD', 'vi')).toBe('1.255');
    expect(denominationTotal([{ denomination: '0,25', count: '5' }], 'USD', 'vi')).toBe('1.25');
    expect(denominationTotal([{ denomination: '0.005', count: '3' }], 'KWD')).toBe('0.015');
    expect(denominationTotal([{ denomination: '0,005', count: '3' }], 'KWD', 'vi')).toBe('0.015');
    expect(isValidCashCountAmount('12.505', 'USD', 'en')).toBe(false);
    expect(isValidCashCountAmount('12.505', 'KWD', 'en')).toBe(true);
    expect(isValidCashCountAmount('100.25', 'JPY')).toBe(false);
    expect(isValidCashCountAmount('100.25', 'KRW')).toBe(false);
    expect(isValidCashCountAmount('100.25', 'VND')).toBe(false);
    expect(isValidCashCountAmount('100000', 'VND')).toBe(true);
    expect(denominationProblems([{ denomination: '100.25', count: '1' }], 'JPY')).toEqual([0]);
    expect(denominationProblems([{ denomination: '0.5', count: '2' }])).toEqual([]);
    expect(
      denominationTotal(
        [
          { denomination: '20', count: '5' },
          { denomination: '0.25', count: '3' },
          { denomination: '0.01', count: '4' },
        ],
        'USD',
      ),
    ).toBe('100.79');
    expect(denominationProblems([{ denomination: '0.005', count: '1' }], 'USD')).toEqual([0]);
    expect(cashCountCsvFilename('2026-12-01', { isGlobalPack: true })).toBe('cash-count-2026-12-01.csv');
    expect(cashCountCsvFilename('2026-12-01')).toBe('kiem-quy-2026-12-01.csv');

    const csv = buildCashCountCsv(
      {
        date: '2026-12-01',
        account: '1000',
        bookBalance: '100.75',
        counted: '88.25',
        rows: [],
        reason: '=SUM(A1)',
        conclusion: 'Reviewed',
        accountantName: 'Alex',
        treasurerName: 'Sam',
      },
      {
        title: 'Cash count record (USD)',
        date: 'Count date',
        account: 'Cash account',
        book: 'Balance per cash book',
        counted: 'Amount counted',
        denomination: 'Denomination',
        count: 'Notes or coins',
        amount: 'Amount',
        gap: 'Difference',
        gapKind: { shortage: 'Shortage', surplus: 'Surplus', none: 'Matches' },
        reason: 'Reason',
        conclusion: 'Conclusion',
        accountant: 'Accountant',
        treasurer: 'Treasurer',
      },
    );
    expect(csv).toContain('Difference,12.5,Shortage');
    expect(csv).toContain("Reason,'=SUM(A1)");
  });
});

describe('CashCountCard & CashForecastView Global pack UI and fail-closed guards (#12342)', () => {
  const globalWorksheet: CashCountWorksheet = {
    date: '2026-12-01',
    legalEntityId: ENTITY_ID,
    books: 'tt133',
    bookAvailable: true,
    accounts: [{ account: '1000', bookBalance: '1250.50', supported: true }],
  };

  it('renders Global CashCountCard with 1000 account, USD formatting, no Circular 133/99 note, and no coworker chat', () => {
    const html = renderWithContext(
      <CashCountCard slug="acme-us" legalEntityId={ENTITY_ID} ready today={new Date(2026, 11, 1)} />,
      {
        locale: 'en',
        currency: 'USD',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
        worksheet: globalWorksheet,
      },
    );
    expect(html).toContain('1000');
    expect(html).toContain('$1,250.50');
    expect(html).toContain('Amount counted (USD)');
    expect(html).not.toContain('Circular 133');
    expect(html).not.toContain('Circular 99');
    expect(html).not.toContain('(dong)');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).toContain('min-h-11');
  });

  it('fails closed to VN mode on CashCountCard when cached org slug does not match route slug', () => {
    const html = renderWithContext(
      <CashCountCard slug="vn-shop" legalEntityId={ENTITY_ID} ready today={new Date(2026, 11, 1)} />,
      {
        locale: 'en',
        currency: 'VND',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
        worksheet: {
          date: '2026-12-01',
          legalEntityId: ENTITY_ID,
          books: 'tt133',
          bookAvailable: true,
          accounts: [{ account: '1111', bookBalance: '5000000', supported: true }],
        },
      },
    );
    expect(html).toContain('Amount counted (dong)');
    expect(html).toContain('Circular 133');
    expect(html).toContain('1111');
  });

  it('renders Global CashForecastView with USD decimals, Global payroll/AR labels, and zero VN tax sections/markers', () => {
    const html = renderWithContext(
      <CashForecastView data={GLOBAL_FORECAST} slug="acme-us" includeTaxEstimates={false} projectsAppEnabled includeProjectInflows />,
      {
        locale: 'en',
        currency: 'USD',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      },
    );
    expect(html).toContain('$10,000.50');
    expect(html).toContain('Projected payroll &amp; benefits');
    expect(html).toContain('Payroll taxes &amp; benefits');
    expect(html).toContain('Payroll &amp; Benefits');
    expect(html).toContain('Accounts Receivable (1100)');
    expect(html).not.toContain('BHXH');
    expect(html).not.toContain('AR 131');
    expect(html).not.toContain('data-testid="cash-forecast-tax-estimates"');
    expect(html).not.toContain('Tax due dates in the next 30 days');
    expect(html).not.toContain('Hỏi Ly');
  });

  it('fails closed on CashForecastView when cached org slug mismatches route slug', () => {
    const html = renderWithContext(
      <CashForecastView data={GLOBAL_FORECAST} slug="vn-shop" includeTaxEstimates={false} projectsAppEnabled includeProjectInflows />,
      {
        locale: 'en',
        currency: 'VND',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      },
    );
    expect(html).toContain('data-testid="cash-forecast-tax-estimates"');
    expect(html).toContain('Tax due dates in the next 30 days');
    expect(html).toContain('Payroll &amp; BHXH');
    expect(html).toContain('AR 131');
  });

  it('renders JournalVoucherFormPanel with international chart accounts and decimal USD/KWD pre-fill in both en and vi locales', () => {
    const intlChart = [
      { code: '1000', name: 'Cash on Hand', parentCode: null, rootCode: '1000', active: true, custom: false },
      { code: '1100', name: 'Accounts Receivable', parentCode: null, rootCode: '1100', active: true, custom: false },
      { code: '1120', name: 'Other Receivables', parentCode: null, rootCode: '1120', active: true, custom: false },
      { code: '2390', name: 'Other Current Liabilities', parentCode: null, rootCode: '2390', active: true, custom: false },
    ];
    const usdCopy = {
      description: 'Cash count difference on 01/12/2026',
      date: '2026-12-01',
      note: 'Started from cash count',
      lines: [
        { account: '1120', debit: '12.5000', credit: '' },
        { account: '1000', debit: '', credit: '12.5000' },
      ],
    };
    const enHtml = renderWithContext(
      <JournalVoucherFormPanel slug="acme-us" onClose={() => undefined} copyFrom={usdCopy} />,
      {
        locale: 'en',
        currency: 'USD',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
        accounts: intlChart,
        booksRegime: { regime: 'us_gaap', chartVersion: '2026.1' },
      },
    );
    expect(enHtml).toContain('1000 · Cash on Hand');
    expect(enHtml).toContain('1120 · Other Receivables');
    expect(enHtml).toContain('$12.50');

    const viHtml = renderWithContext(
      <JournalVoucherFormPanel slug="acme-us" onClose={() => undefined} copyFrom={usdCopy} />,
      {
        locale: 'vi',
        currency: 'USD',
        org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
        accounts: intlChart,
        booksRegime: { regime: 'us_gaap', chartVersion: '2026.1' },
      },
    );
    expect(viHtml).toContain('1120 · Other Receivables');
    expect(viHtml).toContain('12,50');

    const kwdCopy = {
      description: 'Cash count difference KWD',
      date: '2026-12-01',
      lines: [
        { account: '1120', debit: '1.2550', credit: '' },
        { account: '1000', debit: '', credit: '1.2550' },
      ],
    };
    const kwdEnHtml = renderWithContext(
      <JournalVoucherFormPanel slug="acme-kw" onClose={() => undefined} copyFrom={kwdCopy} />,
      {
        locale: 'en',
        currency: 'KWD',
        org: { slug: 'acme-kw', role: 'owner', localizationPack: 'global', baseCurrency: 'KWD' },
        accounts: intlChart,
        booksRegime: { regime: 'ifrs_sme', chartVersion: '2026.1' },
      },
    );
    expect(kwdEnHtml).toContain('1.255');
    const kwdViHtml = renderWithContext(
      <JournalVoucherFormPanel slug="acme-kw" onClose={() => undefined} copyFrom={kwdCopy} />,
      {
        locale: 'vi',
        currency: 'KWD',
        org: { slug: 'acme-kw', role: 'owner', localizationPack: 'global', baseCurrency: 'KWD' },
        accounts: intlChart,
        booksRegime: { regime: 'ifrs_sme', chartVersion: '2026.1' },
      },
    );
    expect(kwdViHtml).toContain('1,255');
  });

  it('validates decimal CashForecastItems drafts and contract schema for USD/KWD while rejecting fractional VND/JPY', () => {
    const base = {
      label: 'Office rent',
      category: 'rent' as const,
      direction: 'out' as const,
      amount: '1250.50',
      firstDate: '2026-12-05',
      recurrence: 'monthly' as const,
      endDate: '',
    };
    expect(forecastItemDraftErrors(base, 'USD', 'en')).toEqual({});
    expect(forecastItemDraftErrors({ ...base, amount: '1250,50' }, 'USD', 'vi')).toEqual({});
    expect(forecastItemDraftErrors({ ...base, amount: '1250.505' }, 'USD', 'en')).toEqual({ amount: true });
    expect(forecastItemDraftErrors({ ...base, amount: '1.255' }, 'KWD', 'en')).toEqual({});
    expect(forecastItemDraftErrors({ ...base, amount: '1250.50' }, 'VND', 'en')).toEqual({ amount: true });
    expect(forecastItemDraftErrors({ ...base, amount: '1250.50' }, 'JPY', 'en')).toEqual({ amount: true });
    expect(
      zCashForecastItemSet.safeParse({
        label: 'Office rent',
        category: 'rent',
        direction: 'out',
        amount: '1250.50',
        firstDate: '2026-12-05',
        recurrence: 'monthly',
      }).success,
    ).toBe(true);
    expect(
      zCashForecastItemSet.safeParse({
        label: 'Zero',
        category: 'rent',
        direction: 'out',
        amount: '0.00',
        firstDate: '2026-12-05',
        recurrence: 'once',
      }).success,
    ).toBe(false);
  });

  it('keeps 1:1 en.ts and vi.ts i18n key parity and zero em dashes in Cash Forecast and Cash Count messages', () => {
    expect(Object.keys(viMessages.financeCashForecast.projectInflows).sort()).toEqual(
      Object.keys(en.financeCashForecast.projectInflows).sort(),
    );
    expect(Object.keys(viMessages.financeCashForecast.dipAlert).sort()).toEqual(
      Object.keys(en.financeCashForecast.dipAlert).sort(),
    );
    expect(Object.keys(viMessages.financeCashForecast.autoOutflows).sort()).toEqual(
      Object.keys(en.financeCashForecast.autoOutflows).sort(),
    );
    expect(Object.keys(viMessages.financeCashForecast.notIncluded).sort()).toEqual(
      Object.keys(en.financeCashForecast.notIncluded).sort(),
    );
    expect(Object.keys(viMessages.financeOverview.cashCount).sort()).toEqual(
      Object.keys(en.financeOverview.cashCount).sort(),
    );
    expect(Object.keys(viMessages.financeOverview.cashCount.record).sort()).toEqual(
      Object.keys(en.financeOverview.cashCount.record).sort(),
    );
    const serialized = JSON.stringify([en.financeCashForecast, viMessages.financeCashForecast, en.financeOverview.cashCount, viMessages.financeOverview.cashCount]);
    expect(serialized).not.toContain('\u2014');
  });
});
