// SPDX-License-Identifier: AGPL-3.0-only
// A model's answer to a translation call as the tests make it (#7168): every entry carries the echo the model is asked for, built from the sources by the same rule the data was built by, so a
// test that is about something else (a figure, a name, a link) is not refused for a missing echo. `null` leaves a segment out.
import { echoLengths, echoPrefix } from '../src/member-vy/meeting-translation-echo.ts';

export interface AnswerEntry {
  n: number;
  echo: string;
  text: string;
}

/** The entries of an answer for these source texts: the texts in order (null skips one), each with the echo of its own source line. */
export function answerEntries(sources: readonly string[], texts: ReadonlyArray<string | null>): AnswerEntry[] {
  const lengths = echoLengths(sources);
  return texts.flatMap((text, index) => (text === null ? [] : [{ n: index + 1, echo: echoPrefix(sources[index] as string, lengths[index] as number), text }]));
}

/** The JSON a model answers with: `{"segments":[{"n":1,"echo":"...","text":"..."}]}`. */
export const answerJson = (sources: readonly string[], texts: ReadonlyArray<string | null>): string => JSON.stringify({ segments: answerEntries(sources, texts) });
