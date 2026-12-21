// SPDX-License-Identifier: AGPL-3.0-only
// Counting a tracked word or phrase in a line of a transcript (#4818): pure, no database. A phrase is found as whole words, ignoring case, with punctuation counted as a space ("hợp, đồng" reads as
// "hợp đồng"). Marks follow what the owner typed: a term with a Vietnamese mark or the letter đ ("giá", "hợp đồng") is found with its marks only, so "giá" does not count "già", "giả" or "gia đình";
// a term typed with none ("gia", "hop dong") is found whatever the marks of the line, since the person asked for the plain spelling.
import { plainName } from './plain-name.ts';

// Whitespace controls separate words instead of gluing adjacent tokens together.
const CONTROL_WHITESPACE_RE = /[\t\n\v\f\r\u0085]+/gu;
// Lone UTF-16 surrogates, remaining C0/C1 controls, and invisible/zero-width/format characters are stripped before tokenizing so they cannot split words.
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const INVISIBLE_CONTROL_RE = /[\p{Cc}\p{Cf}\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/gu;
// A word token starts with a letter or number and keeps any trailing/internal combining marks (\p{M}) so non-precomposed marks stay attached to their word while stray marks on punctuation are ignored.
const WORD_TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;

function sanitizeTrackerText(text: string): string {
  return text.replace(CONTROL_WHITESPACE_RE, ' ').replace(LONE_SURROGATE_RE, '').replace(INVISIBLE_CONTROL_RE, '');
}

function wordTokens(text: string): string[] {
  return text.match(WORD_TOKEN_RE) ?? [];
}

const spacedWords = (text: string): string => ` ${wordTokens(text).join(' ')} `;

/** The words of a line in the two spellings a term may be looked for in: with its marks (lower case, Unicode form C) and without. A space at each end of both, so a whole word can be looked for with its spaces. */
export function lineWords(text: string): { strict: string; loose: string } {
  const cleaned = sanitizeTrackerText(text);
  return { strict: spacedWords(cleaned.normalize('NFC').toLowerCase()), loose: spacedWords(plainName(cleaned)) };
}

/** True when any word token of the term carries a Vietnamese mark or the letter đ, so it is found with its marks. */
export function hasMarks(term: string): boolean {
  const tokens = wordTokens(sanitizeTrackerText(term).normalize('NFC'));
  return tokens.some((token) => /[\p{M}đĐ]/u.test(token.normalize('NFD')));
}

export interface Needle {
  needle: string;
  // True when the term was typed without marks: it is looked for in the line without its marks too.
  loose: boolean;
}

/** The needle of a term: its words with a space at each end, or null when it has no word left (a term is a tracked word, so this is a guard only). */
export function needleOf(term: string): Needle | null {
  const cleaned = sanitizeTrackerText(term);
  const loose = !hasMarks(cleaned);
  const words = wordTokens(loose ? plainName(cleaned) : cleaned.normalize('NFC').toLowerCase()).join(' ');
  return words === '' ? null : { needle: ` ${words} `, loose };
}

/** How many times the needle occurs in a line; two hits may share the space between them ("a a" holds the word "a" twice). */
export function countNeedle(line: { strict: string; loose: string }, target: Needle): number {
  const words = target?.loose ? line?.loose : line?.strict;
  if (
    typeof words !== 'string' ||
    typeof target?.needle !== 'string' ||
    target.needle.length < 2 ||
    target.needle.trim() === '' ||
    words.length < target.needle.length
  ) {
    return 0;
  }
  const step = Math.max(1, target.needle.length - 1);
  let count = 0;
  let from = 0;
  for (;;) {
    const at = words.indexOf(target.needle, from);
    if (at === -1) return count;
    count += 1;
    // The closing space of this hit may open the next one; always advance by at least 1.
    from = at + step;
  }
}
