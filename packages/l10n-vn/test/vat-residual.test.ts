// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the shared deterministic residual allocation helper (#8295, Audit #8165 Section C).
import { describe, expect, it } from 'vitest';
import { allocateResidual, money, pickResidualIndex, sum } from '../src/index.ts';

describe('pickResidualIndex', () => {
  it('picks the entry with the largest absolute weight across positive and negative values', () => {
    expect(
      pickResidualIndex([
        { weight: money('100') },
        { weight: money('-500') },
        { weight: money('300') },
      ]),
    ).toBe(1);
  });

  it('breaks equal-|weight| ties by highest priority regardless of input order', () => {
    // 5% before 10% -> 10% wins
    expect(
      pickResidualIndex([
        { weight: money('10'), priority: money('5') },
        { weight: money('10'), priority: money('10') },
      ]),
    ).toBe(1);
    // 10% before 5% -> 10% still wins
    expect(
      pickResidualIndex([
        { weight: money('10'), priority: money('10') },
        { weight: money('10'), priority: money('5') },
      ]),
    ).toBe(0);
    // Opposite signs with equal magnitude (-10 vs +10): higher priority wins
    expect(
      pickResidualIndex([
        { weight: money('-10'), priority: money('8') },
        { weight: money('10'), priority: money('10') },
      ]),
    ).toBe(1);
  });

  it('breaks ties with equal |weight| and equal priority by lowest eligible index', () => {
    expect(
      pickResidualIndex([
        { weight: money('255') },
        { weight: money('255') },
        { weight: money('255') },
      ]),
    ).toBe(0);
    expect(
      pickResidualIndex([
        { weight: money('100'), priority: money('10') },
        { weight: money('100'), priority: money('10') },
      ]),
    ).toBe(0);
  });

  it('skips ineligible entries even when they have larger weight or priority', () => {
    expect(
      pickResidualIndex([
        { weight: money('999999'), priority: money('10'), eligible: false },
        { weight: money('100'), priority: money('5'), eligible: true },
        { weight: money('100'), priority: money('8'), eligible: true },
      ]),
    ).toBe(2);
  });

  it('treats omitted or null priority as 0 and returns -1 when no entry is eligible', () => {
    expect(
      pickResidualIndex([
        { weight: money('50'), priority: null },
        { weight: money('50'), priority: money('5') },
      ]),
    ).toBe(1);
    expect(pickResidualIndex([])).toBe(-1);
    expect(pickResidualIndex([{ weight: money('100'), eligible: false }])).toBe(-1);
  });
});

describe('allocateResidual', () => {
  it('returns estimates untouched when residual is zero, including empty input with zero target', () => {
    const exact = allocateResidual(
      [
        { estimate: money('100000'), weight: money('1000000'), priority: money('10') },
        { estimate: money('40000'), weight: money('500000'), priority: money('8') },
      ],
      money('140000'),
    );
    expect(exact.amounts.map((v) => v.toFixed())).toEqual(['100000', '40000']);
    expect(exact.residual.toFixed()).toBe('0');
    expect(exact.recipientIndex).toBe(-1);

    const empty = allocateResidual([], money('0'));
    expect(empty.amounts).toEqual([]);
    expect(empty.residual.toFixed()).toBe('0');
    expect(empty.recipientIndex).toBe(-1);
  });

  it('conserves exact zero-sum totals for positive, negative, fractional, and large >MAX_SAFE_INTEGER amounts', () => {
    // Positive residual on mixed-rate tie -> 10% bucket absorbs +1 VND
    const pos = allocateResidual(
      [
        { estimate: money('1'), weight: money('10'), priority: money('5') },
        { estimate: money('1'), weight: money('10'), priority: money('10') },
      ],
      money('3'),
    );
    expect(pos.recipientIndex).toBe(1);
    expect(pos.residual.toFixed()).toBe('1');
    expect(pos.amounts.map((v) => v.toFixed())).toEqual(['1', '2']);
    expect(sum(pos.amounts).toFixed()).toBe('3');

    // Negative residual on equal-weight entries without priority -> first index absorbs -1 VND
    const neg = allocateResidual(
      [
        { estimate: money('255'), weight: money('255') },
        { estimate: money('255'), weight: money('255') },
        { estimate: money('255'), weight: money('255') },
      ],
      money('764'),
    );
    expect(neg.recipientIndex).toBe(0);
    expect(neg.residual.toFixed()).toBe('-1');
    expect(neg.amounts.map((v) => v.toFixed())).toEqual(['254', '255', '255']);
    expect(sum(neg.amounts).toFixed()).toBe('764');

    // Fractional 4-decimal scale (household trade splits)
    const frac = allocateResidual(
      [
        { estimate: money('33.3333'), weight: money('1') },
        { estimate: money('33.3333'), weight: money('1') },
        { estimate: money('33.3333'), weight: money('1') },
      ],
      money('100'),
    );
    expect(frac.recipientIndex).toBe(0);
    expect(frac.residual.toFixed()).toBe('0.0001');
    expect(frac.amounts.map((v) => v.toFixed())).toEqual(['33.3334', '33.3333', '33.3333']);
    expect(sum(frac.amounts).toFixed()).toBe('100');

    // Values beyond JS Number.MAX_SAFE_INTEGER (9_007_199_254_740_991) stay exact in decimal.js
    const big = allocateResidual(
      [
        { estimate: money('9007199254740993'), weight: money('90071992547409930'), priority: money('10') },
        { estimate: money('9007199254740993'), weight: money('90071992547409930'), priority: money('8') },
      ],
      money('18014398509481987'),
    );
    expect(big.recipientIndex).toBe(0);
    expect(big.residual.toFixed()).toBe('1');
    expect(big.amounts.map((v) => v.toFixed())).toEqual(['9007199254740994', '9007199254740993']);
    expect(sum(big.amounts).toFixed()).toBe('18014398509481987');
  });

  it('throws when residual is non-zero and no entry is eligible', () => {
    expect(() => allocateResidual([], money('1'))).toThrow(/no eligible entry/);
    expect(() =>
      allocateResidual([{ estimate: money('0'), weight: money('100'), eligible: false }], money('1')),
    ).toThrow(/no eligible entry/);
  });

  it('does not mutate the input entry objects', () => {
    const entries = [
      { estimate: money('10'), weight: money('100'), priority: money('5') },
      { estimate: money('10'), weight: money('100'), priority: money('10') },
    ];
    allocateResidual(entries, money('21'));
    expect(entries.map((e) => e.estimate.toFixed())).toEqual(['10', '10']);
  });
});
