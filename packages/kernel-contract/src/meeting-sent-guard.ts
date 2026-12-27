// SPDX-License-Identifier: AGPL-3.0-only
// The sent-sequence guard (#9110): reads the exact list of texts a feature is about to send to the model (in the order sent) and flags every text that makes a contact detail alone or with neighbours
// (two, three, four or more, or nested layers), leaving blank entries unflagged so optional empty fields (owner, due text, empty summary) do not drop an item. Pure, linear, Hermes-safe.
import { factFlat, factsHeldBack } from './meeting-fact-guard.ts';

const wholeFlat = (value: string): string => factFlat(value, Number.MAX_SAFE_INTEGER);

/**
 * Which of `texts` (in the order the model will read them) hold a contact detail alone or joined with neighbours (across any number of pieces and nested layers via `factsHeldBack`'s whole-sequence phase).
 * Blank strings (`factFlat` empty) return `false` so optional empty fields stay unflagged. Non-array inputs return `[]`; non-string entries fail closed (`true`).
 */
export function heldInSentSequence(texts: readonly string[]): boolean[] {
  if (!Array.isArray(texts)) return [];
  const held = Array.from({ length: texts.length }, () => false);
  const live: number[] = [];
  for (let index = 0; index < texts.length; index += 1) {
    const value = texts[index];
    if (typeof value !== 'string') {
      held[index] = true;
      continue;
    }
    if (wholeFlat(value) !== '') live.push(index);
  }
  if (live.length === 0) return held;
  // Prefix each live text with a leading space (matching `sentInRounds`) so the pre-#9138 `raw` floor does not glue ordinary sentence boundaries ("Đã chốt xong." + "Ai phụ trách?" -> "xong.Ai"),
  // while `trimmed`, `spaced`, and `holdSentSequence` still catch every real split contact detail across 2, 3, 4+, and nested layers.
  const flagged = factsHeldBack(
    live.map((index) => ` ${texts[index] as string}`),
    {},
    { shown: wholeFlat },
  );
  for (let i = 0; i < live.length; i += 1) {
    if (flagged[i] === true) held[live[i] as number] = true;
  }
  return held;
}
