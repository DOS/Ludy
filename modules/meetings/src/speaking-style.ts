// SPDX-License-Identifier: AGPL-3.0-only
// How each speaker spoke in a meeting (#4919, plan docs/plan/meetings.md): speaking pace, filler words and the longest stretch without a pause, counted by code from the transcript lines.
//
// meetings.speaking_style.get   per speaker label: words, talk time, words per minute of talk time, the words of a fixed filler list (how many, their share of the speaker's words, the three most used) and
//                               the longest run of consecutive lines with no pause. A sensitive read (each one leaves an audit row naming the meeting, with no text in it).
//
// The reader rule is the transcript page's (meetings.transcript.get) and the talk-time card's: the meeting is opened under the caller's own row security and text period (a meeting the caller does not read,
// or whose text has gone, is a 404), and the lines are read under the same row security, so a reader's figures rest on the published lines and the recorder's on their draft while one exists. The answer is
// numbers and words of the fixed list below, never a transcript line. Nothing is written and no model is used, so it works with AI off. The figures are facts about the transcript, with no score or judgment.
import { sql } from 'kysely';
import {
  INVISIBLE_PATTERN,
  SPEAKING_STYLE_SPEAKERS_MAX,
  SPEAKING_STYLE_TOP,
  zSpeakingStyle,
  zSpeakingStyleInput,
  type SpeakingStyle,
  type SpeakerStyle,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

export interface StyleLine {
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string;
  text: string;
}

// Filler words and phrases, Vietnamese and English, fixed in code. Matched whole, by word, after case folding and Unicode composition, with the diacritics kept ("à" is a filler, "a", "ạ", "là" and "bà" are
// not). A phrase matches its words in a row. They are facts about the words said, not a judgment: "à" can be a real answer.
export const FILLERS: readonly string[] = ['ờ', 'ờm', 'ừm', 'à', 'kiểu như', 'thì là', 'um', 'uhm', 'uh', 'you know'];

// A pace is only given from this much talk time: under it a few words say nothing about how someone speaks.
export const PACE_MIN_SECONDS = 10;
// Two lines of one speaker are one stretch while the next starts less than this many seconds after the stretch so far has ended.
export const PAUSE_SECONDS = 2;
/** Maximum transcript_segment rows loaded per speaking-style query. */
export const SPEAKING_STYLE_SEGMENTS_MAX = 10_000;

const SPEAKER_LABEL_MAX = 200;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

// A word is a run of letters, marks (the diacritics of a decomposed letter) and digits, with an apostrophe between them ("don't" is one word).
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
// Zero-width and bidi format characters that can split a filler word or a speaker label when pasted or produced by ASR.
const ZERO_WIDTH_BIDI = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/gu;
const SPEAKER_LINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/gu;
const SPEAKER_INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
const CONTROL_FORMAT_RE = /[\p{Cc}\p{Cf}]/gu;

function clampUtf16(value: string, max: number): string {
  if (value.length <= max) return value;
  let out = '';
  for (const ch of Array.from(value)) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

/** Normalizes a speaker label (well-formed UTF-16, no control/bidi/zero-width marks, collapsed spaces, NFC, clamped to 200 UTF-16 units). */
export function normalizeSpeakerLabel(label: string): string {
  const cleaned = label
    .toWellFormed()
    .replace(SPEAKER_LINE_BREAK_RE, ' ')
    .replace(SPEAKER_INVISIBLE_RE, '')
    .replace(CONTROL_FORMAT_RE, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFC');
  return clampUtf16(cleaned, SPEAKER_LABEL_MAX);
}

/** The words of a text, lower case and composed (NFC), with zero-width and bidi format characters stripped. */
export function wordsOf(text: string): string[] {
  return text.toWellFormed().replace(ZERO_WIDTH_BIDI, '').normalize('NFC').toLowerCase().match(WORD) ?? [];
}

// The fillers as word lists, longest first, so "you know" is matched before a shorter filler could take part of it.
const FILLER_WORDS: ReadonlyArray<readonly string[]> = FILLERS.map((f) => wordsOf(f)).sort((a, b) => b.length - a.length);
// Precomputed word counts per filler key so speakingStyle does not re-tokenize fillers per speaker.
const FILLER_WORD_LENGTHS: ReadonlyMap<string, number> = new Map(FILLER_WORDS.map((words) => [words.join(' '), words.length]));

/** The fillers in a list of words, left to right, each word used once: the filler (as written in the list) and how many times it came up. */
export function fillersIn(words: readonly string[]): Map<string, number> {
  const found = new Map<string, number>();
  let i = 0;
  while (i < words.length) {
    const hit = FILLER_WORDS.find((f) => f.every((w, k) => words[i + k] === w));
    if (hit) {
      const key = hit.join(' ');
      found.set(key, (found.get(key) ?? 0) + 1);
      i += hit.length;
    } else {
      i += 1;
    }
  }
  return found;
}

type Span = readonly [start: number, end: number];

// The length covered by the spans, an overlap counted once.
function covered(spans: readonly Span[]): number {
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let from = Number.NEGATIVE_INFINITY;
  let to = Number.NEGATIVE_INFINITY;
  for (const [start, end] of sorted) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    if (start > to) {
      if (to > from) {
        const next = total + (to - from);
        total = Number.isFinite(next) ? next : Number.MAX_VALUE;
      }
      from = start;
      to = end;
    } else if (end > to) {
      to = end;
    }
  }
  if (to > from) {
    const next = total + (to - from);
    total = Number.isFinite(next) ? next : Number.MAX_VALUE;
  }
  return Number.isFinite(total) && total >= 0 ? total : 0;
}

// A line that counts: it has visible text, a finite non-negative start, a finite later end, and a finite duration (a zero-length or negative line counts for nothing).
function counts(line: StyleLine): boolean {
  return (
    line.text.toWellFormed().replace(ZERO_WIDTH_BIDI, '').trim() !== '' &&
    Number.isFinite(line.startSeconds) &&
    Number.isFinite(line.endSeconds) &&
    line.startSeconds >= 0 &&
    line.endSeconds > line.startSeconds &&
    Number.isFinite(line.endSeconds - line.startSeconds)
  );
}

function round1(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1e15) return Math.round(n);
  const rounded = Math.round(n * 10) / 10;
  return Number.isFinite(rounded) && rounded >= 0 ? rounded : 0;
}

function parseFiniteDate(value: Date | null | undefined): Date | null {
  if (!(value instanceof Date)) return null;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? value : null;
}

/** Deterministic clock helper compatible with QueryContext callers (honors finite ctx.now when provided). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return parseFiniteDate(ctx.now) ?? new Date();
}

async function openSpeakingStyleMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<void> {
  const safeNow = parseFiniteDate(now) ?? new Date();
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(safeNow))) {
    throw notFound();
  }
}

/** The figures of a meeting's lines, most talk first then by name; empty when no line counts. At most SPEAKING_STYLE_SPEAKERS_MAX speakers. */
export function speakingStyle(lines: readonly StyleLine[]): SpeakerStyle[] {
  // Ordered by start then end for deterministic stretch boundaries; JS sort is stable so equal spans keep input order.
  const ordered = lines.filter(counts).sort((a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds);
  const spans = new Map<string, Span[]>();
  const words = new Map<string, number>();
  // The fillers are found line by line: a phrase never runs from the end of one line into the start of the next.
  const fillerCounts = new Map<string, Map<string, number>>();
  const longest = new Map<string, number>();
  // The stretch of the speaker whose line came last (another speaker's line ends it).
  let run: { speaker: string; start: number; end: number } | null = null;
  const closeRun = () => {
    if (run) {
      const span = run.end - run.start;
      if (Number.isFinite(span) && span > 0) {
        longest.set(run.speaker, Math.max(longest.get(run.speaker) ?? 0, span));
      }
    }
    run = null;
  };
  for (const line of ordered) {
    const speaker = normalizeSpeakerLabel(line.speakerLabel);
    const own = spans.get(speaker);
    if (own) own.push([line.startSeconds, line.endSeconds]);
    else spans.set(speaker, [[line.startSeconds, line.endSeconds]]);
    const lineWords = wordsOf(line.text);
    words.set(speaker, (words.get(speaker) ?? 0) + lineWords.length);
    const mine = fillerCounts.get(speaker) ?? new Map<string, number>();
    for (const [filler, n] of fillersIn(lineWords)) mine.set(filler, (mine.get(filler) ?? 0) + n);
    fillerCounts.set(speaker, mine);
    if (run && run.speaker === speaker && line.startSeconds - run.end < PAUSE_SECONDS) {
      run.end = Math.max(run.end, line.endSeconds);
    } else {
      closeRun();
      run = { speaker, start: line.startSeconds, end: line.endSeconds };
    }
  }
  closeRun();

  const out = [...spans].map(([speaker, own]): SpeakerStyle => {
    const total = words.get(speaker) ?? 0;
    const seconds = covered(own);
    const found = fillerCounts.get(speaker) ?? new Map<string, number>();
    let fillerWords = 0;
    for (const [filler, n] of found) fillerWords += n * (FILLER_WORD_LENGTHS.get(filler) ?? 0);
    const top = [...found]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, SPEAKING_STYLE_TOP)
      .map(([word, count]) => ({ word, count }));
    const rawWpm = Number.isFinite(seconds) && seconds >= PACE_MIN_SECONDS ? Math.round(total / (seconds / 60)) : null;
    const wordsPerMinute = rawWpm !== null && Number.isFinite(rawWpm) && rawWpm >= 0 ? rawWpm : null;
    const rawShare = total === 0 ? 0 : fillerWords / total;
    const fillerShare = Number.isFinite(rawShare) ? Math.min(1, Math.max(0, rawShare)) : 0;
    return {
      speaker,
      seconds: round1(seconds),
      words: total,
      wordsPerMinute,
      fillerWords,
      fillerShare,
      fillerTop: top,
      longestStretchSeconds: round1(longest.get(speaker) ?? 0),
    };
  });
  out.sort((a, b) => b.seconds - a.seconds || (a.speaker < b.speaker ? -1 : a.speaker > b.speaker ? 1 : 0));
  return out.slice(0, SPEAKING_STYLE_SPEAKERS_MAX);
}

async function readStageSegments(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  stage: 'draft' | 'published',
) {
  return trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .select([
      sql<string>`s.start_seconds::text`.as('start_text'),
      sql<string>`s.end_seconds::text`.as('end_text'),
      's.speaker_label',
      's.text',
    ])
    .where('s.org_id', '=', orgId)
    .where('s.meeting_id', '=', meetingId)
    .where('s.stage', '=', stage)
    .orderBy('s.start_seconds')
    .orderBy('s.end_seconds')
    .orderBy('s.id')
    .limit(SPEAKING_STYLE_SEGMENTS_MAX)
    .execute();
}

export const speakingStyleGet = defineQuery({
  name: 'meetings.speaking_style.get',
  input: zSpeakingStyleInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SpeakingStyle> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    await openSpeakingStyleMeeting(ctx, input.meetingId, now);
    // The stage the caller sees on the page: their draft while one exists, else the published lines.
    let stage = await readingStage(ctx.trx, ctx.orgId, input.meetingId);
    let rows = await readStageSegments(ctx.trx, ctx.orgId, input.meetingId, stage);
    // Under READ COMMITTED, if the recorder publishes or clears their draft between readingStage() and the segment read, fall back once to published.
    if (stage === 'draft' && rows.length === 0) {
      stage = 'published';
      rows = await readStageSegments(ctx.trx, ctx.orgId, input.meetingId, stage);
    }
    const lines = rows.map((r) => ({
      startSeconds: Number(r.start_text),
      endSeconds: Number(r.end_text),
      speakerLabel: r.speaker_label,
      text: r.text,
    }));
    return zSpeakingStyle.parse({ meetingId: input.meetingId, stage, speakers: speakingStyle(lines) });
  },
});

export const speakingStyleQueries = [speakingStyleGet];
