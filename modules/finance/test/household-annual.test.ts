// SPDX-License-Identifier: AGPL-3.0-only
// The yearly rule of the household tax (#3710 slice 3, #6783, Decree 68 Art. 4.3, Form 01/CNKD item [14]): nothing up to the threshold; above it VAT on all the revenue and PIT only on the part above;
// the VAT cut by the caller's say-so and the PIT cut up to its ceiling; the 1 billion VND threshold deduction shared across trades with optimal default (highest PIT rate first) and optional custom allocation;
// a period is the difference of two year-to-date figures.
import { describe, expect, it } from 'vitest';
import type { HouseholdTrade } from '@ludy/kernel-contract';
import {
  annualTax,
  clampDeductionAllocation,
  defaultDeductionAllocation,
  periodTax,
  validateDeductionAllocation,
  type AnnualInput,
} from '../src/domain/household-annual.ts';

const RATES = new Map([
  ['goods', { vatPercent: '1', pitPercent: '0.5' }],
  ['services', { vatPercent: '5', pitPercent: '2' }],
  ['catering', { vatPercent: '3', pitPercent: '1.5' }],
  ['asset_rental_agents', { vatPercent: '5', pitPercent: '5' }],
  ['property_rental', { vatPercent: '5', pitPercent: '5' }],
] as Array<[HouseholdTrade, { vatPercent: string; pitPercent: string }]>);
const input = (revenue: Array<[HouseholdTrade, string]>, over: Partial<AnnualInput> = {}): AnnualInput => ({
  revenue: new Map(revenue),
  rates: RATES,
  threshold: '1000000000',
  vatCutPercent: '0',
  pitCut: null,
  deductionTrade: null,
  pitApplies: true,
  ...over,
});
const PIT_CUT = { percent: '30', ceiling: '10000000000' };

describe('annualTax', () => {
  it('owes nothing up to the threshold, whatever the cuts', () => {
    const t = annualTax(input([['goods', '1000000000']], { vatCutPercent: '20', pitCut: PIT_CUT }));
    expect(t).toMatchObject({ crossed: false, vat: '0', pit: '0', held: null, deductionAllocation: [], deductionMode: null });
  });

  it('the acceptance example: goods 1.2 billion in 2026 owes VAT on all of it less 20%, and PIT on the 0.2 billion above less 30%', () => {
    const t = annualTax(input([['goods', '1200000000']], { vatCutPercent: '20', pitCut: PIT_CUT }));
    // VAT 1.2bn x 1% = 12 000 000, less 20% = 2 400 000 cut, 9 600 000 to pay.
    expect(t).toMatchObject({ crossed: true, vatBefore: '12000000', vatCut: '2400000', vat: '9600000' });
    // PIT (1.2bn - 1bn) x 0.5% = 1 000 000, less 30% = 300 000 cut, 700 000 to pay.
    expect(t).toMatchObject({
      pitBefore: '1000000',
      pitCut: '300000',
      pit: '700000',
      deduction: 'goods',
      deductionAllocation: [{ trade: 'goods', amount: '1000000000' }],
      deductionMode: 'default',
      held: null,
    });
  });

  it('applies no VAT cut when the caller says none, and no PIT cut above the ceiling or with no cut row', () => {
    expect(annualTax(input([['goods', '1200000000']], { pitCut: PIT_CUT }))).toMatchObject({ vatCut: '0', vat: '12000000', pitCut: '300000' });
    expect(annualTax(input([['goods', '10000000001']], { pitCut: PIT_CUT }))).toMatchObject({ pitCut: '0' });
    expect(annualTax(input([['goods', '10000000000']], { pitCut: PIT_CUT })).pitCut).not.toBe('0');
    expect(annualTax(input([['goods', '1200000000']], { pitCut: null }))).toMatchObject({ pitCut: '0', pit: '1000000' });
    // No ceiling: the cut holds at any revenue.
    expect(annualTax(input([['goods', '20000000000']], { pitCut: { percent: '30', ceiling: null } })).pitCut).not.toBe('0');
  });

  it('defaults to the most favourable allocation (highest PIT rate first) when no single trade reaches 1 billion (700M + 600M, #6783)', () => {
    const rev: Array<[HouseholdTrade, string]> = [
      ['goods', '600000000'],
      ['services', '700000000'],
    ];
    // VAT: goods 6 000 000 + services 35 000 000 = 41 000 000.
    // Optimal deduction: services (2% PIT) takes 700M, goods (0.5% PIT) takes remaining 300M.
    // PIT: services (700M - 700M) x 2% = 0; goods (600M - 300M) x 0.5% = 1 500 000.
    const t = annualTax(input(rev, { vatCutPercent: '20', pitCut: PIT_CUT }));
    expect(t).toMatchObject({
      crossed: true,
      held: null,
      vatBefore: '41000000',
      vatCut: '8200000',
      vat: '32800000',
      pitBefore: '1500000',
      pitCut: '450000',
      pit: '1050000',
      deduction: null,
      deductionMode: 'default',
      deductionAllocation: [
        { trade: 'services', amount: '700000000' },
        { trade: 'goods', amount: '300000000' },
      ],
    });
  });

  it('defaults to the highest-PIT-rate trade when one trade covers the full threshold (800M goods + 1.2B services)', () => {
    const rev: Array<[HouseholdTrade, string]> = [
      ['goods', '800000000'],
      ['services', '1200000000'],
    ];
    // VAT: goods 8 000 000 + services 60 000 000 = 68 000 000.
    // Default allocation puts all 1B on services (2% > 0.5%): PIT = goods 4M + services (200M x 2%) 4M = 8M.
    const t = annualTax(input(rev));
    expect(t).toMatchObject({
      crossed: true,
      vatBefore: '68000000',
      pitBefore: '8000000',
      deduction: 'services',
      deductionMode: 'default',
      deductionAllocation: [{ trade: 'services', amount: '1000000000' }],
      held: null,
    });
  });

  it('breaks equal PIT-rate ties deterministically by trade code', () => {
    const rev: Array<[HouseholdTrade, string]> = [
      ['property_rental', '700000000'],
      ['asset_rental_agents', '700000000'],
    ];
    // Both have 5% PIT; 'asset_rental_agents' < 'property_rental' lexicographically.
    const alloc = defaultDeductionAllocation(new Map(rev), RATES, '1000000000');
    expect(alloc).toEqual([
      { trade: 'asset_rental_agents', amount: '700000000' },
      { trade: 'property_rental', amount: '300000000' },
    ]);
  });

  it('supports legacy single-trade deductionTrade by prioritizing it first and flowing remainder to highest PIT rate', () => {
    const rev: Array<[HouseholdTrade, string]> = [
      ['goods', '800000000'],
      ['services', '1200000000'],
    ];
    // Picking goods (800M < 1B): goods takes 800M, remaining 200M flows to services.
    // PIT: goods 0 + services (1.2B - 200M) x 2% = 20 000 000.
    const t = annualTax(input(rev, { deductionTrade: 'goods' }));
    expect(t).toMatchObject({
      held: null,
      pitBefore: '20000000',
      deduction: null,
      deductionMode: 'custom',
      deductionAllocation: [
        { trade: 'goods', amount: '800000000' },
        { trade: 'services', amount: '200000000' },
      ],
    });
  });

  it('applies a custom per-trade deductionAllocation, including partial total (< threshold) for multi-location households', () => {
    const rev: Array<[HouseholdTrade, string]> = [
      ['goods', '600000000'],
      ['services', '700000000'],
    ];
    // Full 1B split custom: goods 600M, services 400M -> PIT = goods 0 + services (300M x 2%) 6 000 000.
    const fullCustom = annualTax(
      input(rev, {
        deductionAllocation: [
          { trade: 'goods', amount: '600000000' },
          { trade: 'services', amount: '400000000' },
        ],
      }),
    );
    expect(fullCustom).toMatchObject({
      held: null,
      pitBefore: '6000000',
      deduction: null,
      deductionMode: 'custom',
      deductionAllocation: [
        { trade: 'goods', amount: '600000000' },
        { trade: 'services', amount: '400000000' },
      ],
    });

    // Partial 500M custom (e.g. other 500M used at another location): services 500M, goods 0 -> PIT = goods 3M + services (200M x 2%) 4M = 7M.
    const partial = annualTax(
      input(rev, {
        deductionAllocation: [
          { trade: 'services', amount: '500000000' },
          { trade: 'goods', amount: '0' },
        ],
      }),
    );
    expect(partial).toMatchObject({
      held: null,
      pitBefore: '7000000',
      deduction: 'services',
      deductionMode: 'custom',
      deductionAllocation: [{ trade: 'services', amount: '500000000' }],
    });

    // Zero custom allocation (entire 1B used at another location): PIT = goods 3M + services 14M = 17M.
    const zero = annualTax(input(rev, { deductionAllocation: [] }));
    expect(zero).toMatchObject({
      held: null,
      pitBefore: '17000000',
      deduction: null,
      deductionMode: 'custom',
      deductionAllocation: [],
    });
  });

  it('rejects invalid custom deduction allocations (negative, duplicate, exceeds trade revenue, exceeds threshold)', () => {
    const rev = new Map<HouseholdTrade, string>([
      ['goods', '600000000'],
      ['services', '700000000'],
    ]);
    expect(validateDeductionAllocation([{ trade: 'goods', amount: '-1' }], rev, '1000000000')).toEqual({ code: 'negative_amount', trade: 'goods' });
    expect(
      validateDeductionAllocation(
        [
          { trade: 'goods', amount: '100000000' },
          { trade: 'goods', amount: '200000000' },
        ],
        rev,
        '1000000000',
      ),
    ).toEqual({ code: 'duplicate_trade', trade: 'goods' });
    expect(validateDeductionAllocation([{ trade: 'goods', amount: '600000001' }], rev, '1000000000')).toEqual({
      code: 'exceeds_trade_revenue',
      trade: 'goods',
    });
    expect(
      validateDeductionAllocation(
        [
          { trade: 'goods', amount: '500000000' },
          { trade: 'services', amount: '500000001' },
        ],
        rev,
        '1000000000',
      ),
    ).toEqual({ code: 'exceeds_threshold' });
    expect(() => annualTax(input([...rev.entries()], { deductionAllocation: [{ trade: 'goods', amount: '600000001' }] }))).toThrow(/exceeds_trade_revenue/);
  });

  it('clamps each trade to its earlier positive revenue without redistributing unabsorbed surplus to another trade', () => {
    const beforeRev = new Map<HouseholdTrade, string>([
      ['goods', '500000000'],
      ['services', '600000000'],
    ]);
    const endRev: Array<[HouseholdTrade, string]> = [
      ['goods', '600000000'],
      ['services', '700000000'],
    ];
    const customAlloc = [
      { trade: 'services' as const, amount: '700000000' },
      { trade: 'goods' as const, amount: '300000000' },
    ];
    // Services only had 600M before; the 100M surplus stays unabsorbed and is NOT shifted onto goods (goods stays at 300M, not 400M).
    const clampedBefore = clampDeductionAllocation(customAlloc, beforeRev, '1000000000');
    expect(clampedBefore).toEqual([
      { trade: 'services', amount: '600000000' },
      { trade: 'goods', amount: '300000000' },
    ]);
    // Period PIT before cut: end goods taxable (600M - 300M = 300M) x 0.5% = 1.5M, before goods taxable (500M - 300M = 200M) x 0.5% = 1.0M -> period PIT = 500 000 (= 100M x 0.5%).
    const end = annualTax(input(endRev, { deductionAllocation: customAlloc }));
    const before = annualTax(input([...beforeRev.entries()], { deductionAllocation: clampedBefore }));
    expect(periodTax(end, before)).toMatchObject({ pitBefore: '500000', pit: '500000' });
  });

  it('works no PIT and allocates no deduction where the book carries none (the income method)', () => {
    const t = annualTax(
      input(
        [
          ['goods', '800000000'],
          ['services', '1200000000'],
        ],
        { pitApplies: false, pitCut: PIT_CUT },
      ),
    );
    expect(t).toMatchObject({ crossed: true, held: null, vatBefore: '68000000', pit: '0', pitCut: '0', deductionAllocation: [], deductionMode: null });
  });

  it('a trade with no revenue does not count as a second trade', () => {
    const t = annualTax(
      input([
        ['goods', '1200000000'],
        ['services', '0'],
      ]),
    );
    expect(t).toMatchObject({ held: null, pitBefore: '1000000', deduction: 'goods', deductionAllocation: [{ trade: 'goods', amount: '1000000000' }] });
  });

  it('returns lower the revenue and so the tax; a negative trade carries no tax and cannot take deduction', () => {
    const t = annualTax(
      input(
        [
          ['goods', '1500000000'],
          ['services', '-100000000'],
        ],
        { deductionTrade: 'goods' },
      ),
    );
    expect(t.revenue).toBe('1400000000');
    expect(t.vatBefore).toBe('15000000');
    expect(t.deductionAllocation).toEqual([{ trade: 'goods', amount: '1000000000' }]);
    expect(() =>
      annualTax(
        input(
          [
            ['goods', '1500000000'],
            ['services', '-100000000'],
          ],
          { deductionAllocation: [{ trade: 'services', amount: '100000000' }] },
        ),
      ),
    ).toThrow(/exceeds_trade_revenue/);
  });

  it('computes the two added 2026 rate groups at exact rates: asset rental/agents (5%/5%) and property rental except lodging (PIT 5% x (revenue - 1 billion)) (#6781)', () => {
    // Asset rental, insurance, lottery and multi-level sales agents: 1.5 billion -> VAT 75,000,000; PIT before cut (0.5bn x 5%) = 25,000,000; Decree 398 cut 30% = 7,500,000.
    const agent = annualTax(input([['asset_rental_agents', '1500000000']], { pitCut: PIT_CUT }));
    expect(agent).toMatchObject({ crossed: true, vatBefore: '75000000', vat: '75000000', pitBefore: '25000000', pitCut: '7500000', pit: '17500000', held: null });
    // Property rental except lodging: 1.2 billion -> VAT 60,000,000; PIT before cut (0.2bn x 5%) = 10,000,000; at 1 billion -> 0.
    const rental = annualTax(input([['property_rental', '1200000000']], { pitCut: PIT_CUT }));
    expect(rental).toMatchObject({ crossed: true, vatBefore: '60000000', vat: '60000000', pitBefore: '10000000', pitCut: '3000000', pit: '7000000', held: null });
    expect(annualTax(input([['property_rental', '1000000000']], { pitCut: PIT_CUT }))).toMatchObject({ crossed: false, vat: '0', pitBefore: '0', pit: '0' });
  });
});

describe('periodTax', () => {
  it('is the year-to-date tax at the end less the year-to-date tax before the period', () => {
    const before = annualTax(input([['goods', '900000000']]));
    const end = annualTax(input([['goods', '1200000000']], { vatCutPercent: '20', pitCut: PIT_CUT }));
    // Before the threshold nothing was owed, so this period carries the catch-up of the whole year.
    expect(periodTax(end, before)).toEqual({ vatBefore: '12000000', vatCut: '2400000', vat: '9600000', pitBefore: '1000000', pitCut: '300000', pit: '700000' });
  });

  it('adds up across quarters with multi-trade shared deduction', () => {
    const none = annualTax(input([]));
    const q1 = annualTax(
      input([
        ['goods', '400000000'],
        ['services', '300000000'],
      ]),
    );
    const q2 = annualTax(
      input([
        ['goods', '600000000'],
        ['services', '700000000'],
      ]),
    );
    const q3 = annualTax(
      input([
        ['goods', '800000000'],
        ['services', '1200000000'],
      ]),
    );
    const p1 = periodTax(q1, none)!;
    const p2 = periodTax(q2, q1)!;
    const p3 = periodTax(q3, q2)!;
    expect(p1.vat).toBe('0');
    expect(p1.pit).toBe('0');
    expect(Number(p1.vat) + Number(p2.vat) + Number(p3.vat)).toBe(Number(q3.vat));
    expect(Number(p1.pit) + Number(p2.pit) + Number(p3.pit)).toBe(Number(q3.pit));
  });
});
