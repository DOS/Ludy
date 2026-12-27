// SPDX-License-Identifier: AGPL-3.0-only
// The number of a bank account as the books keep it (#2183): digits only, 6 to 20, however the bank groups them, and the
// mask shown where the whole number must not be.
import { describe, expect, it } from 'vitest';
import { accountNumberDigits, feedAccountDigits, feedAccountNumber, listedAccountNumber, maskAccountNumber } from '../src/account-number.ts';

describe('feedAccountDigits', () => {
  it('drops every non-digit, as the statement path does, and gives an empty string for an id with none', () => {
    expect(feedAccountDigits('SBX-7770001111')).toBe('7770001111');
    expect(feedAccountDigits('1988 0001 234')).toBe('19880001234');
    expect(feedAccountDigits('VCB/0123.456.789')).toBe('0123456789');
    expect(feedAccountDigits('SBX-ABC')).toBe('');
  });
});

// A provider that names its accounts by an opaque id (SePay's UUID) reports the number apart; the books keep that, never the digits of the id (#5492, #2183).
describe('the number of a feed account', () => {
  it('stores nothing when the listing says nothing, the digits when the provider reports 1 to 32 of them, and an empty string for anything else', () => {
    expect(listedAccountNumber(undefined)).toBeNull();
    expect(listedAccountNumber('0011223344')).toBe('0011223344');
    expect(listedAccountNumber('1')).toBe('1');
    expect(listedAccountNumber('1'.repeat(32))).toBe('1'.repeat(32));
    // A separator, a letter, nothing at all or more than 32 digits: no number (the adapter strips the grouping before it gets here).
    for (const none of ['', '0011 223 344', '0011-223-344', 'abc', '0011/223/344', '+84123456789', '1'.repeat(33)]) expect(listedAccountNumber(none), none).toBe('');
  });

  it('is the stored number, else the digits of the id, and none when the provider reported none', () => {
    // Nothing stored: the id is the number (the test feed, Tingee), as before.
    expect(feedAccountNumber(null, 'SBX-7770001111', 'bank_tingee')).toBe('7770001111');
    expect(feedAccountNumber(null, 'SBX-ABC', 'bank_tingee')).toBeNull();
    // Stored: the id (a UUID with digits in it) is never read.
    expect(feedAccountNumber('0011223344', '5d3c8a1e-0000-4000-8000-0000000000aa', 'bank_sepay')).toBe('0011223344');
    expect(feedAccountNumber('0011223344', 'sepay-acct-5550006666', 'bank_sepay')).toBe('0011223344');
    expect(feedAccountNumber('', 'sepay-acct-5550006666', 'bank_sepay')).toBeNull();
    // A row from before the column existed, on a provider with an opaque id: no number, the digits of the id are never read.
    expect(feedAccountNumber(null, '5d3c8a1e-0000-4000-8000-1234567890ab', 'bank_sepay')).toBeNull();
    // Wise's profile and balance ids are digits that would pass for a number; they never are one.
    for (const stored of [null, '']) {
      expect(feedAccountNumber(stored, '12345678:87654321:USD', 'bank_wise')).toBeNull();
      expect(feedAccountNumber(stored, 'balance:USD', 'bank_stripe')).toBeNull();
    }
  });
});

describe('accountNumberDigits', () => {
  it('keeps the digits of a number grouped with spaces, dots or dashes', () => {
    expect(accountNumberDigits('0123456789')).toBe('0123456789');
    expect(accountNumberDigits('0123 456 789')).toBe('0123456789');
    expect(accountNumberDigits('0123.456.789')).toBe('0123456789');
    expect(accountNumberDigits(' 0123-456-789 ')).toBe('0123456789');
    expect(accountNumberDigits('00110000000012345678')).toBe('00110000000012345678');
  });

  it('refuses what is not a number of 6 to 20 digits', () => {
    for (const bad of ['', '12345', '123456789012345678901', '0123 abc 789', '0123/456/789', '+84123456789', '12,345,678']) {
      expect(accountNumberDigits(bad), bad).toBeNull();
    }
  });
});

describe('maskAccountNumber', () => {
  it('hides all but the last four digits, and always most of a short number', () => {
    expect(maskAccountNumber('19880001234')).toBe('*******1234');
    expect(maskAccountNumber('0123456789')).toBe('******6789');
    expect(maskAccountNumber('123456')).toBe('****56');
    expect(maskAccountNumber('1234567')).toBe('*****67');
    expect(maskAccountNumber('12345678')).toBe('*****678');
    expect(maskAccountNumber('00110000000012345678')).toBe('********5678');
    expect(maskAccountNumber('0123456789')).not.toContain('0123');
  });
});
