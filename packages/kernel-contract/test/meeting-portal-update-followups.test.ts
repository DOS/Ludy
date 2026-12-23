// SPDX-License-Identifier: AGPL-3.0-only
// The remaining review findings of #11591 for the default client portal draft (#11603): a figure written with its sign after it, with its unit in brackets, a phone number split by slashes and a landline whose tail looks like a range
// are left out; the date and time ranges a meeting names are kept. The draft is fail-closed for figures: a harmless line may be left out, a figure may never be kept. Every line of the issue is a row, then a leak grid (every
// shape of a figure that must be left out) and an honest grid (the dates and times that must be kept).
import { describe, expect, it } from 'vitest';
import { buildDeterministicPortalUpdateDraft, type DeterministicPortalUpdateDraftInput } from '../src/meeting-portal-update.ts';

const base: DeterministicPortalUpdateDraftInput = { language: 'vi', meetingTitle: 'Nghiệm thu tuần 1', meetingDate: '2026-10-15', summary: '', decisions: [], items: [] };
const isLeftOut = (line: string): boolean => {
  const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: [line] });
  return draft.bodyMd === '' && draft.leftOut?.lines === 1;
};
const isKept = (line: string): boolean => {
  const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: [line] });
  return draft.leftOut?.lines === 0 && draft.bodyMd.includes(line.trim());
};
const FRAMES: ReadonlyArray<(text: string) => string> = [(t) => t, (t) => `Chốt: ${t} với khách`, (t) => `${t}.`, (t) => `Please call ${t} tomorrow`];
const forms = (text: string): string[] => [text, text.normalize('NFD'), text.toUpperCase()];

describe('the lines of the issue (#11603)', () => {
  it.each([
    'Chốt giá 500$',
    'Giá 500 €',
    '0912/345/678',
    '10.00-12.00 (USD)',
    'Gọi 028 2012-2034',
    'Gọi 028 20.10-25.10',
  ])('leaves out %s', (line) => {
    for (const frame of FRAMES) for (const form of forms(frame(line))) expect(isLeftOut(form), form).toBe(true);
  });

  it.each([
    '15.10.2026-20.10.2026 đồng bộ dữ liệu',
    '15.10.2026/16.10.2026',
    '7.30-11.30/13.00-17.00',
    '22.00-24.00',
  ])('keeps %s', (line) => {
    for (const frame of [(t: string) => t, (t: string) => `Họp ${t}`, (t: string) => `${t} xong`]) {
      const text = frame(line);
      expect(isKept(text), text).toBe(true);
    }
  });
});

describe('a figure never leaks (the leak grid)', () => {
  it('leaves out a sign after the figure, in every frame', () => {
    for (const figure of ['5', '50', '500', '1.200', '1,5', '2.5', '12', '100000']) for (const sign of ['$', '€', '₫', '£', '¥', '\uFF04', '\uFF04€']) for (const space of ['', ' ']) {
      for (const frame of FRAMES) expect(isLeftOut(frame(`Giá ${figure}${space}${sign}`)), `${figure}${space}${sign}`).toBe(true);
    }
  });

  it('leaves out a unit in brackets after the figure, and a unit before it that closes a bracket or a colon', () => {
    for (const figure of ['5', '500', '10.00-12.00', '1.200', '10-12']) for (const unit of ['USD', 'usd', 'VND', 'vnđ', 'EUR', 'đồng', 'k', 'tr', 'triệu', '%']) for (const [open, close] of [['(', ')'], ['[', ']'], ['( ', ' )']] as const) {
      expect(isLeftOut(`Giá ${figure} ${open}${unit}${close}`), `${figure} ${open}${unit}${close}`).toBe(true);
      expect(isLeftOut(`Giá ${figure}${open}${unit}${close}`), `${figure}${open}${unit}${close}`).toBe(true);
    }
    for (const unit of ['USD', 'EUR', 'VND', 'vnđ']) for (const figure of ['500', '5', '1.200']) for (const joint of ['', ' ', ': ', ') ', '] ']) {
      expect(isLeftOut(`Giá (${unit}${joint}${figure}`), `(${unit}${joint}${figure}`).toBe(true);
      expect(isLeftOut(`Giá ${unit}${joint}${figure}`), `${unit}${joint}${figure}`).toBe(true);
    }
  });

  it('leaves out a phone number split by slashes, with and without blanks around them', () => {
    for (const phone of ['0912/345/678', '0912 / 345 / 678', '0912/345678', '091/234/5678', '028/3822/1234', '028/38221234', '+84/912/345/678', '84/912/345/678', '0912/34/56/78', '09/12/34/56/78', '0912-345/678', '0912.345/678', '0912/345-678', '(028)/3822/1234', '1900/1234/567']) {
      for (const frame of [(t: string) => `Gọi ${t}`, (t: string) => `Liên hệ: ${t} nhé`]) expect(isLeftOut(frame(phone)), phone).toBe(true);
    }
  });

  it('leaves out a landline whose tail looks like a range of years, of days or of times, or like a date', () => {
    const starts = ['028', '024', '0236', '0274', '+84 28', '+84 (28)', '(028)', '(+84)', '+84-28', '84 28', '0 28', '+84', '84'];
    const tails = ['2012-2034', '2020-2035', '2030-2040', '20.10-25.10', '10.10-12.10', '12.10.2025', '01.02.2026', '8.00-12.00', '9.30-11.30', '2026-10-15', '15-10-2026', '12102025'];
    for (const start of starts) for (const tail of tails) for (const joint of [' ', '.', '-']) {
      const line = `Gọi ${start}${joint}${tail}`;
      expect(isLeftOut(line), line).toBe(true);
    }
  });

  it('keeps leaving out what was left out before: signs and units in front of the figure, a long run of digits, a plain phone number', () => {
    for (const line of ['Giá $500', 'Giá €5', 'Giá USD 500', 'Giá 500 USD', 'Giá 500k', 'Giảm 20%', 'Gọi 0912345678', 'Gọi 0912 345 678', 'Gọi 028 3822 1234', 'Gửi a@example.com', 'Xem https://example.com/a', 'Giá 1.200.000 đồng']) expect(isLeftOut(line), line).toBe(true);
  });
});

describe('a date or a time a meeting names is kept (the honest grid)', () => {
  const kept = [
    'Họp ngày 15.10.2026', 'Họp ngày 15/10/2026', 'Họp ngày 2026-10-15', 'Từ 15.10 đến 20.10', 'Hạn 15/10', 'Hạn 5/10 và 12/10', 'Hạn 15/10 - 20/10', 'Hạn 20.10-25.10', 'Hạn 15.10-20.10.2026', 'Hạn 15-20.10.2026',
    'Hạn 15.10.2026-20.10.2026', 'Hạn 15.10.2026/16.10.2026', 'Hạn 2026-10-20/2026-10-25', 'Làm 7.30-11.30/13.00-17.00', 'Làm 7.30-11.30 / 13.00-17.00', 'Ca 22.00-24.00', 'Ca 00.00-24.00', 'Làm 8.00-12.00', 'Lúc 9.30', 'Lúc 14.00', 'Năm 2025-2026', 'Quý 4 2026', 'Tỷ lệ 3/4', 'Tập 1/2',
  ];
  it('keeps each of them, alone and in a sentence', () => {
    for (const line of kept) for (const frame of [(t: string) => t, (t: string) => `${t} đồng bộ dữ liệu`]) {
      const text = frame(line);
      // A line that carries the word "đồng bộ" after a date or a range with its day, month and year is kept (a range of bare years, 2025-2026, is not: "1000-2000 đồng" is a price); after a bare day or time it may be left out (the fail-safe side), so only the bare lines are held to be kept.
      if (text === line || /\d{1,2}[./-]\d{1,2}[./-]\d{4}/u.test(line)) expect(isKept(text), text).toBe(true);
    }
  });

  it('keeps no figure that only looks like a date: 24.00 is no start, a slash chain of seven digits is a number', () => {
    for (const line of ['Gọi 24.00-22.00 0912345', 'Gọi 0912/3456/78', 'Giá 22.00-24.00 USD', 'Giá 2025-2026 đồng']) expect(isLeftOut(line), line).toBe(true);
  });
});

describe('the new patterns stay linear', () => {
  it('reads long runs of digits, slashes, blanks and phone starts without taking long', () => {
    const started = Date.now();
    for (const unit of ['0912/', '1 / ', '028 20.10-25.10 ', '1/2/', '15.10.2026/', '7.30-11.30/', '5 (', '0 ', '+84 28 ']) {
      const line = unit.repeat(Math.ceil(3900 / unit.length)).slice(0, 3900);
      buildDeterministicPortalUpdateDraft({ ...base, decisions: [line], items: [{ title: line, whenDate: null }] });
    }
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);
});
