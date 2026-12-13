// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 26 S26-1 BHXH fund status classification and opening-balance unpaid calculation (#8608).
import { describe, expect, it } from 'vitest';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  classifyBhxhFundStatus,
  computeBhxhFundUnpaidRemaining,
} from '../src/bhxh-fund-reconcile.ts';

describe('BHXH fund status classification and unpaid calculation (#8608)', () => {
  it('requires debit to cover opening credit + current expected total before marking matched', () => {
    const expectedTotal = money('1000000');
    const glOpeningCredit = money('500000');
    const glCredit = money('1000000');

    // Paying only 1,000,000 when opening credit is 500,000 leaves 500,000 unpaid -> partial_payment
    expect(
      classifyBhxhFundStatus({
        expectedTotal,
        glOpeningCredit,
        glCredit,
        glDebit: money('1000000'),
      }),
    ).toBe('partial_payment');
    expect(
      toMoney(computeBhxhFundUnpaidRemaining(expectedTotal, glOpeningCredit, money('1000000'))),
    ).toBe('500000');

    // Paying less than opening credit leaves full current expected total unpaid
    expect(
      classifyBhxhFundStatus({
        expectedTotal,
        glOpeningCredit,
        glCredit,
        glDebit: money('300000'),
      }),
    ).toBe('partial_payment');
    expect(
      toMoney(computeBhxhFundUnpaidRemaining(expectedTotal, glOpeningCredit, money('300000'))),
    ).toBe('1000000');

    // Paying opening + current (1,500,000) settles all obligations -> matched & 0 unpaid
    expect(
      classifyBhxhFundStatus({
        expectedTotal,
        glOpeningCredit,
        glCredit,
        glDebit: money('1500000'),
      }),
    ).toBe('matched');
    expect(
      toMoney(computeBhxhFundUnpaidRemaining(expectedTotal, glOpeningCredit, money('1500000'))),
    ).toBe('0');

    // Over-debiting past opening + current -> mismatch
    expect(
      classifyBhxhFundStatus({
        expectedTotal,
        glOpeningCredit,
        glCredit,
        glDebit: money('1600000'),
      }),
    ).toBe('mismatch');
  });

  it('handles zero opening credit, unposted, and not_due states cleanly', () => {
    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('0'),
        glOpeningCredit: money('0'),
        glCredit: money('0'),
        glDebit: money('0'),
      }),
    ).toBe('not_due');

    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('800000'),
        glOpeningCredit: money('0'),
        glCredit: money('0'),
        glDebit: money('0'),
      }),
    ).toBe('unposted');

    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('800000'),
        glOpeningCredit: money('0'),
        glCredit: money('800000'),
        glDebit: money('800000'),
      }),
    ).toBe('matched');
    expect(
      toMoney(computeBhxhFundUnpaidRemaining(money('800000'), money('0'), money('800000'))),
    ).toBe('0');
  });

  it('classifies zero-expected opening-credit settlement accurately', () => {
    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('0'),
        glOpeningCredit: money('500'),
        glCredit: money('0'),
        glDebit: money('300'),
      }),
    ).toBe('partial_payment');

    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('0'),
        glOpeningCredit: money('500'),
        glCredit: money('0'),
        glDebit: money('500'),
      }),
    ).toBe('matched');

    expect(
      classifyBhxhFundStatus({
        expectedTotal: money('0'),
        glOpeningCredit: money('500'),
        glCredit: money('0'),
        glDebit: money('600'),
      }),
    ).toBe('mismatch');
  });
});
