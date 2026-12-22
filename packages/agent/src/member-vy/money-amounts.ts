// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a text, as the pairs of a written figure and the scale word it counts ("120 triệu", "hai mươi triệu", "3 tỷ", "hai trăm nghìn"), for the member-Vy features that judge a line against the text it cites (#11460).
// The check of the money and scale words of `injection-guards.ts` only asks whether a scope SAYS a money or a scale word, so a line that says "mười triệu đồng" next to a scope that says "hai mươi triệu đồng", or "12 triệu"
// next to "120 triệu" and "12 người", passed: the word is in the scope, the amount is not. A leaf module: it imports nothing, so `meeting-summary.ts` can use it without a cycle. Pure and linear: the text is cut once into tokens (NFKC, lower case: a word, a figure in digits, or one mark) and the tokens are walked once, so a long run of figure words or
// of digits and dots that no scale word follows is read once and never again from each of its words.
// One amount is a figure (digits, or a run of Vietnamese number words) and the scale word right after it; "một triệu hai trăm nghìn" is two amounts, "một triệu" and "hai trăm nghìn". Case, width, spacing and a hyphen or a comma between the figure and the scale word never decide ("12triệu", "12-triệu", "12, triệu", full-width digits, decomposed letters);
// "ngàn" is "nghìn", "tỉ" is "tỷ", and a decimal comma is a decimal point ("1,5 tỷ" is "1.5 tỷ"). Two figures that are written differently ("20" and "hai mươi") are two amounts here: the figure checks of the caller read them.
const FIGURE_WORDS: ReadonlySet<string> = new Set(['không', 'một', 'mốt', 'hai', 'ba', 'bốn', 'tư', 'năm', 'lăm', 'sáu', 'bảy', 'tám', 'chín', 'mười', 'mươi', 'trăm', 'rưỡi']);
const SCALE_WORDS: Readonly<Record<string, string>> = { nghìn: 'nghìn', ngàn: 'nghìn', triệu: 'triệu', tỷ: 'tỷ', tỉ: 'tỷ' };
// A word (letters and their marks), a figure in digits (with its decimal or group marks, "1,5", "120.000"), or one other character. The three are disjoint at their first character and a match never reaches back, so the scan is linear.
const TOKEN_RE = /[\p{L}\p{M}]+|\p{Nd}+(?:[.,]\p{Nd}+)*|\S/gu;
// The marks that may stand between a figure and its scale word: "12-triệu", "12, triệu".
const JOINING: ReadonlySet<string> = new Set(['-', '–', ',']);

/** The amounts a text says, each as "figure scale" (lower case, one space, one spelling of "nghìn" and "tỷ", a decimal point). */
export function amountsIn(text: string): string[] {
  const out: string[] = [];
  // The run of figure tokens read so far: either one figure in digits or words of numbers, never both.
  let run: string[] = [];
  let digits = false;
  let joined = false;
  for (const m of text.normalize('NFKC').toLowerCase().matchAll(TOKEN_RE)) {
    const token = m[0];
    if (/^\p{Nd}/u.test(token)) {
      run = [token.replace(/(?<=\d)[,](?=\d)/g, '.')];
      digits = true;
      joined = false;
    } else if (FIGURE_WORDS.has(token)) {
      if (digits) run = [];
      run.push(token);
      digits = false;
      joined = false;
    } else if (SCALE_WORDS[token] !== undefined && run.length > 0) {
      out.push(`${run.join(' ')} ${SCALE_WORDS[token]}`);
      run = [];
      digits = false;
      joined = false;
    } else if (JOINING.has(token) && run.length > 0 && !joined) {
      joined = true;
    } else {
      run = [];
      digits = false;
      joined = false;
    }
  }
  return out;
}
