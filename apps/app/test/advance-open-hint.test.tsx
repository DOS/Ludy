// SPDX-License-Identifier: AGPL-3.0-only
// Tests for the open-advance inline hint (#6926, follow-up of #6916): pure detection of 141* advance lines in both
// voucher and general journal voucher forms (including duplicate-party folding and multi-line deduplication),
// matching against finance.advance.list results, SSR rendering in Vietnamese and English (including unknown oldest
// date and multiple persons), and query gating via QueryClientProvider.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { StaffAdvance, StaffAdvances, StaffAdvancesInput } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  findOpenAdvancesForParties,
  isAdvanceAccount,
  journalAdvancePartyIds,
  resolveKeptPartyId,
  voucherAdvancePartyIds,
} from '../src/lib/staff-advances.ts';

const queryOptionsSpy = vi.hoisted(() =>
  vi.fn(({ input }: { input: StaffAdvancesInput }) => ({
    queryKey: ['financeStaffAdvances', 'get', input] as const,
    queryFn: () => Promise.resolve(undefined as StaffAdvances | undefined),
  })),
);

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    financeStaffAdvances: {
      get: {
        queryOptions: queryOptionsSpy,
      },
    },
  },
  client: {},
  queryClient: {},
  apiFetch: () => undefined,
  getCurrentOrg: () => null,
  errorMessage: String,
}));

const { AdvanceOpenHint, AdvanceOpenHintList } = await import('../src/components/advance-open-hint.tsx');

const DATA: StaffAdvances = {
  asOf: '2026-12-06',
  legalEntityId: 'le-1',
  persons: [
    { partyId: 'p-1', name: 'Nguyễn An', balance: '600000', oldestDate: '2026-08-28', isOverdue: true, daysOpen: 100 },
    { partyId: 'p-2', name: 'Trần Bình', balance: '1000000', oldestDate: '2026-11-06', isOverdue: false, daysOpen: 30 },
    { partyId: 'p-3', name: 'Lê Cúc', balance: '250000', oldestDate: null, isOverdue: false, daysOpen: null },
  ],
  total: '1850000',
  unnamed: '0',
  overSettled: { count: 0, total: '0' },
  truncated: false,
};

const renderList = (locale: 'vi' | 'en', openAdvances: readonly StaffAdvance[]) =>
  renderToString(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <AdvanceOpenHintList openAdvances={openAdvances} />
    </IntlProvider>,
  );

describe('staff advance detection helpers (#6926)', () => {
  it('recognizes 141 and 141* sub-accounts only', () => {
    expect(isAdvanceAccount('141')).toBe(true);
    expect(isAdvanceAccount('1411')).toBe(true);
    expect(isAdvanceAccount(' 1412 ')).toBe(true);
    expect(isAdvanceAccount('131')).toBe(false);
    expect(isAdvanceAccount('331')).toBe(false);
    expect(isAdvanceAccount('14')).toBe(false);
  });

  it('folds duplicate party IDs via Party.duplicates or duplicateOf to the kept party ID and guards against cycles', () => {
    const parties = [
      { id: 'p-kept', duplicates: [{ id: 'p-dup' }] },
      { id: 'p-legacy-dup', duplicateOf: 'p-kept' },
      { id: 'p-a', duplicateOf: 'p-b' },
      { id: 'p-b', duplicateOf: 'p-a' },
    ];
    expect(resolveKeptPartyId('p-dup', parties)).toBe('p-kept');
    expect(resolveKeptPartyId('p-legacy-dup', parties)).toBe('p-kept');
    expect(resolveKeptPartyId('p-kept', parties)).toBe('p-kept');
    expect(resolveKeptPartyId('p-unknown', parties)).toBe('p-unknown');
    expect(resolveKeptPartyId('p-a', parties)).toBe('p-b');
  });

  it('detects 141* advance party only on outflow vouchers with a named party', () => {
    const parties = [{ id: 'p-1', duplicates: [{ id: 'p-1-dup' }] }];
    // Cash payment and bank debit with 141 or 1411 trigger the check.
    expect(voucherAdvancePartyIds({ type: 'cash_payment', partyId: 'p-1', lines: [{ account: '141' }] }, parties)).toEqual(['p-1']);
    expect(voucherAdvancePartyIds({ type: 'bank_debit', partyId: 'p-1-dup', lines: [{ account: '642' }, { account: '1411' }] }, parties)).toEqual(['p-1']);
    // Inflow vouchers (settling / returning an advance) never trigger.
    expect(voucherAdvancePartyIds({ type: 'cash_receipt', partyId: 'p-1', lines: [{ account: '141' }] }, parties)).toEqual([]);
    expect(voucherAdvancePartyIds({ type: 'bank_credit', partyId: 'p-1', lines: [{ account: '141' }] }, parties)).toEqual([]);
    // Missing party or non-141 counter lines never trigger.
    expect(voucherAdvancePartyIds({ type: 'cash_payment', partyId: '', lines: [{ account: '141' }] }, parties)).toEqual([]);
    expect(voucherAdvancePartyIds({ type: 'cash_payment', partyId: 'p-1', lines: [{ account: '331' }] }, parties)).toEqual([]);
  });

  it('detects and deduplicates 141* debit lines in a general journal voucher', () => {
    const parties = [
      { id: 'p-1', duplicates: [{ id: 'p-1-dup' }] },
      { id: 'p-2', duplicates: [] },
    ];
    const lines = [
      { account: '141', partyId: 'p-1', debit: '500.000' },
      { account: '1411', partyId: 'p-1-dup', debit: '200000' },
      { account: '141', partyId: 'p-2', debit: '300000' },
      // Credit-only line (empty debit, e.g. settling an advance) is ignored.
      { account: '141', partyId: 'p-3', debit: '' },
      // Zero debit is ignored.
      { account: '141', partyId: 'p-4', debit: '0' },
      // Unnamed 141 debit is ignored.
      { account: '141', partyId: '', debit: '100000' },
      // Non-141 debit is ignored.
      { account: '1111', partyId: 'p-5', debit: '1000000' },
    ];
    expect(journalAdvancePartyIds(lines, parties)).toEqual(['p-1', 'p-2']);
  });

  it('matches only persons with a strictly positive open advance balance in order', () => {
    const withZero: StaffAdvances = {
      ...DATA,
      persons: [
        ...DATA.persons,
        { partyId: 'p-zero', name: 'Zero', balance: '0', oldestDate: null, isOverdue: false, daysOpen: null },
        { partyId: 'p-neg', name: 'Negative', balance: '-100', oldestDate: null, isOverdue: false, daysOpen: null },
      ],
    };
    const matched = findOpenAdvancesForParties(withZero, ['p-2', 'p-missing', 'p-1', 'p-2', 'p-zero', 'p-neg']);
    expect(matched.map((p) => p.partyId)).toEqual(['p-2', 'p-1']);
    expect(findOpenAdvancesForParties(undefined, ['p-1'])).toEqual([]);
    expect(findOpenAdvancesForParties(DATA, [])).toEqual([]);
  });
});

describe('AdvanceOpenHintList rendering', () => {
  it('renders nothing inside the polite live region when no person has an open advance', () => {
    const html = renderList('vi', []);
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain('data-testid="advance-open-hint"');
  });

  it('renders a calm Vietnamese hint with balance, oldest date, and Circular 133 reference', () => {
    const html = renderList('vi', [DATA.persons[0]!]);
    expect(html).toContain('role="status"');
    expect(html).toContain('data-testid="advance-open-hint"');
    expect(html).toContain('Nguyễn An');
    expect(html).toContain('28/08/2026');
    expect(html).toContain('133/2016/TT-BTC');
    expect(html).toContain('không chặn');
    expect(html).not.toContain('text-destructive');
    expect(html).not.toContain('uppercase');
  });

  it('renders in English and handles a missing oldest unsettled date gracefully', () => {
    const html = renderList('en', [DATA.persons[2]!]);
    expect(html).toContain('Lê Cúc');
    expect(html).toContain('oldest unsettled date not known');
    expect(html).toContain('Circular 133/2016/TT-BTC Art. 21(1)(d)');
    expect(html).toContain('nothing is blocked');
  });

  it('renders a list when multiple persons on a journal voucher hold open advances', () => {
    const html = renderList('en', [DATA.persons[0]!, DATA.persons[1]!]);
    expect((html.match(/data-testid="advance-open-hint-item"/g) ?? []).length).toBe(2);
    expect(html).toContain('Nguyễn An');
    expect(html).toContain('Trần Bình');
    expect((html.match(/data-testid="advance-open-hint-rule"/g) ?? []).length).toBe(1);
  });
});

describe('AdvanceOpenHint connected component', () => {
  it('renders cached open advance data for matching partyIds and passes date + legalEntityId to the query', () => {
    queryOptionsSpy.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const input: StaffAdvancesInput = { asOf: '2026-12-06', legalEntityId: 'le-1' };
    client.setQueryData(['financeStaffAdvances', 'get', input], DATA);

    const html = renderToString(
      <QueryClientProvider client={client}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AdvanceOpenHint partyIds={['p-1']} date="2026-12-06" legalEntityId="le-1" ready />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(queryOptionsSpy).toHaveBeenCalledWith({ input });
    expect(html).toContain('data-testid="advance-open-hint"');
    expect(html).toContain('Nguyễn An');
  });

  it('renders no hint when disabled (empty partyIds or entity not ready) even if cache is populated', () => {
    queryOptionsSpy.mockClear();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(['financeStaffAdvances', 'get', {}], DATA);

    const htmlEmpty = renderToString(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <AdvanceOpenHint partyIds={[]} date="not-a-date" ready />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(queryOptionsSpy).toHaveBeenCalledWith({ input: {} });
    expect(htmlEmpty).not.toContain('data-testid="advance-open-hint"');

    const htmlNotReady = renderToString(
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <AdvanceOpenHint partyIds={['p-1']} date="not-a-date" ready={false} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlNotReady).not.toContain('data-testid="advance-open-hint"');
  });
});
