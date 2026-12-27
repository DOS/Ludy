// SPDX-License-Identifier: AGPL-3.0-only
// Shared helper for the minutes-reading features that pass raw and sent-form texts into `factsHeldBack` (#9110).
import { MEETING_FACT_RAW_CHARS_MAX, cutUtf16, factsHeldBack, holdsContactDetail } from '@ludy/kernel-contract';

export interface MinuteFact {
  readonly raw: string;
  readonly shown: string;
  /** Optional caller-side pre-hold flag (for example when sanitized untruncated text already holds a contact detail). */
  readonly alsoHeld?: boolean;
}

/**
 * Which of `facts` hold a contact detail alone or across neighbours, judging both the raw text (bounded at
 * `MEETING_FACT_RAW_CHARS_MAX` for neighbour joins, with full-length single-fact contact checks when `raw` exceeds that cap)
 * and the exact per-index sent-form `shown` text. Leading-space separation keeps ordinary Vietnamese/English sentence
 * boundaries ("Đã chốt xong." + "Ai phụ trách?") from gluing into false domains while trimmed, spaced, and whole-sequence
 * passes still hold every split contact. Pure, linear.
 */
export function minuteFactsHeldBack(facts: readonly MinuteFact[]): boolean[] {
  if (facts.length === 0) return [];
  const rawTexts: string[] = [];
  const alsoHeld: boolean[] = [];
  let hasAlsoHeld = false;

  for (const fact of facts) {
    const raw = cutUtf16(fact.raw, MEETING_FACT_RAW_CHARS_MAX);
    // Match `heldInSentSequence` / `sentInRounds`: a leading space prevents the pre-#9138 glued floor from joining a trailing
    // sentence period onto a capitalised Vietnamese/English word ("xong.Ai"), while `trimmed` and `holdSentSequence` still catch real splits.
    rawTexts.push(raw === '' ? '' : ` ${raw}`);

    let extra = fact.alsoHeld === true;
    // If raw exceeded MEETING_FACT_RAW_CHARS_MAX, check the untruncated raw string alone so truncation cannot hide a trailing contact detail.
    if (!extra && fact.raw.length > MEETING_FACT_RAW_CHARS_MAX) {
      extra = holdsContactDetail(fact.raw) || holdsContactDetail(fact.raw.normalize('NFKC'));
    }
    alsoHeld.push(extra);
    if (extra) hasAlsoHeld = true;
  }

  return factsHeldBack(
    rawTexts,
    {},
    {
      ...(hasAlsoHeld ? { alsoHeld } : {}),
      shown: (_text, index) => facts[index]?.shown ?? '',
    },
  );
}
