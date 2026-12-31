// SPDX-License-Identifier: AGPL-3.0-only
// Windows-1258 text in bank statements and CSV files (#13830).
import { describe, expect, it } from 'vitest';
import { readBankStatement } from '../src/bank-statement.ts';
import { parse } from '../src/parse.ts';
import { decodeText, decodeWindows1258, looksLikeWindows1258 } from '../src/win1258.ts';
import { STATEMENT_ACCOUNT, statementCsv } from './statement-fixture.ts';
import { windows1258 } from './xls-fixture.ts';

const EVERY_LETTER = 'aàảãáạăằẳẵắặâầẩẫấậeèẻẽéẹêềểễếệiìỉĩíịoòỏõóọôồổỗốộơờởỡớợuùủũúụưừửữứựyỳỷỹýỵđ';

describe('Windows-1258', () => {
  it('reads every Vietnamese letter, in both cases, composed as UTF-8 text is', () => {
    const text = `${EVERY_LETTER} ${EVERY_LETTER.toUpperCase()} 1.500.000 ₫`;
    expect(decodeWindows1258(windows1258(text))).toBe(text.normalize('NFC'));
    expect(decodeText(windows1258(text))).toBe(text.normalize('NFC'));
  });

  it('agrees with the platform decoder on every byte the code page defines', () => {
    const platform = new TextDecoder('windows-1258');
    for (let byte = 1; byte < 256; byte += 1) {
      const ours = decodeWindows1258(Uint8Array.of(byte));
      if (ours !== '\ufffd') expect(ours, byte.toString(16)).toBe(platform.decode(Uint8Array.of(byte)).normalize('NFC'));
    }
  });

  it('prefers UTF-8 and UTF-16, and answers null for what is neither text nor Vietnamese', () => {
    expect(decodeText(new TextEncoder().encode('\ufeffSố dư'))).toBe('Số dư');
    expect(decodeText(new Uint8Array(Buffer.from('\ufeffSố dư', 'utf16le')))).toBe('Số dư');
    // TCVN3 ("Ngày" with 0xB5), a tone mark on a consonant, an undefined byte, a control character, a lone symbol.
    for (const bytes of [[0x4e, 0x67, 0xb5, 0x79], [0x62, 0xec], [0x61, 0xec, 0x81], [0x61, 0xec, 0x01], [0xa9]]) {
      expect(looksLikeWindows1258(Uint8Array.from(bytes)), bytes.join()).toBe(false);
      expect(decodeText(Uint8Array.from(bytes)), bytes.join()).toBeNull();
    }
  });

  it('reads a bank statement saved in Windows-1258 as the same file in UTF-8', () => {
    const utf8 = statementCsv();
    const legacy = windows1258(new TextDecoder().decode(utf8));
    const statement = readBankStatement(legacy);
    expect(statement).toEqual(readBankStatement(utf8));
    expect(statement).toMatchObject({ recognized: true, accountNumber: STATEMENT_ACCOUNT });
    expect(statement.rows).toHaveLength(3);
  });

  it('reads the text of a CSV file in Windows-1258, and still refuses other bytes', async () => {
    const answer = await parse('csv_text', windows1258('Ngày,Diễn giải,Số tiền\n01/12/2026,Thanh toán hóa đơn điện,1500000\n'));
    if (!answer.ok || answer.kind !== 'csv_text') throw new Error('expected csv_text');
    expect(answer.text).toContain('Ngày | Diễn giải | Số tiền');
    expect(answer.text).toContain('01/12/2026 | Thanh toán hóa đơn điện | 1500000');
    expect(await parse('csv_text', Uint8Array.from([0x61, 0x2c, 0xff, 0xfe, 0x81]))).toMatchObject({ ok: false, code: 'invalid' });
  });
});
