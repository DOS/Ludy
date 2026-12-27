// SPDX-License-Identifier: AGPL-3.0-only
// The entry the year-end revaluation worksheet turns into (#6934): the lines per regime, the grouping, the refusals and the double-post guard.
import { describe, expect, it } from 'vitest';
import { JOURNAL_VOUCHER_MAX_LINES, fxRevalKey, parseFxRevalKey, type FxRevaluation, type FxRevaluationRow } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { FX_DESCRIPTION_MAX, fxRevaluationVoucher, fxVoucherToJournalCopy, postedFxRevaluation } from '../src/lib/fx-revaluation-voucher.ts';
import { fxBook, fxMinorUnits } from '../src/lib/fx-revaluation.ts';
import { journalFormProblem } from '../src/lib/journal-voucher.ts';

const P1 = '0190a000-0000-7000-8000-0000000000b1';
const P2 = '0190a000-0000-7000-8000-0000000000b2';

const row = (over: Partial<FxRevaluationRow> & { account: string; difference: string | null }): FxRevaluationRow => ({
  source: over.partyId ? 'invoice' : 'typed',
  side: over.account.startsWith('3') ? 'liability' : 'asset',
  documentId: null,
  partyId: null,
  label: '',
  currency: 'USD',
  foreignBalance: '1000',
  bookVnd: '24000000',
  bookSource: 'typed',
  rate: '25000',
  revaluedVnd: '25000000',
  outcome: over.difference === null ? 'needs_rate' : over.difference === '0' ? 'none' : over.difference.startsWith('-') ? 'loss' : 'gain',
  excluded: false,
  ...over,
});

const view = (rows: FxRevaluationRow[], over: Partial<FxRevaluation> = {}): FxRevaluation => ({
  asOf: '2026-12-31',
  legalEntityId: '0190a000-0000-7000-8000-000000000001',
  regime: 'tt133',
  destination: 'tt133_413_net',
  bankName: null,
  currencies: [{ currency: 'USD', rate: '25000' }],
  rows,
  byCurrency: [],
  totals: { gain: '0', loss: '0', net: '0' },
  needsRate: 0,
  truncated: false,
  notRevalued: [],
  provisional: true,
  ...over,
});

const build = (v: FxRevaluation, bookCurrency?: string) =>
  fxRevaluationVoucher(v, { body: 'Đánh giá lại số dư ngoại tệ cuối năm', ...(bookCurrency !== undefined ? { bookCurrency } : {}) });
const lines = (v: FxRevaluation, bookCurrency?: string) => {
  const r = build(v, bookCurrency);
  if (!r.ok) throw new Error(`blocked: ${r.block}`);
  return r.voucher.lines.map((l) => [l.account, l.partyId, l.debit, l.credit]);
};
const balanced = (v: FxRevaluation, bookCurrency?: string) => {
  const r = build(v, bookCurrency);
  if (!r.ok) throw new Error(`blocked: ${r.block}`);
  const total = (side: 'debit' | 'credit') =>
    r.voucher.lines.reduce((t, l) => t.plus(l[side] || '0'), new Decimal(0));
  return total('debit').equals(total('credit'));
};

describe('the entry under TT133 (through 413, netted, then closed)', () => {
  it('a gain only: Dr the asset, Cr 413, then Dr 413 and Cr 515 for the net', () => {
    const v = view([row({ account: '1122', difference: '2000000' })]);
    expect(lines(v)).toEqual([
      ['1122', '', '2000000', ''],
      ['413', '', '', '2000000'],
      ['413', '', '2000000', ''],
      ['515', '', '', '2000000'],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('a loss only: Cr the asset, Dr 413, then Dr 635 and Cr 413 for the net', () => {
    const v = view([row({ account: '1122', difference: '-1500000' })]);
    expect(lines(v)).toEqual([
      ['1122', '', '', '1500000'],
      ['413', '', '1500000', ''],
      ['635', '', '1500000', ''],
      ['413', '', '', '1500000'],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('a liability: a gain lowers it (Dr), a loss raises it (Cr), with the party on 331', () => {
    const v = view([row({ account: '331', partyId: P1, difference: '1000000' }), row({ account: '341', difference: '-250000' })]);
    expect(lines(v)).toEqual([
      ['331', P1, '1000000', ''],
      ['341', '', '', '250000'],
      ['413', '', '', '1000000'],
      ['413', '', '250000', ''],
      ['413', '', '750000', ''],
      ['515', '', '', '750000'],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('mixed gains and losses net inside 413, and 413 ends at nil', () => {
    const v = view([row({ account: '131', partyId: P1, difference: '250000' }), row({ account: '331', partyId: P2, difference: '-1000000' }), row({ account: '1122', difference: '2000000' })]);
    const out = lines(v);
    expect(out).toEqual([
      ['1122', '', '2000000', ''],
      ['131', P1, '250000', ''],
      ['331', P2, '', '1000000'],
      ['413', '', '', '2250000'],
      ['413', '', '1000000', ''],
      ['413', '', '1250000', ''],
      ['515', '', '', '1250000'],
    ]);
    // Columns of a line: account, party, debit, credit.
    const on413 = (column: 2 | 3) => out.filter((l) => l[0] === '413').reduce((t, l) => t + BigInt(l[column] || '0'), 0n);
    expect(on413(2)).toBe(on413(3));
    expect(balanced(v)).toBe(true);
  });

  it('a net loss closes 413 to 635', () => {
    const v = view([row({ account: '131', partyId: P1, difference: '250000' }), row({ account: '331', partyId: P2, difference: '-1000000' })]);
    expect(lines(v).slice(-2)).toEqual([
      ['635', '', '750000', ''],
      ['413', '', '', '750000'],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('a net of nil leaves no closing lines', () => {
    const v = view([row({ account: '131', partyId: P1, difference: '500000' }), row({ account: '331', partyId: P2, difference: '-500000' })]);
    expect(lines(v)).toEqual([
      ['131', P1, '500000', ''],
      ['331', P2, '', '500000'],
      ['413', '', '', '500000'],
      ['413', '', '500000', ''],
    ]);
    expect(balanced(v)).toBe(true);
  });
});

describe('the entry under TT99 (straight to 515 and 635)', () => {
  const tt99 = (rows: FxRevaluationRow[]) => view(rows, { regime: 'tt99', destination: 'tt99_direct' });

  it('gains to 515 and losses to 635, gross, and never 413', () => {
    const v = tt99([row({ account: '131', partyId: P1, difference: '250000' }), row({ account: '331', partyId: P2, difference: '-1000000' }), row({ account: '1122', difference: '2000000' })]);
    expect(lines(v)).toEqual([
      ['1122', '', '2000000', ''],
      ['131', P1, '250000', ''],
      ['331', P2, '', '1000000'],
      ['515', '', '', '2250000'],
      ['635', '', '1000000', ''],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('a gain only has one counter line, a loss only has one', () => {
    expect(lines(tt99([row({ account: '1122', difference: '10' })])).map((l) => l[0])).toEqual(['1122', '515']);
    expect(lines(tt99([row({ account: '1122', difference: '-10' })])).map((l) => l[0])).toEqual(['1122', '635']);
  });
});

describe('the lines', () => {
  it('groups rows of one account and party into the net of the group, with a memo of the rates and the count', () => {
    const v = view([
      row({ account: '331', partyId: P1, difference: '-1000000' }),
      row({ account: '331', partyId: P1, difference: '300000' }),
      row({ account: '331', partyId: P1, difference: '-50000', currency: 'EUR', rate: '27000' }),
    ]);
    const r = build(v);
    if (!r.ok) throw new Error('blocked');
    const item = r.voucher.lines[0];
    expect(item).toMatchObject({ account: '331', partyId: P1, debit: '', credit: '750000' });
    expect(item?.memo).toBe('USD @ 25000, EUR @ 27000 x3');
    // The gains (300,000) and losses (1,050,000) still count gross in 413.
    expect(r.voucher.lines.filter((l) => l.account === '413').map((l) => [l.debit, l.credit])).toEqual([
      ['', '300000'],
      ['1050000', ''],
      ['', '750000'],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('a group that nets to nil gives no item line but its gain and loss stay in the counters', () => {
    const v = view([row({ account: '331', partyId: P1, difference: '400000' }), row({ account: '331', partyId: P1, difference: '-400000' })], { regime: 'tt99', destination: 'tt99_direct' });
    expect(lines(v)).toEqual([
      ['515', '', '', '400000'],
      ['635', '', '400000', ''],
    ]);
    expect(balanced(v)).toBe(true);
  });

  it('leaves out the rows the user left out and the rows with no difference', () => {
    const v = view([row({ account: '131', partyId: P1, difference: '999', excluded: true }), row({ account: '1122', difference: '0' }), row({ account: '1122', difference: '100' })]);
    expect(lines(v)[0]).toEqual(['1122', '', '100', '']);
    expect(lines(v)).toHaveLength(4);
  });

  it('is dated the reporting date and keeps whole-dong sums large amounts do not round', () => {
    const v = view([row({ account: '1122', difference: '123456789012' }), row({ account: '1121', difference: '-1' })], { asOf: '2027-06-30' });
    const r = build(v);
    if (!r.ok) throw new Error('blocked');
    expect(r.voucher.date).toBe('2027-06-30');
    expect(r.voucher.lines.find((l) => l.account === '1122')?.debit).toBe('123456789012');
    expect(balanced(v)).toBe(true);
  });
});

describe('when no entry is offered', () => {
  it('a row waits for a rate', () => {
    expect(build(view([row({ account: '1122', difference: null })], { needsRate: 1 }))).toEqual({ ok: false, block: 'needs_rate' });
  });

  it('the list of open invoices was cut', () => {
    expect(build(view([row({ account: '1122', difference: '5' })], { truncated: true }))).toEqual({ ok: false, block: 'truncated' });
  });

  it('every difference is nil, or every row is left out', () => {
    expect(build(view([row({ account: '1122', difference: '0' })]))).toEqual({ ok: false, block: 'nothing_to_post' });
    expect(build(view([row({ account: '131', partyId: P1, difference: '5', excluded: true })]))).toEqual({ ok: false, block: 'nothing_to_post' });
    expect(build(view([]))).toEqual({ ok: false, block: 'nothing_to_post' });
  });

  it('a difference is not whole dong: refused, not dropped', () => {
    expect(build(view([row({ account: '1122', difference: '1000' }), row({ account: '1121', difference: '1500000.5' })]))).toEqual({ ok: false, block: 'not_whole' });
    // A row the user left out is not looked at.
    expect(lines(view([row({ account: '1122', difference: '1000' }), row({ account: '1121', difference: '1500000.5', excluded: true })]))[0]).toEqual(['1122', '', '1000', '']);
  });

  it('under TT133 every group netting to nil leaves nothing to post, while TT99 still has its gross 515 and 635', () => {
    const rows = [row({ account: '331', partyId: P1, difference: '400000' }), row({ account: '331', partyId: P1, difference: '-400000' })];
    expect(build(view(rows))).toEqual({ ok: false, block: 'nothing_to_post' });
    expect(build(view(rows, { regime: 'tt99', destination: 'tt99_direct' })).ok).toBe(true);
  });

  it('a 131 or 331 row has no party', () => {
    expect(build(view([row({ account: '331', difference: '5' })]))).toEqual({ ok: false, block: 'party_missing' });
  });

  it('the lines do not fit one voucher: refused, never cut', () => {
    // TT99 adds one counter line to the item lines (gains only); TT133 three or four.
    const parties = Array.from({ length: JOURNAL_VOUCHER_MAX_LINES }, (_, i) => `0190a000-0000-7000-8000-${String(i).padStart(12, '0')}`);
    const rows = parties.map((p) => row({ account: '131', partyId: p, difference: '1000' }));
    expect(build(view(rows, { regime: 'tt99', destination: 'tt99_direct' }))).toEqual({ ok: false, block: 'too_many_lines' });
    const fits = parties.slice(0, JOURNAL_VOUCHER_MAX_LINES - 1).map((p) => row({ account: '131', partyId: p, difference: '1000' }));
    expect(lines(view(fits, { regime: 'tt99', destination: 'tt99_direct' }))).toHaveLength(JOURNAL_VOUCHER_MAX_LINES);
    // TT133 with gains only needs three lines beyond the items (Cr 413, Dr 413 and Cr 515 for the net); with losses too, one more.
    const tt133 = parties.slice(0, JOURNAL_VOUCHER_MAX_LINES - 2).map((p) => row({ account: '131', partyId: p, difference: '1000' }));
    expect(build(view(tt133))).toEqual({ ok: false, block: 'too_many_lines' });
    expect(lines(view(tt133.slice(0, -1)))).toHaveLength(JOURNAL_VOUCHER_MAX_LINES);
  });
});

describe('the description', () => {
  it('opens with the marker, then the words, the regime, the rates and the bank', () => {
    const r = build(view([row({ account: '1122', difference: '5' })], { currencies: [{ currency: 'EUR', rate: '27300' }, { currency: 'USD', rate: '25000' }], bankName: 'Vietcombank' }));
    if (!r.ok) throw new Error('blocked');
    expect(r.voucher.description).toBe('[fx-reval:2026-12-31] Đánh giá lại số dư ngoại tệ cuối năm (TT133; EUR 27300; USD 25000; Vietcombank)');
  });

  it('names TT99 for TT99 books and leaves out a currency with no rate', () => {
    const r = build(view([row({ account: '1122', difference: '5' })], { regime: 'tt99', destination: 'tt99_direct', currencies: [{ currency: 'EUR', rate: null }, { currency: 'USD', rate: '25000' }] }));
    if (!r.ok) throw new Error('blocked');
    expect(r.voucher.description).toBe('[fx-reval:2026-12-31] Đánh giá lại số dư ngoại tệ cuối năm (TT99; USD 25000)');
  });

  it('keeps the marker and the regime and cuts the details with an ellipsis past the limit', () => {
    const r = build(view([row({ account: '1122', difference: '5' })], { bankName: 'N'.repeat(400) }));
    if (!r.ok) throw new Error('blocked');
    expect(r.voucher.description.length).toBeLessThanOrEqual(FX_DESCRIPTION_MAX);
    expect(r.voucher.description.startsWith(fxRevalKey('2026-12-31'))).toBe(true);
    expect(r.voucher.description).toContain('(TT133; USD 25000; ');
    expect(r.voucher.description.endsWith('…)')).toBe(true);
  });
});

describe('the key of the entry', () => {
  it('is a tag with the reporting date, read back from any description that holds it', () => {
    expect(fxRevalKey('2026-12-31')).toBe('[fx-reval:2026-12-31]');
    expect(parseFxRevalKey('Đánh giá lại [fx-reval:2026-12-31] cuối năm')).toBe('2026-12-31');
    expect(parseFxRevalKey(`${fxRevalKey('2027-06-30')} x`)).toBe('2027-06-30');
  });

  it('is none for a description without it, with a date that is not one, or with another shape', () => {
    expect(parseFxRevalKey('Đánh giá lại số dư ngoại tệ')).toBeNull();
    expect(parseFxRevalKey('[fx-reval:2026-13-31]')).toBeNull();
    expect(parseFxRevalKey('[fx-reval:2026-02-30]')).toBeNull();
    expect(parseFxRevalKey('[fx-reval:2026]')).toBeNull();
    expect(parseFxRevalKey('[FX-REVAL 2026-12-31]')).toBeNull();
  });
});

describe('the card state (the guard itself is the server\'s)', () => {
  const entry = (over: Record<string, unknown> = {}) => ({
    id: 'e1',
    description: `${fxRevalKey('2026-12-31')} Đánh giá lại`,
    sourceType: 'finance.journal_voucher',
    lines: [{ accountCode: '1122' }, { accountCode: '515' }],
    reverses: null,
    reversedBy: null,
    ...over,
  });

  it('finds a posted entry made from the worksheet for the date', () => {
    expect(postedFxRevaluation([entry()], '2026-12-31')?.id).toBe('e1');
    // The key anywhere in the description counts, as it does for the server.
    expect(postedFxRevaluation([entry({ description: `Đánh giá lại ${fxRevalKey('2026-12-31')}` })], '2026-12-31')?.id).toBe('e1');
  });

  it('ignores another date, another source, a reversal and a reversed entry', () => {
    expect(postedFxRevaluation([entry({ description: `${fxRevalKey('2025-12-31')} x` })], '2026-12-31')).toBeNull();
    expect(postedFxRevaluation([entry({ description: 'Đánh giá lại không có khóa' })], '2026-12-31')).toBeNull();
    expect(postedFxRevaluation([entry({ sourceType: 'finance.cash_voucher' })], '2026-12-31')).toBeNull();
    expect(postedFxRevaluation([entry({ lines: [{ accountCode: '1111' }, { accountCode: '5111' }] })], '2026-12-31')).toBeNull();
    expect(postedFxRevaluation([entry({ lines: [{ accountCode: '1122' }, { accountCode: '4131' }] })], '2026-12-31')).not.toBeNull();
    expect(postedFxRevaluation([entry({ reverses: { id: 'x' } })], '2026-12-31')).toBeNull();
    expect(postedFxRevaluation([entry({ reversedBy: { id: 'y' } })], '2026-12-31')).toBeNull();
  });

  it('offers the entry again once the posted one was reversed, and finds the live one among several', () => {
    expect(postedFxRevaluation([entry({ id: 'old', reversedBy: { id: 'y' } }), entry({ id: 'new' })], '2026-12-31')?.id).toBe('new');
  });
});

describe('fxVoucherToJournalCopy', () => {
  it('maps the reporting date, description, note, and line partyId/memo into a JournalCopy without empty optional fields', () => {
    const built = build(
      view(
        [
          row({ account: '331', partyId: P1, difference: '1000000' }),
          row({ account: '1122', difference: '-250000' }),
        ],
        { asOf: '2026-12-31', bankName: 'Vietcombank' },
      ),
    );
    if (!built.ok) throw new Error(`blocked: ${built.block}`);
    const copy = fxVoucherToJournalCopy(built.voucher, 'Pre-filled from worksheet.');
    expect(copy.date).toBe('2026-12-31');
    expect(copy.description).toContain('[fx-reval:2026-12-31]');
    expect(copy.description).toContain('USD 25000');
    expect(copy.note).toBe('Pre-filled from worksheet.');
    expect(copy.lines[0]).toEqual({ account: '1122', debit: '', credit: '250000', memo: 'USD @ 25000 x1' });
    expect('partyId' in (copy.lines[0] ?? {})).toBe(false);
    expect(copy.lines[1]).toEqual({ account: '331', debit: '1000000', credit: '', partyId: P1, memo: 'USD @ 25000 x1' });
    // Counter lines carry neither partyId nor memo.
    expect('memo' in (copy.lines[2] ?? {})).toBe(false);
    expect('partyId' in (copy.lines[2] ?? {})).toBe(false);
  });
});

describe('international regimes and decimal-currency vouchers (us_gaap / uk_gaap / ifrs_sme, #11800, #12514)', () => {
  it('resolves ISO 4217 minor units safely via Object.hasOwn with fallback 2 and preserves VND default', () => {
    expect(fxMinorUnits()).toBe(0);
    expect(fxMinorUnits(null)).toBe(0);
    expect(fxMinorUnits('VND')).toBe(0);
    expect(fxMinorUnits('JPY')).toBe(0);
    expect(fxMinorUnits('KRW')).toBe(0);
    expect(fxMinorUnits('USD')).toBe(2);
    expect(fxMinorUnits('EUR')).toBe(2);
    expect(fxMinorUnits('GBP')).toBe(2);
    expect(fxMinorUnits('SGD')).toBe(2);
    expect(fxMinorUnits('KWD')).toBe(3);
    expect(fxMinorUnits('BHD')).toBe(3);
    expect(fxMinorUnits('CHF')).toBe(2);
    expect(fxMinorUnits('constructor')).toBe(2);
    expect(fxMinorUnits('__proto__')).toBe(2);
  });

  it('posts 1100/2000 directly to 7050 (FX Gain) and 7150 (FX Loss) with decimal USD/EUR/GBP/SGD differences and enforces party on 1100/2000', () => {
    const v = view(
      [
        row({ account: '1100', side: 'asset', partyId: P1, difference: '50' }),
        row({ account: '2000', side: 'liability', partyId: P2, difference: '-30' }),
      ],
      { regime: 'us_gaap', destination: 'intl_direct', currencies: [{ currency: 'EUR', rate: '1.1' }] },
    );
    expect(lines(v, 'USD')).toEqual([
      ['1100', P1, '50', ''],
      ['2000', P2, '', '30'],
      ['7050', '', '', '50'],
      ['7150', '', '30', ''],
    ]);
    expect(balanced(v, 'USD')).toBe(true);
    const built = build(v, 'USD');
    expect(built.ok && built.voucher.description).toContain('US GAAP');

    // Decimal USD/EUR/GBP differences (e.g. $14.37 gain, $5.12 loss) draft balanced canonical voucher lines compatible with JournalVoucherFormPanel.
    const decimalUsd = view(
      [
        row({ account: '1100', side: 'asset', partyId: P1, difference: '14.37', currency: 'EUR', rate: '1.0842' }),
        row({ account: '2000', side: 'liability', partyId: P2, difference: '-5.12', currency: 'GBP', rate: '1.265' }),
      ],
      { regime: 'us_gaap', destination: 'intl_direct', currencies: [{ currency: 'EUR', rate: '1.0842' }, { currency: 'GBP', rate: '1.265' }] },
    );
    expect(lines(decimalUsd, 'USD')).toEqual([
      ['1100', P1, '14.37', ''],
      ['2000', P2, '', '5.12'],
      ['7050', '', '', '14.37'],
      ['7150', '', '5.12', ''],
    ]);
    expect(balanced(decimalUsd, 'USD')).toBe(true);
    const usdBuilt = build(decimalUsd, 'USD');
    expect(usdBuilt.ok).toBe(true);
    if (usdBuilt.ok) {
      expect(
        journalFormProblem(
          {
            date: usdBuilt.voucher.date,
            description: usdBuilt.voucher.description,
            lines: usdBuilt.voucher.lines.map((l) => ({ account: l.account, partyId: l.partyId, debit: l.debit, credit: l.credit })),
          },
          'USD',
          'en',
          'us_gaap',
        ),
      ).toBeNull();
    }

    // EUR and GBP also accept 2-decimal differences and group exact decimal sums without JS float drift.
    const groupedEur = view(
      [
        row({ account: '1100', side: 'asset', partyId: P1, difference: '0.1', currency: 'USD', rate: '0.92' }),
        row({ account: '1100', side: 'asset', partyId: P1, difference: '0.2', currency: 'GBP', rate: '1.17' }),
      ],
      { regime: 'ifrs_sme', destination: 'intl_direct', currencies: [{ currency: 'USD', rate: '0.92' }, { currency: 'GBP', rate: '1.17' }] },
    );
    expect(lines(groupedEur, 'EUR')).toEqual([
      ['1100', P1, '0.3', ''],
      ['7050', '', '', '0.3'],
    ]);
    expect(balanced(groupedEur, 'EUR')).toBe(true);

    const gbpView = view(
      [row({ account: '1100', side: 'asset', partyId: P1, difference: '14.37', currency: 'EUR', rate: '0.85' })],
      { regime: 'uk_gaap', destination: 'intl_direct', currencies: [{ currency: 'EUR', rate: '0.85' }] },
    );
    expect(lines(gbpView, 'GBP')).toEqual([
      ['1100', P1, '14.37', ''],
      ['7050', '', '', '14.37'],
    ]);
    expect(balanced(gbpView, 'GBP')).toBe(true);

    // 3-decimal KWD/BHD differences succeed; 4-decimal KWD is refused.
    const kwdView = view(
      [
        row({ account: '1100', side: 'asset', partyId: P1, difference: '1.235', currency: 'USD', rate: '0.307' }),
        row({ account: '2000', side: 'liability', partyId: P2, difference: '-0.235', currency: 'USD', rate: '0.307' }),
      ],
      { regime: 'ifrs_sme', destination: 'intl_direct', currencies: [{ currency: 'USD', rate: '0.307' }] },
    );
    expect(lines(kwdView, 'KWD')).toEqual([
      ['1100', P1, '1.235', ''],
      ['2000', P2, '', '0.235'],
      ['7050', '', '', '1.235'],
      ['7150', '', '0.235', ''],
    ]);
    expect(balanced(kwdView, 'KWD')).toBe(true);
    const kwdBuilt = build(kwdView, 'KWD');
    expect(kwdBuilt.ok).toBe(true);
    if (kwdBuilt.ok) {
      expect(
        journalFormProblem(
          {
            date: kwdBuilt.voucher.date,
            description: kwdBuilt.voucher.description,
            lines: kwdBuilt.voucher.lines.map((l) => ({ account: l.account, partyId: l.partyId, debit: l.debit, credit: l.credit })),
          },
          'KWD',
          'en',
          'ifrs_sme',
        ),
      ).toBeNull();
    }
    expect(
      build(
        view([row({ account: '1100', side: 'asset', partyId: P1, difference: '1.2355' })], {
          regime: 'ifrs_sme',
          destination: 'intl_direct',
        }),
        'KWD',
      ),
    ).toEqual({ ok: false, block: 'not_whole' });

    // >2-decimal USD (14.375) and fractional VND/JPY (100.5) are refused without silent rounding.
    expect(
      build(
        view([row({ account: '1100', side: 'asset', partyId: P1, difference: '14.375' })], {
          regime: 'us_gaap',
          destination: 'intl_direct',
        }),
        'USD',
      ),
    ).toEqual({ ok: false, block: 'not_whole' });
    expect(
      build(
        view([row({ account: '1122', difference: '100.5' })], {
          regime: 'tt133',
          destination: 'tt133_413_net',
        }),
        'VND',
      ),
    ).toEqual({ ok: false, block: 'not_whole' });
    expect(
      build(
        view([row({ account: '1100', side: 'asset', partyId: P1, difference: '100.5' })], {
          regime: 'ifrs_sme',
          destination: 'intl_direct',
        }),
        'JPY',
      ),
    ).toEqual({ ok: false, block: 'not_whole' });

    // fxBook preserves dot decimals for USD/EUR/GBP/KWD, rejects decimal commas and out-of-scale decimals, and strips grouping dots for zero-decimal VND.
    expect(fxBook('115.50', 'USD')).toBe('115.50');
    expect(fxBook('115.505', 'USD')).toBeNull();
    expect(fxBook('115,50', 'USD')).toBeNull();
    expect(fxBook('1.235', 'KWD')).toBe('1.235');
    expect(fxBook('1.2355', 'KWD')).toBeNull();
    expect(fxBook('1.500.000', 'VND')).toBe('1500000');

    // Missing party on international AR (1100) is blocked.
    const missingParty = build(
      view([row({ account: '1100', side: 'asset', partyId: null, difference: '50' })], {
        regime: 'us_gaap',
        destination: 'intl_direct',
      }),
      'USD',
    );
    expect(missingParty).toEqual({ ok: false, block: 'party_missing' });

    // postedFxRevaluation recognizes international FX gain/loss lines (7050/7150).
    expect(
      postedFxRevaluation(
        [
          {
            id: 'intl-1',
            description: `${fxRevalKey('2026-12-31')} Year-end FX revaluation (US GAAP)`,
            sourceType: 'finance.journal_voucher',
            lines: [{ accountCode: '1100' }, { accountCode: '7050' }],
            reverses: null,
            reversedBy: null,
          },
        ],
        '2026-12-31',
      )?.id,
    ).toBe('intl-1');
  });
});
