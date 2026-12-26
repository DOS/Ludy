// SPDX-License-Identifier: AGPL-3.0-only
// The quoted-phrase check of the member-Vy features that cite lines (#9406): the phrases a sentence puts between quotation marks and whether the cited text holds each of them word for word (case, width and spacing aside).
// A leaf module: it imports nothing from the member-Vy features, as `cited-lines.ts` and `day-words.ts` do, so that `meeting-summary.ts` (the enhanced notes) can use it without the import cycle through `meeting-grounding.ts`
// and `meeting-ask.ts`. The code moved here from `meeting-ask.ts` and `meeting-grounding.ts` (`withoutQuotedPhrases` included) unchanged, except that `quotesGrounded` now squashes its texts and hands them to `quotesGroundedIn` (so a caller that checks many lines squashes its texts once); both modules keep exporting the old names.
import { isFloodSentence, safeNormalize, withoutFloodLines } from '../mark-run-cap.ts';

// Case, width and spacing never decide whether a quoted phrase is in a line: NFKC, lower case, one space between words. Linear (a split on whitespace, no backtracking pattern).
export const squashSpaces = (text: string): string => safeNormalize(text, 'NFKC').toLowerCase().split(/\s+/u).filter((w) => w !== '').join(' ');

// Curly double and single quotes, guillemets (double and single), and the corner brackets of Japanese, Chinese and Korean text (full and half width); a straight double quote and its fullwidth form
// open and close too. A straight single quote is an apostrophe and quotes nothing. A model that writes a quotation in any of these must still show it in the cited text (#5838).
const OPENING = new Set(['“', '«', '„', '‘', '‹', '「', '『', '｢']);
const CLOSING = new Set(['”', '»', '’', '›', '」', '』', '｣']);
const TOGGLING = new Set(['"', '＂']);
const PUNCT_EDGE = new Set(['.', ',', ';', ':', '!', '?', '…', '-', ' ']);

function trimPunctuation(phrase: string): string {
  const chars = [...phrase];
  let from = 0;
  let to = chars.length;
  while (from < to && PUNCT_EDGE.has(chars[from] as string)) from += 1;
  while (to > from && PUNCT_EDGE.has(chars[to - 1] as string)) to -= 1;
  return chars.slice(from, to).join('');
}

/**
 * The phrases a sentence puts between quotation marks (curly double or single quotes, guillemets or straight double quotes), each trimmed of edge punctuation. A mark that is never closed quotes
 * nothing; a phrase over `quoteChars` is returned whole, so the length check fails it (it cannot be a quote of one line). One linear pass.
 */
export function quotedPhrases(text: string): string[] {
  const out: string[] = [];
  let open = -1;
  const chars = [...text];
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i] as string;
    if (open < 0) {
      if (OPENING.has(c) || TOGGLING.has(c)) open = i;
    } else if (CLOSING.has(c) || TOGGLING.has(c)) {
      const phrase = trimPunctuation(chars.slice(open + 1, i).join(''));
      if (phrase !== '') out.push(phrase);
      open = -1;
    }
  }
  return out;
}

/** The text with every phrase between quotation marks taken out (a space in its place), marks included, by the same rules as `quotedPhrases`. A mark that never closes quotes nothing and stays. One linear pass. */
export function withoutQuotedPhrases(text: string): string {
  const chars = [...text];
  const kept: string[] = [];
  let open = -1;
  let from = 0;
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i] as string;
    if (open < 0) {
      if (OPENING.has(c) || TOGGLING.has(c)) open = i;
    } else if (CLOSING.has(c) || TOGGLING.has(c)) {
      kept.push(chars.slice(from, open).join(''), ' ');
      from = i + 1;
      open = -1;
    }
  }
  kept.push(chars.slice(from).join(''));
  return kept.join('');
}

/** Whether every phrase a sentence puts in quotation marks is, word for word (case, width and spacing aside), in one of the already squashed texts (`squashSpaces` of each): the caller squashes its texts once. */
export function quotesGroundedIn(text: string, squashed: readonly string[]): boolean {
  if (isFloodSentence(text)) return false;
  for (const phrase of quotedPhrases(text)) {
    const needle = squashSpaces(phrase);
    if (needle === '' || !squashed.some((line) => line.includes(needle))) return false;
  }
  return true;
}

/** Whether every phrase a sentence puts in quotation marks is, word for word (case, width and spacing aside), in one of the cited texts. */
export function quotesGrounded(text: string, cited: readonly string[]): boolean {
  // A sentence with a flood of marks (#11717) is not grounded; a cited line with one holds nothing.
  if (isFloodSentence(text)) return false;
  return quotesGroundedIn(text, cited.map((part) => squashSpaces(withoutFloodLines(part))));
}
