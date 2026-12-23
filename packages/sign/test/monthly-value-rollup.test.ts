// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for @ludy/sign monthly-value-rollup.ts (#12136, Wave 40D Slice 120).
import { describe, expect, it } from 'vitest';
import {
  addPositiveDecimalStrings,
  computeMonthlyValueRollup,
  getMonthKeyInTimeZone,
  normalizeRollupCurrency,
  type MonthlyValueRollupDepositItem,
  type MonthlyValueRollupEnvelopeItem,
} from '../src/monthly-value-rollup.ts';

describe('monthly-value-rollup', () => {
  it('adds decimal strings with exact base-10 precision (never JS float drift)', () => {
    expect(addPositiveDecimalStrings('0.1', '0.2')).toBe('0.3');
    expect(addPositiveDecimalStrings('1250.50', '749.50')).toBe('2000');
    expect(addPositiveDecimalStrings('99999999999999999.99', '0.01')).toBe('100000000000000000');
    expect(addPositiveDecimalStrings('150000000000', '250000000000')).toBe('400000000000');
  });

  it('normalizes currency codes and defaults blank/invalid codes to VND', () => {
    expect(normalizeRollupCurrency('vnd')).toBe('VND');
    expect(normalizeRollupCurrency(' usd ')).toBe('USD');
    expect(normalizeRollupCurrency('')).toBe('VND');
    expect(normalizeRollupCurrency(null)).toBe('VND');
    expect(normalizeRollupCurrency('INVALID')).toBe('VND');
  });

  it('computes month keys strictly in Asia/Ho_Chi_Minh timezone across UTC boundaries', () => {
    // 2026-11-30T17:00:00.000Z === 2026-12-01 00:00:00 ICT (+07:00)
    expect(getMonthKeyInTimeZone('2026-11-30T17:00:00.000Z', 'Asia/Ho_Chi_Minh')).toBe('2026-12');
    // 2026-11-30T16:59:59.999Z === 2026-11-30 23:59:59 ICT (+07:00)
    expect(getMonthKeyInTimeZone('2026-11-30T16:59:59.999Z', 'Asia/Ho_Chi_Minh')).toBe('2026-11');
    // Year rollover: 2026-12-31T17:00:00.000Z === 2027-01-01 00:00:00 ICT (+07:00)
    expect(getMonthKeyInTimeZone('2026-12-31T17:00:00.000Z', 'Asia/Ho_Chi_Minh')).toBe('2027-01');
    expect(getMonthKeyInTimeZone(null, 'Asia/Ho_Chi_Minh')).toBeNull();
    expect(getMonthKeyInTimeZone('not-a-date', 'Asia/Ho_Chi_Minh')).toBeNull();
  });

  it('groups multi-currency signed, awaiting, and deposit totals separately without ever summing across currencies', () => {
    const envelopes: MonthlyValueRollupEnvelopeItem[] = [
      {
        envelopeId: 'env-vnd-1',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-05T03:00:00.000Z',
        contractValue: '120000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-vnd-2',
        status: 'completed',
        sourceKind: 'quote',
        completedAt: '2026-11-30T17:15:00.000Z', // Dec 1 00:15 ICT -> counts in 2026-12
        contractValue: '85500000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-usd-1',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-10T09:00:00.000Z',
        contractValue: '1250.10',
        currency: 'USD',
      },
      {
        envelopeId: 'env-usd-2',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-12T09:00:00.000Z',
        contractValue: '749.20',
        currency: 'USD',
      },
      {
        envelopeId: 'env-prev-month',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-11-30T16:59:59.000Z', // Nov 30 23:59 ICT -> excluded from 2026-12
        contractValue: '500000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-await-vnd',
        status: 'sent',
        sourceKind: 'standalone',
        contractValue: '45000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-await-eur',
        status: 'partially_signed',
        sourceKind: 'standalone',
        contractValue: '3200.55',
        currency: 'EUR',
      },
      {
        envelopeId: 'env-await-usd',
        status: 'in_progress',
        sourceKind: 'standalone',
        contractValue: '4000.00',
        currency: 'USD',
      },
    ];

    const deposits: MonthlyValueRollupDepositItem[] = [
      {
        envelopeId: 'env-vnd-1',
        amount: '30000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-vnd-1', // second installment on same envelope must still be summed
        amount: '20000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-usd-1',
        amount: '500.25',
        currency: 'USD',
      },
    ];

    const result = computeMonthlyValueRollup({
      envelopes,
      deposits,
      now: '2026-12-20T05:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    expect(result.monthKey).toBe('2026-12');
    expect(result.hasAnyValue).toBe(true);

    // Signed this month: VND first, USD second, never summed together
    expect(result.signedThisMonth).toEqual([
      { currency: 'VND', total: '205500000', count: 2 },
      { currency: 'USD', total: '1999.3', count: 2 },
    ]);
    expect(result.signedThisMonthCount).toBe(4);

    // Awaiting signature: VND, USD, EUR ordering
    expect(result.awaitingSignature).toEqual([
      { currency: 'VND', total: '45000000', count: 1 },
      { currency: 'USD', total: '4000', count: 1 },
      { currency: 'EUR', total: '3200.55', count: 1 },
    ]);
    expect(result.awaitingSignatureCount).toBe(3);

    // Pending deposits: VND and USD kept separate, multiple installments on same envelope included
    expect(result.pendingDeposit).toEqual([
      { currency: 'VND', total: '50000000', count: 2 },
      { currency: 'USD', total: '500.25', count: 1 },
    ]);
    expect(result.pendingDepositCount).toBe(3);
  });

  it('excludes hr_contract salary figures and meeting_minutes by default (including linked deposits)', () => {
    const envelopes: MonthlyValueRollupEnvelopeItem[] = [
      {
        envelopeId: 'env-hr-1',
        status: 'completed',
        sourceKind: 'hr_contract',
        completedAt: '2026-12-08T05:00:00.000Z',
        contractValue: '35000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-minutes-1',
        status: 'sent',
        sourceKind: 'meeting_minutes',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-commercial-1',
        status: 'completed',
        sourceKind: 'standalone',
        completedAt: '2026-12-09T05:00:00.000Z',
        contractValue: '60000000',
        currency: 'VND',
      },
    ];

    const deposits: MonthlyValueRollupDepositItem[] = [
      {
        envelopeId: 'env-hr-1',
        amount: '5000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-hr-2',
        amount: '3000000',
        currency: 'VND',
      },
    ];

    const result = computeMonthlyValueRollup({
      envelopes,
      deposits,
      envelopeSourceKinds: { 'env-hr-2': 'hr_contract' },
      now: '2026-12-15T00:00:00.000Z',
    });

    expect(result.signedThisMonth).toEqual([{ currency: 'VND', total: '60000000', count: 1 }]);
    expect(result.awaitingSignature).toEqual([]);
    expect(result.pendingDeposit).toEqual([]);
    expect(result.excludedHrContractCount).toBe(2);
    expect(result.excludedMeetingMinutesCount).toBe(1);
    expect(result.hasAnyValue).toBe(true);
  });

  it('ignores draft, voided, declined, expired, dismissed, superseded, duplicate, zero, and malformed values', () => {
    const envelopes: MonthlyValueRollupEnvelopeItem[] = [
      {
        envelopeId: 'env-draft',
        status: 'draft',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-voided',
        status: 'voided',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-declined',
        status: 'declined',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-expired',
        status: 'expired',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-dismissed',
        status: 'completed',
        completedAt: '2026-12-10T05:00:00.000Z',
        obligationStatus: 'dismissed',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-superseded',
        status: 'completed',
        completedAt: '2026-12-10T05:00:00.000Z',
        supersededByEnvelopeId: 'env-newer',
        contractValue: '10000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-zero',
        status: 'completed',
        completedAt: '2026-12-10T05:00:00.000Z',
        contractValue: '0',
        currency: 'VND',
      },
      {
        envelopeId: 'env-negative',
        status: 'completed',
        completedAt: '2026-12-10T05:00:00.000Z',
        contractValue: '-500',
        currency: 'VND',
      },
      {
        envelopeId: 'env-malformed',
        status: 'sent',
        contractValue: '1e6',
        currency: 'VND',
      },
      {
        envelopeId: 'env-dup',
        status: 'sent',
        contractValue: '25000000',
        currency: 'VND',
      },
      {
        envelopeId: 'env-dup',
        status: 'sent',
        contractValue: '25000000',
        currency: 'VND',
      },
    ];

    const result = computeMonthlyValueRollup({
      envelopes,
      now: '2026-12-15T00:00:00.000Z',
    });

    expect(result.signedThisMonth).toEqual([]);
    expect(result.awaitingSignature).toEqual([{ currency: 'VND', total: '25000000', count: 1 }]);
    expect(result.pendingDeposit).toEqual([]);
    expect(result.hasAnyValue).toBe(true);
  });

  it('returns hasAnyValue=false when there are zero valued commercial contracts', () => {
    const result = computeMonthlyValueRollup({
      envelopes: [
        {
          envelopeId: 'env-hr-only',
          status: 'completed',
          sourceKind: 'hr_contract',
          completedAt: '2026-12-10T05:00:00.000Z',
          contractValue: '25000000',
          currency: 'VND',
        },
      ],
      deposits: [],
      now: '2026-12-15T00:00:00.000Z',
    });

    expect(result.hasAnyValue).toBe(false);
    expect(result.excludedHrContractCount).toBe(1);
    expect(result.signedThisMonth).toEqual([]);
    expect(result.awaitingSignature).toEqual([]);
    expect(result.pendingDeposit).toEqual([]);
  });
});
