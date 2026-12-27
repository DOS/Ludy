// SPDX-License-Identifier: AGPL-3.0-only
// Book currency and chart parity of the daily accounting cards (#12515): a Global org sees its own currency and account codes, a Vietnam org keeps VND and TT133/TT99. Server rendered with the
// answers seeded in the cache; nothing is called.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankLine } from '@ludy/kernel-contract';
import type { ChartAccount } from '../src/lib/accounts.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="#link">{children}</a>,
  useParams: () => ({ slug: 'acme' }),
}));

const { StockCounts } = await import('../src/components/stock-counts.tsx');
const { BankSignDepositLine } = await import('../src/components/bank-sign-deposit-line.tsx');
const { BankPayrollLine } = await import('../src/components/bank-payroll-line.tsx');
const { AdsBooksStrip } = await import('../src/components/ads-books-strip.tsx');
const { allowedFeeAccounts } = await import('../src/components/bank-fee-settlement-dialog.tsx');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function render(node: ReactNode, currency: string): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

const account = (code: string): ChartAccount => ({ code, name: code, parentCode: null, rootCode: code.split('.')[0] ?? code, active: true, custom: false });
const chart = ['6425', '6422', '635', '6300', '6200', '6300.1', '7100'].map(account);

const count = {
  id: 'cnt-1',
  countDate: '2026-12-10',
  status: 'confirmed',
  lossNormPercent: '0',
  note: null,
  surplus: '1250',
  surplusVoucherId: null,
  surplusProposalId: null,
  lines: [],
};

const bankLine = { id: 'line-1', date: '2026-12-10' } as unknown as BankLine;

describe('book currency and chart parity of the accounting cards (#12515)', () => {
  beforeEach(() => {
    cache.current.clear();
    setActiveLocale('en');
  });

  it('offers only the fee accounts of the chart the server suggested', () => {
    expect(allowedFeeAccounts(chart, '6300').map((a) => a.code)).toEqual(['6300', '6200', '6300.1', '7100']);
    expect(allowedFeeAccounts(chart, '6425').map((a) => a.code)).toEqual(['6425', '6422', '635']);
  });

  it.each([
    ['global', 'USD', ['(4900)', '(2000)', 'account 2390', '5000/1120/2390'], ['(711)', '3381', 'value="3388"']],
    ['vn', 'VND', ['(711)', '(3388)', '(331)', 'account 3381', '632/1381/3381'], ['(4900)', '2390']],
  ])('labels the count surplus by the %s chart', (pack, currency, shown, hidden) => {
    cache.current.setQueryData(['org', 'get'], { slug: 'acme', localizationPack: pack, baseCurrency: currency });
    cache.current.setQueryData(['stock', 'counts', 'list'], [count]);
    const html = render(<StockCounts legalEntityId={undefined} ready canWrite />, currency);
    for (const text of shown) expect(html).toContain(text);
    for (const text of hidden) expect(html).not.toContain(text);
    expect(html.includes('₫')).toBe(currency === 'VND');
  });

  it('labels by the books regime, not the pack, for a Global org that keeps TT133 books', () => {
    cache.current.setQueryData(['org', 'get'], { slug: 'acme', localizationPack: 'global', baseCurrency: 'USD' });
    cache.current.setQueryData(['booksRegime', 'effective'], { regime: 'tt133' });
    cache.current.setQueryData(['stock', 'counts', 'list'], [count]);
    const html = render(<StockCounts legalEntityId={undefined} ready canWrite />, 'USD');
    expect(html).toContain('(711)');
    expect(html).toContain('value="3388"');
    expect(html).not.toContain('(4900)');
  });

  it('keeps the Vietnam labels while the org of this address is not the one read', () => {
    cache.current.setQueryData(['org', 'get'], { slug: 'other', localizationPack: 'global', baseCurrency: 'USD' });
    cache.current.setQueryData(['stock', 'counts', 'list'], [count]);
    const html = render(<StockCounts legalEntityId={undefined} ready canWrite />, 'VND');
    expect(html).toContain('(711)');
    expect(html).not.toContain('(4900)');
  });

  it('formats payroll candidates in org book currency while keeping signed deposits in their own currency', () => {
    const payrollUsd = render(
      <BankPayrollLine slug="acme" line={bankLine} bankAccount="1010" candidates={[{ runId: 'run-1', month: '2026-11', kind: 'net_pay', amount: '1250', reason: 'amount' } as never]} />,
      'USD',
    );
    expect(payrollUsd).toContain('$');
    expect(payrollUsd).not.toContain('₫');
    const payrollVnd = render(
      <BankPayrollLine slug="acme" line={bankLine} bankAccount="1121" candidates={[{ runId: 'run-1', month: '2026-11', kind: 'net_pay', amount: '1250000', reason: 'amount' } as never]} />,
      'VND',
    );
    expect(payrollVnd).toContain('₫');
    const deposit = render(
      <BankSignDepositLine line={bankLine} onPrepareProposal={() => undefined} candidates={[{ envelopeId: 'env-1', title: 'Lease', memoToken: 'HD1', amount: '1250', currency: 'VND', reason: 'amount_memo' } as never]} />,
      'USD',
    );
    expect(deposit).toContain('₫');
  });

  it('compares a dollar ad account with dollar books', () => {
    const acc = { id: 'ad-1', currency: 'USD', expenseAccountCode: '6300', legalEntityId: 'e1', provider: 'sandbox_ads' } as never;
    cache.current.setQueryData(['ledger', 'account'], {
      account: { code: '6300', name: 'Bank and platform charges' },
      lines: [{ debit: '900.0000', credit: '0.0000', counterAccounts: ['2000'], reversal: false }],
    });
    const html = render(<AdsBooksStrip account={acc} slug="acme" months={[{ month: '2026-11', spend: '1200' } as never]} todayMonth="2026-12" financeOn shellEntityId="e1" />, 'USD');
    for (const amount of ['$1,200', '$900', '$300']) expect(html).toContain(amount);
    expect(html).not.toContain('₫');
  });

  it('says an ad account outside the book currency is not compared, naming the book currency', () => {
    const acc = { id: 'ad-1', currency: 'VND', expenseAccountCode: '6300', legalEntityId: 'e1', provider: 'sandbox' } as never;
    const html = render(<AdsBooksStrip account={acc} slug="acme" months={[]} todayMonth="2026-12" financeOn shellEntityId="e1" />, 'USD');
    expect(html).toContain('Books are in USD, this account in VND.');
  });
});
