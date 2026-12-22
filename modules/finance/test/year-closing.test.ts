// Year-end closing entries (#889) as pure functions: classes 5 to 8 to 911, then 911 to 4212.
import { describe, expect, it } from 'vitest';
import {
  buildInternationalBalanceSheet,
  buildInternationalIncomeStatement,
  trialBalanceFromEntries,
} from '../src/domain/intl-reports.ts';
import type { ReportEntry } from '../src/domain/tt133-reports.ts';
import {
  carryResultAccounts,
  carryResultDescription,
  carryResultKey,
  carryResultLines,
  closingLines,
  closingResult,
  isCarryResultVoucher,
  parseCarryResultKey,
} from '../src/domain/year-closing.ts';

const b = (accountCode: string, debit: string, credit: string) => ({ accountCode, debit, credit });

describe('year-end closing', () => {
  it('closes revenue and costs to 911 and a profit to 4212', () => {
    const lines = closingLines([
      b('6422', '600000', '0'),
      b('511', '0', '1000000'),
      b('632', '250000', '50000'),
      b('131', '1000000', '0'),
      b('711', '0', '0'),
    ]);
    expect(lines).toEqual([
      { account: '511', debit: '1000000', credit: '0' },
      { account: '911', debit: '0', credit: '1000000' },
      { account: '911', debit: '800000', credit: '0' },
      { account: '632', debit: '0', credit: '200000' },
      { account: '6422', debit: '0', credit: '600000' },
      { account: '911', debit: '200000', credit: '0' },
      { account: '4212', debit: '0', credit: '200000' },
    ]);
    expect(closingResult(lines)).toBe('200000');
    // Every line on one side, and the entry balances.
    const sum = (side: 'debit' | 'credit') => lines.reduce((t, l) => t + Number(l[side]), 0);
    expect(sum('debit')).toBe(sum('credit'));
  });

  it('closes a loss to the debit of 4212, sub-accounts on their own lines', () => {
    const lines = closingLines([b('5111', '0', '300000'), b('6422.VP', '500000', '0')]);
    expect(lines).toEqual([
      { account: '5111', debit: '300000', credit: '0' },
      { account: '911', debit: '0', credit: '300000' },
      { account: '911', debit: '500000', credit: '0' },
      { account: '6422.VP', debit: '0', credit: '500000' },
      { account: '4212', debit: '200000', credit: '0' },
      { account: '911', debit: '0', credit: '200000' },
    ]);
    expect(closingResult(lines)).toBe('-200000');
  });

  it('clears a balance left on 911 into the result, and has nothing to close for a closed year', () => {
    expect(closingLines([b('911', '0', '50000')])).toEqual([
      { account: '911', debit: '50000', credit: '0' },
      { account: '4212', debit: '0', credit: '50000' },
    ]);
    expect(closingLines([b('511', '100', '100'), b('331', '0', '5000')])).toEqual([]);
  });
});

describe('carry-forward from 4212 to 4211 (#6765)', () => {
  it('carries a profit (credit balance on 4212) as Dr 4212 / Cr 4211 using exact decimal arithmetic', () => {
    expect(carryResultLines({ debit: '0', credit: '123456789012345678' })).toEqual([
      { account: '4212', debit: '123456789012345678', credit: '0' },
      { account: '4211', debit: '0', credit: '123456789012345678' },
    ]);
    expect(carryResultLines({ debit: '250000', credit: '1000000' })).toEqual([
      { account: '4212', debit: '750000', credit: '0' },
      { account: '4211', debit: '0', credit: '750000' },
    ]);
  });

  it('carries a loss (debit balance on 4212) as Dr 4211 / Cr 4212', () => {
    expect(carryResultLines({ debit: '500000', credit: '100000' })).toEqual([
      { account: '4211', debit: '400000', credit: '0' },
      { account: '4212', debit: '0', credit: '400000' },
    ]);
  });

  it('returns empty lines when 4212 has zero balance', () => {
    expect(carryResultLines({ debit: '0', credit: '0' })).toEqual([]);
    expect(carryResultLines({ debit: '300000', credit: '300000' })).toEqual([]);
  });

  it('builds and parses the stable carry key and verifies expected voucher shape', () => {
    const desc = carryResultDescription(2026);
    expect(desc).toContain(carryResultKey(2026));
    expect(parseCarryResultKey(desc)).toBe(2026);
    expect(parseCarryResultKey('Phiếu kế toán thường')).toBeNull();

    const expected = {
      year: 2026,
      date: '2027-01-01',
      lines: carryResultLines({ debit: '0', credit: '500000' }),
      total: '500000',
    };
    const valid = {
      date: '2027-01-01',
      description: desc,
      total: '500000',
      lines: [
        { account: '4212', debit: '500000', credit: '0', party: null },
        { account: '4211', debit: '0', credit: '500000', party: null },
      ],
    };
    expect(isCarryResultVoucher(valid, expected)).toBe(true);
    expect(isCarryResultVoucher({ ...valid, date: '2027-01-02' }, expected)).toBe(false);
    expect(isCarryResultVoucher({ ...valid, total: '500001' }, expected)).toBe(false);
    expect(isCarryResultVoucher({ ...valid, lines: [{ ...valid.lines[0]!, party: { id: 'p1' } }, valid.lines[1]!] }, expected)).toBe(false);
  });
});

describe('international year-closing and 3200 -> 3100 carry-result (#11702)', () => {
  it('closes international 4xxx..8xxx result accounts to 8900 and posts net income to 3200', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const lines = closingLines(
        [
          b('4000', '0', '1000'),
          b('6200', '400', '0'),
          b('1010', '600', '0'),
        ],
        regime,
      );
      expect(lines).toEqual([
        { account: '4000', debit: '1000', credit: '0' },
        { account: '8900', debit: '0', credit: '1000' },
        { account: '8900', debit: '400', credit: '0' },
        { account: '6200', debit: '0', credit: '400' },
        { account: '8900', debit: '600', credit: '0' },
        { account: '3200', debit: '0', credit: '600' },
      ]);
      expect(closingResult(lines, regime)).toBe('600');
    }
  });

  it('carries international 3200 profit and loss into 3100 Retained Earnings and preserves VN 4212 -> 4211', () => {
    expect(carryResultAccounts('tt133')).toEqual({ current: '4212', prior: '4211' });
    expect(carryResultAccounts('tt99')).toEqual({ current: '4212', prior: '4211' });

    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(carryResultAccounts(regime)).toEqual({ current: '3200', prior: '3100' });
      expect(carryResultLines({ debit: '0', credit: '600.25' }, regime)).toEqual([
        { account: '3200', debit: '600.25', credit: '0' },
        { account: '3100', debit: '0', credit: '600.25' },
      ]);
      expect(carryResultLines({ debit: '300', credit: '0' }, regime)).toEqual([
        { account: '3100', debit: '300', credit: '0' },
        { account: '3200', debit: '0', credit: '300' },
      ]);
      expect(carryResultLines({ debit: '250', credit: '250' }, regime)).toEqual([]);

      const desc = carryResultDescription(2025, regime);
      expect(desc).toContain(carryResultKey(2025, regime));
      expect(carryResultKey(2025, regime)).toBe('[carry-3200:2025]');
      expect(parseCarryResultKey(desc)).toBe(2025);

      const expected = {
        year: 2025,
        date: '2026-01-01',
        lines: carryResultLines({ debit: '0', credit: '600' }, regime),
        total: '600',
        regime,
      };
      const valid = {
        date: '2026-01-01',
        description: desc,
        total: '600',
        lines: [
          { account: '3200', debit: '600', credit: '0', party: null },
          { account: '3100', debit: '0', credit: '600', party: null },
        ],
      };
      expect(isCarryResultVoucher(valid, expected)).toBe(true);
      // VN description must not match an international expected voucher.
      expect(isCarryResultVoucher({ ...valid, description: carryResultDescription(2025) }, expected)).toBe(false);
    }
  });

  it('keeps next-year international Balance Sheet and Income Statement separated after 2025 close + 3200 -> 3100 carry', () => {
    const le = 'le-intl-1';
    const entry = (entryDate: string, lines: Array<{ accountCode: string; debit: string; credit: string }>): ReportEntry => ({
      legalEntityId: le,
      entryDate,
      currency: 'USD',
      reversal: false,
      lines: lines.map((l) => ({ ...l, partyId: null })),
    });

    // Year 2025 operations: +1000 revenue, -400 admin expense -> +600 net income.
    const y2025Ops: ReportEntry[] = [
      entry('2025-06-15', [
        { accountCode: '1010', debit: '1000', credit: '0' },
        { accountCode: '4000', debit: '0', credit: '1000' },
      ]),
      entry('2025-09-20', [
        { accountCode: '6200', debit: '400', credit: '0' },
        { accountCode: '1010', debit: '0', credit: '400' },
      ]),
    ];

    // Year 2025 closing on 2025-12-31.
    const tb2025PreClose = trialBalanceFromEntries(y2025Ops, { legalEntityId: le, asOf: '2025-12-31', bookCurrency: 'USD' });
    const close2025 = closingLines(tb2025PreClose, 'us_gaap');
    const close2025Entry = entry(
      '2025-12-31',
      close2025.map((l) => ({ accountCode: l.account, debit: l.debit, credit: l.credit })),
    );

    // Carry-result on 2026-01-01 from 3200 -> 3100.
    const tb2025PostClose = trialBalanceFromEntries([...y2025Ops, close2025Entry], {
      legalEntityId: le,
      asOf: '2025-12-31',
      bookCurrency: 'USD',
    });
    const bal3200 = tb2025PostClose.find((r) => r.accountCode === '3200') ?? { debit: '0', credit: '0' };
    const carry2025 = carryResultLines(bal3200, 'us_gaap');
    expect(carry2025).toEqual([
      { account: '3200', debit: '600', credit: '0' },
      { account: '3100', debit: '0', credit: '600' },
    ]);
    const carry2025Entry = entry(
      '2026-01-01',
      carry2025.map((l) => ({ accountCode: l.account, debit: l.debit, credit: l.credit })),
    );

    // Year 2026 operations: +250 revenue, -50 admin expense -> +200 net income.
    const y2026Ops: ReportEntry[] = [
      entry('2026-03-10', [
        { accountCode: '1010', debit: '250', credit: '0' },
        { accountCode: '4000', debit: '0', credit: '250' },
      ]),
      entry('2026-05-05', [
        { accountCode: '6200', debit: '50', credit: '0' },
        { accountCode: '1010', debit: '0', credit: '50' },
      ]),
    ];

    const allEntries = [...y2025Ops, close2025Entry, carry2025Entry, ...y2026Ops];

    // Pre-close 2026 Balance Sheet: Retained Earnings = 600, Current Period Net Income = 200, Total Equity = 800.
    const tb2026PreClose = trialBalanceFromEntries(allEntries, { legalEntityId: le, asOf: '2026-12-31', bookCurrency: 'USD' });
    const bs2026 = buildInternationalBalanceSheet('us_gaap', tb2026PreClose, { currency: 'USD' });
    expect(bs2026.balanced).toBe(true);
    expect(bs2026.unmapped).toEqual([]);
    expect(bs2026.equity.lines.find((l) => l.key === 'retained_earnings')?.amount).toBe('600');
    expect(bs2026.equity.lines.find((l) => l.key === 'current_period_net_income')?.amount).toBe('200');
    expect(bs2026.totalEquity).toBe('800');
    expect(bs2026.totalAssets).toBe('800');

    // Year 2026 Income Statement: Net Income = 200, unaffected by 3200 -> 3100 carry.
    const tb2026Is = trialBalanceFromEntries(allEntries, {
      legalEntityId: le,
      from: '2026-01-01',
      to: '2026-12-31',
      bookCurrency: 'USD',
      excludeAccountPrefixes: ['8900'],
    });
    const is2026 = buildInternationalIncomeStatement('us_gaap', tb2026Is, { currency: 'USD' });
    expect(is2026.revenue).toBe('250');
    expect(is2026.adminExpense).toBe('50');
    expect(is2026.netIncome).toBe('200');
    expect(is2026.unmapped).toEqual([]);

    // Post-close 2026 Balance Sheet still cleanly separates prior 600 and current 200.
    const close2026 = closingLines(tb2026PreClose, 'us_gaap');
    const close2026Entry = entry(
      '2026-12-31',
      close2026.map((l) => ({ accountCode: l.account, debit: l.debit, credit: l.credit })),
    );
    const tb2026PostClose = trialBalanceFromEntries([...allEntries, close2026Entry], {
      legalEntityId: le,
      asOf: '2026-12-31',
      bookCurrency: 'USD',
    });
    const bs2026Post = buildInternationalBalanceSheet('us_gaap', tb2026PostClose, { currency: 'USD' });
    expect(bs2026Post.balanced).toBe(true);
    expect(bs2026Post.equity.lines.find((l) => l.key === 'retained_earnings')?.amount).toBe('600');
    expect(bs2026Post.equity.lines.find((l) => l.key === 'current_period_net_income')?.amount).toBe('200');
    expect(bs2026Post.totalEquity).toBe('800');
  });
});
