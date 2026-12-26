// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { FX_NOT_REVALUED } from '@ludy/kernel-contract';
import { accountSide, buildFxRevaluation, destinationOf, revalue, type FxInputs, type InvoiceItem, type TypedItem } from '../src/domain/fx-revaluation.ts';

describe('revaluing one balance at one rate (#6896)', () => {
  it('gives an asset a gain when the revalued amount is above its book value, and a loss when below', () => {
    expect(revalue('asset', '1000', '24000000', '25000')).toEqual({ rate: '25000', revaluedVnd: '25000000', difference: '1000000', outcome: 'gain' });
    expect(revalue('asset', '1000', '26000000', '25000')).toMatchObject({ difference: '-1000000', outcome: 'loss' });
  });

  it('gives a liability the opposite sign: a loss when the revalued amount is above its book value', () => {
    expect(revalue('liability', '1000', '24000000', '25000')).toMatchObject({ revaluedVnd: '25000000', difference: '-1000000', outcome: 'loss' });
    expect(revalue('liability', '1000', '26000000', '25000')).toMatchObject({ difference: '1000000', outcome: 'gain' });
  });

  it('has no difference when the rate gives the book value, and none to give without a rate (never a guess)', () => {
    expect(revalue('asset', '1000', '25000000', '25000')).toMatchObject({ difference: '0', outcome: 'none' });
    expect(revalue('asset', '1000', '25000000', null)).toEqual({ rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate' });
  });

  it('rounds the revalued amount half up to the dong, with the rate in decimals and the balance in cents', () => {
    // 10.50 x 24999.5 = 262494.75 -> 262495; and 0.5 x 25001 = 12500.5 -> 12501.
    expect(revalue('asset', '10.5', '0', '24999.5').revaluedVnd).toBe('262495');
    expect(revalue('asset', '0.5', '0', '25001').revaluedVnd).toBe('12501');
    // No JS float: 0.1 + 0.2 style cases stay exact.
    expect(revalue('asset', '0.07', '0', '25000.1234567891').revaluedVnd).toBe('1750');
  });
});

describe('the side of an account and where the difference goes', () => {
  it('reads asset accounts as classes 1 and 2, liabilities as class 3, and leaves the rest', () => {
    expect(accountSide('1122')).toBe('asset');
    expect(accountSide('228')).toBe('asset');
    expect(accountSide('341')).toBe('liability');
    expect(accountSide('511')).toBeNull();
    expect(accountSide('4111')).toBeNull();
  });

  it('puts the difference through 413 under TT133 and straight to 515 or 635 under TT99', () => {
    expect(destinationOf('tt133')).toBe('tt133_413_net');
    expect(destinationOf('tt99')).toBe('tt99_direct');
  });
});

const ENTITY = '0190a000-0000-7000-8000-000000000001';
const invoice = (over: Partial<InvoiceItem> = {}): InvoiceItem => ({
  direction: 'purchase',
  documentId: '0190a000-0000-7000-8000-0000000000a1',
  series: 'C26TAA',
  number: '42',
  partyId: '0190a000-0000-7000-8000-0000000000b1',
  partyName: 'Acme Inc',
  currency: 'USD',
  remainingForeign: '1000',
  remainingBookVnd: '24000000',
  ...over,
});
const typed = (over: Partial<TypedItem> = {}): TypedItem => ({ account: '1122', currency: 'USD', label: null, foreignBalance: '2000', bookVnd: '48000000', bookSource: 'typed', ...over });
const inputs = (over: Partial<FxInputs> = {}): FxInputs => ({
  asOf: '2026-12-31',
  legalEntityId: ENTITY,
  regime: 'tt133',
  bankName: null,
  rates: new Map([['USD', '25000']]),
  excluded: new Set(),
  invoices: [],
  typed: [],
  truncated: false,
  ...over,
});

describe('the worksheet (#6896)', () => {
  it('lists open invoices on 131 (asset) and 331 (liability) and typed balances, with gross and net totals in VND', () => {
    const view = buildFxRevaluation(
      inputs({
        invoices: [invoice(), invoice({ direction: 'sale', documentId: '0190a000-0000-7000-8000-0000000000a2', number: '43', remainingBookVnd: '12250000', remainingForeign: '500' })],
        typed: [typed()],
      }),
    );
    expect(view.rows.map((r) => [r.source, r.side, r.account, r.outcome, r.difference])).toEqual([
      ['invoice', 'liability', '331', 'loss', '-1000000'],
      ['invoice', 'asset', '131', 'gain', '250000'],
      ['typed', 'asset', '1122', 'gain', '2000000'],
    ]);
    // Gain 250,000 + 2,000,000; loss 1,000,000; net 1,250,000.
    expect(view.totals).toEqual({ gain: '2250000', loss: '1000000', net: '1250000' });
    expect(view.byCurrency).toEqual([{ currency: 'USD', gain: '2250000', loss: '1000000', net: '1250000' }]);
    expect(view.destination).toBe('tt133_413_net');
    expect(view.provisional).toBe(true);
    expect(view.needsRate).toBe(0);
    expect(view.rows[0]?.label).toBe('Acme Inc · C26TAA 42');
    // The party of an invoice row is carried for the 131 or 331 line of an entry (#6934); a typed row has none.
    expect(view.rows.map((r) => r.partyId)).toEqual(['0190a000-0000-7000-8000-0000000000b1', '0190a000-0000-7000-8000-0000000000b1', null]);
  });

  it('shows a currency with no rate as needing one and leaves it out of every total', () => {
    const view = buildFxRevaluation(inputs({ rates: new Map(), invoices: [invoice()], typed: [typed({ currency: 'EUR' })] }));
    expect(view.rows.every((r) => r.outcome === 'needs_rate' && r.difference === null && r.revaluedVnd === null)).toBe(true);
    expect(view.needsRate).toBe(2);
    expect(view.totals).toEqual({ gain: '0', loss: '0', net: '0' });
    expect(view.currencies).toEqual([{ currency: 'EUR', rate: null }, { currency: 'USD', rate: null }]);
  });

  it('counts the currencies that have a rate and waits on the others, per currency', () => {
    const view = buildFxRevaluation(inputs({ rates: new Map([['USD', '25000']]), invoices: [invoice(), invoice({ documentId: '0190a000-0000-7000-8000-0000000000a3', currency: 'EUR', remainingForeign: '100', remainingBookVnd: '2600000' })] }));
    expect(view.byCurrency).toEqual([
      { currency: 'EUR', gain: '0', loss: '0', net: '0' },
      { currency: 'USD', gain: '0', loss: '1000000', net: '-1000000' },
    ]);
    expect(view.needsRate).toBe(1);
    expect(view.totals.net).toBe('-1000000');
  });

  it('lists an invoice the user left out, marked and never counted', () => {
    const view = buildFxRevaluation(inputs({ invoices: [invoice()], excluded: new Set([invoice().documentId]) }));
    expect(view.rows[0]).toMatchObject({ excluded: true, outcome: 'loss' });
    expect(view.totals).toEqual({ gain: '0', loss: '0', net: '0' });
    // An excluded row that has no rate does not count as needing one.
    expect(buildFxRevaluation(inputs({ rates: new Map(), invoices: [invoice()], excluded: new Set([invoice().documentId]) })).needsRate).toBe(0);
  });

  it('has nothing to total with no foreign balance, says which regime and what the rule leaves out', () => {
    const view = buildFxRevaluation(inputs({ regime: 'tt99', truncated: true, bankName: 'Vietcombank' }));
    expect(view.rows).toEqual([]);
    expect(view.totals).toEqual({ gain: '0', loss: '0', net: '0' });
    expect(view.destination).toBe('tt99_direct');
    expect(view.truncated).toBe(true);
    expect(view.bankName).toBe('Vietcombank');
    expect(view.notRevalued).toEqual([...FX_NOT_REVALUED]);
  });

  it('keeps every amount a decimal string, exact on a sum a float would get wrong', () => {
    const view = buildFxRevaluation(inputs({ rates: new Map([['USD', '25000.1']]), typed: [typed({ foreignBalance: '0.1', bookVnd: '0' }), typed({ foreignBalance: '0.2', bookVnd: '0' })] }));
    // 0.1 x 25000.1 = 2500.01 -> 2500; 0.2 x 25000.1 = 5000.02 -> 5000; sum 7500.
    expect(view.totals.gain).toBe('7500');
    expect(typeof view.totals.gain).toBe('string');
  });

  it('maps international regimes (us_gaap, uk_gaap, ifrs_sme) to 1100/2000 AR/AP accounts, 1xxx/2xxx sides, and intl_direct destination (#11800)', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(accountSide('1010', regime)).toBe('asset');
      expect(accountSide('2400', regime)).toBe('liability');
      expect(accountSide('3000', regime)).toBeNull();
      expect(accountSide('4000', regime)).toBeNull();
      expect(destinationOf(regime)).toBe('intl_direct');

      const view = buildFxRevaluation(
        inputs({
          regime,
          bookCurrency: 'USD',
          rates: new Map([['EUR', '1.10']]),
          invoices: [
            invoice({
              direction: 'sale',
              documentId: '0190a000-0000-7000-8000-0000000000d1',
              currency: 'EUR',
              remainingForeign: '1000',
              remainingBookVnd: '1050',
            }),
            invoice({
              direction: 'purchase',
              documentId: '0190a000-0000-7000-8000-0000000000d2',
              currency: 'EUR',
              remainingForeign: '500',
              remainingBookVnd: '520',
            }),
          ],
          typed: [
            typed({ account: '1010', currency: 'EUR', foreignBalance: '200', bookVnd: '210' }),
            typed({ account: '2400', currency: 'EUR', foreignBalance: '100', bookVnd: '115' }),
          ],
        }),
      );
      expect(view.regime).toBe(regime);
      expect(view.destination).toBe('intl_direct');
      // Sale on 1100: 1100 - 1050 = +50 (gain)
      // Purchase on 2000: 520 - 550 = -30 (loss)
      // Typed 1010 (asset): 220 - 210 = +10 (gain)
      // Typed 2400 (liability): 115 - 110 = +5 (gain)
      expect(view.rows.map((r) => [r.source, r.side, r.account, r.outcome, r.difference])).toEqual([
        ['invoice', 'asset', '1100', 'gain', '50'],
        ['invoice', 'liability', '2000', 'loss', '-30'],
        ['typed', 'asset', '1010', 'gain', '10'],
        ['typed', 'liability', '2400', 'gain', '5'],
      ]);
      expect(view.totals).toEqual({ gain: '65', loss: '30', net: '35' });
    }
  });
});
