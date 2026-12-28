// SPDX-License-Identifier: AGPL-3.0-only
// The digits of other scripts in the customer portal draft (#12257): the fold itself (`foldDecimalDigits`), the table checked against the engine's own Unicode digit class over every code point, the honest rows (a short number, a date or a
// time in Arabic-Indic or Thai digits, "đồng bộ" after a range) that must stay in the draft, and the cost. The must-drop rows are in test/invariant/meeting-portal-unicode-digits-core.test.ts.
import { describe, expect, it } from 'vitest';
import { foldDecimalDigits } from '../src/meeting-labels.ts';
import { buildDeterministicPortalUpdateDraft, type DeterministicPortalUpdateDraftInput } from '../src/meeting-portal-update.ts';

const base: DeterministicPortalUpdateDraftInput = { language: 'vi', meetingTitle: 'Nghiệm thu tuần 1', meetingDate: '2026-10-15', summary: '', decisions: [], items: [] };
const isKept = (line: string): boolean => {
  const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: [line] });
  return draft.leftOut?.lines === 0 && draft.bodyMd.includes(line.trim());
};
const cp = (code: number): string => String.fromCodePoint(code);
const isNd = (code: number): boolean => /^\p{Nd}$/u.test(cp(code));

describe('foldDecimalDigits', () => {
  it('returns a text with no character above U+007F as it is', () => {
    for (const text of ['', 'abc 0912 345', 'Giá 500$', '\u0000\u007f']) expect(foldDecimalDigits(text)).toBe(text);
  });

  it('writes the digits of other scripts as ASCII and changes nothing else', () => {
    expect(foldDecimalDigits('Gọi \u0660\u0669\u0661\u0662 nhé')).toBe('Gọi 0912 nhé');
    expect(foldDecimalDigits('\u0966\u096f \u0e50\u0e59 \uff10\uff19 \u{1d7e1}\u{1d7d8}')).toBe('09 09 09 90');
    // A mark after a digit, a lone surrogate and a letter stay; the astral digits are one code point each.
    expect(foldDecimalDigits('\u0661\u0301 \ud800 Đ')).toBe('1\u0301 \ud800 Đ');
  });

  it('knows every decimal digit of the engine and no other character: over every code point', () => {
    const wrong: string[] = [];
    for (let code = 0x80; code < 0x110000; code += 1) {
      const folded = foldDecimalDigits(cp(code));
      if (isNd(code) ? !/^[0-9]$/u.test(folded) : folded !== cp(code)) wrong.push(code.toString(16));
    }
    // A newer Unicode version in Node can add digits: then this names the code points the table lacks.
    expect(wrong).toEqual([]);
  });

  it('gives each digit its place in its run of ten, and the same value as the compatibility form where that folds it', () => {
    const wrong: string[] = [];
    let run = 0;
    let previous = -1;
    for (let code = 0x80; code < 0x110000; code += 1) {
      if (!isNd(code)) {
        run = 0;
        continue;
      }
      const value = Number(foldDecimalDigits(cp(code)));
      // The first digit of a run, and every tenth after it, is a zero; each digit is one more than the one before it.
      if (run % 10 === 0 ? value !== 0 : value !== (previous + 1) % 10) wrong.push(`${code.toString(16)}: ${value}`);
      const compat = cp(code).normalize('NFKC');
      if (/^[0-9]$/u.test(compat) && Number(compat) !== value) wrong.push(`${code.toString(16)}: compat ${compat}`);
      previous = value;
      run += 1;
    }
    expect(wrong).toEqual([]);
  });

  it('is linear: a long text of mixed digits is folded in well under a second', () => {
    const text = 'Gọi \u0660\u0669\u0661\u0662\u0663 và \u{1d7ce}\u{1d7cf} nhé. '.repeat(20_000);
    const started = Date.now();
    const out = foldDecimalDigits(text);
    expect(out.length).toBeLessThan(text.length);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('the portal draft keeps what is honest, in any digits', () => {
  it('keeps a short number, a date and a time written in digits of another script', () => {
    for (const line of ['Cần \u0663 người cho buổi nghiệm thu', 'Phòng \u0e53 đã đặt rồi', 'Họp ngày \u0661\u0665.\u0661\u0660.\u0662\u0660\u0662\u0666 xong', 'Hạn chót \u0661\u0665.\u0661\u0660 nhé', 'Họp lúc \u0669.\u0663\u0660 sáng']) {
      expect(isKept(line), line).toBe(true);
    }
  });

  it('keeps a date range then "đồng bộ" (sync), a word that ends there, in any case and frame', () => {
    for (const line of ['15.10.2026-20.10.2026 đồng bộ dữ liệu', 'Họp 15.10.2026-20.10.2026 ĐỒNG BỘ dữ liệu', '15.10.2026-20.10.2026 đồng bộ.', '15.10.2026-20.10.2026 đồng bộ, rồi chốt', '15.10.2026-20.10.2026 đồng bộ', '15.10.2026-20.10.2026 đồng ý']) {
      expect(isKept(line), line).toBe(true);
    }
  });
});
