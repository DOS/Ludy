// SPDX-License-Identifier: AGPL-3.0-only
// The echo of a translated answer (meetings, #7168, Plan B of #7155), a check of the member's Vy translating a meeting summary or transcript (meeting-translation.ts). The model's answer is mapped back to
// the source by its number `n` alone, so an answer that moved to another line, or one `n` that holds two lines, can be told only by what code can read of the text (Plan A, meeting-translation-order.ts),
// and two short lines with nothing to read cannot be told at all. Here each answer entry also carries `echo`: the start of its own source line, copied as written, before the translation. Code compares
// it with the source line the entry was assigned to and refuses an entry whose echo does not match, so a swap or a shift fails unless the model also moves the echo with the text.
//   - The length of the echo is chosen by code and sent with the line (`"echo": 12`), so the model never guesses it: the first 12 characters of the line, more (up to 40) for a line whose opening another
//     line of the same call shares, so lines that open alike are told apart; the whole line when it is shorter.
//   - The comparison is folded on both sides (NFKC, lower case, marks and the Vietnamese d-bar stripped, anything that is not a letter or a digit collapsed to one space): the folded source must start with
//     the folded echo, and the echo must hold at least as many folded characters as were asked for less two (never fewer than four, unless the whole line is shorter), so a dropped mark, a changed case
//     or a trailing space never fails an entry, and an empty or token echo always does.
//   - The echo is checked and dropped: it is never stored, shown, logged or sent to a model again (checkTranslation returns the text of an entry, and a test pins that no echo reaches the stored body).
// The model's echo is untrusted text compared by code. Linear scans: a fold and a prefix test for each entry, and at most seven rounds over the lines of one call to find the opening they share.

// The characters asked for by default, the most asked for, the step the length grows by, and the slack the comparison allows.
export const ECHO_BASE = 12;
const ECHO_MAX = 40;
const ECHO_STEP = 4;
const ECHO_SLACK = 2;
const ECHO_MIN_FOLDED = 4;
/** What an echo adds to the answer, in output tokens a line (12 to 40 characters of Vietnamese with marks): the figure a chunk's expected usage grows by for each of its lines. */
export const ECHO_OUTPUT_TOKENS = 10;

/** A text folded for the comparison: NFKC, lower case, marks and the d-bar stripped, every run of anything but a letter or a digit one space, trimmed. */
export function foldForEcho(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const charsOf = (text: string): string[] => Array.from(text.normalize('NFC').trimStart());

/** The first `length` characters (code points) of a line as the echo copies them: NFC, leading space trimmed. */
export function echoPrefix(text: string, length: number): string {
  return charsOf(text).slice(0, length).join('');
}

/**
 * How many characters of each source line the model is asked to copy: 12, or the whole line when it is shorter; for a line whose first characters another (different) line of the call shares, 4 more
 * at a time up to 40, until its opening tells them apart. Two lines that are the same text keep 12 (they are interchangeable, and a longer echo would only cost tokens).
 */
export function echoLengths(sources: readonly string[]): number[] {
  const chars = sources.map(charsOf);
  const whole = sources.map(foldForEcho);
  const lengths = chars.map((c) => Math.min(c.length, ECHO_BASE));
  for (let k = ECHO_BASE; k < ECHO_MAX; k += ECHO_STEP) {
    const groups = new Map<string, number[]>();
    for (let i = 0; i < chars.length; i += 1) {
      const key = foldForEcho((chars[i] as string[]).slice(0, k).join(''));
      const members = groups.get(key);
      if (members === undefined) groups.set(key, [i]);
      else members.push(i);
    }
    let again = false;
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      for (const i of members) {
        const own = (chars[i] as string[]).length;
        if (own <= k) continue;
        if (members.some((j) => whole[j] !== whole[i])) {
          lengths[i] = Math.min(own, k + ECHO_STEP);
          again = true;
        }
      }
    }
    if (!again) break;
  }
  return lengths;
}

/**
 * Whether the echo a model wrote for a source line is that line's own opening, asked for `length` characters (see the comparison above). Anything but a string never matches. `others` are the other lines of
 * the same call, as folded by `foldForEcho`: when one of them is the start of this line (a short "Tôi đồng ý." and a longer "Tôi đồng ý trừ điều khoản 3"), the two characters of slack are not given, so the
 * whole of the short line copied as the echo of the long one is not enough (#7168, review): the echo has to reach past the short line.
 */
export function echoMatches(source: string, length: number, echo: unknown, others: readonly string[] = []): boolean {
  if (typeof echo !== 'string') return false;
  // A line with nothing in it has nothing to copy.
  if (echoPrefix(source, length).trim() === '') return true;
  const folded = foldForEcho(source);
  // A line with no letter or digit (a mark, an emoji) has nothing to fold: its opening is compared as written.
  if (folded === '') return echo.normalize('NFC').trim() !== '' && echo.normalize('NFC').trim() === echoPrefix(source, length).trim();
  const given = foldForEcho(echo);
  if (given === '') return false;
  const asked = foldForEcho(echoPrefix(source, length)).length;
  const shadowed = others.some((other) => other !== '' && other !== folded && folded.startsWith(other));
  const need = Math.min(folded.length, shadowed ? asked : Math.max(ECHO_MIN_FOLDED, asked - ECHO_SLACK));
  return given.length >= need && folded.startsWith(given);
}
