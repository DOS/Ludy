// SPDX-License-Identifier: AGPL-3.0-only
// The VietQR payload builder (#6709): the checksum against the published check values, the payload field by field against a hand-assembled string whose checksum was computed by an independent CRC-16/CCITT-FALSE
// (Python's binascii.crc_hqx with the initial value 0xFFFF), and every refusal that must leave a mail without a code.
import { describe, expect, it } from 'vitest';
import { VN_BANKS, buildVietQrPayload, crc16Ccitt, vietQrForBank } from '../src/index.ts';

// A BIN made up for the tests; no real bank's code is written anywhere in this repository.
const TEST_BIN = '970001';

describe('crc16Ccitt', () => {
  it('gives the known check values of CRC-16/CCITT-FALSE', () => {
    // 123456789 is the check input of the CRC catalogue (0x29B1); the others come from an independent implementation.
    expect(crc16Ccitt('123456789')).toBe('29B1');
    expect(crc16Ccitt('A')).toBe('B915');
    expect(crc16Ccitt('')).toBe('FFFF');
  });

  it('is four capital hex digits, with leading zeros kept', () => {
    expect(crc16Ccitt('00020101021138')).toMatch(/^[0-9A-F]{4}$/);
    for (const text of ['x', 'ab', 'LNABCD2345', '6304']) expect(crc16Ccitt(text)).toMatch(/^[0-9A-F]{4}$/);
  });
});

describe('buildVietQrPayload', () => {
  const input = { bin: TEST_BIN, accountNumber: '0123456789', amount: '1500000', memo: 'LNABCD2345' };

  it('builds the dynamic NAPAS 247 payload field by field, with the checksum last', () => {
    expect(buildVietQrPayload(input)).toBe('00020101021238540010A00000072701240006970001011001234567890208QRIBFTTA5303704540715000005802VN62140810LNABCD2345630434AA');
    expect(buildVietQrPayload({ ...input, amount: '100000', memo: 'LN23456789' })).toBe(
      '00020101021238540010A00000072701240006970001011001234567890208QRIBFTTA530370454061000005802VN62140810LN234567896304C7A0',
    );
  });

  it('ends with a checksum that matches everything before it', () => {
    const payload = buildVietQrPayload(input) as string;
    expect(payload.slice(-8, -4)).toBe('6304');
    expect(payload.slice(-4)).toBe(crc16Ccitt(payload.slice(0, -4)));
    // The point of initiation says one-time (12) because the amount is fixed.
    expect(payload.startsWith('000201010212')).toBe(true);
  });

  it('reads the amount as a decimal string: a trailing .00 is the same amount, a fraction or a non-positive amount is refused', () => {
    expect(buildVietQrPayload({ ...input, amount: '1500000.00' })).toBe(buildVietQrPayload(input));
    expect(buildVietQrPayload({ ...input, amount: ' 1500000 ' })).toBe(buildVietQrPayload(input));
    for (const amount of ['1500000.5', '0', '0.00', '-100', '', 'abc', '1e6', '12345678901234']) expect(buildVietQrPayload({ ...input, amount }), amount).toBeNull();
  });

  it('drops spaces of an account number and refuses what is not 4 to 34 letters or digits', () => {
    expect(buildVietQrPayload({ ...input, accountNumber: '0123 4567 89' })).toBe(buildVietQrPayload(input));
    for (const accountNumber of ['', '123', '0123-456789', 'a'.repeat(35), 'số 12345']) expect(buildVietQrPayload({ ...input, accountNumber }), accountNumber).toBeNull();
  });

  it('refuses a BIN that is not 6 digits and a note outside letters and digits or longer than 25', () => {
    for (const bin of ['', '97000', '9700011', 'ABCDEF']) expect(buildVietQrPayload({ ...input, bin }), bin).toBeNull();
    for (const memo of ['', 'LN ABCD', 'LN-ABCD', 'Lý do', 'A'.repeat(26)]) expect(buildVietQrPayload({ ...input, memo }), memo).toBeNull();
    expect(buildVietQrPayload({ ...input, memo: 'A'.repeat(25) })).not.toBeNull();
  });
});

describe('vietQrForBank', () => {
  const rest = { accountNumber: '0123456789', amount: '1500000', memo: 'LNABCD2345' };

  it('gives no code for any bank of the list while none has a verified BIN, and none for a code outside the list', () => {
    expect(VN_BANKS.some((bank) => bank.napasBin !== undefined)).toBe(false);
    for (const bank of VN_BANKS) expect(vietQrForBank(bank.code, rest), bank.code).toBeNull();
    expect(vietQrForBank('NOSUCHBANK', rest)).toBeNull();
    expect(vietQrForBank('', rest)).toBeNull();
  });

  it('switches on for a bank that has a verified BIN, with the code matched in capitals and spaces ignored', () => {
    const own = (code: string) => (code === 'TESTBANK' ? { napasBin: TEST_BIN } : code === 'NOBIN' ? {} : undefined);
    const expected = buildVietQrPayload({ bin: TEST_BIN, ...rest });
    expect(expected).not.toBeNull();
    expect(vietQrForBank('TESTBANK', rest, own)).toBe(expected);
    expect(vietQrForBank(' testbank ', rest, own)).toBe(expected);
    expect(vietQrForBank('NOBIN', rest, own)).toBeNull();
    expect(vietQrForBank('OTHER', rest, own)).toBeNull();
  });
});
