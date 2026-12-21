// SPDX-License-Identifier: AGPL-3.0-only
// Marks the words a meeting search matched, in the line it found. The server decides what matches (ludy_kernel.search_fold in SQL: lower case, Vietnamese marks and đ
// removed, every typed word a word prefix, all required); this only repeats that fold on the client to show which words of an already found line to mark, so a
// difference could at worst mark a word too many or too few and never change what was found.

// Invisible format characters (zero-width space and joiners, soft hyphen, BOM) that a copy-paste can leave inside a word.
const FORMAT = /\p{Cf}+/gu;

export function foldWord(word: string): string {
  if (typeof word !== 'string') return '';
  return word
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(FORMAT, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase();
}

export interface MarkedPart {
  text: string;
  mark: boolean;
}

// A word starts with a letter or digit and keeps the combining marks (decomposed Vietnamese, "họp") and invisible format characters that follow,
// so a word pasted in NFD stays one word.
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}\p{Cf}]*/gu;
// At most this many distinct typed words count (the server takes the first 8 typed words; a repeat adds nothing to mark).
const MAX_TYPED_WORDS = 8;
// A typed query is read only this far, so a pasted wall of text costs bounded work.
const MAX_TYPED_CHARS = 1_000;

function typedWords(typed: string): string[] {
  const wanted: string[] = [];
  for (const m of typed.slice(0, MAX_TYPED_CHARS).matchAll(WORD)) {
    const w = foldWord(m[0]);
    if (w === '' || wanted.includes(w)) continue;
    wanted.push(w);
    if (wanted.length === MAX_TYPED_WORDS) break;
  }
  return wanted;
}

// The line cut into runs, the words that start with a typed word marked (at most the first 8 distinct typed words count).
export function markMatches(line: string, typed: string): MarkedPart[] {
  const text = typeof line === 'string' ? line : '';
  const wanted = typeof typed === 'string' ? typedWords(typed) : [];
  if (wanted.length === 0 || text === '') return [{ text, mark: false }];
  const parts: MarkedPart[] = [];
  let at = 0;
  for (const m of text.matchAll(WORD)) {
    const start = m.index ?? 0;
    const folded = foldWord(m[0]);
    if (!wanted.some((w) => folded.startsWith(w))) continue;
    if (start > at) parts.push({ text: text.slice(at, start), mark: false });
    parts.push({ text: m[0], mark: true });
    at = start + m[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), mark: false });
  return parts;
}
