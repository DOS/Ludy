// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 16-3 (#12439): Bad Debt Provision Global pack UI, decimal currency voucher drafting
// (USD/EUR/GBP/SGD 2 decimals, KWD/BHD 3 decimals), VND whole-dong rejection of fractional amounts,
// fail-closed orgMatchesSlug guard, Global vs Vietnam Circular 48 guidance copy, and EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { badDebtKey, parseBadDebtKey, type BadDebtProvision } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  BAD_DEBT_ACCOUNTS,
  GLOBAL_BAD_DEBT_ACCOUNTS,
  badDebtMinorUnits,
  badDebtVoucher,
  badDebtVoucherToJournalCopy,
  postedBadDebtProvision,
  resolveBadDebtAccounts,
} from '../src/lib/bad-debt-provision-voucher.ts';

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

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0190a000-0000-7000-8000-000000000001',
    entities: [{ id: '0190a000-0000-7000-8000-000000000001', name: 'Acme US LLC', isDefault: true }],
  }),
}));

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

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: {}, errorMessage: String };
});

const { BadDebtProvisionCard } = await import('../src/components/bad-debt-provision-card.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const DOC1 = '0190a000-0000-7000-8000-0000000000a1';
const PARTY = '0190a000-0000-7000-8000-0000000000b1';

const OPTIONS = {
  body: 'Year-end bad-debt provision',
  memo: 'Bad-debt provision: 1 overdue invoice, 0 typed rates',
  expiredNote: '',
};

const globalView = (over: Partial<BadDebtProvision> = {}): BadDebtProvision => ({
  asOf: '2026-12-31',
  legalEntityId: ENTITY_ID,
  regime: 'us_gaap',
  bookCurrency: 'USD',
  accounts: { expense: '6200', provision: '1110' },
  rule: { source: 'Ludy aging reference (US GAAP ASC 326)', validFrom: '2020-01-01', validTo: '2099-12-31', expired: false },
  rows: [
    {
      documentId: DOC1,
      partyId: PARTY,
      partyName: 'Northwind LLC',
      series: 'INV',
      number: '101',
      dueDate: '2026-03-01',
      amountDue: '418.33',
      daysOverdue: 305,
      monthsOverdue: 10,
      band: 'months_6_to_12',
      tablePercent: '30',
      percent: '30',
      overridden: false,
      provision: '125.5',
    },
  ],
  required: '225.75',
  existing: '100.25',
  difference: '125.50',
  kind: 'top_up',
  overrideCount: 0,
  undated: '0',
  truncated: false,
  provisional: true,
  ...over,
});

const vnView = (over: Partial<BadDebtProvision> = {}): BadDebtProvision => ({
  asOf: '2026-12-31',
  legalEntityId: ENTITY_ID,
  regime: 'tt133',
  bookCurrency: 'VND',
  accounts: { expense: '642', provision: '2293' },
  rule: { source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31', expired: false },
  rows: [
    {
      documentId: DOC1,
      partyId: PARTY,
      partyName: 'Công ty An Khang',
      series: 'C26TAA',
      number: '17',
      dueDate: '2026-03-01',
      amountDue: '10000000',
      daysOverdue: 305,
      monthsOverdue: 10,
      band: 'months_6_to_12',
      tablePercent: '30',
      percent: '30',
      overridden: false,
      provision: '3000000',
    },
  ],
  required: '3000000',
  existing: '1000000',
  difference: '2000000',
  kind: 'top_up',
  overrideCount: 0,
  undated: '0',
  truncated: false,
  provisional: true,
  ...over,
});

function renderCard(opts: {
  slug?: string;
  locale?: 'en' | 'vi';
  currency?: string;
  org?: Record<string, unknown>;
  data?: BadDebtProvision;
  entries?: Array<{
    id: string;
    entryDate: string;
    description: string;
    sourceType: string;
    lines: Array<{ accountCode: string }>;
    reverses: unknown;
    reversedBy: unknown;
    voucher?: { code: string } | null;
  }>;
}): string {
  const locale = opts.locale ?? 'en';
  setActiveLocale(locale);
  const qc = new QueryClient();
  if (opts.org) qc.setQueryData(['org', 'get'], opts.org);
  if (opts.data) qc.setQueryData(['financeBadDebtProvision', 'get'], opts.data);
  if (opts.entries) qc.setQueryData(['journal', 'list'], opts.entries);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency={opts.currency ?? 'VND'}>
          <BadDebtProvisionCard slug={opts.slug ?? 'acme-us'} legalEntityId={ENTITY_ID} ready today={new Date('2026-12-06T05:00:00Z')} />
        </OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('Bad Debt Provision decimal voucher drafting & account resolution (#12439)', () => {
  it('resolves Global (6200/1110) vs Vietnam (642/2293) accounts and currency minor units', () => {
    expect(resolveBadDebtAccounts(globalView())).toEqual(GLOBAL_BAD_DEBT_ACCOUNTS);
    expect(resolveBadDebtAccounts({ regime: 'uk_gaap' })).toEqual({ expense: '6200', provision: '1110' });
    expect(resolveBadDebtAccounts({ regime: 'ifrs_sme' })).toEqual({ expense: '6200', provision: '1110' });
    expect(resolveBadDebtAccounts(vnView())).toEqual(BAD_DEBT_ACCOUNTS);
    expect(resolveBadDebtAccounts({ regime: 'tt99' })).toEqual({ expense: '642', provision: '2293' });

    expect(badDebtMinorUnits('USD')).toBe(2);
    expect(badDebtMinorUnits('EUR')).toBe(2);
    expect(badDebtMinorUnits('GBP')).toBe(2);
    expect(badDebtMinorUnits('SGD')).toBe(2);
    expect(badDebtMinorUnits('KWD')).toBe(3);
    expect(badDebtMinorUnits('BHD')).toBe(3);
    expect(badDebtMinorUnits('VND')).toBe(0);
    expect(badDebtMinorUnits('JPY')).toBe(0);
  });

  it('drafts balanced 125.50 USD top-up and EUR/GBP/SGD release vouchers on 6200 / 1110', () => {
    const topUp = badDebtVoucher(globalView(), OPTIONS);
    expect(topUp.ok).toBe(true);
    if (!topUp.ok) return;
    expect(topUp.voucher.date).toBe('2026-12-31');
    expect(parseBadDebtKey(topUp.voucher.description)).toBe('2026-12-31');
    expect(topUp.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['6200', '125.50', ''],
      ['1110', '', '125.50'],
    ]);
    expect(topUp.voucher.lines.every((l) => l.memo.includes('Ludy aging reference (US GAAP ASC 326)'))).toBe(true);
    expect(topUp.voucher.lines.every((l) => !l.memo.includes('TT48'))).toBe(true);

    const copy = badDebtVoucherToJournalCopy(topUp.voucher, 'note');
    expect(copy.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['6200', '125.50', ''],
      ['1110', '', '125.50'],
    ]);

    const release = badDebtVoucher(
      globalView({
        regime: 'ifrs_sme',
        bookCurrency: 'EUR',
        existing: '500.00',
        required: '374.50',
        difference: '-125.5',
        kind: 'release',
      }),
      OPTIONS,
    );
    expect(release.ok).toBe(true);
    if (!release.ok) return;
    expect(release.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
      ['1110', '125.50', ''],
      ['6200', '', '125.50'],
    ]);
  });

  it('supports 3-decimal KWD/BHD vouchers and rejects amounts exceeding minor units or negative allowance balances', () => {
    const kwd = badDebtVoucher(
      globalView({
        regime: 'ifrs_sme',
        bookCurrency: 'KWD',
        existing: '10.125',
        required: '25.500',
        difference: '15.375',
      }),
      OPTIONS,
    );
    expect(kwd.ok).toBe(true);
    if (kwd.ok) {
      expect(kwd.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
        ['6200', '15.375', ''],
        ['1110', '', '15.375'],
      ]);
    }

    expect(badDebtVoucher(globalView({ bookCurrency: 'KWD', difference: '15.3755' }), OPTIONS)).toEqual({
      ok: false,
      block: 'not_whole',
    });
    expect(badDebtVoucher(globalView({ bookCurrency: 'USD', difference: '125.505' }), OPTIONS)).toEqual({
      ok: false,
      block: 'not_whole',
    });
    expect(badDebtVoucher(globalView({ existing: '-0.01', difference: '125.51' }), OPTIONS)).toEqual({
      ok: false,
      block: 'negative_balance',
    });
  });

  it('keeps strict VND whole-dong rejection of fractional VND and 642/2293 accounts for Vietnam orgs', () => {
    expect(badDebtVoucher(vnView({ difference: '2000000.5' }), OPTIONS)).toEqual({
      ok: false,
      block: 'not_whole',
    });
    expect(badDebtVoucher(vnView({ existing: '1000000.25' }), OPTIONS)).toEqual({
      ok: false,
      block: 'not_whole',
    });
    const ok = badDebtVoucher(vnView(), OPTIONS);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.voucher.lines.map((l) => [l.account, l.debit, l.credit])).toEqual([
        ['642', '2000000', ''],
        ['2293', '', '2000000'],
      ]);
    }
  });

  it('detects standing posted vouchers on 1110 for Global orgs without matching 2293 or 1111', () => {
    const intlEntry = {
      id: 'e-intl',
      description: `${badDebtKey('2026-12-31')} Allowance adjustment`,
      sourceType: 'finance.journal_voucher',
      lines: [{ accountCode: '6200' }, { accountCode: '1110' }],
      reverses: null,
      reversedBy: null,
    };
    expect(postedBadDebtProvision([intlEntry], '2026-12-31', '1110')?.id).toBe('e-intl');
    expect(postedBadDebtProvision([intlEntry], '2026-12-31', '2293')).toBeNull();
    expect(
      postedBadDebtProvision([{ ...intlEntry, lines: [{ accountCode: '1111' }] }], '2026-12-31', '1110'),
    ).toBeNull();
  });
});

describe('BadDebtProvisionCard Global vs VN guidance, orgMatchesSlug guard, and accessibility (#12439)', () => {
  it('renders international US GAAP / UK GAAP / IFRS for SMEs guidance and 1110/6200 copy on Global orgs without Circular 48 wording', () => {
    const usHtml = renderCard({
      slug: 'acme-us',
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      data: globalView({ regime: 'us_gaap', bookCurrency: 'USD' }),
      entries: [],
    });
    expect(usHtml).toContain('US GAAP (ASC 326 CECL)');
    expect(usHtml).toContain('account 6200');
    expect(usHtml).toContain('1110');
    expect(usHtml).toContain('Balance of account 1110 in the books');
    expect(usHtml).not.toContain('Circular 48');
    expect(usHtml).not.toContain('TT48');
    expect(usHtml).not.toContain('account 2293');
    expect(usHtml).toContain('data-testid="bad-debt-propose-button"');
    expect(usHtml).not.toContain('data-testid="bad-debt-voucher-block"');
    expect(usHtml).toContain('pointer-coarse:min-h-11');

    const ukHtml = renderCard({
      slug: 'acme-uk',
      locale: 'en',
      currency: 'GBP',
      org: { slug: 'acme-uk', role: 'owner', localizationPack: 'global', baseCurrency: 'GBP' },
      data: globalView({
        regime: 'uk_gaap',
        bookCurrency: 'GBP',
        rule: { source: 'Ludy aging reference (UK GAAP FRS 102 Sec. 11)', validFrom: '2015-01-01', validTo: '2099-12-31', expired: false },
      }),
      entries: [],
    });
    expect(ukHtml).toContain('UK GAAP (FRS 102 Section 11)');
    expect(ukHtml).not.toContain('Circular 48');

    const ifrsHtml = renderCard({
      slug: 'acme-sg',
      locale: 'vi',
      currency: 'SGD',
      org: { slug: 'acme-sg', role: 'owner', localizationPack: 'global', baseCurrency: 'SGD' },
      data: globalView({
        regime: 'ifrs_sme',
        bookCurrency: 'SGD',
        rule: { source: 'Ludy aging reference (IFRS for SMEs Sec. 11)', validFrom: '2015-01-01', validTo: '2099-12-31', expired: false },
      }),
      entries: [],
    });
    expect(ifrsHtml).toContain('IFRS for SMEs (Mục 11)');
    expect(ifrsHtml).toContain('Số dư tài khoản 1110 trong sổ');
    expect(ifrsHtml).not.toContain('Thông tư 48');
  });

  it('respects server regime tt133 and preserves Circular 48 expiry warning even on a Global-pack org whose entity still uses fallback TT133 books', () => {
    const fallbackHtml = renderCard({
      slug: 'acme-global-fallback',
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-global-fallback', role: 'owner', localizationPack: 'global', baseCurrency: 'VND' },
      data: vnView({
        asOf: '2027-01-31',
        regime: 'tt133',
        rule: { source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31', expired: true },
      }),
      entries: [],
    });
    expect(fallbackHtml).toContain('data-testid="bad-debt-expired"');
    expect(fallbackHtml).toContain('Circular 48 applies only to the end of 31/12/2026');
    expect(fallbackHtml).toContain('Balance of account 2293 in the books');
    expect(fallbackHtml).not.toContain('US GAAP');
  });

  it('shows posted badge on Global org when a standing 1110 voucher exists and keeps Circular 48 + 2293 intact on Vietnam orgs', () => {
    const postedGlobal = renderCard({
      slug: 'acme-us',
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      data: globalView(),
      entries: [
        {
          id: 'e-1110',
          entryDate: '2026-12-31',
          description: `${badDebtKey('2026-12-31')} Year-end bad-debt provision`,
          sourceType: 'finance.journal_voucher',
          lines: [{ accountCode: '6200' }, { accountCode: '1110' }],
          reverses: null,
          reversedBy: null,
          voucher: { code: 'JV00012' },
        },
      ],
    });
    expect(postedGlobal).toContain('data-testid="bad-debt-posted"');
    expect(postedGlobal).toContain('JV00012');
    expect(postedGlobal).not.toContain('data-testid="bad-debt-propose-button"');

    const vnHtml = renderCard({
      slug: 'viet-co',
      locale: 'vi',
      currency: 'VND',
      org: { slug: 'viet-co', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' },
      data: vnView(),
      entries: [],
    });
    expect(vnHtml).toContain('Điều 6 khoản 2 điểm a TT48/2019/TT-BTC');
    expect(vnHtml).toContain('Số dư tài khoản 2293 trong sổ');
    expect(vnHtml).not.toContain('US GAAP');
    expect(vnHtml).not.toContain('1110');
  });

  it('fails closed on org slug mismatch during tenant switch so stale Global pack or voucher actions never leak', () => {
    const mismatched = renderCard({
      slug: 'viet-co',
      locale: 'en',
      currency: 'VND',
      org: { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' },
      data: globalView(),
      entries: [],
    });
    expect(mismatched).not.toContain('data-testid="bad-debt-table"');
    expect(mismatched).not.toContain('data-testid="bad-debt-propose-button"');
    expect(mismatched).not.toContain('US GAAP (ASC 326 CECL)');
  });

  it('maintains 1:1 EN/VI i18n key parity in financeOverview.badDebt and contains zero em dashes', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const path = prefix ? `${prefix}.${k}` : k;
          if (v && typeof v === 'object' && !Array.isArray(v)) return collectKeys(v as Record<string, unknown>, path);
          return [path];
        })
        .sort();

    const enBadDebt = en.financeOverview.badDebt as unknown as Record<string, unknown>;
    const viBadDebt = viMessages.financeOverview.badDebt as unknown as Record<string, unknown>;
    expect(collectKeys(enBadDebt)).toEqual(collectKeys(viBadDebt));
    expect(JSON.stringify(enBadDebt)).not.toContain('\u2014');
    expect(JSON.stringify(viBadDebt)).not.toContain('\u2014');
  });
});
