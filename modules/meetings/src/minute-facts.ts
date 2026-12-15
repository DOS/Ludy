// SPDX-License-Identifier: AGPL-3.0-only
// Which facts of one meeting's published minutes may go to the model, for the features that read a meeting's lines in this module (deal minutes, quote check, portal update; #9110). Each reads its facts
// one by one, so a phone number or an email address broken over two or three of them ("Gọi 0901" and "234 567", "lan@" and "example.com") is held by none alone but reads as one in the prompt. The rule is
// the shared one of the contract (`factsHeldBack`, #9072): this file only gives it the raw text of each fact (what the model would be given is cut from it) and checks the shown text as well.
import { cutUtf16, factFlat, factsHeldBack, MEETING_FACT_RAW_CHARS_MAX } from '@ludy/kernel-contract';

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

// A text flat and whole (no cut): the sent texts of a sequence are already cut to what the model reads.
const wholeFlat = (text: string): string => factFlat(text, Number.MAX_SAFE_INTEGER);

// How many times the guard is run again over what is left of a sent sequence (each run is linear and only adds), so the bound is small and the result stable in practice.
const SENT_PASSES = 4;

/**
 * Which texts of the SEQUENCE THAT IS SENT to the model must be left out because of a contact detail, alone or with their neighbours (true is held back; same length as `texts`; a blank text is never held, it is not
 * sent). The texts are exactly what the model reads, in the order it reads them: after the caps, across meetings, with every field a person typed (a title, an owner, a date) as a fact of its own. This is the check that
 * matters in the end: a cap, a join of meetings or a field next to a title creates neighbours that a check made before the caps and per meeting never compared (#9110). It runs again over what is left until nothing new
 * is held (at most SENT_PASSES runs), so the two sides of a text that was just left out are neighbours too. Pure.
 */
export function heldInSentSequence(texts: readonly string[]): boolean[] {
  const held = texts.map(() => false);
  const blank = texts.map((text) => wholeFlat(text) === '');
  for (let pass = 0; pass < SENT_PASSES; pass += 1) {
    const live = texts.flatMap((_text, index) => (held[index] === true || blank[index] === true ? [] : [index]));
    const out = factsHeldBack(
      live.map((index) => texts[index] as string),
      {},
      { shown: wholeFlat },
    );
    let changed = false;
    out.forEach((value, at) => {
      const index = live[at] as number;
      if (value && held[index] !== true) {
        held[index] = true;
        changed = true;
      }
    });
    if (!changed) break;
  }
  return held;
}
