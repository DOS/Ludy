// SPDX-License-Identifier: AGPL-3.0-only
// The year-end bad-debt provision worksheet (#8159): every rule is decided by pure functions, so each is a test here (the read, the 2293 balance and the double-post guard are in the database tests). The shares are
// those of Circular 48/2019/TT-BTC Art. 6 cl. 2 pt. a through the receivable review's bands (30% from 6 months, 50% from 1 year, 70% from 2 years, 100% from 3 years, none under 6 months), a typed share replaces the
// table's and is flagged, each line is rounded half up to whole dong, and the required total against the 2293 balance is a top-up, a release or nothing (Art. 6 cl. 3). The table is dated and says when it has expired.
import { describe, expect, it } from 'vitest';
import type { ReceivableReview } from '@ludy/kernel-contract';
import { BAD_DEBT_RATE_RULE, buildBadDebtProvision, overrideProblem, ruleFor } from '../src/domain/bad-debt-provision.ts';

type Invoice = ReceivableReview['invoices'][number];

const inv = (n: string, amountDue: string, monthsOverdue: number, band: Invoice['band']): Invoice => ({
  documentId: `00000000-0000-0000-0000-${n.padStart(12, '0')}`,
  partyId: '00000000-0000-0000-0000-0000000000aa',
  partyName: 'Khách',
  series: 'C26TAA',
  number: n,
  date: '2025-01-01',
  dueDate: '2025-01-31',
  amountDue,
  daysOverdue: monthsOverdue * 30,
  monthsOverdue,
  band,
});

describe('the rate table', () => {
  it('names its article and is dated: in force from 10/10/2019 to 31/12/2026', () => {
    expect(BAD_DEBT_RATE_RULE).toEqual({ source: 'Điều 6 khoản 2 điểm a TT48/2019/TT-BTC', validFrom: '2019-10-10', validTo: '2026-12-31' });
  });
  it('is not expired on the last valid day and is from the next day', () => {
    expect(ruleFor('2026-12-31').expired).toBe(false);
    expect(ruleFor('2027-01-01').expired).toBe(true);
    expect(ruleFor('2025-12-31')).toMatchObject({ source: BAD_DEBT_RATE_RULE.source, expired: false });
  });
});

describe('buildBadDebtProvision', () => {
  const invoices = [
    inv('1', '1000000', 5, 'under_6_months'),
    inv('2', '1000000', 6, 'months_6_to_12'),
    inv('3', '1000000', 12, 'years_1_to_2'),
    inv('4', '1000000', 24, 'years_2_to_3'),
    inv('5', '1000000', 36, 'years_3_plus'),
  ];

  it('gives 0, 30, 50, 70 and 100 percent by band and totals them', () => {
    const built = buildBadDebtProvision(invoices, [], '0');
    expect(built.rows.map((r) => r.percent)).toEqual(['0', '30', '50', '70', '100']);
    expect(built.rows.map((r) => r.tablePercent)).toEqual([null, '30', '50', '70', '100']);
    expect(built.rows.map((r) => r.provision)).toEqual(['0', '300000', '500000', '700000', '1000000']);
    expect(built.required).toBe('2500000');
    expect(built.overrideCount).toBe(0);
    expect(built.rows.every((r) => !r.overridden)).toBe(true);
  });

  it('tops up the difference when the required provision is above the 2293 balance', () => {
    const built = buildBadDebtProvision(invoices, [], '1000000');
    expect(built).toMatchObject({ required: '2500000', existing: '1000000', difference: '1500000', kind: 'top_up' });
  });

  it('releases the difference when it is below, and books nothing when equal', () => {
    expect(buildBadDebtProvision(invoices, [], '3000000')).toMatchObject({ difference: '-500000', kind: 'release' });
    expect(buildBadDebtProvision(invoices, [], '2500000')).toMatchObject({ difference: '0', kind: 'none' });
  });

  it('lets a typed share replace the table\'s, flags it, and counts it', () => {
    const built = buildBadDebtProvision(invoices, [{ documentId: invoices[0]!.documentId, percent: '100' }, { documentId: invoices[4]!.documentId, percent: '12.5' }], '0');
    expect(built.rows[0]).toMatchObject({ percent: '100', tablePercent: null, overridden: true, provision: '1000000' });
    expect(built.rows[4]).toMatchObject({ percent: '12.5', tablePercent: '100', overridden: true, provision: '125000' });
    expect(built.rows[1]).toMatchObject({ overridden: false, percent: '30' });
    expect(built.overrideCount).toBe(2);
    // 1,000,000 (typed 100) + 300,000 + 500,000 + 700,000 (table) + 125,000 (typed 12.5)
    expect(built.required).toBe('2625000');
  });

  it('keeps a typed zero as an override (a debt the person decides not to provide for)', () => {
    const built = buildBadDebtProvision(invoices, [{ documentId: invoices[2]!.documentId, percent: '0.00' }], '0');
    expect(built.rows[2]).toMatchObject({ percent: '0', overridden: true, provision: '0' });
  });

  it('rounds each line half up to whole dong so the lines add up to the total', () => {
    const built = buildBadDebtProvision([inv('1', '333.33', 6, 'months_6_to_12'), inv('2', '1001', 6, 'months_6_to_12')], [], '0');
    // 333.33 x 30% = 99.999 -> 100; 1001 x 30% = 300.3 -> 300
    expect(built.rows.map((r) => r.provision)).toEqual(['100', '300']);
    expect(built.required).toBe('400');
    const half = buildBadDebtProvision([inv('1', '5', 12, 'years_1_to_2')], [], '0');
    // 5 x 50% = 2.5 -> 3 (half up)
    expect(half.rows[0]?.provision).toBe('3');
  });

  it('is an empty worksheet with nothing overdue: nothing required, the whole balance is released', () => {
    expect(buildBadDebtProvision([], [], '0')).toMatchObject({ rows: [], required: '0', kind: 'none' });
    expect(buildBadDebtProvision([], [], '700')).toMatchObject({ required: '0', difference: '-700', kind: 'release' });
  });
});

describe('overrideProblem', () => {
  const ids = ['a', 'b'];
  it('is null for none, or for one per listed invoice', () => {
    expect(overrideProblem(ids, [])).toBeNull();
    expect(overrideProblem(ids, [{ documentId: 'a', percent: '10' }, { documentId: 'b', percent: '20' }])).toBeNull();
  });
  it('finds an invoice typed twice or one that is not on the list', () => {
    expect(overrideProblem(ids, [{ documentId: 'a', percent: '10' }, { documentId: 'a', percent: '20' }])).toEqual({ problem: 'duplicate', documentId: 'a' });
    expect(overrideProblem(ids, [{ documentId: 'z', percent: '10' }])).toEqual({ problem: 'unknown', documentId: 'z' });
  });
});
