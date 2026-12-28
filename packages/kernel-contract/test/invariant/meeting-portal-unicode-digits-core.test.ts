// SPDX-License-Identifier: AGPL-3.0-only
// A figure written in the digits of another script is left out of the customer portal draft (#12257, after #11591 and #11603): the filter reads figures with `\d`, which is ASCII only, and the compatibility form folds only 80 of the 760
// decimal digits that are not ASCII, so a phone number or an amount in Arabic-Indic, Devanagari, Thai, Myanmar, mathematical or any other digits was kept and shown to the customer. The filter now reads every decimal digit as its ASCII digit before it looks for a figure.
// The unit after a range is also read whole: "đồng bột" (a word that only starts with "bộ") is a currency word after a date range, "đồng bộ" (sync) is not. Must-drop rows only (the honest rows, the fold itself and the table check are in
// test/meeting-portal-unicode-digits.test.ts); kept where the invariant suite runs it from the base branch (#9103). Self-contained: it imports only the code under test and finds every set of ten digits by the engine's own Unicode digit class.
import { describe, expect, it } from 'vitest';
import { buildDeterministicPortalUpdateDraft, type DeterministicPortalUpdateDraftInput } from '../../src/meeting-portal-update.ts';

const base: DeterministicPortalUpdateDraftInput = { language: 'vi', meetingTitle: 'Nghiệm thu tuần 1', meetingDate: '2026-10-15', summary: '', decisions: [], items: [] };
const isLeftOut = (line: string): boolean => {
  const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: [line] });
  return draft.bodyMd === '' && draft.leftOut?.lines === 1;
};
const forms = (text: string): string[] => [text, text.normalize('NFD')];

// The code point of the digit zero of every set of ten decimal digits above ASCII (a run of twenty or fifty holds two or five sets, in order), from the engine's own class.
const isDigit = (code: number): boolean => /^\p{Nd}$/u.test(String.fromCodePoint(code));
const ZEROS: number[] = [];
for (let code = 0x80, runStart = -1; code <= 0x110000; code += 1) {
  const digit = code < 0x110000 && isDigit(code);
  if (digit && runStart < 0) runStart = code;
  if (digit && (code - runStart) % 10 === 0) ZEROS.push(code);
  if (!digit) runStart = -1;
}
const write = (zero: number, digits: string): string => [...digits].map((d) => String.fromCodePoint(zero + Number(d))).join('');

const SHAPES: ReadonlyArray<readonly [string, (zero: number) => string]> = [
  ['a phone number', (z) => `Gọi ${write(z, '0912345678')} nhé`],
  ['a phone number split in groups', (z) => `Gọi ${write(z, '0912')} ${write(z, '345')} ${write(z, '678')}`],
  ['an amount with its unit', (z) => `Giá ${write(z, '500')} triệu đồng`],
  ['an amount with a sign after it', (z) => `Chốt ${write(z, '500')}$`],
  ['thousands in groups', (z) => `Tổng ${write(z, '1')}.${write(z, '200')}.${write(z, '000')}`],
  // ASCII digits next to digits of another script in one token (the number is one run to a reader).
  ['a phone number that mixes ASCII digits and another script', (z) => `Gọi 091${write(z, '2345678')}`],
  ['an amount with a sign that mixes ASCII digits and another script', (z) => `Chốt 5${write(z, '00')}$`],
  ['an amount with a unit that mixes ASCII digits and another script', (z) => `Giá 5${write(z, '00')} đồng`],
  ['thousands in groups that mix ASCII digits and another script', (z) => `Tổng 1.2${write(z, '00')}.000`],
  ['a phone number with ASCII digits at both ends', (z) => `Gọi 09${write(z, '123456')}78`],
  // The two readings of the filter are each folded: the canonical form keeps "USD" with a trade mark sign after it (the compatibility form glues "TM" to the letters, so the amount is read only by the canonical form), the compatibility form reads fullwidth letters
  // (the canonical form does not), and a mark drawn over a digit (a keycap) is stripped only from an ASCII digit, so the fold comes before it.
  ['an amount in USD with a trade mark sign (read by the canonical form)', (z) => `Giá ${write(z, '500')} USD\u2122`],
  ['an amount in fullwidth USD (read by the compatibility form)', (z) => `Giá ${write(z, '500')} \uff35\uff33\uff24`],
  ['a phone number whose digits carry a keycap mark', (z) => `Gọi ${[...write(z, '0912345678')].map((digit) => `${digit}\u20e3`).join('')}`],
  ['a landline whose tail looks like a range', (z) => `Gọi ${write(z, '028')} ${write(z, '2012')}-${write(z, '2034')}`],
  ['a phone number whose start looks like a short date', (z) => `Gọi ${write(z, '09')}.12.20 1234`],
  ['a domain whose host ends with a date in another script', (z) => `Xem event${write(z, '2026')}-${write(z, '10')}-${write(z, '15')}.com`],
];

describe('every decimal digit of every script reads as the figure it is (#12257)', () => {
  it('finds the sets of ten digits above ASCII: at least the 76 sets of Unicode 17', () => {
    expect(ZEROS.length).toBeGreaterThanOrEqual(76);
  });

  for (const [name, shape] of SHAPES) {
    it(`leaves out ${name} in every script, in NFC and NFD`, () => {
      for (const zero of ZEROS) for (const form of forms(shape(zero))) expect(isLeftOut(form), `${zero.toString(16)}: ${form}`).toBe(true);
    });
  }

  it('leaves out the figure inside a longer honest sentence, in a frame, and in a decision and an item alike', () => {
    for (const zero of [0x0660, 0x06f0, 0x0966, 0x0e50, 0xff10, 0x1d7ce, 0x1d7d8, 0x1e950]) {
      const phone = write(zero, '0912345678');
      for (const text of [`Khách dặn gọi lại số ${phone} vào chiều mai.`, `Please call ${phone} tomorrow`]) {
        expect(isLeftOut(text), text).toBe(true);
        const draft = buildDeterministicPortalUpdateDraft({ ...base, items: [{ title: text, whenDate: null }] });
        expect(draft.bodyMd.includes(phone), text).toBe(false);
      }
    }
  });
  it('leaves out amounts written with Arabic-Indic number punctuation (thousands, decimal, percent)', () => {
    for (const line of ['Tổng \u0661\u066c\u0662\u0660\u0660\u066c\u0660\u0660\u0660', 'Giảm \u0662\u0660\u066a', 'Giá \u0661\u066b\u0665 triệu']) {
      for (const form of forms(line)) expect(isLeftOut(form), form).toBe(true);
    }
  });
});

describe('a range or figure then "đồng" and a word that only starts with "bộ" or "ý" is a figure with its unit (#12257)', () => {
  it('leaves out a date range followed by "đồng bột", "đồng bộc" or "đồng ýt", and a figure followed by "đồng ýt", in any case, in NFC and NFD', () => {
    for (const tail of ['đồng bột', 'đồng bộc', 'ĐỒNG BỘT', 'Đồng Bột dữ liệu', 'đồng ýt']) {
      for (const range of ['15.10.2026-20.10.2026', '15.10-20.10.2026']) for (const form of forms(`Giá ${range} ${tail}`)) expect(isLeftOut(form), form).toBe(true);
    }
    for (const form of forms('Giá 500 đồng ýt')) expect(isLeftOut(form), form).toBe(true);
  });
});
