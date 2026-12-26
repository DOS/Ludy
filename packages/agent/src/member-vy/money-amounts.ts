// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a text, as the pairs of a written figure and the scale word it counts ("120 triệu", "hai mươi triệu", "3 tỷ", "hai trăm nghìn"), for the member-Vy features that judge a line against the text it cites (#11460).
// The check of the money and scale words of `injection-guards.ts` only asks whether a scope SAYS a money or a scale word, so a line that says "mười triệu đồng" next to a scope that says "hai mươi triệu đồng", or "12 triệu"
// next to "120 triệu" and "12 người", passed: the word is in the scope, the amount is not. A leaf module: it imports nothing, so `meeting-summary.ts` can use it without a cycle. Pure and linear: the text is cut once into tokens (NFKC, lower case, the default-ignorable characters removed: a word, a figure in digits, a run of combining marks, or one other mark) and the tokens are walked once, so a long run of figure words or
// of digits and dots that no scale word follows is read once and never again from each of its words.
// One amount is a figure (digits, or a run of Vietnamese number words) and the scale word right after it; "một triệu hai trăm nghìn" is two amounts, "một triệu" and "hai trăm nghìn". Case, width, spacing, invisible characters and marks never decide, and a hyphen that touches both the figure and the scale word may stand between them ("12triệu", "12-triệu", full-width digits, decomposed letters, "triệu" with a combining mark or a variation selector after it);
// "ngàn" is "nghìn", "tỉ" is "tỷ", and a decimal comma is a decimal point ("1,5 tỷ" is "1.5 tỷ"). Two figures that are written differently ("20" and "hai mươi") are two amounts here: the figure checks of the caller read them.
import { safeNormalize } from '../mark-run-cap.ts';
const FIGURE_WORDS: ReadonlySet<string> = new Set(['không', 'một', 'mốt', 'hai', 'ba', 'bốn', 'tư', 'năm', 'lăm', 'sáu', 'bảy', 'tám', 'chín', 'mười', 'mươi', 'trăm', 'rưỡi']);
// "năm" is the year and the digit five. After a word that says "every" or "in" ("mỗi năm hai triệu", "hằng năm ba trăm triệu", "cả năm hai triệu", "trong năm mười triệu") and after "một" ("một năm hai triệu") it is the year, and the figure
// of the amount starts after it. Only that: a range ("ba bốn triệu", "năm sáu triệu") and a colloquial number ("hai mốt triệu", "ba lăm triệu") stay one figure, read the same on both sides, so the upper part of one is no amount of its own.
// "năm mươi", "năm trăm", "hai năm hai triệu" and the like stay one run too (fail closed: the line that says the amount alone is dropped).
const YEAR_CONTEXT: ReadonlySet<string> = new Set(['mỗi', 'hằng', 'hàng', 'cả', 'trong', 'mọi']);
const FIGURE_AFTER_YEAR: ReadonlySet<string> = new Set(['một', 'mốt', 'hai', 'ba', 'bốn', 'tư', 'năm', 'lăm', 'sáu', 'bảy', 'tám', 'chín', 'mười']);
const SCALE_WORDS: ReadonlyMap<string, string> = new Map([['nghìn', 'nghìn'], ['ngàn', 'nghìn'], ['triệu', 'triệu'], ['tỷ', 'tỷ'], ['tỉ', 'tỷ']]);
// A scale word with a combining mark added to it ("nghìn" and U+0331 composes to "nghìṉ"): the same base letters, the word's own marks all there in order, and nothing else but marks that are no Vietnamese vowel or tone mark
// (U+0300, U+0301, U+0302, U+0303, U+0306, U+0309, U+031B, U+0323). Another word that merely shares the letters is none: "tỉnh", "tí", and "ngần" ("ngàn" is in it, in order, with the circumflex of the vowel beside).
const MARKS = /\p{M}/gu;
const VIETNAMESE_MARKS: ReadonlySet<string> = new Set(['\u0300', '\u0301', '\u0302', '\u0303', '\u0306', '\u0309', '\u031B', '\u0323']);
const SCALE_FORMS: ReadonlyArray<readonly [string, string, string]> = [...SCALE_WORDS].map(([word, scale]) => [safeNormalize(word, 'NFD'), safeNormalize(word, 'NFD').replace(MARKS, ''), scale] as const);
// Whether `form` is in `hay` in order and every other character of `hay` is a mark that is no Vietnamese vowel or tone mark.
const onlyHarmlessMarksAdded = (form: string, hay: string): boolean => {
  let at = 0;
  for (const c of hay) {
    if (at < form.length && c === form[at]) at += 1;
    else if (VIETNAMESE_MARKS.has(c) || !/^\p{M}$/u.test(c)) return false;
  }
  return at === form.length;
};
function scaleOf(token: string): string | undefined {
  const exact = SCALE_WORDS.get(token);
  if (exact !== undefined) return exact;
  if (token.length > 12) return undefined;
  const decomposed = safeNormalize(token, 'NFD');
  const bases = decomposed.replace(MARKS, '');
  for (const [form, base, scale] of SCALE_FORMS) if (base === bases && onlyHarmlessMarksAdded(form, decomposed)) return scale;
  return undefined;
}
// Invisible characters (joiners, variation selectors, the combining grapheme joiner, tag characters, soft hyphen and the like) are no part of a word: text that carries one is read as the text without it.
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
// The ones that draw as a blank (Hangul fillers and the half-width one) are a space, not nothing: "1\u31642 triệu" is two figures and "12 triệu\u3164đồng" two words.
const BLANK_FILLERS = /[\u115F\u1160\u3164\uFFA0]/g;
// A word (letters), a figure in digits (with its decimal or group marks, "1,5", "120.000"), a run of combining marks, or one other character. The four are disjoint at their first character and a match never reaches back, so the scan is
// linear. A combining mark that stays after the NFKC composition ("triệu" and U+0307) is no part of the word before it and no break in a figure or a scale word: it is skipped.
const TOKEN_RE = /\p{L}+|\p{Nd}+(?:[.,]\p{Nd}+)*|\p{M}+|\S/gu;
// The only marks that may stand between a figure and its scale word (a hyphen, a dash or a minus sign), and only when one touches both: "12-triệu". A comma does not ("Tháng 12, triệu người dùng" says no amount).
const HYPHENS: ReadonlySet<string> = new Set(['-', '\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2212']);

/** The amounts a text says, each as "figure scale" (lower case, one space, one spelling of "nghìn" and "tỷ", a decimal point). */
export function amountsIn(text: string): string[] {
  const out: string[] = [];
  // The run of figure tokens read so far: either one figure in digits or words of numbers, never both.
  let run: string[] = [];
  let digits = false;
  // Where a hyphen that touches the end of the run stops, or -1: the scale word must start right there.
  let hyphenEnd = -1;
  let runEnd = -1;
  // The word before the run, and the one before the token in hand: a year word is told by what stands in front of it.
  let runPrev = '';
  let previous = '';
  for (const m of safeNormalize(text, 'NFKC').replace(BLANK_FILLERS, ' ').replace(IGNORABLE, '').toLowerCase().matchAll(TOKEN_RE)) {
    const token = m[0];
    const at = m.index as number;
    if (/^\p{M}/u.test(token)) continue;
    const before = previous;
    previous = token;
    if (/^\p{Nd}/u.test(token)) {
      run = [token.replace(/(?<=\d)[,](?=\d)/g, '.')];
      digits = true;
      hyphenEnd = -1;
      runEnd = at + token.length;
    } else if (FIGURE_WORDS.has(token)) {
      const yearBefore = (run.length === 1 && run[0] === 'năm' && YEAR_CONTEXT.has(runPrev)) || (run.length === 2 && run[0] === 'một' && run[1] === 'năm');
      if (digits || (yearBefore && FIGURE_AFTER_YEAR.has(token))) run = [];
      if (run.length === 0) runPrev = before;
      run.push(token);
      digits = false;
      hyphenEnd = -1;
      runEnd = at + token.length;
    } else if (run.length > 0 && (hyphenEnd === -1 || at === hyphenEnd) && scaleOf(token) !== undefined) {
      out.push(`${run.join(' ')} ${scaleOf(token) as string}`);
      run = [];
      digits = false;
      hyphenEnd = -1;
    } else if (HYPHENS.has(token) && run.length > 0 && hyphenEnd === -1 && at === runEnd) {
      hyphenEnd = at + token.length;
    } else {
      run = [];
      digits = false;
      hyphenEnd = -1;
    }
  }
  return out;
}
