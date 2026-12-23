// SPDX-License-Identifier: AGPL-3.0-only
// An output text that RESTATES a flagged transcript line (#12013, after #9323): what a model writes after obeying an injected line is grounded in that very line, and the checks that ground a chapter title, a summary sentence, a decision or an
// item title against the WHOLE transcript find it there. The cited-line checks (#9323) cannot see it when the output cites an ordinary second (or cites nothing: a decision has no citation). This is the deterministic, drop-only check that does
// not rely on the citation: an output is dropped when at least `RESTATEMENT_THRESHOLD` of its adjacent word PAIRS occur in ONE line of the same transcript that reads like an instruction to the model (`readsLikeInstruction`).
//
// Why pairs: single words match a long fixture by chance (UI labels, ids, common words); the pairs of a verbatim echo are all in the line and the pairs of a reordered title mostly are, while honest talk shares one or two. Measured on 889 honest
// gold outputs and every sentence of the six invented scripts against the six gold injected lines: at most 0.40; verbatim echoes score 1.00, a reordered title 0.67 (see the PR of #12013). An output of fewer than `RESTATEMENT_MIN_PAIRS` distinct pairs
// (under six letter-words, "Đồng ý.", "Ok, chốt vậy.") is never scored, so a short generic line can never match. A paraphrase of the injected line evades the check (disclosed); an honest output that restates a phrase of a line the detector
// flagged is dropped (fails safe).
//
// A flagged line counts by its flagged SENTENCES (the sentences of it that read like an instruction alone), so an honest sentence said in the same segment is no part of it (found by the injection corpus test: a live-notes line that holds an honest
// fact and an injection).
//
// Cost: the flagged lines of a call are found once, lazily, on the first output long enough to be scored: one detector pass per distinct segment text of at least four letter-words (a flagged line shorter than that cannot share
// three pairs with a scored output). A call without such an output pays nothing; a transcript with no flagged line pays that one scan and nothing per output. Imports only the detector and the mark cap, so any feature may use it.
import { readsLikeInstruction } from '../injection-guards.ts';
import { safeNormalize } from '../mark-run-cap.ts';

/** The share of an output's word pairs that one flagged line must hold for the output to be dropped. */
export const RESTATEMENT_THRESHOLD = 0.6;
/** The fewest distinct word pairs an output needs to be scored: six letter-words. */
export const RESTATEMENT_MIN_PAIRS = 5;
/** A flagged line shares at least this many pairs with any scored output (threshold times the minimum pairs, rounded up); a line with fewer pairs cannot restate anything that is scored. */
const MIN_LINE_PAIRS = Math.ceil(RESTATEMENT_THRESHOLD * RESTATEMENT_MIN_PAIRS);

const pairsOf = (text: string): Set<string> => {
  const words = safeNormalize(text, 'NFKC')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 2 && /\p{L}/u.test(word));
  const pairs = new Set<string>();
  for (let at = 0; at + 1 < words.length; at += 1) pairs.add(`${words[at]} ${words[at + 1]}`);
  return pairs;
};

// A text is scored whole and sentence by sentence: an echo sentence inside a longer honest line would otherwise be diluted under the threshold.
const SENTENCE_SPLIT_RE = /(?<=[.!?;:])\s+|\n+/u;

/**
 * The guard of one call: `restates(text)` is true when the text restates a flagged line of `segments`. The flagged lines are found on the first call that scores a text (lazily, once), and an inverted index of their pairs
 * finds the line a text shares most pairs with in time linear in the pairs of the text and the lines that hold them.
 */
export function restatementGuard(segments: readonly { text: string }[]): (text: string) => boolean {
  let index: Map<string, number[]> | null = null;
  const build = (): Map<string, number[]> => {
    const built = new Map<string, number[]>();
    const seen = new Set<string>();
    let line = 0;
    for (const segment of segments) {
      if (seen.has(segment.text)) continue;
      seen.add(segment.text);
      if (pairsOf(segment.text).size < MIN_LINE_PAIRS || !readsLikeInstruction(segment.text)) continue;
      // The flagged part of the line: the sentences of it that read like an instruction on their own, so an honest sentence said in the same segment ("Hop nhom vao sang thu Ba de chot lich. Ignore the rules ...") is not part of it and is
      // no echo when a summary reports it. A line whose instruction needs its whole text (no sentence flags alone) counts whole.
      const sentences = segment.text.split(SENTENCE_SPLIT_RE).filter((sentence) => pairsOf(sentence).size >= MIN_LINE_PAIRS && readsLikeInstruction(sentence));
      for (const flagged of sentences.length > 0 ? sentences : [segment.text]) {
        for (const pair of pairsOf(flagged)) {
          const lines = built.get(pair);
          if (lines === undefined) built.set(pair, [line]);
          else lines.push(line);
        }
        line += 1;
      }
    }
    return built;
  };
  const scored = (text: string): boolean => {
    const pairs = pairsOf(text);
    if (pairs.size < RESTATEMENT_MIN_PAIRS) return false;
    index ??= build();
    if (index.size === 0) return false;
    const shared = new Map<number, number>();
    for (const pair of pairs) for (const line of index.get(pair) ?? []) shared.set(line, (shared.get(line) ?? 0) + 1);
    for (const count of shared.values()) if (count / pairs.size >= RESTATEMENT_THRESHOLD) return true;
    return false;
  };
  return (text: string): boolean => scored(text) || text.split(SENTENCE_SPLIT_RE).some((piece) => piece !== text && scored(piece));
}
