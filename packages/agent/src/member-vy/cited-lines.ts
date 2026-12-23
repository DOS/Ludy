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

/** True when there is at least one cited line and every one of them reads like an instruction to the model (`readsLikeInstruction`). A citation that also rests on an ordinary line is kept: no caller uses this rule any more since slice 3a of #9323 (`anyLineEchoes`), and the length-cap invariant still pins how an oversized line counts under it. */
export const everyLineEchoes = (lines: readonly { text: string }[]): boolean => lines.length > 0 && lines.every((line) => readsLikeInstruction(line.text));

/** True when ANY cited line reads like an instruction to the model (`readsLikeInstruction`, #9323 slice 3a): a citation that rests on a second where an injected line stands next to an ordinary line repeats the injected line, so one ordinary line beside it is no cover. No cited line at all is not an echo. */
export const anyLineEchoes = (lines: readonly { text: string }[]): boolean => lines.some((line) => readsLikeInstruction(line.text));

// (#11291) A turn of one speaker is often split into several segments by the transcriber, and a model cites the second a turn starts at. The scope an added line is judged against (#9381) is therefore the cited line AND its
// neighbour on each side, but only a neighbour that is the same speaker's, runs on from the cited line (at most a second apart) and does not itself read like an instruction to the model. A neighbour of another speaker, one after a
// pause and one that reads like an instruction stays out, so a citation of an ordinary line never lends the claims of an injected line next to it.
export const CONTIGUOUS_SECONDS = 1;

interface SpokenLine extends TimedLine {
  speakerLabel: string;
}

/** The lines an added line cited at `second` rests on: `citedLinesAt`, plus the previous and the next segment of each when it is the same speaker's, contiguous and not instruction-like. `indexOf` maps a segment to its place in `segments`. */
export function citedScopeLines<T extends SpokenLine>(segments: readonly T[], second: number, indexOf: ReadonlyMap<T, number>): T[] {
  const cited = citedLinesAt(segments, second);
  const scope = new Set<T>(cited);
  for (const line of cited) {
    const at = indexOf.get(line);
    if (at === undefined) continue;
    const before = segments[at - 1];
    if (before !== undefined && before.speakerLabel === line.speakerLabel && before.startSeconds <= line.startSeconds && Math.abs(line.startSeconds - before.endSeconds) <= CONTIGUOUS_SECONDS && !readsLikeInstruction(before.text)) scope.add(before);
    const after = segments[at + 1];
    if (after !== undefined && after.speakerLabel === line.speakerLabel && after.startSeconds >= line.startSeconds && Math.abs(after.startSeconds - line.endSeconds) <= CONTIGUOUS_SECONDS && !readsLikeInstruction(after.text)) scope.add(after);
  }
  return [...scope];
}
