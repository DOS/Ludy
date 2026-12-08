// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for supplier brief recent-bill currency and amount formatting (#7664).
import { describe, expect, it } from 'vitest';
import { recentBillAmountOf } from '../src/supplier-brief-summary.ts';

describe('recentBillAmountOf (#7664)', () => {
  it('formats a VND bill in a VND book using total', () => {
    expect(recentBillAmountOf({ currency: 'VND', total: '5000000.0000', foreign_total: null }, 'VND')).toEqual({
      currency: 'VND',
      total: '5000000',
    });
  });

  it('formats a foreign USD bill in a VND book using foreign_total', () => {
    expect(recentBillAmountOf({ currency: ' usd ', total: '25012500', foreign_total: '1000.5000' }, 'VND')).toEqual({
      currency: 'USD',
      total: '1000.5',
    });
  });

  it('uses the resolved non-VND book currency rather than hardcoding VND', () => {
    expect(recentBillAmountOf({ currency: 'USD', total: '1200.50', foreign_total: null }, 'USD')).toEqual({
      currency: 'USD',
      total: '1200.5',
    });
  });

  it('formats a foreign EUR bill in a USD book using foreign_total', () => {
    expect(recentBillAmountOf({ currency: 'EUR', total: '1100', foreign_total: '1000.25' }, 'usd')).toEqual({
      currency: 'EUR',
      total: '1000.25',
    });
  });

  it('falls back to book currency and total when foreign_total is missing or zero', () => {
    expect(recentBillAmountOf({ currency: 'EUR', total: '1100', foreign_total: null }, 'USD')).toEqual({
      currency: 'USD',
      total: '1100',
    });
    expect(recentBillAmountOf({ currency: 'EUR', total: '1100', foreign_total: '0' }, 'USD')).toEqual({
      currency: 'USD',
      total: '1100',
    });
  });
});
