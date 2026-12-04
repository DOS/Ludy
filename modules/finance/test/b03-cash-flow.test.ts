// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT TT133 B03-DNN (Direct method) unit tests (issue #967).
import { describe, expect, it } from 'vitest';
import { B03_DIRECT_CODES, buildB03Direct, type CashFlowEntry } from '../src/domain/b03-cash-flow.ts';

const byCode = (lines: ReadonlyArray<{ code: string; amount: string }>) => Object.fromEntries(lines.map((l) => [l.code, l.amount]));

describe('buildB03Direct (TT133 B03-DNN draft)', () => {
  it('classifies operating, investing, financing, and FX revaluation cash flows and reconciles ct70 with closing cash', () => {
    const entries: CashFlowEntry[] = [
      // Operating receipt from customer (131) and direct cash sale with VAT (511 + 3331)
      { entryId: 'e1', reversal: false, lines: [{ accountCode: '1121', debit: '110000000', credit: '0' }, { accountCode: '131', debit: '0', credit: '110000000' }] },
      { entryId: 'e2', reversal: false, lines: [{ accountCode: '1111', debit: '55000000', credit: '0' }, { accountCode: '5111', debit: '0', credit: '50000000' }, { accountCode: '33311', debit: '0', credit: '5000000' }] },
      // Operating payments: vendor 331, payroll 334, loan interest 6351, CIT 3334, other operating 3383
      { entryId: 'e3', reversal: false, lines: [{ accountCode: '331', debit: '40000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '40000000' }] },
      { entryId: 'e4', reversal: false, lines: [{ accountCode: '334', debit: '25000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '25000000' }] },
      { entryId: 'e5', reversal: false, lines: [{ accountCode: '6351', debit: '2000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '2000000' }] },
      { entryId: 'e6', reversal: false, lines: [{ accountCode: '3334', debit: '3000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '3000000' }] },
      { entryId: 'e7', reversal: false, lines: [{ accountCode: '3383', debit: '4000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '4000000' }] },
      // Other operating receipt (tax refund / 1388)
      { entryId: 'e8', reversal: false, lines: [{ accountCode: '1121', debit: '1000000', credit: '0' }, { accountCode: '1388', debit: '0', credit: '1000000' }] },
      // Investing: buy fixed asset + VAT (211 + 1332 -> ct21), sell fixed asset (711 + 211 -> ct22), bank interest (515 -> ct25)
      { entryId: 'e9', reversal: false, lines: [{ accountCode: '2111', debit: '30000000', credit: '0' }, { accountCode: '1332', debit: '3000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '33000000' }] },
      { entryId: 'e10', reversal: false, lines: [{ accountCode: '1121', debit: '5000000', credit: '0' }, { accountCode: '711', debit: '0', credit: '4500000' }, { accountCode: '2113', debit: '0', credit: '500000' }] },
      { entryId: 'e11', reversal: false, lines: [{ accountCode: '1121', debit: '1200000', credit: '0' }, { accountCode: '515', debit: '0', credit: '1200000' }] },
      // Financing: capital contribution (4111), loan proceeds (3411), loan repayment (3411), dividend paid (4211)
      { entryId: 'e12', reversal: false, lines: [{ accountCode: '1121', debit: '50000000', credit: '0' }, { accountCode: '4111', debit: '0', credit: '50000000' }] },
      { entryId: 'e13', reversal: false, lines: [{ accountCode: '1121', debit: '20000000', credit: '0' }, { accountCode: '3411', debit: '0', credit: '20000000' }] },
      { entryId: 'e14', reversal: false, lines: [{ accountCode: '3411', debit: '10000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '10000000' }] },
      { entryId: 'e15', reversal: false, lines: [{ accountCode: '4211', debit: '8000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '8000000' }] },
      // FX revaluation of cash balance (413 -> ct61)
      { entryId: 'e16', reversal: false, lines: [{ accountCode: '1122', debit: '500000', credit: '0' }, { accountCode: '413', debit: '0', credit: '500000' }] },
      // Internal transfer between 111 and 112 cancels to zero
      { entryId: 'e17', reversal: false, lines: [{ accountCode: '1121', debit: '15000000', credit: '0' }, { accountCode: '1111', debit: '0', credit: '15000000' }] },
    ];

    const report = buildB03Direct('100000000', entries);
    expect(report.method).toBe('direct');
    expect(report.lines.map((l) => l.code)).toEqual([...B03_DIRECT_CODES]);

    const m = byCode(report.lines);
    expect(m['01']).toBe('165000000');
    expect(m['02']).toBe('-40000000');
    expect(m['03']).toBe('-25000000');
    expect(m['04']).toBe('-2000000');
    expect(m['05']).toBe('-3000000');
    expect(m['06']).toBe('1000000');
    expect(m['07']).toBe('-4000000');
    expect(m['20']).toBe('92000000');

    expect(m['21']).toBe('-33000000');
    expect(m['22']).toBe('5000000');
    expect(m['25']).toBe('1200000');
    expect(m['30']).toBe('-26800000');

    expect(m['31']).toBe('50000000');
    expect(m['33']).toBe('20000000');
    expect(m['34']).toBe('-10000000');
    expect(m['35']).toBe('-8000000');
    expect(m['40']).toBe('52000000');

    expect(m['50']).toBe('117200000');
    expect(m['60']).toBe('100000000');
    expect(m['61']).toBe('500000');
    expect(m['70']).toBe('217700000');
    expect(report.closingCash).toBe('217700000');
  });

  it('handles reversals in the opposite direction and FX settlement diffs on 131/331 without misclassifying 515/635', () => {
    const entries: CashFlowEntry[] = [
      // Customer receipt with FX gain (515) on 131 settlement -> all 10100000 stays on ct01
      {
        entryId: 'e1',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '10100000', credit: '0' },
          { accountCode: '131', debit: '0', credit: '10000000' },
          { accountCode: '515', debit: '0', credit: '100000' },
        ],
      },
      // Reversal of an earlier 131 receipt (swapped debit/credit in DB, reversal: true) -> reduces ct01, NOT ct07
      {
        entryId: 'e2',
        reversal: true,
        lines: [
          { accountCode: '131', debit: '2000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '2000000' },
        ],
      },
      // Vendor payment with FX gain (515 on credit side) -> cash outflow 9900000 on ct02
      {
        entryId: 'e3',
        reversal: false,
        lines: [
          { accountCode: '331', debit: '10000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '9900000' },
          { accountCode: '515', debit: '0', credit: '100000' },
        ],
      },
    ];
    const m = byCode(buildB03Direct('50000000', entries).lines);
    expect(m['01']).toBe('8100000');
    expect(m['02']).toBe('-9900000');
    expect(m['07']).toBe('0');
    expect(m['25']).toBe('0');
    expect(m['50']).toBe('-1800000');
    expect(m['70']).toBe('48200000');
  });

  it('keeps vendor FX loss (635) on ct02 and preserves equal inflows and outflows in a mixed entry', () => {
    const entries: CashFlowEntry[] = [
      // Vendor payment with realized FX loss (Dr 331 10M, Dr 635 500k / Cr 1121 10.5M) -> entire 10.5M is ct02
      {
        entryId: 'e-fx-loss',
        reversal: false,
        lines: [
          { accountCode: '331', debit: '10000000', credit: '0' },
          { accountCode: '635', debit: '500000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '10500000' },
        ],
      },
      // Mixed voucher with equal cash receipt (Dr 1121 / Cr 131) and payroll disbursement (Dr 334 / Cr 1111)
      {
        entryId: 'e-mixed',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '8000000', credit: '0' },
          { accountCode: '131', debit: '0', credit: '8000000' },
          { accountCode: '334', debit: '8000000', credit: '0' },
          { accountCode: '1111', debit: '0', credit: '8000000' },
        ],
      },
    ];
    const m = byCode(buildB03Direct('20000000', entries).lines);
    expect(m['01']).toBe('8000000');
    expect(m['02']).toBe('-10500000');
    expect(m['03']).toBe('-8000000');
    expect(m['07']).toBe('0');
    expect(m['50']).toBe('-10500000');
    expect(m['70']).toBe('9500000');
  });

  it('offsets customer refunds on ct01 and supplier refunds on ct02 symmetrically', () => {
    const entries: CashFlowEntry[] = [
      // Customer receipt 50M + customer refund 10M (131) + sales return with VAT 5.5M (511 + 3331) -> net ct01 = 34.5M
      {
        entryId: 'e-cust-in',
        reversal: false,
        lines: [{ accountCode: '1121', debit: '50000000', credit: '0' }, { accountCode: '131', debit: '0', credit: '50000000' }],
      },
      {
        entryId: 'e-cust-refund',
        reversal: false,
        lines: [{ accountCode: '131', debit: '10000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '10000000' }],
      },
      {
        entryId: 'e-sale-return',
        reversal: false,
        lines: [
          { accountCode: '5111', debit: '5000000', credit: '0' },
          { accountCode: '33311', debit: '500000', credit: '0' },
          { accountCode: '1111', debit: '0', credit: '5500000' },
        ],
      },
      // Supplier payment 30M (331) + supplier refund 4M (331) + purchase return refund 2M (156) -> net ct02 = -24M
      {
        entryId: 'e-supp-out',
        reversal: false,
        lines: [{ accountCode: '331', debit: '30000000', credit: '0' }, { accountCode: '1121', debit: '0', credit: '30000000' }],
      },
      {
        entryId: 'e-supp-refund',
        reversal: false,
        lines: [{ accountCode: '1121', debit: '4000000', credit: '0' }, { accountCode: '331', debit: '0', credit: '4000000' }],
      },
      {
        entryId: 'e-inv-refund',
        reversal: false,
        lines: [{ accountCode: '1111', debit: '2000000', credit: '0' }, { accountCode: '1561', debit: '0', credit: '2000000' }],
      },
    ];
    const m = byCode(buildB03Direct('10000000', entries).lines);
    expect(m['01']).toBe('34500000');
    expect(m['02']).toBe('-24000000');
    expect(m['06']).toBe('0');
    expect(m['07']).toBe('0');
    expect(m['20']).toBe('10500000');
    expect(m['50']).toBe('10500000');
    expect(m['70']).toBe('20500000');
  });
});

// Mixed compound vouchers (#6310): one entry that carries receipts and payments, or several non-cash lines on one side.
// These pin today's per-entry allocation (owner-side decision: keep the numbers, no change) and the invariant the
// allocation guarantees: ct50 (= ct20 + ct30 + ct40) plus ct61 adds up to the cash delta of the entries, to the dong.
describe('buildB03Direct mixed compound vouchers (#6310)', () => {
  const cashDelta = (entries: ReadonlyArray<CashFlowEntry>): bigint => {
    let delta = 0n;
    for (const entry of entries) {
      for (const line of entry.lines) {
        if (line.accountCode.startsWith('111') || line.accountCode.startsWith('112')) delta += BigInt(line.debit) - BigInt(line.credit);
      }
    }
    return delta;
  };

  const receiptAndPaymentInOne: CashFlowEntry = {
    entryId: 'c-split',
    reversal: false,
    lines: [
      { accountCode: '1121', debit: '10000000', credit: '0' },
      { accountCode: '334', debit: '3000000', credit: '0' },
      { accountCode: '131', debit: '0', credit: '6000000' },
      { accountCode: '3411', debit: '0', credit: '4000000' },
      { accountCode: '1111', debit: '0', credit: '3000000' },
    ],
  };

  // Cash in 10M against 11M of non-cash credit (one 1M settled against the 331 debit): the cash is shared by weight.
  const partlySettled: CashFlowEntry = {
    entryId: 'c-partly',
    reversal: false,
    lines: [
      { accountCode: '1121', debit: '10000000', credit: '0' },
      { accountCode: '331', debit: '1000000', credit: '0' },
      { accountCode: '131', debit: '0', credit: '5000000' },
      { accountCode: '3411', debit: '0', credit: '3000000' },
      { accountCode: '4111', debit: '0', credit: '3000000' },
    ],
  };

  // A 111 to 112 move inside a voucher that also collects 10M from a customer: the move cancels, the 10M stays on ct01.
  const transferInsideMixed: CashFlowEntry = {
    entryId: 'c-transfer',
    reversal: false,
    lines: [
      { accountCode: '1121', debit: '15000000', credit: '0' },
      { accountCode: '1111', debit: '0', credit: '5000000' },
      { accountCode: '131', debit: '0', credit: '10000000' },
    ],
  };

  it('keeps gross receipts and payments of one voucher apart on their own lines (each side exact when the weights equal the cash)', () => {
    const report = buildB03Direct('1000000', [receiptAndPaymentInOne]);
    const m = byCode(report.lines);
    expect(m['01']).toBe('6000000');
    expect(m['33']).toBe('4000000');
    expect(m['03']).toBe('-3000000');
    expect(m['20']).toBe('3000000');
    expect(m['40']).toBe('4000000');
    expect(m['50']).toBe('7000000');
    expect(report.closingCash).toBe('8000000');
  });

  it('shares a cash amount smaller than the non-cash credits by weight and puts the rounding rest on the lightest line, so the sides still add up', () => {
    const m = byCode(buildB03Direct('0', [partlySettled]).lines);
    // 10M * 5/11 = 4545454.5.. and 10M * 3/11 = 2727272.7.. round half up; the last line takes what is left.
    expect(m['01']).toBe('4545455');
    expect(m['33']).toBe('2727273');
    expect(m['31']).toBe('2727272');
    expect(m['02']).toBe('0');
    expect(BigInt(m['01'] ?? '0') + BigInt(m['33'] ?? '0') + BigInt(m['31'] ?? '0')).toBe(10000000n);
    expect(m['50']).toBe('10000000');
  });

  it('cancels a cash transfer inside a collecting voucher', () => {
    const m = byCode(buildB03Direct('0', [transferInsideMixed]).lines);
    expect(m['01']).toBe('10000000');
    expect(m['07']).toBe('0');
    expect(m['50']).toBe('10000000');
  });

  it('pins inflow minus outflow to the cash delta over a period of mixed vouchers and a reversal, so ct70 equals the closing cash balance', () => {
    const reversedReceipt: CashFlowEntry = {
      entryId: 'c-reversal',
      reversal: true,
      lines: [
        { accountCode: '131', debit: '2000000', credit: '0' },
        { accountCode: '1121', debit: '0', credit: '2000000' },
      ],
    };
    const entries = [receiptAndPaymentInOne, partlySettled, transferInsideMixed, reversedReceipt];
    const opening = '5000000';
    const report = buildB03Direct(opening, entries);
    const m = byCode(report.lines);
    const delta = cashDelta(entries);
    expect(delta).toBe(7000000n + 10000000n + 10000000n - 2000000n);
    expect(BigInt(m['50'] ?? '0') + BigInt(m['61'] ?? '0')).toBe(delta);
    expect(BigInt(m['20'] ?? '0') + BigInt(m['30'] ?? '0') + BigInt(m['40'] ?? '0')).toBe(delta);
    expect(BigInt(report.closingCash)).toBe(BigInt(opening) + delta);
    // The reversal reduces ct01 and nothing else moves.
    expect(m['01']).toBe(String(6000000n + 4545455n + 10000000n - 2000000n));
  });
});
