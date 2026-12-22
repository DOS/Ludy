// SPDX-License-Identifier: AGPL-3.0-only
// The recorder's Vy suggesting up to 5 other tokens from the same draft transcript that look like the same speech-to-text mishearing (#6190, slice 2, ADR-0049 stage A).
// Pure module: imports no runtime, no database client, and no vendor SDK. The model never writes transcript text: code checks every suggestion is a real whole-word token
// in the draft transcript (different from both the old and new words, safe characters only), and any replacement always uses the recorder's own new word.
import { hasAutonomousActionDirective, hasPromptMarkupLeak } from '../injection-guards.ts';
import { privateText, revealPrivateText } from '../private-text.ts';
import { SUMMARY_LIMITS, transcriptLines, type SummarySegment } from './meeting-summary.ts';
import type { BoundPorts } from './ports.ts';
import { runFeature } from './run-feature.ts';
import { safeNormalize } from '../mark-run-cap.ts';

export const WORD_LOOKALIKES_LIMITS = {
  maxSuggestions: 5,
  maxTokenChars: 80,
  maxOutputTokens: 200,
  transcriptBytes: SUMMARY_LIMITS.transcriptBytes,
} as const;

export function wordLookalikesExpectedUsage(utf8Bytes: number): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens: Math.max(400, Math.ceil(Math.max(0, utf8Bytes) / 2) + 400),
    outputTokens: WORD_LOOKALIKES_LIMITS.maxOutputTokens,
  };
}

export type WordLookalikesErrorCode = 'WORD_LOOKALIKES_UNPARSABLE' | 'WORD_LOOKALIKES_TOO_LONG' | 'WORD_LOOKALIKES_NO_TRANSCRIPT';

export class WordLookalikesError extends Error {
  code: WordLookalikesErrorCode;
  constructor(code: WordLookalikesErrorCode) {
    super(code);
    this.name = 'WordLookalikesError';
    this.code = code;
  }
}

export interface WordLookalikesInput {
  segments: readonly SummarySegment[];
  from: string;
  to: string;
  language: 'vi' | 'en';
}

export interface WordLookalikesAnswer {
  tokens: string[];
  dropped: number;
}

export interface WordLookalikesResult {
  answer: WordLookalikesAnswer;
  usage: { inputTokens: number; outputTokens: number };
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const HAS_LETTER = /\p{L}/u;
// The look-alikes of `[` and `]` are refused with them (#7630); the contract keeps the same list (REDACTION_BRACKET_LOOKALIKES_*) and a drift test compares the two. A token is read as typed and as NFKC, like the contract's word rule.
const NOT_ALLOWED_IN_WORD = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u115f\u1160\u3164\uffa0\u2800<>[\]\uff3b\uff3d\u3010\u3011\u3014\u3015\u3016\u3017\u3018\u3019\u301a\u301b\u2045\u2046\u27e6\u27e7\u27ec\u27ed\u2772\u2773\u2e22-\u2e25\u298b-\u2990\ufe47\ufe48\ufe5d\ufe5e\uff62\uff63\u300c\u300d]/u;
const HIDDEN_MARKS = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\u034f/u;
// Redaction markers placed by transcript redaction: whole-word matching must skip tokens inside them (e.g. "email" inside "[đã ẩn: email]").
const REDACTION_MARKS = ['[đã ẩn: email]', '[đã ẩn: số điện thoại]', '[đã ẩn: CCCD]', '[đã ẩn: mã số thuế]', '[đã ẩn: số tài khoản]'] as const;

const nfc = (text: string): string => safeNormalize(text, 'NFC');
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function redactionSpans(haystack: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const rawMark of REDACTION_MARKS) {
    const mark = nfc(rawMark);
    let from = 0;
    for (;;) {
      const at = haystack.indexOf(mark, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + mark.length });
      from = at + mark.length;
    }
  }
  return spans;
}

function pointBefore(text: string, end: number): string {
  if (end <= 0) return '';
  const low = text.charCodeAt(end - 1);
  const high = end >= 2 ? text.charCodeAt(end - 2) : 0;
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? text.slice(end - 2, end) : text.slice(end - 1, end);
}

function pointAt(text: string, start: number): string {
  if (start >= text.length) return '';
  const code = text.codePointAt(start);
  return code === undefined ? '' : String.fromCodePoint(code);
}

/**
 * Returns true if `token` appears whole-word and exact (NFC, case and tone marks included) in `text`,
 * excluding occurrences inside real redaction markers.
 * Linear-time indexOf scan; builds no dynamic pattern from user or model strings.
 */
export function hasWholeWordToken(text: string, token: string): boolean {
  const haystack = nfc(text);
  const needle = nfc(token);
  if (needle === '') return false;
  const blocked = redactionSpans(haystack);
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = pointBefore(haystack, at);
    const after = pointAt(haystack, at + needle.length);
    const overlapsRedaction = blocked.some((span) => at < span.end && at + needle.length > span.start);
    if (!overlapsRedaction && !WORD_CHAR.test(before) && !WORD_CHAR.test(after)) return true;
    from = at + 1;
  }
}

function jsonObject(raw: string): unknown {
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first < 0 || last <= first) throw new WordLookalikesError('WORD_LOOKALIKES_UNPARSABLE');
  try {
    return JSON.parse(raw.slice(first, last + 1));
  } catch {
    throw new WordLookalikesError('WORD_LOOKALIKES_UNPARSABLE');
  }
}

/**
 * Deterministic verification over the model's raw answer: every surviving token is a real whole-word token present
 * in `segments`, distinct from `from`, `to`, and earlier accepted tokens, free of hidden/control/markup/redaction
 * characters, and capped at WORD_LOOKALIKES_LIMITS.maxSuggestions.
 */
export function checkWordLookalikes(
  raw: string,
  segments: readonly { text: string }[],
  from: string,
  to: string,
): WordLookalikesAnswer {
  const root = jsonObject(raw);
  if (!isRecord(root) || !Array.isArray(root.tokens)) throw new WordLookalikesError('WORD_LOOKALIKES_UNPARSABLE');
  const fromNfc = nfc(from.trim());
  const toNfc = nfc(to.trim());
  const seen = new Set<string>();
  const tokens: string[] = [];
  let dropped = 0;
  for (const entry of root.tokens as unknown[]) {
    if (typeof entry !== 'string') {
      dropped += 1;
      continue;
    }
    const token = nfc(entry.trim());
    if (
      token === '' ||
      token.length > WORD_LOOKALIKES_LIMITS.maxTokenChars ||
      NOT_ALLOWED_IN_WORD.test(token) ||
      NOT_ALLOWED_IN_WORD.test(safeNormalize(token, 'NFKC')) ||
      HIDDEN_MARKS.test(token) ||
      !WORD_CHAR.test(pointAt(token, 0)) ||
      !WORD_CHAR.test(pointBefore(token, token.length)) ||
      !HAS_LETTER.test(token) ||
      hasPromptMarkupLeak(token) ||
      hasAutonomousActionDirective(token) ||
      token === fromNfc ||
      token === toNfc ||
      seen.has(token) ||
      tokens.length >= WORD_LOOKALIKES_LIMITS.maxSuggestions ||
      !segments.some((s) => hasWholeWordToken(s.text, token))
    ) {
      dropped += 1;
      continue;
    }
    seen.add(token);
    tokens.push(token);
  }
  return { tokens, dropped };
}

const INSTRUCTION = (language: 'vi' | 'en'): string =>
  [
    'You help the meeting recorder spot other speech-to-text mishearings in a draft transcript.',
    `The meeting is primarily in ${language === 'vi' ? 'Vietnamese' : 'English'}.`,
    'The subject data gives WRONG (the misheard word the recorder fixed), RIGHT (what they replaced it with), and DRAFT_TRANSCRIPT.',
    `Suggest up to ${WORD_LOOKALIKES_LIMITS.maxSuggestions} other distinct tokens or short terms copied VERBATIM from DRAFT_TRANSCRIPT that look like speech-to-text mishearings of RIGHT (for example tone-mark variations, phonetic approximations, or split syllables).`,
    'Answer with one JSON object only, no other text: {"tokens": [string]}.',
    'Rules: every item must be copied character-for-character as it actually appears in DRAFT_TRANSCRIPT; never invent tokens; never repeat WRONG or RIGHT; return {"tokens": []} if none look like mishearings.',
  ].join('\n');

/** One metered run of the recorder's Vy over the draft transcript: the model proposes candidate tokens and code verifies every one against the transcript. */
export async function suggestWordLookalikes(input: WordLookalikesInput, ports: BoundPorts): Promise<WordLookalikesResult> {
  if (input.segments.length === 0) throw new WordLookalikesError('WORD_LOOKALIKES_NO_TRANSCRIPT');
  const body = transcriptLines(input.segments);
  const fromClean = nfc(input.from.trim());
  const toClean = nfc(input.to.trim());
  const header = `WRONG: ${fromClean}\nRIGHT: ${toClean}\nDRAFT_TRANSCRIPT:\n`;
  const instruction = INSTRUCTION(input.language);
  const fullSubject = header + body;
  if (new TextEncoder().encode(body).length > WORD_LOOKALIKES_LIMITS.transcriptBytes) {
    throw new WordLookalikesError('WORD_LOOKALIKES_TOO_LONG');
  }
  const expected = wordLookalikesExpectedUsage(new TextEncoder().encode(instruction + fullSubject).length);
  const out = await runFeature(
    {
      instruction,
      subject: privateText(fullSubject),
      maxSubjectChars: WORD_LOOKALIKES_LIMITS.transcriptBytes + header.length + 64,
      feature: 'meetings.word_lookalikes',
      expected,
    },
    ports,
  );
  const answer = checkWordLookalikes(revealPrivateText(out.text), input.segments, fromClean, toClean);
  return { answer, usage: out.usage };
}
