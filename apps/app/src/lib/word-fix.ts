// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190): what word the recorder just fixed on a line. Two texts of one line that differ in exactly one whitespace-separated word (the rest of the line is the same, before and after) give the word as it was
// and as it is, with the punctuation around it set aside ("Crôp," is the word "Crôp"). Anything else (two words changed, a word added or taken out, nothing changed) offers nothing: the offer is for one misheard word.
import { TRANSCRIPT_WORD_MAX } from '@ludy/kernel-contract';

const EDGE = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}]+$/gu;
const words = (text: string): string[] => text.normalize('NFC').split(/\s+/u).filter((w) => w !== '');
const bare = (word: string): string => word.replace(EDGE, '');

export interface WordFix {
  from: string;
  to: string;
}

/** The one word that differs between a line before and after the recorder's fix, or null when it is not exactly one word. */
export function changedWord(before: string, after: string): WordFix | null {
  const a = words(before);
  const b = words(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  if (endA - start !== 1 || endB - start !== 1) return null;
  const from = bare(a[start] as string);
  const to = bare(b[start] as string);
  if (from === '' || to === '' || from === to) return null;
  if (from.length > TRANSCRIPT_WORD_MAX || to.length > TRANSCRIPT_WORD_MAX) return null;
  return { from, to };
}
