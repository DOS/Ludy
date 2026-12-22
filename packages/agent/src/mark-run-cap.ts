// SPDX-License-Identifier: AGPL-3.0-only
// A long run of combining marks makes `String.prototype.normalize` quadratic (it reorders the marks of a run by canonical combining class): 200,000 alternating marks take 25 s and block the event loop (#11717). No real
// Vietnamese or Latin letter carries more than two or three marks, so a run of more than `MARK_RUN_CAP` marks is a flood and never honest text. Every check that normalises a text it did not write goes through `safeNormalize`,
// which cuts each run to the cap with one linear pass first; the checks that must fail closed on a flood (a cited line that would otherwise ground a claim) refuse it with `hasMarkFlood` before they read it.

export const MARK_RUN_CAP = 8;

type NormalizationForm = 'NFC' | 'NFD' | 'NFKC' | 'NFKD';

// More than the cap in a row. `\p{M}{9,}` and its capped twin scan each run once.
const MARK_FLOOD_RE = /\p{M}{9,}/u;
/** The cut of a flood as a global regular expression, for a `.replace(MARK_RUN_CUT_RE, '$1')` step inside a method chain that goes on to `.normalize(...)`. */
export const MARK_RUN_CUT_RE = /(\p{M}{8})\p{M}+/gu;

/** Whether the text holds a run of combining marks longer than `MARK_RUN_CAP` (never the case in a real letter or word). */
export function hasMarkFlood(text: string): boolean {
  return MARK_FLOOD_RE.test(text);
}

/** The text with every run of combining marks cut to its first `MARK_RUN_CAP` marks. The same string (not a copy) when no run is longer. */
export function capMarkRuns(text: string): string {
  return MARK_FLOOD_RE.test(text) ? text.replace(MARK_RUN_CUT_RE, '$1') : text;
}

// A flooded cited line is replaced by this line, and not cut out: a line before it that ends in a weight word is read by what the next line starts with ("hai ký" + a lower case line is no weight), so a cut could make that weight
// stand. A lower case letter no sentence quotes, says or counts.
const FLOOD_LINE_PLACEHOLDER = '\u0250';

/**
 * A cited text with every line that holds a flood replaced by a placeholder line (the same string when none does). A flooded line grounds nothing: capping it could bring a number and its unit, or a quote, closer together than the
 * text as written, and a check that reads cited text must never keep more because of a flood (#11717).
 */
export function withoutFloodLines(text: string): string {
  if (!MARK_FLOOD_RE.test(text)) return text;
  return text
    .split(/[\r\n\u2028\u2029]+/u)
    .map((line) => (MARK_FLOOD_RE.test(line) ? FLOOD_LINE_PLACEHOLDER : line))
    .join('\n');
}

/** `text.normalize(form)` on a text whose runs of marks are cut to the cap first: linear, and the same result as `normalize` for any text without a flood. */
export function safeNormalize(text: string, form: NormalizationForm): string {
  return capMarkRuns(text).normalize(form);
}
