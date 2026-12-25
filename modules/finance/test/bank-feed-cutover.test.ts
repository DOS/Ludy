// SPDX-License-Identifier: AGPL-3.0-only
// The earliest cut-over day of a bank feed mapping (#4218): the first-pull reach before a sync, and after one the first day the
// feed will still fetch, from the sandbox's day cursor and from Tingee's stamp.
import { describe, expect, it } from 'vitest';
import { earliestFeedFrom } from '../src/bank-feed.ts';

const now = new Date('2026-11-20T08:00:00Z');
const row = (cursor: string | null, feed_from: string | null = null) => ({ cursor, feed_from });

describe('earliestFeedFrom', () => {
  it('is the first-pull reach before a sync', () => {
    expect(earliestFeedFrom(now, 'bank_tingee', null)).toBe('2026-10-20');
    expect(earliestFeedFrom(now, 'bank_sandbox', row(null))).toBe('2026-11-13');
  });

  it('is the day after the sandbox cursor day, the last day pulled', () => {
    expect(earliestFeedFrom(now, 'bank_sandbox', row('2026-11-18'))).toBe('2026-11-19');
  });

  it('is the day after a Tingee stamp, except at midnight where the whole day is still fetched', () => {
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118083000'))).toBe('2026-11-19');
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118000000'))).toBe('2026-11-18');
  });

  it('reads SePay\'s cursor like Tingee\'s: a Vietnam time stamp, the first-pull reach before a sync', () => {
    expect(earliestFeedFrom(now, 'bank_sepay', null)).toBe('2026-10-20');
    expect(earliestFeedFrom(now, 'bank_sepay', row('20261118083000'))).toBe('2026-11-19');
    expect(earliestFeedFrom(now, 'bank_sepay', row('20261118000000'))).toBe('2026-11-18');
    expect(earliestFeedFrom(now, 'bank_sepay', row('2026-11-18'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_sepay', row('20261118246000'))).toBeNull();
  });

  it('reads Wise\'s cursor, a UTC instant: the day after, except at midnight UTC where the whole day is still fetched', () => {
    expect(earliestFeedFrom(now, 'bank_wise', null)).toBe('2026-10-20');
    expect(earliestFeedFrom(now, 'bank_wise', row('2026-11-18T08:30:00.000Z'))).toBe('2026-11-19');
    expect(earliestFeedFrom(now, 'bank_wise', row('2026-11-18T00:00:00.000Z'))).toBe('2026-11-18');
    for (const bad of ['2026-11-18', '2026-02-30T00:00:00.000Z', '2026-11-18T24:00:00.000Z', '2026-11-18T08:30:00Z', '2026-11-18T08:30:00.000+07:00', '20261118083000']) expect(earliestFeedFrom(now, 'bank_wise', row(bad)), bad).toBeNull();
  });

  it('reads Stripe\'s cursor, a day and a token: the whole day without a token, the day after with one', () => {
    expect(earliestFeedFrom(now, 'bank_stripe', null)).toBe('2026-10-20');
    expect(earliestFeedFrom(now, 'bank_stripe', row('2026-11-18|'))).toBe('2026-11-18');
    expect(earliestFeedFrom(now, 'bank_stripe', row('2026-11-18|txn_1Abc'))).toBe('2026-11-19');
    for (const bad of ['2026-11-18', '2026-02-30|txn_1', '|txn_1', '2026-11-18|txn 1', '2026-11-18|a|b', 'txn_1']) expect(earliestFeedFrom(now, 'bank_stripe', row(bad)), bad).toBeNull();
  });

  it('gives no day after a sync for a provider with no cursor reader', () => {
    for (const provider of ['bank_other', 'toString', '__proto__']) expect(earliestFeedFrom(now, provider, row('2026-11-18'))).toBeNull();
  });

  it('keeps the day the mapping holds when that is later, and never goes under the reach', () => {
    expect(earliestFeedFrom(now, 'bank_sandbox', row('2026-11-18', '2026-11-19'))).toBe('2026-11-19');
    expect(earliestFeedFrom(now, 'bank_sandbox', row('2026-10-01'))).toBe('2026-11-13');
  });

  it('gives no day for a cursor it cannot read, or a day not on the calendar', () => {
    expect(earliestFeedFrom(now, 'bank_sandbox', row('garbage'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_sandbox', row('2026-02-30'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261340120000'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118246000'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118086000'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118083060'))).toBeNull();
    // Each provider reads only its own cursor: a 17-digit stamp or a day is not Tingee's, a stamp is not the sandbox's.
    expect(earliestFeedFrom(now, 'bank_tingee', row('20261118083000000'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_tingee', row('2026-11-18'))).toBeNull();
    expect(earliestFeedFrom(now, 'bank_sandbox', row('20261118083000'))).toBeNull();
  });
});
