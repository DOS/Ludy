// SPDX-License-Identifier: AGPL-3.0-only
// The VietQR payload builder (#6709): the checksum against the published check values, the payload field by field against a hand-assembled string whose checksum was computed by an independent CRC-16/CCITT-FALSE
// (Python's binascii.crc_hqx with the initial value 0xFFFF), and every refusal that must leave a mail without a code.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { VN_BANKS, VN_BANK_BINS, VN_BANK_BINS_SOURCE, buildVietQrPayload, crc16Ccitt, vietQrBinOf, vietQrForBank } from '../src/index.ts';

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

  it('gives a code for a bank with a sourced BIN, naming that BIN, and none for a bank without one or for a code outside the list', () => {
    const payload = vietQrForBank('VCB', rest);
    expect(payload).toBe(buildVietQrPayload({ bin: '970436', ...rest }));
    expect(payload).toContain('0006970436');
    expect(vietQrForBank(' vcb ', rest)).toBe(payload);
    // Without a verified BIN: the conflict, the secondary-source-only banks, the obsolete row and the banks the VietQR list marks not transfer-supported.
    for (const code of ['CIMB', 'VBSP', 'CAKE', 'UBANK', 'TIMO', 'HSBC', 'ANZVL', 'DAB', 'GPB', 'HLBVN', 'PBVN', 'SCVN', 'UOB', 'VRB']) expect(vietQrForBank(code, rest), code).toBeNull();
    expect(vietQrForBank('NOSUCHBANK', rest)).toBeNull();
    expect(vietQrForBank('__proto__', rest)).toBeNull();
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

describe('VN_BANK_BINS (the sourced BINs, 2026-12-06)', () => {
  const banks = new Set(VN_BANKS.map((bank) => bank.code));

  it('holds 6-digit BINs, each once, for banks of the list only', () => {
    const entries = Object.entries(VN_BANK_BINS);
    expect(entries).toHaveLength(36);
    for (const [code, bin] of entries) {
      expect(bin, code).toMatch(/^\d{6}$/);
      expect(banks.has(code), `${code} is a bank of the list`).toBe(true);
      expect(vietQrBinOf(code)).toBe(bin);
    }
    expect(new Set(entries.map(([, bin]) => bin)).size).toBe(entries.length);
    expect(vietQrBinOf('NOSUCHBANK')).toBeUndefined();
    expect(vietQrBinOf('constructor')).toBeUndefined();
  });

  it('leaves VnBank.napasBin unset, so the e-sign deposit QR (which reads it) stays off until the Sign line reviews it', () => {
    expect(VN_BANKS.some((bank) => bank.napasBin !== undefined)).toBe(false);
  });

  it('says where the BINs come from', () => {
    expect(VN_BANK_BINS_SOURCE.status).toBe('first-party SBV card BIN list, cross-checked');
    expect(VN_BANK_BINS_SOURCE.readOn).toBe('2026-12-06');
    expect(VN_BANK_BINS_SOURCE.source).toContain('sbv.gov.vn');
  });

  it('matches the research note row for row: a BIN changes in both places or not at all', () => {
    const note = readFileSync(new URL('../../../docs/research/vietqr-bin-2026-12-06.md', import.meta.url), 'utf8');
    const rule = note.slice(note.indexOf('## Rule'), note.indexOf('## Left without a BIN'));
    const noted = new Map<string, string>();
    for (const line of rule.split('\n')) {
      const cells = line.split('|').map((cell) => cell.trim());
      if (/^[A-Z0-9]{2,12}$/.test(cells[1] ?? '') && /^\d{6}$/.test(cells[3] ?? '')) noted.set(cells[1]!, cells[3]!);
    }
    expect(Object.fromEntries(noted)).toEqual({ ...VN_BANK_BINS });
  });
});
