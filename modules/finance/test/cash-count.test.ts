// SPDX-License-Identifier: AGPL-3.0-only
// Which cash accounts the count worksheet offers (#8158 slice 1): the dong accounts only. The ledger read is checked in apps/kernel/test/finance-cash-count.db.test.ts.
import { describe, expect, it } from 'vitest';
import { isDongCashAccount } from '../src/domain/cash-count.ts';

describe('isDongCashAccount', () => {
  it('offers 111 and 1111 with its sub-accounts', () => {
    for (const account of ['111', '1111', '11111', '1111001']) expect(isDongCashAccount(account)).toBe(true);
  });

  it('leaves out foreign currency and gold accounts, and accounts that only look alike', () => {
    for (const account of ['1112', '1113', '11121', '112', '1121', '1381', '']) expect(isDongCashAccount(account)).toBe(false);
  });
});
