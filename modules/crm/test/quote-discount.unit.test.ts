// SPDX-License-Identifier: AGPL-3.0-only
// The discount threshold of a quote (#11936): the one deterministic rule the send, the request and the approval card share, on decimal strings.
import { describe, expect, it } from 'vitest';
import { discountAbove, discountBlocks, type DiscountLine } from '../src/quote-discount.ts';

const line = (quantity: string, unitPrice: string, discountPercent: string, optional = false): DiscountLine => ({ quantity, unitPrice, discountPercent, optional });

describe('discountAbove', () => {
  it('lets a discount at the threshold through and stops one just above it', () => {
    expect(discountAbove([line('1', '1000000', '10')], '10')).toBeNull();
    expect(discountAbove([line('1', '1000000', '10.00')], '10.00')).toBeNull();
    expect(discountAbove([line('1', '1000000', '10.01')], '10')).toBe('10.01');
  });

  it('weighs the lines together by their price, not each on its own', () => {
    // 50% off a tenth of the value is 5% off the quote.
    expect(discountAbove([line('1', '100000', '50'), line('9', '100000', '0')], '10')).toBeNull();
    // 12% and 9% of equal prices are 10.5%.
    expect(discountAbove([line('1', '100000', '12'), line('1', '100000', '9')], '10')).toBe('10.5');
  });

  it('counts an optional line above the threshold, since the customer can take it, and ignores one that only lowers the discount', () => {
    expect(discountAbove([line('1', '100000', '0'), line('1', '900000', '50', true)], '10')).toBe('45');
    // The customer can leave the undiscounted option out: what is left is 20%.
    expect(discountAbove([line('1', '100000', '20'), line('9', '100000', '0', true)], '10')).toBe('20');
  });

  it('answers the highest discount the customer can choose, not the average of every discounted option', () => {
    // Taking only the 50% option gives 25%; the 11% one lowers it.
    expect(discountAbove([line('1', '100000', '0'), line('9', '100000', '11', true), line('1', '100000', '50', true)], '10')).toBe('25');
    // The customer leaves the 11% option out: the mandatory half price stands.
    expect(discountAbove([line('1', '100', '50'), line('1', '900', '11', true)], '10')).toBe('50');
    // Options only.
    expect(discountAbove([line('1', '100', '20', true), line('1', '100', '40', true)], '10')).toBe('40');
  });

  it('is exact on decimals and never shows a percent equal to a threshold it is above', () => {
    // 0.1 x 3 in binary floating point is not 0.3: a decimal sum is.
    expect(discountAbove([line('0.1', '3', '10'), line('0.2', '3', '10')], '10')).toBeNull();
    expect(discountAbove([line('1', '999999999', '10'), line('1', '1', '11')], '10')).toBe('10.01');
  });

  it('works in any currency amount, with a zero threshold and with nothing priced', () => {
    expect(discountAbove([line('3', '19.99', '15')], '12.5')).toBe('15');
    expect(discountAbove([line('1', '100', '0')], '0')).toBeNull();
    expect(discountAbove([line('1', '100', '0.01')], '0')).toBe('0.01');
    expect(discountAbove([line('1', '0', '100')], '10')).toBeNull();
    expect(discountAbove([], '0')).toBeNull();
  });

  it('combines line-level discounts with quote-level promo code terms across optional lines and caps at 100%', () => {
    // Fixed promo: 5% line + 5% fixed = 10% exact -> allowed; 5% line + 10% fixed = 15% -> held.
    expect(discountAbove([line('1', '1000000', '5')], '10', { kind: 'fixed', value: '50000' })).toBeNull();
    expect(discountAbove([line('1', '1000000', '5')], '10', { kind: 'fixed', value: '100000' })).toBe('15');
    // Fixed promo clamped on draft subtotal still uses full promo value against optional lines.
    expect(discountAbove([line('1', '100000', '0'), line('1', '900000', '0', true)], '10', { kind: 'fixed', value: '500000' })).toBe('100');
    // Percent promo bypass prevented: 1M mandatory @ 0% + 9M optional @ 9% + 10% promo -> 17.29% when option is chosen.
    expect(discountAbove([line('1', '1000000', '0'), line('1', '9000000', '9', true)], '10', { kind: 'percent', value: '10' })).toBe('17.29');
    // Percent promo false-hold prevented: 1M mandatory @ 0% + 9M optional @ 0% + 5% promo -> always 5% <= 10%.
    expect(discountAbove([line('1', '1000000', '0'), line('1', '9000000', '0', true)], '10', { kind: 'percent', value: '5' })).toBeNull();
    // Percent promo with maxDiscountAmount cap keeping effective discount <= 10%.
    expect(discountAbove([line('1', '1000000', '0'), line('1', '9000000', '9', true)], '10', { kind: 'percent', value: '10', maxDiscountAmount: '50000' })).toBeNull();
    // Percent promo with maxDiscountAmount cap still above 10% reports capped percent (20%).
    expect(discountAbove([line('1', '1000000', '0')], '10', { kind: 'percent', value: '50', maxDiscountAmount: '200000' })).toBe('20');
    // Options only with fixed promo: 5% stays within 10%, 20% exceeds 10%.
    expect(discountAbove([line('1', '1000', '0', true)], '10', { kind: 'fixed', value: '50' })).toBeNull();
    expect(discountAbove([line('1', '1000', '0', true)], '10', { kind: 'fixed', value: '200' })).toBe('20');
    // Effective discount caps at 100%, never exceeding a 100% threshold.
    expect(discountAbove([line('1', '1000', '50')], '10', { kind: 'fixed', value: '600' })).toBe('100');
    expect(discountAbove([line('1', '1000', '50')], '100', { kind: 'fixed', value: '600' })).toBeNull();
  });
});

describe('discountBlocks', () => {
  const above = (state: 'needed' | 'requested' | 'approved') => ({ percent: '15', thresholdPercent: '10', state });
  it('holds a member until the approval, never an owner or an admin, and nobody when nothing is above', () => {
    expect(discountBlocks(above('needed'), 'member')).toBe(true);
    expect(discountBlocks(above('requested'), 'member')).toBe(true);
    expect(discountBlocks(above('approved'), 'member')).toBe(false);
    expect(discountBlocks(above('needed'), null)).toBe(true);
    expect(discountBlocks(above('needed'), 'owner')).toBe(false);
    expect(discountBlocks(above('needed'), 'admin')).toBe(false);
    expect(discountBlocks(null, 'member')).toBe(false);
  });
});
