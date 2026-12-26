// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 18-5 (#12572): Month-Close and Year-End Close Checklists live Global hub,
// book-currency bank balance mismatch formatting (USD/EUR/GBP never VND), Vietnam-only item & DUE_BASIS
// filtering on Global orgs, Global 4-digit account codes (1000/1100/1130/1510/2000/2300/3100/3200/8900),
// fail-closed orgMatchesSlug guard, 100% Vietnam TT133/TT99 + VND zero-regression, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MonthClose, MonthCloseItem, MonthCloseKey, YearEnd, YearEndItem, YearEndKey } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  GLOBAL_MONTH_CLOSE_KEYS,
  VN_ONLY_MONTH_CLOSE_KEYS,
  filterMonthCloseItems,
  monthClosePhaseStates,
} from '../src/lib/month-close.ts';
import {
  GLOBAL_YEAR_END_KEYS,
  VN_ONLY_YEAR_END_KEYS,
  filterYearEndItems,
  yearEndBasisKey,
} from '../src/lib/year-end.ts';

const chosenEntity = vi.hoisted(() => ({
  current: {
    ready: true,
    legalEntityId: '0190a000-0000-7000-8000-000000000001' as string | null,
    entities: [{ id: '0190a000-0000-7000-8000-000000000001', name: 'Acme US LLC', isDefault: true }],
  },
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    hash,
    className,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    className?: string;
    'data-testid'?: string;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, encodeURIComponent(v));
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} data-testid={testId}>
        {children}
      </a>
    );
  },
  useLocation: () => ({ searchStr: '', hash: '', pathname: '/acme-us/accounting/month-end' }),
  useParams: () => ({ slug: 'acme-us' }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => chosenEntity.current,
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/lib/api.ts', () => {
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
          return (opts?: object) => ({
            mutationFn: () => Promise.reject(new Error('not mutated')),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: {},
    apiFetch: vi.fn(),
    uploadFiles: vi.fn(),
    errorMessage: (e: unknown) => String(e),
  };
});

const { MonthCloseCard } = await import('../src/components/month-close-card.tsx');
const { YearEndCard } = await import('../src/components/year-end-card.tsx');
const { InternationalMonthEndHubView, MonthEndHubView } = await import('../src/routes/month-end-hub.tsx');
const { YearClosingFormCard } = await import('../src/routes/year-closing.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const TODAY_MONTH = new Date(2026, 10, 22);
const TODAY_YEAR = new Date(2027, 0, 10);

const mcItem = (key: MonthCloseKey, count: number, over: Partial<MonthCloseItem> = {}): MonthCloseItem => ({
  key,
  count,
  period: null,
  ...over,
});

const yeItem = (key: YearEndKey, state: YearEndItem['state'], over: Partial<YearEndItem> = {}): YearEndItem => ({
  key,
  state,
  waiting: false,
  count: state === 'open' ? 1 : 0,
  due: null,
  ...over,
});

const FULL_MONTH_CLOSE: MonthClose = {
  month: '2026-10',
  legalEntityId: ENTITY_ID,
  items: [
    mcItem('proposals', 3),
    mcItem('invoices', 2, { period: '2026-10' }),
    mcItem('bank', 5, { bankBalanceMismatch: { count: 1, difference: '125.50' } }),
    mcItem('cash', 2),
    mcItem('advances', 1),
    mcItem('marketplace', 4),
    mcItem('stock', 0),
    mcItem('vat', 1, { period: '2026-10' }),
    mcItem('depreciation', 1),
    mcItem('opening_depreciation', 1),
    mcItem('lock', 1),
  ],
};

const FULL_YEAR_END: YearEnd = {
  year: 2026,
  legalEntityId: ENTITY_ID,
  over: true,
  items: [
    yeItem('balances', 'open', { count: 4, partyless: 2 }),
    yeItem('depreciation', 'open', { count: 3, unregistered: 2 }),
    yeItem('stock_count', 'done'),
    yeItem('closing_entry', 'open', { stale: true }),
    yeItem('result_carried', 'open'),
    yeItem('months_locked', 'open'),
    yeItem('statements', 'open', { due: '2027-03-31' }),
    yeItem('cit', 'open', { due: '2027-03-31' }),
    yeItem('pit', 'open', { due: '2027-03-31' }),
    yeItem('household_return', 'open', { due: '2027-02-01' }),
    yeItem('einvoice_series', 'open'),
  ],
};

function renderWithContext(
  node: ReactNode,
  opts: {
    locale?: 'en' | 'vi';
    currency?: string;
    org?: Record<string, unknown>;
    monthClose?: MonthClose;
    monthCloseNote?: { openKeys: string; note: { ai: 'used'; text: string; order: MonthCloseKey[] } };
    yearEnd?: YearEnd;
    yearEndNote?: { openKeys: string; note: { ai: 'used'; text: string; order: YearEndKey[] } };
    taxProfile?: { obligations?: string[]; fiscalYearEndMonth?: number };
    booksEffective?: Record<string, unknown>;
  } = {},
): string {
  const locale = opts.locale ?? 'en';
  setActiveLocale(locale);
  const qc = new QueryClient();
  if (opts.org) qc.setQueryData(['org', 'get'], opts.org);
  if (opts.monthClose) qc.setQueryData(['financeMonthClose', 'get'], opts.monthClose);
  if (opts.monthCloseNote) {
    qc.setQueryData(['financeMonthClose', 'explain', opts.monthCloseNote.openKeys], opts.monthCloseNote.note);
  }
  if (opts.yearEnd) qc.setQueryData(['financeYearEnd', 'get'], opts.yearEnd);
  if (opts.yearEndNote) {
    qc.setQueryData(['financeYearEnd', 'explain', opts.yearEndNote.openKeys], opts.yearEndNote.note);
  }
  if (opts.taxProfile) qc.setQueryData(['org', 'taxProfile'], opts.taxProfile);
  if (opts.booksEffective) qc.setQueryData(['booksRegime', 'effective'], opts.booksEffective);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency={opts.currency ?? 'VND'}>{node}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const visibleText = (html: string): string => html.replace(/<[^>]+>/g, ' ');

describe('Month-Close & Year-End pure Global filtering helpers (#12572)', () => {
  it('filters VN-only month-close items on Global orgs and preserves all 11 items on VN orgs', () => {
    expect(VN_ONLY_MONTH_CLOSE_KEYS).toEqual(['vat', 'invoices', 'marketplace']);
    expect(GLOBAL_MONTH_CLOSE_KEYS).toEqual([
      'proposals',
      'bank',
      'cash',
      'advances',
      'stock',
      'depreciation',
      'opening_depreciation',
      'lock',
    ]);
    const globalItems = filterMonthCloseItems(FULL_MONTH_CLOSE.items, { isGlobal: true });
    expect(globalItems.map((i) => i.key)).toEqual([
      'proposals',
      'bank',
      'cash',
      'advances',
      'stock',
      'depreciation',
      'opening_depreciation',
      'lock',
    ]);
    expect(filterMonthCloseItems(FULL_MONTH_CLOSE.items, { isGlobal: false })).toHaveLength(11);
    expect(filterMonthCloseItems(FULL_MONTH_CLOSE.items)).toHaveLength(11);
  });

  it('computes 4-phase stepper states ignoring VN-only items on Global orgs and flagging bank balance mismatch', () => {
    const onlyVnOpen: MonthCloseItem[] = [
      mcItem('proposals', 0),
      mcItem('invoices', 5),
      mcItem('bank', 0),
      mcItem('marketplace', 3),
      mcItem('stock', 0),
      mcItem('vat', 1),
      mcItem('lock', 1),
    ];
    expect(monthClosePhaseStates(onlyVnOpen, { isGlobal: true })).toEqual([
      { id: 'documents', status: 'completed' },
      { id: 'bankCash', status: 'completed' },
      { id: 'taxAssets', status: 'completed' },
      { id: 'lock', status: 'current' },
    ]);
    expect(monthClosePhaseStates(onlyVnOpen, { isGlobal: false })).toEqual([
      { id: 'documents', status: 'current' },
      { id: 'bankCash', status: 'upcoming' },
      { id: 'taxAssets', status: 'upcoming' },
      { id: 'lock', status: 'upcoming' },
    ]);

    const mismatchOnly: MonthCloseItem[] = [
      mcItem('proposals', 0),
      mcItem('bank', 0, { bankBalanceMismatch: { count: 1, difference: '45.25' } }),
      mcItem('lock', 1),
    ];
    expect(monthClosePhaseStates(mismatchOnly, { isGlobal: true })).toEqual([
      { id: 'documents', status: 'completed' },
      { id: 'bankCash', status: 'current' },
      { id: 'taxAssets', status: 'completed' },
      { id: 'lock', status: 'upcoming' },
    ]);
  });

  it('filters VN-only year-end items and DUE_BASIS on Global orgs while keeping VN untouched', () => {
    expect(VN_ONLY_YEAR_END_KEYS).toEqual(['cit', 'pit', 'einvoice_series', 'household_return']);
    expect(GLOBAL_YEAR_END_KEYS).toEqual([
      'balances',
      'depreciation',
      'stock_count',
      'closing_entry',
      'result_carried',
      'months_locked',
      'statements',
    ]);
    const globalItems = filterYearEndItems(FULL_YEAR_END.items, { isGlobal: true });
    expect(globalItems.map((i) => i.key)).toEqual([
      'balances',
      'depreciation',
      'stock_count',
      'closing_entry',
      'result_carried',
      'months_locked',
      'statements',
    ]);
    expect(filterYearEndItems(FULL_YEAR_END.items, { isGlobal: false })).toHaveLength(11);

    for (const key of ['statements', 'cit', 'pit', 'household_return'] as const) {
      expect(yearEndBasisKey(key, { isGlobal: true })).toBeNull();
      expect(yearEndBasisKey(key, { isGlobal: false })).toBe(key);
    }
    expect(yearEndBasisKey('balances', { isGlobal: false })).toBeNull();
  });
});

describe('MonthCloseCard & InternationalMonthEndHubView Global parity (#12572)', () => {
  it('formats bank balance mismatch in matched bookCurrency (USD/EUR/GBP, never VND) and filters VN-only items on Global orgs', () => {
    const usdHtml = renderWithContext(<MonthCloseCard slug="acme-us" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      monthClose: FULL_MONTH_CLOSE,
      monthCloseNote: {
        openKeys: 'proposals,bank,cash,advances,depreciation,opening_depreciation,lock',
        note: { ai: 'used', text: 'File VAT first.', order: ['lock'] },
      },
    });
    expect(usdHtml).not.toContain('data-testid="month-close-note"');
    expect(usdHtml).not.toContain('File VAT first.');
    expect(usdHtml).toContain('data-testid="month-close-bank-balance-mismatch"');
    expect(usdHtml).toContain('$125.50');
    expect(usdHtml).not.toContain('₫');
    expect(usdHtml).not.toContain('VND');
    expect(usdHtml).not.toContain('data-testid="month-close-item-vat"');
    expect(usdHtml).not.toContain('data-testid="month-close-item-invoices"');
    expect(usdHtml).not.toContain('data-testid="month-close-item-marketplace"');
    for (const key of GLOBAL_MONTH_CLOSE_KEYS) {
      expect(usdHtml).toContain(`data-testid="month-close-item-${key}"`);
    }
    expect(usdHtml).toContain('cash on hand (1000)');
    expect(usdHtml).toContain('staff advance (1130)');
    expect(usdHtml).toContain('(account 1510)');
    expect(usdHtml).toContain('Stock &amp; Assets');
    expect(usdHtml).not.toContain('cash on hand (111)');
    expect(usdHtml).not.toContain('staff advance (141)');
    expect(usdHtml).not.toContain('(account 214)');
    expect(usdHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const gbpHtml = renderWithContext(<MonthCloseCard slug="acme-uk" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'GBP',
      org: { slug: 'acme-uk', role: 'owner', localizationPack: 'global', baseCurrency: 'GBP' },
      monthClose: {
        ...FULL_MONTH_CLOSE,
        items: [mcItem('bank', 0, { bankBalanceMismatch: { count: 2, difference: '42.10' } }), mcItem('lock', 0)],
      },
    });
    expect(gbpHtml).toContain('£42.10');
    expect(gbpHtml).not.toContain('₫');
    expect(gbpHtml).toContain('1 of 2 items are still open.');

    const eurViHtml = renderWithContext(<MonthCloseCard slug="acme-eu" today={TODAY_MONTH} />, {
      locale: 'vi',
      currency: 'EUR',
      org: { slug: 'acme-eu', role: 'owner', localizationPack: 'global', baseCurrency: 'EUR' },
      monthClose: {
        ...FULL_MONTH_CLOSE,
        items: [mcItem('bank', 0, { bankBalanceMismatch: { count: 1, difference: '89.75' } }), mcItem('lock', 1)],
      },
    });
    expect(eurViHtml).toContain('89,75');
    expect(eurViHtml).toContain('€');
    expect(eurViHtml).not.toContain('₫');
    expect(eurViHtml).toContain('Kho &amp; Tài sản');
  });

  it('wires live financeMonthClose counts, progress stepper, USD mismatch, and deep links into InternationalMonthEndHubView via MonthEndHubView', () => {
    const html = renderWithContext(<MonthEndHubView slug="acme-us" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' },
      booksEffective: {
        regime: 'us_gaap',
        version: '2026.1',
        fiscalYearEndMonth: 12,
        countryPreset: { countryCode: 'US', defaultCurrency: 'USD' },
      },
      monthClose: FULL_MONTH_CLOSE,
    });
    expect(html).toContain('data-testid="intl-month-end-hub"');
    expect(html).toContain('data-testid="intl-month-end-live-checklist"');
    expect(html).toContain('data-testid="periodic-ops-panel"');
    expect(html).toContain('data-testid="intl-month-end-stepper"');
    expect(html).toContain('data-testid="intl-month-end-checklist-ratio"');
    expect(html).toContain('1/8 done');
    expect(html).toContain('7 of 8 items are still open.');
    expect(html).toMatch(/data-testid="intl-month-close-count-proposals"[^>]*>3</);
    expect(html).toMatch(/data-testid="intl-month-close-count-bank"[^>]*>5</);
    expect(html).toMatch(/data-testid="intl-month-close-count-cash"[^>]*>2</);
    expect(html).toMatch(/data-testid="intl-month-close-count-advances"[^>]*>1</);
    expect(html).toContain('data-testid="intl-month-close-bank-balance-mismatch"');
    expect(html).toContain('$125.50');
    expect(html).not.toContain('₫');
    expect(html).not.toContain('data-testid="intl-month-close-item-vat"');
    expect(html).not.toContain('data-testid="intl-month-close-item-invoices"');
    expect(html).not.toContain('data-testid="intl-month-close-item-marketplace"');
    expect(html).toContain('href="/acme-us/inbox?status=pending"');
    expect(html).toContain('href="/acme-us/bank?month=2026-10"');
    expect(html).toContain('href="/acme-us/fixed-assets"');
    expect(html).toContain('href="/acme-us/ledger"');
    expect(html).toContain('data-testid="intl-month-end-ai-off-note"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const directVi = renderWithContext(
      <InternationalMonthEndHubView
        slug="acme-us"
        month="2026-10"
        monthOptions={['2026-10', '2026-09']}
        onMonthChange={() => undefined}
        countryCode="US"
        baseCurrency="USD"
        regime="us_gaap"
        fiscalYearEndMonth={12}
        checklist={FULL_MONTH_CLOSE}
      />,
      { locale: 'vi', currency: 'USD' },
    );
    expect(directVi).toContain('data-testid="intl-month-end-stepper"');
    expect(directVi).toContain('tiền mặt (1000)');
    expect(directVi).toContain('tạm ứng (1130)');
    expect(directVi).toContain('(tài khoản 1510)');
    expect(directVi).not.toContain('tiền mặt (111)');
    expect(directVi).not.toContain('tạm ứng (141)');
    expect(directVi).not.toContain('(tài khoản 214)');
  });

  it('fails closed on org slug mismatch in MonthCloseCard and preserves 100% VN TT133/VND behavior', () => {
    const pending = renderWithContext(<MonthCloseCard slug="vn-shop" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'VND',
      monthClose: FULL_MONTH_CLOSE,
    });
    expect(pending).toContain('aria-busy="true"');
    expect(pending).not.toContain('data-testid="month-close-item-bank"');

    const mismatched = renderWithContext(<MonthCloseCard slug="vn-shop" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      monthClose: FULL_MONTH_CLOSE,
    });
    expect(mismatched).toContain('aria-busy="true"');
    expect(mismatched).not.toContain('data-testid="month-close-item-bank"');
    expect(mismatched).not.toContain('$125.50');

    const vnHtml = renderWithContext(<MonthCloseCard slug="vn-shop" today={TODAY_MONTH} />, {
      locale: 'vi',
      currency: 'VND',
      org: { slug: 'vn-shop', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' },
      monthClose: {
        ...FULL_MONTH_CLOSE,
        items: FULL_MONTH_CLOSE.items.map((it) =>
          it.key === 'bank' ? { ...it, bankBalanceMismatch: { count: 1, difference: '2500000' } } : it,
        ),
      },
    });
    expect(vnHtml).toContain('data-testid="month-close-item-vat"');
    expect(vnHtml).toContain('data-testid="month-close-item-invoices"');
    expect(vnHtml).toContain('data-testid="month-close-item-marketplace"');
    expect(vnHtml).toContain('tiền mặt (111)');
    expect(vnHtml).toContain('tạm ứng (141)');
    expect(vnHtml).toContain('(tài khoản 214)');
    expect(vnHtml).toContain('2.500.000');
    expect(vnHtml).toContain('₫');
    expect(vnHtml).toContain('Thuế &amp; Tài sản');
  });
});

describe('YearEndCard & YearClosingFormCard Global parity (#12572)', () => {
  it('filters VN statutory items & DUE_BASIS on Global YearEndCard and shows Global 4-digit accounts (1100/2000/2300/1130, 8900/3200/3100)', () => {
    const enHtml = renderWithContext(<YearEndCard slug="acme-us" today={TODAY_YEAR} />, {
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      yearEnd: FULL_YEAR_END,
      yearEndNote: {
        openKeys: 'balances,depreciation,closing_entry,result_carried,months_locked,statements',
        note: { ai: 'used', text: 'File CIT and PIT returns.', order: ['balances'] },
      },
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(enHtml).not.toContain('data-testid="year-end-note"');
    expect(enHtml).not.toContain('File CIT and PIT returns.');
    expect(enHtml).not.toContain('data-testid="year-end-item-cit"');
    expect(enHtml).not.toContain('data-testid="year-end-item-pit"');
    expect(enHtml).not.toContain('data-testid="year-end-item-einvoice_series"');
    expect(enHtml).not.toContain('data-testid="year-end-item-household_return"');
    expect(enHtml).not.toContain('data-testid="year-end-due-statements"');
    expect(enHtml).not.toContain('data-testid="year-end-due-hint"');
    for (const key of GLOBAL_YEAR_END_KEYS) {
      expect(enHtml).toContain(`data-testid="year-end-item-${key}"`);
    }
    const text = visibleText(enHtml);
    expect(text).toContain('AR 1100, AP 2000, unearned revenue 2300, or advances 1130');
    expect(text).toContain('1100/2000 with no party');
    expect(text).toContain('(1500, 1600, 1300)');
    expect(text).toContain('3200 (via 8900)');
    expect(text).toContain('account 3200 has not been carried to 3100');
    expect(text).toContain('Propose carry to 3100');
    expect(enHtml).toContain('href="/acme-us/ledger?report=statements&amp;period=2026"');
    expect(text).not.toMatch(/\b(131|331|3387|141|211|213|242|911|4212|4211)\b/);
    expect(text).not.toMatch(/Law on Accounting|Decree 252|Decree 68|tax calendar/i);
    expect(text).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const viHtml = renderWithContext(<YearEndCard slug="acme-us" today={TODAY_YEAR} />, {
      locale: 'vi',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      yearEnd: FULL_YEAR_END,
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    const viText = visibleText(viHtml);
    expect(viText).toContain('Phải thu 1100, Phải trả 2000, doanh thu nhận trước 2300 hoặc tạm ứng 1130');
    expect(viText).toContain('3200 (qua 8900)');
    expect(viText).toContain('Tạo đề xuất chuyển sang 3100');
    expect(viText).not.toMatch(/\b(131|331|3387|141|211|213|242|911|4212|4211)\b/);
    expect(viText).not.toMatch(/Luật Kế toán|Nghị định 252|Nghị định 68|lịch thuế/i);
  });

  it('fails closed on org slug mismatch in YearEndCard and preserves 100% VN statutory checklist & DUE_BASIS', () => {
    const pending = renderWithContext(<YearEndCard slug="vn-shop" today={TODAY_YEAR} />, {
      locale: 'en',
      currency: 'VND',
      yearEnd: FULL_YEAR_END,
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(pending).toContain('aria-busy="true"');
    expect(pending).not.toContain('data-testid="year-end-item-balances"');

    const mismatched = renderWithContext(<YearEndCard slug="vn-shop" today={TODAY_YEAR} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      yearEnd: FULL_YEAR_END,
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(mismatched).toContain('aria-busy="true"');
    expect(mismatched).not.toContain('data-testid="year-end-item-balances"');
    expect(mismatched).not.toContain('data-testid="year-end-carry-propose"');

    const vnHtml = renderWithContext(<YearEndCard slug="vn-shop" today={TODAY_YEAR} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'vn-shop', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' },
      yearEnd: FULL_YEAR_END,
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(vnHtml).toContain('data-testid="year-end-item-cit"');
    expect(vnHtml).toContain('data-testid="year-end-item-pit"');
    expect(vnHtml).toContain('data-testid="year-end-item-einvoice_series"');
    expect(vnHtml).toContain('data-testid="year-end-item-household_return"');
    expect(vnHtml).toContain('data-testid="year-end-due-statements"');
    expect(vnHtml).toContain('data-testid="year-end-due-cit"');
    expect(vnHtml).toContain('data-testid="year-end-due-hint"');
    expect(vnHtml).toContain('Law on Accounting, Art. 29(3)');
    expect(vnHtml).toContain('4212 to 4211');
    expect(vnHtml).toContain('131/331');
  });

  it('shows Global 4000-8000 / 8900 / 3200 copy on YearClosingFormCard, preserves VN 5-8 / 911 / 4212, and fails closed on slug mismatch', () => {
    const globalEn = renderWithContext(<YearClosingFormCard slug="acme-us" onClose={() => undefined} />, {
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(globalEn).toContain('4000-8000 to 8900, 3200');
    expect(globalEn).not.toContain('911');
    expect(globalEn).not.toContain('4212');

    const globalVi = renderWithContext(<YearClosingFormCard slug="acme-us" onClose={() => undefined} />, {
      locale: 'vi',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(globalVi).toContain('4000-8000 sang 8900, 3200');
    expect(globalVi).not.toContain('911');
    expect(globalVi).not.toContain('4212');

    const vnEn = renderWithContext(<YearClosingFormCard slug="vn-shop" onClose={() => undefined} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'vn-shop', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' },
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(vnEn).toContain('5-8 to 911, 4212');

    const mismatch = renderWithContext(<YearClosingFormCard slug="vn-shop" onClose={() => undefined} />, {
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      taxProfile: { fiscalYearEndMonth: 12 },
    });
    expect(mismatch).toContain('data-testid="year-closing-skeleton"');
    expect(mismatch).toContain('disabled=""');
  });
});

describe('Month-Close, Year-End, and Year-Closing i18n parity & hygiene (#12572)', () => {
  it('maintains 1:1 EN/VI key parity, matching placeholders, and zero em dashes', () => {
    const collectLeaves = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
      Object.entries(obj)
        .flatMap(([k, v]): Array<[string, string]> => {
          const path = prefix ? `${prefix}.${k}` : k;
          if (typeof v === 'string') return [[path, v]];
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            return collectLeaves(v as Record<string, unknown>, path);
          }
          return [];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const placeholdersOf = (text: string): string[] =>
      Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g), (m) => m[1] ?? '').sort();

    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [
        'financeOverview.monthClose',
        en.financeOverview.monthClose as unknown as Record<string, unknown>,
        viMessages.financeOverview.monthClose as unknown as Record<string, unknown>,
      ],
      [
        'financeOverview.yearEnd',
        en.financeOverview.yearEnd as unknown as Record<string, unknown>,
        viMessages.financeOverview.yearEnd as unknown as Record<string, unknown>,
      ],
      [
        'yearClosing',
        en.yearClosing as unknown as Record<string, unknown>,
        viMessages.yearClosing as unknown as Record<string, unknown>,
      ],
      [
        'financeMonthEndHub.intl',
        en.financeMonthEndHub.intl as unknown as Record<string, unknown>,
        viMessages.financeMonthEndHub.intl as unknown as Record<string, unknown>,
      ],
    ];

    for (const [name, enObj, viObj] of pairs) {
      const enLeaves = collectLeaves(enObj);
      const viLeaves = collectLeaves(viObj);
      expect(viLeaves.map(([k]) => k), `${name} keys`).toEqual(enLeaves.map(([k]) => k));
      const viMap = new Map(viLeaves);
      for (const [key, enVal] of enLeaves) {
        const viVal = viMap.get(key) ?? '';
        expect(placeholdersOf(viVal), `${name}.${key} placeholders`).toEqual(placeholdersOf(enVal));
        expect(enVal, `${name}.${key} en em dash`).not.toContain('\u2014');
        expect(viVal, `${name}.${key} vi em dash`).not.toContain('\u2014');
      }
    }
  });
});
