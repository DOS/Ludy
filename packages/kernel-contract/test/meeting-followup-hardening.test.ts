// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-followup.ts (#11578):
// Hermes-safe regexes and code-point boundary scanners, invisible-char and variation-selector bypass closure across all
// exported detectors and followupAddress, strict Gregorian calendar date validation, and finite max / non-string runtime guards.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  FOLLOWUP_CLOSING_MAX,
  FOLLOWUP_GREETING_MAX,
  FOLLOWUP_LEAD_MAX,
  followupAddress,
  followupBilingualFixedWords,
  followupClean,
  followupHasBareLink,
  followupHasPhoneOrLongDigits,
  followupNoteProblem,
  followupSubjectProblem,
  followupWordsProblem,
} from '../src/index.ts';

describe('meeting-followup.ts Hermes regex safety (#11578)', () => {
  it('contains zero Hermes-incompatible regex tokens and zero em dashes', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, '../src/meeting-followup.ts'), 'utf8');
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!', '\u2014'];
    for (const token of forbidden) {
      expect(source.includes(token), `forbidden token ${token}`).toBe(false);
    }
  });
});

describe('meeting-followup.ts invisible-char and variation-selector bypass closure (#11578)', () => {
  it('strips lone surrogates, controls, format/BiDi chars, Hangul/Braille fillers, variation selectors, Khmer inherent vowels, and Unicode tags in followupClean', () => {
    const dirty = [
      'Xin',
      '\u200b\u200c\u200d\u200e\u200f',
      '\u202a\u202e\u2060\u2066\u2069',
      '\u00ad\u034f\u061c\ufeff',
      '\u115f\u1160\u3164\uffa0\u2800',
      '\ufe00\ufe0e\ufe0f',
      '\u{e0100}\u{e01ef}',
      '\u17b4\u17b5',
      '\u180b\u180e\u180f',
      '\u{e0001}\u{e0041}\u{e007f}',
      '\udc00\ud800',
      ' chào',
      '\u2028dòng hai',
      '\u2029dòng ba\u0007cuối',
    ].join('');
    expect(followupClean(dirty, false)).toBe('Xin chào\ndòng hai\ndòng ba cuối');
    expect(followupClean(dirty, true)).toBe('Xin chào dòng hai dòng ba cuối');
    expect(followupClean('tri\ufe0f\u00ea\u0323u', true)).toBe('triệu');
    expect(followupClean('a\r\u200b\nb', false)).toBe('a\nb');
  });

  it('catches phone and long-digit evasion payloads defensively even without prior followupClean', () => {
    for (const payload of [
      '090\u200b123\u200b4567',
      '090\ufe0f123\ufe004567',
      '090\u{e0100}123\u{e01ef}4567',
      '090\u17b4123\u17b54567',
      '090\u{e0041}123\u31644567',
      '090\u2800123\u202e4567',
      '090\ud800123\udc004567',
      '090\u0007123\u00074567',
      'Số 090 \u200b-\u200b 123 \ufe0f-\ufe0f 4567',
    ]) {
      expect(followupHasPhoneOrLongDigits(payload), payload).toBe(true);
      expect(followupNoteProblem(payload), payload).toBe('CONTACT');
    }
  });

  it('catches bare link and address evasion payloads defensively across all detectors', () => {
    for (const payload of [
      'a\ufe0f.com',
      'a\u200b.\u200bcom',
      'a\u{e0100}.com',
      'a\u17b4.com',
      'a\u17b5.com',
      'a\u{e0041}.com',
      'a\ud800.com',
      'a\u3164.com',
      'user\u200b@example.com',
      'user\ufe0f@example.com',
      'user\u202e@example.com',
      'user\u{e0100}@example.com',
      'user\u17b4@example.com',
      'user\ud800@example.com',
      'evil\u17d2.com',
      'a\u09bc.com',
      'a\u3099.com',
      'a\u0eb1.com',
      'ʟ.com',
      'ɴ.com',
      'বাংলা.কম',
      'க.com',
      '\u2184.com',
    ]) {
      expect(followupWordsProblem(payload, 200), payload).toBe('LINK');
      expect(followupSubjectProblem(payload), payload).toBe('LINK');
      expect(followupNoteProblem(payload), payload).toBe('LINK');
    }

    // ASCII bare links (including numeric-prefix and spaced-dot forms) with variation selectors / invisibles.
    for (const bare of [
      'a\ufe0f.com',
      'a\u200b.\u200bcom',
      'a\u{e0100}.com',
      'a\u17b4.com',
      'a\u17b5.com',
      'a\u{e0041}.com',
      'a\ud800.com',
      'a\u3164.com',
      'user\u200b@example.com',
      'abc \u200b.\ufe0f com',
      '123\ufe0f.com',
      '123\u200b.\u{e0100}com',
      '1\u17b4.ai',
    ]) {
      expect(followupHasBareLink(bare), bare).toBe(true);
      expect(followupSubjectProblem(bare), bare).toBe('LINK');
      expect(followupNoteProblem(bare), bare).toBe('LINK');
    }

    // Obfuscated scheme / www / at / dot hidden behind invisibles.
    for (const obf of ['w\u200bww tại đây', 'w\ufe0fww', 'host (\u200bdot\ufe0f) com', 'host d\u200bot com', 'mail [\ufe0fat\u200b] host', 'https:\u200b//evil.test']) {
      expect(followupWordsProblem(obf, 200), obf).toBe('LINK');
      expect(followupSubjectProblem(obf), obf).toBe('LINK');
      expect(followupNoteProblem(obf), obf).toBe('LINK');
    }
  });

  it('catches English and Vietnamese number-word and Unicode-digit evasion payloads defensively', () => {
    for (const payload of [
      'five\u200b',
      'fi\u200bve',
      'fi\ufe0fve',
      'fi\u{e0100}ve',
      'fi\u17b4ve',
      'fi\ud800ve',
      'triệu\ufe0f',
      'tri\ufe0fệu',
      'tri\u200bệu',
      'tri\u{e0100}ệu',
      'tri\u17b5ệu',
      'TRIỆU\ufe0f',
      'hai\u200b ngày\ufe0f',
      'một\u200b mươi\ufe0f tháng',
      'caba năm ngày',
      '١٢٣',
      '५',
      '๕',
      '⑤',
      '❺',
      'ↀ',
      '〇',
    ]) {
      expect(followupWordsProblem(payload, 200), payload).toBe('FIGURES');
    }

    // Every English number word (including longer prefixed forms like fourteen, sixteen, seventeen, eighteen, nineteen, sixty, seventy, eighty, ninety).
    const allEnglishNumberWords = [
      'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
      'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty',
      'fifty', 'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'million', 'billion',
    ];
    for (const word of allEnglishNumberWords) {
      expect(followupWordsProblem(`need ${word} people`, 200), word).toBe('FIGURES');
      expect(followupWordsProblem(`need ${word.toUpperCase()} people`, 200), word.toUpperCase()).toBe('FIGURES');
    }

    // Whole-word letter boundary parity: substrings inside words stay allowed.
    for (const safe of ['attention', 'often', 'content', 'hundreds', 'awww', 'wwwa', 'xba ngày', 'atỷb']) {
      expect(followupWordsProblem(safe, 200), safe).toBeNull();
    }
  });

  it('strips invisibles in followupAddress while rejecting embedded controls and invalid mailboxes', () => {
    expect(followupAddress('user\u200b@example.com')).toBe('user@example.com');
    expect(followupAddress('\u202eUser\ufe0f@Example.COM\u{e0100}')).toBe('user@example.com');
    expect(followupAddress('user\u17b4@example.com')).toBe('user@example.com');
    expect(followupAddress('user\ud800@example.com')).toBe('user@example.com');
    expect(followupAddress('user\u{e0041}@example.com')).toBe('user@example.com');

    for (const bad of [
      'user\u0007@example.com',
      '\u0007user@example.com',
      'user@example.com\u0000',
      'a@b.test\r\nBcc: c@d.test',
      '\u200b\ufe0f\u3164',
      'a@b.test\u200b, c@d.test',
      'lan\u00b2@example.com',
    ]) {
      expect(followupAddress(bad), bad).toBeNull();
    }
  });

  it('treats invisible-only payloads as EMPTY across all problem checkers', () => {
    const emptyPayload = ' \u200b\ufe0f\u{e0100}\u17b4\u17b5\u3164\u2800\u{e0041}\udc00\ud800 ';
    expect(followupClean(emptyPayload, false)).toBe('');
    expect(followupWordsProblem(emptyPayload, 200)).toBe('EMPTY');
    expect(followupSubjectProblem(emptyPayload)).toBe('EMPTY');
    expect(followupNoteProblem(emptyPayload)).toBe('EMPTY');
    expect(followupHasBareLink(emptyPayload)).toBe(false);
    expect(followupHasPhoneOrLongDigits(emptyPayload)).toBe(false);
    expect(followupAddress(emptyPayload)).toBeNull();
  });
});

describe('meeting-followup.ts strict Gregorian date validation (#11578)', () => {
  it('validates strict Gregorian YYYY-MM-DD in followupBilingualFixedWords and falls back safely on invalid dates', () => {
    const leap = followupBilingualFixedWords('2024-02-29');
    expect(leap.subject).toBe('Tóm tắt cuộc họp 29/02/2024 / Meeting summary, 2024-02-29');
    expect(followupSubjectProblem(leap.subject)).toBeNull();

    const centuryLeap = followupBilingualFixedWords('2000-02-29');
    expect(centuryLeap.subject).toBe('Tóm tắt cuộc họp 29/02/2000 / Meeting summary, 2000-02-29');

    for (const badDay of [
      '2026-02-31',
      '2025-02-29',
      '1900-02-29',
      '2026-04-31',
      '2026-00-10',
      '2026-13-01',
      '0000-01-01',
      '',
      'evil.com',
      '2026-11-15 ',
      '2026-11-15\u200b',
    ]) {
      const words = followupBilingualFixedWords(badDay);
      expect(words.subject, badDay).toBe('Tóm tắt cuộc họp / Meeting summary');
      expect(followupSubjectProblem(words.subject), badDay).toBeNull();
      expect(followupWordsProblem(words.greeting, FOLLOWUP_GREETING_MAX), badDay).toBeNull();
      expect(followupWordsProblem(words.lead, FOLLOWUP_LEAD_MAX), badDay).toBeNull();
      expect(followupWordsProblem(words.closing, FOLLOWUP_CLOSING_MAX), badDay).toBeNull();
    }
  });

  it('does not exempt impossible calendar dates in hasLongDigitRun or hasLoosePhone', () => {
    for (const impossible of [
      'Ngày 31.02.2026',
      'Ngày 29.02.2025',
      'Ngày 31.04.2026',
      'Ngày 2026-02-31',
      'Ngày 2025-02-29',
      'Ngày 1900-02-29',
      'Ngày 31-02-2026',
      'Ngày 29-02-2025',
      'Ngày 0000-01-01',
      'Số 02/30/2026 09',
    ]) {
      expect(followupHasPhoneOrLongDigits(impossible), impossible).toBe(true);
      expect(followupNoteProblem(impossible), impossible).toBe('CONTACT');
    }

    for (const valid of [
      'Ngày 29.02.2024',
      'Ngày 2024-02-29',
      'Ngày 29-02-2024',
      'Ngày 28.11.2026',
      'Ngày 2026-11-22',
      'Hạn 29/02/2024 12 người',
    ]) {
      expect(followupHasPhoneOrLongDigits(valid), valid).toBe(false);
    }
  });
});

describe('meeting-followup.ts Hermes boundary and phone edge parity (#11578)', () => {
  it('preserves lookbehind-free phone prefix boundaries and spaced-dot collapsing', () => {
    // Prefix inside a date or number does not swallow a valid phone right after it.
    expect(followupHasPhoneOrLongDigits('12-05 090/123/4567')).toBe(true);
    expect(followupHasPhoneOrLongDigits('05/12/2026 - 090/123/4567')).toBe(true);
    expect(followupHasPhoneOrLongDigits('1' + '0'.repeat(200) + ' 090/123/4567')).toBe(true);

    // Chained spaced dots collapse without breaking capitalized sentences.
    expect(followupHasBareLink('Vào a . b . com nhé')).toBe(true);
    expect(followupHasBareLink('Xong . Ai làm tiếp?')).toBe(false);

    // Non-composing combining mark before dot and repeated dot-word still trigger LINK.
    expect(followupWordsProblem('n\u0309.com', 200)).toBe('LINK');
    expect(followupWordsProblem('! dot dot a', 200)).toBe('LINK');
    expect(followupSubjectProblem('1 dot dot a')).toBe('LINK');
  });
});

describe('meeting-followup.ts finite max and non-string runtime guards (#11578)', () => {
  it('fails closed in followupWordsProblem when max is NaN, Infinity, <= 0, or non-number', () => {
    for (const badMax of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0,
      -1,
      -100,
      0.5,
      null as unknown as number,
      undefined as unknown as number,
      '600' as unknown as number,
      {} as unknown as number,
      Symbol('max') as unknown as number,
    ]) {
      expect(followupWordsProblem('Xin chào', badMax), String(badMax)).toBe('TOO_LONG');
    }
    expect(followupWordsProblem('Xin chào', 8)).toBeNull();
    expect(followupWordsProblem('Xin chào', 7)).toBe('TOO_LONG');
  });

  it('tolerates non-string runtime inputs safely across all exported helpers without throwing', () => {
    const badInputs: unknown[] = [null, undefined, 0, 123, true, false, {}, [], Symbol('x')];
    for (const bad of badInputs) {
      expect(followupClean(bad as string, false)).toBe('');
      expect(followupClean(bad as string, true)).toBe('');
      expect(followupHasBareLink(bad as string)).toBe(false);
      expect(followupHasPhoneOrLongDigits(bad as string)).toBe(false);
      expect(followupWordsProblem(bad as string, 600)).toBe('EMPTY');
      expect(followupSubjectProblem(bad as string)).toBe('EMPTY');
      expect(followupNoteProblem(bad as string)).toBe('EMPTY');
      expect(followupAddress(bad as string)).toBeNull();
      const words = followupBilingualFixedWords(bad as string);
      expect(words.subject).toBe('Tóm tắt cuộc họp / Meeting summary');
      expect(followupSubjectProblem(words.subject)).toBeNull();
    }
  });
});
