// SPDX-License-Identifier: AGPL-3.0-only
// Which facts of one meeting's published minutes may go to the model, for the features that read a meeting's lines in this module (deal minutes, quote check, portal update; #9110). Each reads its facts
// one by one, so a phone number or an email address broken over two or three of them ("Gọi 0901" and "234 567", "lan@" and "example.com") is held by none alone but reads as one in the prompt. The rule is
// the shared one of the contract (`factsHeldBack`, #9072): this file only gives it the raw text of each fact (what the model would be given is cut from it) and checks the shown text as well.
import { cutUtf16, factsHeldBack, MEETING_FACT_RAW_CHARS_MAX } from '@ludy/kernel-contract';

/** A fact of the minutes: the text as stored and the text as it would be shown to the model (cut from it, never blank). */
export interface MinuteFact {
  raw: string;
  shown: string;
}

/**
 * Which facts to keep from the model, in the order the model is given them (same length as the facts; true is held back): a fact that holds a contact detail alone, read as stored (to
 * MEETING_FACT_RAW_CHARS_MAX) and as shown, and the facts that hold one together with their neighbours. Linear in the text of the facts.
 */
export function minuteFactsHeldBack(facts: readonly MinuteFact[]): boolean[] {
  // The guard reads the exact form that is sent (`shown`, a function of the raw text), the whole raw text up to MEETING_FACT_RAW_CHARS_MAX, and the neighbours across all the kinds of line in one pass.
  const shownOf = new Map(facts.map((fact) => [cutUtf16(fact.raw, MEETING_FACT_RAW_CHARS_MAX), fact.shown] as const));
  return factsHeldBack(
    facts.map((fact) => cutUtf16(fact.raw, MEETING_FACT_RAW_CHARS_MAX)),
    {},
    { shown: (text) => shownOf.get(text) ?? text },
  );
}
