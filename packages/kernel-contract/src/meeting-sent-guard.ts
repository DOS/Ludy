// SPDX-License-Identifier: AGPL-3.0-only
// The check that matters in the end for the features that give a model the published minutes line by line (#9110, #9072): the texts are judged as they are SENT, in the order the model reads them. A cap, the join of
// several meetings or a field next to a title makes neighbours that a check made before the caps and per meeting never compared; this judges the final sequence.
import { factFlat, factsHeldBack } from './meeting-fact-guard.ts';

// A text flat and whole (no cut): the sent texts of a sequence are already cut to what the model reads.
const wholeFlat = (text: string): string => factFlat(text, Number.MAX_SAFE_INTEGER);

// How many times the guard is run again over what is left of a sent sequence (each run is linear and only adds), so the bound is small and the result stable in practice.
const SENT_PASSES = 4;

/**
 * Which texts of the SEQUENCE THAT IS SENT to the model must be left out because of a contact detail, alone or with their neighbours (true is held back; same length as `texts`; a blank text is never held, it is not
 * sent). The texts are exactly what the model reads, in the order it reads them: after the caps, across meetings, with every field a person typed (a title, an owner, a date) as a fact of its own. It runs again over
 * what is left until nothing new is held (at most SENT_PASSES runs), so the two sides of a text that was just left out are neighbours too. Pure.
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
