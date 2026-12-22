// SPDX-License-Identifier: AGPL-3.0-only
// Text that moved to another line in a translation (meetings, #7155), a check of the member's Vy translating a meeting summary or transcript (meeting-translation.ts). The model's answer is mapped back
// to the source by its number `n` alone and each answer is checked against the line it was assigned to, so two answers whose `n` were swapped (a speaker who disagrees now agrees), or one `n` that
// holds two lines while the next comes back empty, pass whenever the moved text holds no figure (a figure the line does not hold is already refused) and no name (only a warning). This looks across
// the segments of one call, on what code can read on both sides of a vi/en pair: the names, the terminal punctuation (? ! or other) and the length. It only ever REFUSES, by the caller's own refusal
// (code MISSING, so a transcript line is sent again on the next run): a warning keeps the text, and the text may be another speaker's, which is the failure.
//   1. A name moved: an answer holds a name that its own source lacks but another line of the call holds as a name.
//   2. A pair swapped (adjacent lines): the swapped pairing fits better than the straight one on at least two of the three features and worse on none.
//   3. A line merged: an answer of at least 80 characters and 2.2 times its source, while the next answer is missing or empty (the model put two lines in one `n`).
// What it cannot see: two short lines with no name, no question mark and a similar length that trade places. Nothing deterministic tells them apart; the answer to that is Plan B of #7155 (the
// model echoes the start of each source line). Linear scans over the segments and their words; the text is a model's, so no pattern here runs more than linearly on it.
import { KNOWN_WORDS, midSentenceCapitals, norm, wordsOf } from '../added-names.ts';
import { safeNormalize } from '../mark-run-cap.ts';

/** What the check reads of a checked segment. */
export interface OrderAnswer {
  text: string;
  state: string;
  codes: readonly string[];
}

// The length feature is read only between lines that are long enough to tell apart: the sources at least this long, one at least twice the other, and the answers crossing by at least 1.5.
const MIN_FEATURE_LENGTH = 25;
const SOURCE_RATIO = 2;
const CROSS_RATIO = 1.5;
// A merged answer: at least this long and this many times its own source.
const MERGED_MIN_LENGTH = 80;
const MERGED_RATIO = 2.2;

// A word with its case and marks folded (Hùng and HUNG are one name), so a translation that writes a name without its diacritics does not look like another name.
const fold = (word: string): string => safeNormalize(norm(word), 'NFD').replace(/\p{M}+/gu, '').replace(/đ/g, 'd');
const nameSet = (text: string): Set<string> => {
  const out = new Set<string>();
  for (const word of midSentenceCapitals(text)) if (!KNOWN_WORDS.has(norm(word))) out.add(fold(word));
  return out;
};
const wordSet = (text: string): Set<string> => new Set(wordsOf(text).map(fold));

// How a text ends: a question, an exclamation or anything else, read past closing quotes and brackets (NFKC, so a full-width question mark counts).
const CLOSER = /^[\p{Pe}\p{Pf}"'*_\s]$/u;
function ending(text: string): '?' | '!' | '.' {
  const plain = safeNormalize(text, 'NFKC');
  let at = plain.length - 1;
  while (at >= 0 && CLOSER.test(plain.charAt(at))) at -= 1;
  const last = plain.charAt(at);
  return last === '?' ? '?' : last === '!' ? '!' : '.';
}

type Fit = 'swapped' | 'straight' | 'none';
const fit = (straight: number, swapped: number): Fit => (swapped > straight ? 'swapped' : swapped < straight ? 'straight' : 'none');
const hit = (a: string, b: string): number => (a === b ? 1 : 0);
const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let n = 0;
  for (const word of a) if (b.has(word)) n += 1;
  return n;
};

// Which pairing the endings fit, for two lines that end differently: the sources' endings against the answers' endings, straight or crossed.
function punctuationFit(first: string, second: string, answerFirst: string, answerSecond: string): Fit {
  const s1 = ending(first);
  const s2 = ending(second);
  if (s1 === s2) return 'none';
  const a1 = ending(answerFirst);
  const a2 = ending(answerSecond);
  return fit(hit(a1, s1) + hit(a2, s2), hit(a1, s2) + hit(a2, s1));
}

// Which pairing the lengths fit, for two long lines of clearly different length: the longer source should keep the clearly longer answer.
function lengthFit(first: string, second: string, answerFirst: string, answerSecond: string): Fit {
  const l1 = first.trim().length;
  const l2 = second.trim().length;
  if (Math.min(l1, l2) < MIN_FEATURE_LENGTH || Math.max(l1, l2) < SOURCE_RATIO * Math.min(l1, l2)) return 'none';
  const a1 = answerFirst.trim().length;
  const a2 = answerSecond.trim().length;
  const [atLonger, atShorter] = l1 > l2 ? [a1, a2] : [a2, a1];
  if (atLonger >= CROSS_RATIO * atShorter) return 'straight';
  if (atShorter >= CROSS_RATIO * atLonger) return 'swapped';
  return 'none';
}

const isEmptyAnswer = (answer: OrderAnswer): boolean => answer.state === 'refused' && (answer.codes.includes('MISSING') || answer.codes.includes('EMPTY'));

/**
 * The answers of one call with the ones that may hold another line's text refused: `refuse` makes the refusal of an answer (the caller's own, so its shape and code are the caller's). The
 * sources and the answers are in the same order, one answer to a source; an answer already refused is left as it is.
 */
export function refuseMoved<T extends OrderAnswer>(source: ReadonlyArray<{ text: string }>, answers: readonly T[], refuse: (answer: T) => T): T[] {
  const usable = (i: number): boolean => answers[i] !== undefined && (answers[i] as T).state !== 'refused';
  const words = source.map((s) => wordSet(s.text));
  const sourceNames = source.map((s) => nameSet(s.text));
  const answerNames = answers.map((a) => (a.state === 'refused' ? new Set<string>() : nameSet(a.text)));
  const moved = new Set<number>();

  // 1. A name the answer's own source lacks but another line's names hold.
  for (let i = 0; i < answers.length; i += 1) {
    if (!usable(i)) continue;
    for (const name of answerNames[i] as Set<string>) {
      if ((words[i] as Set<string>).has(name)) continue;
      if (sourceNames.some((names, j) => j !== i && names.has(name))) moved.add(i);
    }
  }

  for (let i = 0; i + 1 < answers.length; i += 1) {
    const first = source[i] as { text: string };
    const second = source[i + 1] as { text: string };
    const here = answers[i] as T;
    const next = answers[i + 1] as T;
    // 2. Two adjacent answers whose texts fit each other's sources better than their own.
    if (usable(i) && usable(i + 1)) {
      const fits = [
        punctuationFit(first.text, second.text, here.text, next.text),
        lengthFit(first.text, second.text, here.text, next.text),
        fit(
          shared(answerNames[i] as Set<string>, sourceNames[i] as Set<string>) + shared(answerNames[i + 1] as Set<string>, sourceNames[i + 1] as Set<string>),
          shared(answerNames[i] as Set<string>, sourceNames[i + 1] as Set<string>) + shared(answerNames[i + 1] as Set<string>, sourceNames[i] as Set<string>),
        ),
      ];
      if (fits.filter((f) => f === 'swapped').length >= 2 && !fits.includes('straight')) {
        moved.add(i);
        moved.add(i + 1);
      }
    }
    // 3. An answer that is far longer than its own source while the next one is missing: two lines in one `n`.
    const length = here.text.trim().length;
    if (usable(i) && isEmptyAnswer(next) && length >= MERGED_MIN_LENGTH && length >= MERGED_RATIO * first.text.trim().length) moved.add(i);
  }

  return answers.map((answer, i) => (moved.has(i) ? refuse(answer) : answer));
}
