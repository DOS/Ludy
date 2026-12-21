// SPDX-License-Identifier: AGPL-3.0-only
// The transcript lines a model answer cites by a second, and whether they all read like an instruction to the model (#9323). The prompts of the member-Vy features print each line as [clock(floor(start))] and tell the
// model to cite that second, so the line a model cites is the one that STARTS at that second; segments often run back to back, so the previous line also "covers" that second (its end is the next one's start). The lines
// that start at the second are judged first, and only when none starts there (a second inside a line) do the lines that cover it. Chapters and the template suggestion key on the start second alone, as this does first.
// Imports only the detector, so any feature may use it without an import cycle.
import { readsLikeInstruction } from '../injection-guards.ts';

interface TimedLine {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));

/** The lines a citation of `second` rests on: those that start at that whole second, else those that cover it. */
export function citedLinesAt<T extends TimedLine>(segments: readonly T[], second: number): T[] {
  const starting = segments.filter((s) => wholeSecond(s.startSeconds) === second);
  if (starting.length > 0) return starting;
  return segments.filter((s) => second >= wholeSecond(s.startSeconds) && second <= Math.ceil(s.endSeconds));
}

/** True when there is at least one cited line and every one of them reads like an instruction to the model (`readsLikeInstruction`). A citation that also rests on an ordinary line is kept (a known gap, #9323). */
export const everyLineEchoes = (lines: readonly { text: string }[]): boolean => lines.length > 0 && lines.every((line) => readsLikeInstruction(line.text));
