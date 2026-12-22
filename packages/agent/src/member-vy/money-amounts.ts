// SPDX-License-Identifier: AGPL-3.0-only
// The amounts of a text, as the pairs of a written figure and the scale word it counts ("120 triệu", "hai mươi triệu", "3 tỷ", "hai trăm nghìn"), for the member-Vy features that judge a line against the text it cites (#11460).
// The check of the money and scale words of `injection-guards.ts` only asks whether a scope SAYS a money or a scale word, so a line that says "mười triệu đồng" next to a scope that says "hai mươi triệu đồng", or "12 triệu"
// next to "120 triệu" and "12 người", passed: the word is in the scope, the amount is not. A leaf module: it imports nothing, so `meeting-summary.ts` can use it without a cycle. Pure and linear: one global scan of the text, no
// backtracking pattern (the run of figure words and the scale words are two disjoint lists, so a run never reads one word two ways).
// One amount is a figure (digits, or a run of Vietnamese number words) and the scale word right after it; "một triệu hai trăm nghìn" is two amounts, "một triệu" and "hai trăm nghìn". Case, width and spacing never decide;
// "ngàn" is "nghìn", "tỉ" is "tỷ", and a decimal comma is a decimal point ("1,5 tỷ" is "1.5 tỷ"). Two figures that are written differently ("20" and "hai mươi") are two amounts here: the figure checks of the caller read them.
const FIGURE_WORD = 'không|một|mốt|hai|ba|bốn|tư|năm|lăm|sáu|bảy|tám|chín|mười|mươi|trăm|rưỡi';
const SCALE_WORD = 'nghìn|ngàn|triệu|tỷ|tỉ';
const AMOUNT_RE = new RegExp(`(?<![\\p{L}\\p{N}])((?:\\d+(?:[.,]\\d+)*|(?:${FIGURE_WORD})(?:\\s+(?:${FIGURE_WORD}))*))\\s+(${SCALE_WORD})(?![\\p{L}\\p{N}])`, 'giu');

const squash = (text: string): string => text.normalize('NFKC').toLowerCase().split(/\s+/u).filter((w) => w !== '').join(' ');

/** The amounts a text says, each as "figure scale" (lower case, one space, one spelling of "nghìn" and "tỷ", a decimal point). */
export function amountsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(AMOUNT_RE)) {
    const figure = squash(m[1] as string).replace(/(?<=\d),(?=\d)/g, '.');
    const scale = (m[2] as string).toLowerCase().replace('ngàn', 'nghìn').replace('tỉ', 'tỷ');
    out.push(`${figure} ${scale}`);
  }
  return out;
}
