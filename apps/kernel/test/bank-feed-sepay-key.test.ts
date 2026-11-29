// SPDX-License-Identifier: AGPL-3.0-only
// The key of a SePay connection (S2 of #5492): `sepay-` and the lowest active account id the token lists, whatever order SePay lists them in, by number when the ids are digits, and nothing of the
// token in it (the function never sees the token). No account, or none with a usable id, gives no key.
import { describe, expect, it } from 'vitest';
import { SEPAY_KEY_MAX_ID_LENGTH, sepayConnectionKey } from '../src/bank-feed-sepay-key.ts';

const ids = (...list: string[]) => list.map((externalAccountId) => ({ externalAccountId }));

describe('the key of a SePay connection', () => {
  it('is sepay- and the lowest account id, by number for digit ids', () => {
    expect(sepayConnectionKey(ids('1234'))).toBe('sepay-1234');
    // 9 is lower than 10 and 100, not "10" < "9" as text.
    expect(sepayConnectionKey(ids('100', '10', '9'))).toBe('sepay-9');
    expect(sepayConnectionKey(ids('20', '3', '1000'))).toBe('sepay-3');
  });

  it('does not depend on the order SePay lists the accounts in', () => {
    const forward = sepayConnectionKey(ids('4', '17', '203'));
    expect(sepayConnectionKey(ids('203', '17', '4'))).toBe(forward);
    expect(sepayConnectionKey(ids('17', '203', '4'))).toBe(forward);
    expect(forward).toBe('sepay-4');
  });

  it('puts digit ids before other ids, and orders other ids by their characters', () => {
    expect(sepayConnectionKey(ids('5d3c8a1e-0000-4000-8000-0000000000aa', '42'))).toBe('sepay-42');
    expect(sepayConnectionKey(ids('b-account', 'a-account'))).toBe('sepay-a-account');
  });

  it('is the same for the same accounts, so a new token for them is the same connection, and another for different accounts', () => {
    expect(sepayConnectionKey(ids('7', '12'))).toBe(sepayConnectionKey(ids('12', '7')));
    expect(sepayConnectionKey(ids('7', '12'))).not.toBe(sepayConnectionKey(ids('8', '12')));
  });

  it('skips an id that would not fit the key, and gives no key when none is usable or none is listed', () => {
    expect(sepayConnectionKey([])).toBeNull();
    expect(sepayConnectionKey(ids(''))).toBeNull();
    const tooLong = 'x'.repeat(SEPAY_KEY_MAX_ID_LENGTH + 1);
    expect(sepayConnectionKey(ids(tooLong))).toBeNull();
    expect(sepayConnectionKey(ids(tooLong, '5'))).toBe('sepay-5');
    const fits = 'x'.repeat(SEPAY_KEY_MAX_ID_LENGTH);
    expect(sepayConnectionKey(ids(fits))).toBe(`sepay-${fits}`);
    expect(`sepay-${fits}`.length).toBe(200);
  });
});
