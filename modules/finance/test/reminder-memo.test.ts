// SPDX-License-Identifier: AGPL-3.0-only
// The transfer note of a payment reminder (#6709): always the same for the same reminder, a different one for any other, never a look-alike character or anything personal, found in a bank's text however the bank
// writes it, and the QR path that is on only for an account whose bank has a sourced BIN.
import { describe, expect, it } from 'vitest';
import { REMINDER_MEMO_TOKENS_MAX, isReminderMemo, reminderMemo, reminderMemosIn, reminderQr } from '../src/index.ts';

const ORG = '00000000-0000-7000-8000-0000000000a1';
const ENTITY = '00000000-0000-7000-8000-0000000000b1';
const PARTY = '00000000-0000-7000-8000-0000000000c1';
const input = { orgId: ORG, legalEntityId: ENTITY, partyId: PARTY, level: 2 as const, day: '2026-12-05' };

describe('reminderMemo', () => {
  it('is LN and eight characters of the bank-safe alphabet, with no 0, 1, I or O after the prefix', () => {
    const memo = reminderMemo(input);
    expect(memo).toMatch(/^LN[A-HJ-NP-Z2-9]{8}$/);
    expect(isReminderMemo(memo)).toBe(true);
    // Across many reminders no character outside the alphabet ever appears.
    for (let i = 0; i < 200; i += 1) expect(reminderMemo({ ...input, partyId: `00000000-0000-7000-8000-${String(i).padStart(12, '0')}` })).toMatch(/^LN[A-HJ-NP-Z2-9]{8}$/);
  });

  it('is the same for the same reminder, in any letter case of the ids', () => {
    expect(reminderMemo(input)).toBe(reminderMemo({ ...input }));
    expect(reminderMemo({ ...input, partyId: PARTY.toUpperCase(), orgId: ORG.toUpperCase() })).toBe(reminderMemo(input));
  });

  it('changes with the customer, the notice level, the legal entity, the org and the day', () => {
    const base = reminderMemo(input);
    const others = [
      reminderMemo({ ...input, partyId: '00000000-0000-7000-8000-0000000000c2' }),
      reminderMemo({ ...input, level: 3 }),
      reminderMemo({ ...input, legalEntityId: '00000000-0000-7000-8000-0000000000b2' }),
      reminderMemo({ ...input, orgId: '00000000-0000-7000-8000-0000000000a2' }),
      reminderMemo({ ...input, day: '2026-12-06' }),
    ];
    for (const other of others) expect(other).not.toBe(base);
    expect(new Set([base, ...others]).size).toBe(6);
  });

  it('holds nothing of the ids, the amount or a name, and refuses a day that is not a date', () => {
    const memo = reminderMemo(input);
    expect(memo.slice(2)).not.toContain(PARTY.slice(-4).toUpperCase());
    expect(() => reminderMemo({ ...input, day: '5/12/2026' })).toThrow();
    expect(isReminderMemo('LNABCD234')).toBe(false);
    expect(isReminderMemo('LNABCD23456')).toBe(false);
    expect(isReminderMemo('LNABCD2340')).toBe(false);
    expect(isReminderMemo('XXABCD2345')).toBe(false);
  });
});

describe('reminderMemosIn', () => {
  const memo = reminderMemo(input);

  it('finds the code however a bank writes the note: lower case, spaces, dashes, text around it', () => {
    const spaced = `${memo.slice(0, 4)} ${memo.slice(4, 8)}-${memo.slice(8)}`;
    for (const text of [memo, memo.toLowerCase(), spaced, spaced.toLowerCase(), `CT DEN:${memo} FT25339123456`, `MBVCB.123.${memo}.CT tu 0123456789`]) {
      expect(reminderMemosIn(text), text).toContain(memo);
    }
  });

  it('finds nothing in text without a code of that shape, and keeps each code once, in order', () => {
    expect(reminderMemosIn('')).toEqual([]);
    expect(reminderMemosIn('CK THANH TOAN HOA DON 123')).toEqual([]);
    expect(reminderMemosIn('LN12345678 LNABCDEFG')).toEqual([]);
    const other = reminderMemo({ ...input, day: '2026-12-06' });
    // Read as letters and digits only, a code can overlap a neighbour's `LN` (L and N are in the alphabet), so the list may hold a stray extra candidate; each real code is there once and in order. A stray one
    // proves nothing: a code counts only when it is the code of a reminder the org really sent.
    const found = reminderMemosIn(`${memo} ${other} ${memo}`);
    expect(found.filter((c) => c === memo)).toHaveLength(1);
    expect(found.filter((c) => c === other)).toHaveLength(1);
    expect(found.indexOf(memo)).toBeLessThan(found.indexOf(other));
    expect(new Set(found).size).toBe(found.length);
  });

  it('can be asked about many codes at once, which the caller then cuts to REMINDER_MEMO_TOKENS_MAX', () => {
    const many = Array.from({ length: 9 }, (_, i) => reminderMemo({ ...input, day: `2026-11-${String(10 + i)}` }));
    const found = reminderMemosIn(many.join(' '));
    for (const code of many) expect(found).toContain(code);
    expect(REMINDER_MEMO_TOKENS_MAX).toBe(5);
  });
});

describe('reminderQr (on only for an account whose bank has a verified BIN)', () => {
  const memo = reminderMemo(input);
  const account = { bankCode: null as string | null, number: '0123456789' };

  it('gives a QR for an account at a bank with a sourced BIN (the real list), naming that BIN and the note', () => {
    const qr = reminderQr({ ...account, bankCode: 'VCB' }, '1500000', memo, true);
    expect(qr).toContain('0006970436');
    expect(qr).toContain(`0810${memo}`);
    expect(qr).toContain('540715000005802VN');
  });

  it('gives no QR for an account with no recorded bank, a bank without a verified BIN, a code outside the list, or a total that is not plain VND', () => {
    expect(reminderQr(account, '1500000', memo, true)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'CIMB' }, '1500000', memo, true)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'DAB' }, '1500000', memo, true)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'VCB' }, '1500000', memo, false)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'NOSUCHBANK' }, '1500000', memo, true)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'TESTBANK' }, '1500000', memo, false, () => ({ napasBin: '970001' }))).toBeNull();
  });

  it('gives the payload once the bank is known and has a verified BIN (a made-up list here)', () => {
    const lookup = (code: string) => (code === 'TESTBANK' ? { napasBin: '970001' } : undefined);
    const qr = reminderQr({ ...account, bankCode: 'TESTBANK' }, '1500000', memo, true, lookup);
    expect(qr).toMatch(/^000201010212/);
    expect(qr).toContain(`0810${memo}`);
    expect(qr).toContain('540715000005802VN');
    expect(reminderQr({ ...account, bankCode: 'OTHER' }, '1500000', memo, true, lookup)).toBeNull();
    // A total with a fraction of a dong, or an account the format refuses, gives none rather than a wrong code.
    expect(reminderQr({ ...account, bankCode: 'TESTBANK' }, '1500000.5', memo, true, lookup)).toBeNull();
    expect(reminderQr({ ...account, bankCode: 'TESTBANK', number: '12' }, '1500000', memo, true, lookup)).toBeNull();
  });
});
