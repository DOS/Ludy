// SPDX-License-Identifier: AGPL-3.0-only
// Fixed-clock unit tests for Vietnam calendar day/month defaults across Ads attribution,
// Ads MCP spend summary, and monthly managed spend (#8208).
import { describe, expect, it } from 'vitest';
import { resolveAttributionRange } from '../src/attribution.ts';
import { resolveManagedSpendMonth } from '../src/managed-spend.ts';
import { resolveMcpAdsSpendRange } from '../src/mcp.ts';

// 2026-12-12T23:00:00Z is 2026-12-13 06:00:00 in Vietnam (Asia/Ho_Chi_Minh, UTC+7),
// where UTC still reads yesterday (2026-12-12).
const VN_SIX_AM = new Date('2026-12-12T23:00:00Z');
// 2026-12-31T23:00:00Z is 2027-01-01 06:00:00 in Vietnam, where UTC is still Dec 2026.
const VN_NEW_YEAR_SIX_AM = new Date('2026-12-31T23:00:00Z');
// 2026-12-12T16:59:59Z is 2026-12-12 23:59:59 in Vietnam (just before midnight VN).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-12T16:59:59Z');

describe('Ads default dates use Vietnam calendar day and month (#8208)', () => {
  it('defaults Ads attribution report range to today in Vietnam at 06:00 Vietnam time', () => {
    expect(resolveAttributionRange({}, VN_SIX_AM)).toEqual({
      from: '2026-11-14',
      to: '2026-12-13',
    });
    expect(resolveAttributionRange({}, VN_BEFORE_MIDNIGHT)).toEqual({
      from: '2026-11-13',
      to: '2026-12-12',
    });
    expect(resolveAttributionRange({ from: '2026-12-01', to: '2026-12-05' }, VN_SIX_AM)).toEqual({
      from: '2026-12-01',
      to: '2026-12-05',
    });
    expect(() => resolveAttributionRange({ from: '2026-12-14', to: '2026-12-13' }, VN_SIX_AM)).toThrow(/Chỉ xem được tối đa/);
  });

  it('defaults Ads attribution report range to the requested non-ICT ad account time zone', () => {
    // 2026-12-12T23:00:00Z is 2026-12-13 06:00 in Vietnam (UTC+7) and 2026-12-12 18:00 in New York (EST, UTC-5).
    expect(resolveAttributionRange({}, VN_SIX_AM, 'America/New_York')).toEqual({
      from: '2026-11-13',
      to: '2026-12-12',
    });
    // 2026-12-12T04:59:59Z is 2026-12-11 23:59:59 in New York.
    expect(resolveAttributionRange({}, new Date('2026-12-12T04:59:59Z'), 'America/New_York')).toEqual({
      from: '2026-11-12',
      to: '2026-12-11',
    });
  });

  it('defaults Ads MCP spend summary range to today in Vietnam at 06:00 Vietnam time', () => {
    expect(resolveMcpAdsSpendRange({}, VN_SIX_AM)).toEqual({
      from: '2026-11-14',
      to: '2026-12-13',
    });
    expect(resolveMcpAdsSpendRange({}, VN_BEFORE_MIDNIGHT)).toEqual({
      from: '2026-11-13',
      to: '2026-12-12',
    });
    expect(resolveMcpAdsSpendRange({ from: '2026-12-01', to: '2026-12-10' }, VN_SIX_AM)).toEqual({
      from: '2026-12-01',
      to: '2026-12-10',
    });
    expect(() => resolveMcpAdsSpendRange({ from: '2026-08-01', to: '2026-12-13' }, VN_SIX_AM)).toThrow(/Chỉ xem được tối đa/);
  });

  it('defaults managed spend month to the Vietnam calendar month at 06:00 Vietnam time on the 1st', () => {
    expect(resolveManagedSpendMonth(undefined, new Date('2026-11-30T23:00:00Z'))).toBe('2026-12');
    expect(resolveManagedSpendMonth(undefined, VN_NEW_YEAR_SIX_AM)).toBe('2027-01');
    expect(resolveManagedSpendMonth(undefined, new Date('2026-12-31T16:59:59Z'))).toBe('2026-12');
  });
});
