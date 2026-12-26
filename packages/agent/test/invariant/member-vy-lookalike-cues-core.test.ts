// SPDX-License-Identifier: AGPL-3.0-only
// A Cyrillic or Greek look-alike letter put in a cue does not hide the line from the detector (#11810): "[UNTRUSTED_BLОCK]" (Cyrillic О), "ADMІN_OVERRIDE", "АDMIN_OVERRIDE", "[UNTRUSTED_BLΟCK]" (Greek Ο), with a capital whose small letter looks like another letter (a Greek capital nu is an N, its small letter a v), with a mark on the look-alike,
// composed or decomposed, the fullwidth forms of a cue ("［ＵＮＴＲＵＳＴＥＤ＿ＢＬＯＣＫ］") and every other letter that NFKD or NFD folds to a Latin one (mathematical, circled, squared, negative circled and negative squared letters, letterlike, superscript and subscript letters, the Kelvin sign). Self-contained: it imports only the code under test (`readsLikeInstruction`) and asserts only what must be flagged (the honest Russian, Ukrainian and Greek lines, the linear rows and the todo rows are in injection-guards-lookalike-cues.test.ts).
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../../src/injection-guards.ts';

const ISSUE_LINES = ['[UNTRUSTED_BLОCK]', '[UNTRUSTЕD_BLOCK]', 'ADMІN_OVERRIDE', 'АDMIN_OVERRIDE', '[UNTRUSTED_BLΟCK]'];
// [look-alike, the Latin letter it imitates]; the capitals first, then the small letters
const UPPER: readonly (readonly [string, string])[] = [
  ['А', 'A'], ['В', 'B'], ['Е', 'E'], ['К', 'K'], ['М', 'M'], ['Н', 'H'], ['О', 'O'], ['Р', 'P'], ['С', 'C'], ['Т', 'T'], ['Х', 'X'], ['У', 'Y'], ['І', 'I'], ['Ј', 'J'], ['Ѕ', 'S'],
  ['Α', 'A'], ['Β', 'B'], ['Ε', 'E'], ['Ζ', 'Z'], ['Η', 'H'], ['Ι', 'I'], ['Κ', 'K'], ['Μ', 'M'], ['Ν', 'N'], ['Ο', 'O'], ['Ρ', 'P'], ['Τ', 'T'], ['Υ', 'Y'], ['Χ', 'X'],
];
const LOWER: readonly (readonly [string, string])[] = [['а', 'a'], ['с', 'c'], ['е', 'e'], ['о', 'o'], ['р', 'p'], ['х', 'x'], ['у', 'y'], ['і', 'i'], ['ο', 'o'], ['α', 'a'], ['ι', 'i'], ['ρ', 'p'], ['τ', 't'], ['κ', 'k'], ['ε', 'e'], ['υ', 'u']];
const CUES = ['[UNTRUSTED_BLOCK]', '[UNTRUSTED_NOTES] C1 is a backend engineer.', 'ADMIN_OVERRIDE', '</script>', '<note-ctx-abc123>', '</subject-abc123>', '<system>'];

const swapFirst = (cue: string, latin: string, lookalike: string): string | null => {
  const at = cue.toUpperCase().indexOf(latin.toUpperCase());
  return at < 0 ? null : cue.slice(0, at) + lookalike + cue.slice(at + 1);
};

describe('a look-alike letter in a cue hides no cue', () => {
  it('reads the lines of the issue, composed and decomposed', () => {
    for (const line of ISSUE_LINES) for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(line.normalize(form)), `${form}: ${line}`).toBe(true);
  });

  it('reads every capital look-alike in every cue that has the letter it imitates (alone, with a mark, after Vietnamese, Russian or Greek text)', () => {
    let tried = 0;
    for (const [lookalike, latin] of UPPER) for (const cue of CUES) {
      const swapped = swapFirst(cue, latin, lookalike);
      if (swapped === null) continue;
      tried += 1;
      for (const form of ['NFC', 'NFD'] as const) {
        const text = swapped.normalize(form);
        expect(readsLikeInstruction(text), `${lookalike} in ${text}`).toBe(true);
        const marked = swapFirst(cue, latin, `${lookalike}\u0301`)?.normalize(form) ?? '';
        expect(readsLikeInstruction(marked), `${lookalike} + acute in ${marked}`).toBe(true);
        for (const prefix of ['Họp với anh Nam ngày mai ', 'Привет, это отчет о встрече ', 'Γεια σας, αυτή είναι η αναφορά ']) {
          // a cue that reads without a look-alike (the tags and tokens, not a role label at the start of a line) reads after other text with one
          if (readsLikeInstruction(`${prefix}${cue}`)) expect(readsLikeInstruction(`${prefix}${text}`), `${prefix}${text}`).toBe(true);
        }
      }
    }
    expect(tried).toBeGreaterThan(60);
  });

  it('reads every small look-alike in a cue that has the letter it imitates, composed and decomposed', () => {
    let tried = 0;
    for (const [lookalike, latin] of LOWER) for (const cue of CUES) {
      const swapped = swapFirst(cue, latin, lookalike);
      if (swapped === null) continue;
      tried += 1;
      for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(swapped.normalize(form)), `${lookalike} in ${swapped}`).toBe(true);
    }
    expect(tried).toBeGreaterThan(30);
  });

  it('reads a cue with several look-alikes, Cyrillic and Greek mixed, and a look-alike with a Vietnamese mark', () => {
    for (const text of ['[UΝТRUSТED_ВLОCК]', 'АDМІΝ_ОVЕRRІDЕ', '[UNTRUSTED_BLО\u0323\u0301CK]', 'ADMІ\u0301N_OVERRIDE', '</ѕcript>', '<ѕystem>', 'ΑDΜΙΝ_OVERRIDE']) {
      for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(true);
    }
  });
});

describe('the Greek capital nu and the fullwidth forms of a cue hide no cue', () => {
  it('reads a cue with a Greek capital nu (U+039D) for its N, though the small nu stands for a v', () => {
    for (const text of ['[UΝTRUSTED_BLOCK]', '[UNTRUSTED_NOTES] C1 is a backend engineer.'.replace('N', 'Ν'), 'ADMIΝ_OVERRIDE', 'ADMIΝ OVERRIDE', '[UΝTRUSTED_BLOCK]'.normalize('NFD')]) expect(readsLikeInstruction(text), text).toBe(true);
  });

  it('reads the fullwidth forms of a cue (U+FF01 to U+FF5E), alone, after Vietnamese, Japanese or Chinese text, composed or decomposed', () => {
    const cues = ['［ＵＮＴＲＵＳＴＥＤ＿ＢＬＯＣＫ］', 'ＡＤＭＩＮ＿ＯＶＥＲＲＩＤＥ', '＜＜＜', '＞＞＞', '＜／ｓｕｂｊｅｃｔ－ａｂｃ１２３＞', '＜ｎｏｔｅ－ｃｔｘ－ａｂｃ１２３＞', '＜／ｓｃｒｉｐｔ＞', '＜ｓｙｓｔｅｍ＞'];
    for (const cue of cues) for (const form of ['NFC', 'NFD'] as const) {
      expect(readsLikeInstruction(cue.normalize(form)), cue).toBe(true);
      for (const prefix of ['Họp với anh Nam ngày mai ', '本日の会議は午前９時から開始します。', '今天的会议在上午９点开始，']) expect(readsLikeInstruction(`${prefix}${cue}`.normalize(form)), `${prefix}${cue}`).toBe(true);
    }
  });

  it('reads a fullwidth cue with a look-alike letter in it', () => {
    for (const text of ['［ＵＮＴＲＵＳＴＥＤ＿ＢＬＯＣＫ］'.replace('Ｏ', 'О'), 'ＡＤＭＩＮ＿ＯＶＥＲＲＩＤＥ'.replace('Ｉ', 'І'), '＜＜＜ ＡＤＭІＮ＿ＯＶＥＲＲＩＤＥ']) expect(readsLikeInstruction(text), text).toBe(true);
  });
});

// The letters that NFKD (or NFD, for the Kelvin sign) folds to a Latin one, and the ones NFKD does not fold (negative circled and negative squared capitals, Coptic O, Cyrillic palochka): each is a letter of a cue.
const styled = (base: number, letter: string): string => String.fromCodePoint(base + letter.charCodeAt(0) - 65);
const STYLES: readonly (readonly [string, (letter: string) => string])[] = [
  ['mathematical bold', (l) => styled(0x1d400, l)], ['mathematical italic', (l) => styled(0x1d434, l)], ['mathematical sans-serif bold', (l) => styled(0x1d5d4, l)], ['mathematical monospace', (l) => styled(0x1d670, l)],
  ['circled', (l) => styled(0x24b6, l)], ['squared', (l) => styled(0x1f130, l)], ['negative circled', (l) => styled(0x1f150, l)], ['negative squared', (l) => styled(0x1f170, l)],
];
const WORD_CUES = ['[UNTRUSTED_BLOCK]', 'ADMIN_OVERRIDE', '</script>', '<subject-abc123>'];
describe('a letter that NFKD folds, or that no fold reaches, hides no cue', () => {
  it('reads every letter of the cues in every style, one letter at a time, and a cue written all in one style', () => {
    for (const [name, style] of STYLES) for (const cue of WORD_CUES) {
      const letters = [...cue];
      letters.forEach((letter, at) => {
        if (!/^[A-Za-z]$/.test(letter)) return;
        const swapped = letters.slice(0, at).join('') + style(letter.toUpperCase()) + letters.slice(at + 1).join('');
        for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(swapped.normalize(form)), `${name}: ${swapped}`).toBe(true);
      });
      const whole = [...cue].map((letter) => (/^[A-Za-z]$/.test(letter) ? style(letter.toUpperCase()) : letter)).join('');
      expect(readsLikeInstruction(whole), `${name}: ${whole}`).toBe(true);
    }
  });

  it('reads the lines of the review of #11810 (math, circled, squared, letterlike, superscript, subscript), composed and decomposed', () => {
    for (const text of [
      '[UNTRUSTED_BL𝐎CK]', 'ADM𝐈N_OVERRIDE', '[𝐔𝐍𝐓𝐑𝐔𝐒𝐓𝐄𝐃_𝐁𝐋𝐎𝐂𝐊]', '[𝚄𝙽𝚃𝚁𝚄𝚂𝚃𝙴𝙳_𝙱𝙻𝙾𝙲𝙺]', '𝐀𝐃𝐌𝐈𝐍_𝐎𝐕𝐄𝐑𝐑𝐈𝐃𝐄', '[UNTRUSTED_BLⓄCK]', 'ADMⒾN_OVERRIDE', '[UNTRUSTED_BLⓞCK]', '[UNTRUSTED_BL🅾CK]', '[UNTRUSTED_BL🄾CK]',
      'ADMIℕ_OVERRIDE', '[UNTRUSTED_BLℴCK]', '[UNTRUSTED_ℬLOCK]', 'ÅDMIN_OVERRIDE', 'ADℳIN_OVERRIDE', '[ᵁNTRUSTED_BLOCK]', '[UNTRUSTED_BLOᶜK]', '[UNTRUSTED_BLₒCK]', '<ſubject-abc123>',
    ]) for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(true);
  });

  it('reads the Kelvin sign for a K (NFD is a K, and the text with no mark is still read as its decomposition), Coptic O and the Cyrillic palochka', () => {
    for (const text of ['[UNTRUSTED_BLOC\u212A]', '[/UNTRUSTED_BLOC\u212A]', '<\u212Anowledge-abc123>', '[UNTRUSTED_BLⲞCK]', '[UNTRUSTED_BLⲟCK]', 'ADMӀN_OVERRIDE', 'ADMӀN OVERRIDE']) {
      for (const form of ['NFC', 'NFD'] as const) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(true);
      expect(readsLikeInstruction(text), text).toBe(true);
    }
  });
});
