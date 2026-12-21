// SPDX-License-Identifier: AGPL-3.0-only
// The second-language version of a meeting's published minutes (Meetings, #4777). The member's Vy translates the published summary through the translation run (translate-run.ts: the same
// meter, the same checks and number guard) and the result is the recorder's private row (translate.ts). These commands are what the recorder does with it next:
//   meetings.minutes_version.publish     the recorder's click: the text they reviewed and edited, per segment of the published original, kept as the version of that language the readers
//                                        of the meeting read beside the original. A replacement of the one before. The original is never touched.
//   meetings.minutes_version.unpublish   the recorder takes the version down.
//   meetings.minutes_version.get         what the caller may read: every version of the meeting (the readers read them all; the table's row security says who).
// Nothing is published without the click, and the text is what the recorder sent, never what a run holds: a model's answer reaches readers only as a person's approved words. Code checks it
// again (the published original is the same one it was made from, the segments are the original's, no figure, link, address or phone number appears that the original does not hold). The
// database drops a version the moment the published original changes, is replaced, unpublished or redacted (ludy_meetings.minutes_version_drop_stale), so redaction and retention apply to both.
// The audit row carries ids, the language and counts, never a word of either text.
import { sql } from 'kysely';
import {
  INVISIBLE_PATTERN,
  ITEMS_PER_MEETING_MAX,
  hasLink,
  zMeetingRef,
  zMinutesVersionPublish,
  zMinutesVersionPublished,
  zMinutesVersionSegments,
  zMinutesVersionUnpublish,
  zMinutesVersionUnpublished,
  zMinutesVersions,
  zTranslationTarget,
  type MeetingLanguage,
  type MinutesVersionSegment,
  type MinutesVersions,
  type TranslationTarget,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { sourceSegments } from './minutes-segments.ts';
import { dayText, vnDay } from './retention.ts';
import { targetFor, translationHash } from './translate-run.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';

// The most a version's segments may hold, in UTF-8 bytes of their JSON (the table allows 400000 bytes of jsonb).
const VERSION_BYTES_MAX = 300_000;
/** Defensive upper bound on minutes_version rows read per meeting (at most 5 languages exist in the schema). */
export const MINUTES_VERSIONS_READ_LIMIT = 16;
const MINUTES_VERSIONS_MAX = 5;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);
const notPublished = () => new DomainError('MINUTES_NOT_PUBLISHED', 409, 'The minutes are not published, so there is nothing to put a second version beside');

// Zero-width, invisible, bidi, format, and Unicode tag characters that could split a URL, email, or phone number
// to evade CONTACT_ADDED or INVENTED_NUMBER checks. U+034F (combining grapheme joiner) is kept as a standalone
// alternation to avoid misleading-character-class lint warnings.
const INVISIBLE_GUARD_RE = /(?:\u034f|[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}])/gu;

// Disallowed C0/C1 control, zero-width, invisible, bidi, format, and Unicode tag characters in published segment text.
// Preserves \t (U+0009), \n (U+000A), and \r (U+000D) for multi-line summary formatting.
const DISALLOWED_SEGMENT_CHARS = new RegExp(
  INVISIBLE_PATTERN.replace('\\u0000-\\u001f', '\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f'),
  'u',
);

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

/** Strips zero-width, invisible, bidi, format, and Unicode tag characters for an additional contact/number guard pass. */
export function stripInvisibleForGuard(text: string): string {
  return text.replace(INVISIBLE_GUARD_RE, '');
}

/** Returns true when `text` contains an unpaired UTF-16 high or low surrogate code unit. */
export function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Validates segment text before persisting or serving JSONB: rejects lone UTF-16 surrogates and disallowed control/bidi/tag characters. */
export function segmentTextHygieneProblem(text: string): 'LONE_SURROGATE' | 'DISALLOWED_CONTROL' | null {
  if (hasLoneSurrogate(text)) return 'LONE_SURROGATE';
  if (DISALLOWED_SEGMENT_CHARS.test(text)) return 'DISALLOWED_CONTROL';
  return null;
}

/** Formats a stored published_at timestamp (Date or ISO string) safely, falling back to `fallback` on invalid values. */
export function formatPublishedAt(value: unknown, fallback: Date): string {
  if (value instanceof Date) {
    return isValidDate(value) ? value.toISOString() : fallback.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') {
      const parsed = new Date(trimmed);
      if (isValidDate(parsed)) return parsed.toISOString();
    }
  }
  return fallback.toISOString();
}

/** Defensively parses and validates a stored minutes_version.body payload (array or JSON string), returning null when malformed. */
export function normalizeStoredSegments(body: unknown): MinutesVersionSegment[] | null {
  let raw: unknown = body;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw)) return null;
  const parsed = zMinutesVersionSegments.safeParse(raw);
  if (!parsed.success) return null;
  for (const segment of parsed.data) {
    if (segmentTextHygieneProblem(segment.text) !== null) return null;
  }
  return parsed.data;
}

export interface MinutesVersionMeetingRow {
  id: string;
  recorder_user_id: string;
  language: MeetingLanguage;
}

/**
 * Loads meeting metadata (id, recorder_user_id, language, text_retention_date) in a single tenant-scoped query
 * under caller RLS without acquiring row locks, failing closed with 404 MEETING_NOT_FOUND when unreadable,
 * deleted, or past its text retention date relative to `now`.
 */
export async function readMinutesVersionMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<MinutesVersionMeetingRow> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    language: meeting.language === 'en' ? 'en' : 'vi',
  };
}

/**
 * Acquires the meeting row lock (`FOR NO KEY UPDATE`) BEFORE checking recorder ownership and `ctx.now` retention
 * so concurrent recorder transfer, meeting deletion, or retention expiry cannot race past pre-lock checks.
 */
async function lockRecorderMeeting(
  ctx: CommandContext,
  meetingId: string,
  what: string,
  now: Date,
): Promise<{ userId: string; meeting: MinutesVersionMeetingRow }> {
  const userId = userOf(ctx.actor);
  try {
    await lockMeeting(ctx.trx, ctx.orgId, meetingId);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
      // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
      // Distinguish a non-recorder reader or a concurrent recorder transfer on a still-readable,
      // unexpired meeting (403 FORBIDDEN) from an unreadable, deleted, or expired meeting (404).
      const readable = await readMinutesVersionMeeting(ctx, meetingId, now);
      if (readable.recorder_user_id !== userId) throw recorderOnly(what);
    }
    throw error;
  }
  const meeting = await readMinutesVersionMeeting(ctx, meetingId, now);
  if (meeting.recorder_user_id !== userId) throw recorderOnly(what);
  return { userId, meeting };
}

/**
 * Reads the published original segments (summary, decisions, action items) under the held meeting lock,
 * avoiding redundant meeting lookups and wall-clock retention checks.
 */
async function readPublishedSource(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  language: MeetingLanguage,
  requested: TranslationTarget,
): Promise<{ to: TranslationTarget; hash: string; segments: Array<{ key: string; text: string }> }> {
  const result = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['summary', 'decisions'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .executeTakeFirst();
  const items = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'title'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .limit(ITEMS_PER_MEETING_MAX + 1)
    .execute();
  if (items.length > ITEMS_PER_MEETING_MAX) {
    throw new DomainError('TOO_MANY_ITEMS', 422, 'A meeting holds at most 100 action items');
  }
  const segments = sourceSegments(result, items);
  if (segments.length === 0) throw notPublished();
  const to = targetFor(language, requested);
  return { to, hash: translationHash(segments), segments };
}

/**
 * The keys of the published original that a version does not hold, in the original's order (empty when the version is whole). A version is a second-language copy of the WHOLE shared minutes: one that
 * lacks a decision or an action item would print it as missing, and a reader's .docx or the recorder's follow-up mail would say "no decisions" or leave the item out without a word (#5784).
 */
export function missingVersionKeys(original: ReadonlyArray<{ key: string }>, held: ReadonlySet<string>): string[] {
  return original.filter((segment) => !held.has(segment.key)).map((segment) => segment.key);
}

/** The refusal for a version that lacks a segment of the published original: names how many and the first one (a key is an id or a place, never text), and what to do. */
export const versionIncomplete = (missing: readonly string[], status: 409 | 422): DomainError => {
  const first = missing[0];
  const message =
    missing.length === 0 || !first
      ? 'The translated minutes do not match all parts of the published minutes; translate and publish the whole text again'
      : `The translated minutes miss ${missing.length} part${missing.length === 1 ? '' : 's'} of the published minutes (first: ${first}); translate and publish the whole text again`;
  return new DomainError('MINUTES_VERSION_INCOMPLETE', status, message);
};

// The ways to reach someone that a text writes, each one named, not only the kinds: a version may hold an address, a link or a number that identifies someone (a phone number, a tax code, an ID,
// an account: 8 digits or more) only if THE ORIGINAL holds that very one. A kind-by-kind check ("the original has an address, so any address may be written") would let the recorder put another
// person's address or number into a version, where the personal-data erasure (which finds a person in the original's rows, never in a version: personal-data.ts) could not reach it. So the rule
// is the database's own matching (ludy_kernel.text_mention_pattern), taken from the safe side: whatever that pattern could find in a version, it also finds in the original.
//   - The checks run twice, on the texts as stored (the database reads them so: a compatibility character such as a superscript digit or a decomposed letter is what it is) and on their NFKC fold
//     (a full-width "＠" or "０９１２" reads as its plain form for a person). Upper case is folded for ASCII letters only (the database folds the rest by its locale, which is not safe to assume).
//   - Address: a word of the text (cut at white space) that holds an "@" is an address, and the version may hold only a word the original holds. Only wrappers are taken off its edges (an opening
//     bracket or quote before; a closing bracket, quote or sentence punctuation after): the characters an address's local part may hold, and what the database's pattern refuses beside an address
//     (letters, digits, "_", "-", a dot before another letter), stay, so "_alice@example.com" is not "alice@example.com".
//   - Link: the same, for a word that holds "http://", "https://" or "www.".
//   - Number: every run of 8 to 20 digits that the pattern can find, as it finds them: digits with up to three separators between two of them (space, tab, line break, no-break spaces, ".", "(",
//     ")", "-"), not glued to a digit before or after, nor one a single space, dot or dash away. Each is compared by its digits (leading zeros count: 01234567 is not 1234567), so "0912 345 678" and
//     "0912-345-678" are one number and a number built from digit runs the original writes apart is another. The original also counts a number written with commas straight between its digits
//     (1,250,000,000), which the pattern does not read: a version may write those very digits with dots or spaces, since the original already holds them.
// Linear scans only (a segment is at most TRANSLATION_SEGMENT_TEXT_MAX characters, each digit starts at most 13 windows).
const OPENERS = '([{<"«“‘';
const CLOSERS = ['.', ',', ';', ':', '!', '?', ')', ']', '}', '>', '"', "'", '»', '”', '’'];
function trimWrappers(word: string): string {
  let from = 0;
  let to = word.length;
  while (from < to && OPENERS.includes(word[from] as string)) from += 1;
  while (to > from && CLOSERS.includes(word[to - 1] as string)) to -= 1;
  return word.slice(from, to);
}
const asciiLower = (text: string): string => text.replace(/[A-Z]+/gu, (run) => run.toLowerCase());

const INLINE = '    ﻿';
const SEPARATORS = ` \t\n\r   ﻿.()-`;
const NUMBER_DIGITS_MIN = 8;
const NUMBER_DIGITS_MAX = 20;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
// A phone number written with Vietnam's +84 in place of the leading 0 is the number the pattern finds both ways.
const canonicalDigits = (digits: string): string => (/^84\d{9,10}$/u.test(digits) ? `0${digits.slice(2)}` : digits);
// The numbers of 8 to 20 digits that ludy_kernel.text_mention_pattern('digits', n) could find in the text, by their digits. commas: a comma straight between two digits parts them like a separator.
function numbersOf(text: string, commas: boolean): Set<string> {
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) if (isDigit(text[i])) at.push(i);
  const numbers = new Set<string>();
  const near = (c: string | undefined): boolean => c !== undefined && (INLINE.includes(c) || c === '.' || c === '-');
  const gapHolds = (from: number, to: number): boolean => {
    if (to - from - 1 > 3) return false;
    for (let j = from + 1; j < to; j += 1) {
      const c = text[j] as string;
      if (!(SEPARATORS.includes(c) || (commas && c === ',' && isDigit(text[j - 1]) && isDigit(text[j + 1])))) return false;
    }
    return true;
  };
  for (let a = 0; a < at.length; a += 1) {
    const first = at[a] as number;
    // Not glued to a digit before, nor one a single space, dot or dash away.
    if (isDigit(text[first - 1]) || (near(text[first - 1]) && isDigit(text[first - 2]))) continue;
    let digits = text[first] as string;
    let b = a;
    for (;;) {
      const last = at[b] as number;
      if (digits.length >= NUMBER_DIGITS_MIN && !(isDigit(text[last + 1]) || (near(text[last + 1]) && isDigit(text[last + 2])))) numbers.add(canonicalDigits(digits));
      if (b + 1 >= at.length || digits.length >= NUMBER_DIGITS_MAX || !gapHolds(last, at[b + 1] as number)) break;
      b += 1;
      digits += text[at[b] as number] as string;
    }
  }
  return numbers;
}

interface Contacts {
  links: Set<string>;
  emails: Set<string>;
  numbers: Set<string>;
}
// original: the texts the numbers of which count with commas too (a version is held to the original, never the other way).
function contactsOf(text: string, original: boolean): Contacts {
  const links = new Set<string>();
  const emails = new Set<string>();
  for (const raw of asciiLower(text).split(/\s+/u)) {
    const word = trimWrappers(raw);
    if (word === '') continue;
    if (hasLink(word)) links.add(word);
    if (word.includes('@')) emails.add(word);
  }
  const numbers = numbersOf(text, false);
  if (original) for (const one of numbersOf(text, true)) numbers.add(one);
  return { links, emails, numbers };
}

// The digit runs of a text, thousands separators and leading zeros of a short figure set aside ("1.500.000" and "1,500,000" are the same three runs). A run of 8 digits or more keeps its zeros.
function digitRuns(text: string): Set<string> {
  const runs = new Set<string>();
  for (const run of text.match(/\d+/g) ?? []) runs.add(run.length >= NUMBER_DIGITS_MIN ? run : run.replace(/^0+(?=\d)/, ''));
  return runs;
}

function problemOf(was: string, now: string): 'INVENTED_NUMBER' | 'CONTACT_ADDED' | null {
  const known = digitRuns(was);
  for (const run of digitRuns(now)) if (!known.has(run)) return 'INVENTED_NUMBER';
  const had = contactsOf(was, true);
  const has = contactsOf(now, false);
  for (const kind of ['links', 'emails', 'numbers'] as const) for (const one of has[kind]) if (!had[kind].has(one)) return 'CONTACT_ADDED';
  return null;
}

/** What code finds wrong with a segment's reviewed text against the original it is beside: a figure, link, address or number that identifies someone that the original does not hold. Null when nothing. */
export function versionTextProblem(original: string, text: string): 'INVENTED_NUMBER' | 'CONTACT_ADDED' | null {
  const originalNfkc = original.normalize('NFKC');
  const textNfkc = text.normalize('NFKC');
  return (
    problemOf(original, text) ??
    problemOf(originalNfkc, textNfkc) ??
    problemOf(stripInvisibleForGuard(originalNfkc), stripInvisibleForGuard(textNfkc))
  );
}

export const minutesVersionPublish = defineCommand({
  name: 'meetings.minutes_version.publish',
  input: zMinutesVersionPublish,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    // Lock the meeting row first (in the order the publish of a result and the erasure take), then check recorder ownership
    // and retention against ctx.now under the lock so concurrent recorder transfer, deletion, or expiry cannot race past.
    const { userId, meeting } = await lockRecorderMeeting(ctx, input.meetingId, 'publish a translated version of its minutes', now);
    // The published original as the recorder reads it now (the published stage, so a draft is never what a version sits beside), in the meeting's own language.
    const source = await readPublishedSource(ctx.trx, ctx.orgId, input.meetingId, meeting.language, input.language);
    const to: TranslationTarget = source.to;
    if (source.hash !== input.hash) throw new DomainError('MINUTES_VERSION_STALE', 409, 'The published minutes changed while the version was reviewed; translate and review again');
    // The segments are the original's, once each, in the original's order: a key the original does not have is a text with nothing to sit beside.
    const originalOf = new Map(source.segments.map((s) => [s.key, s.text]));
    const order = new Map(source.segments.map((s, i) => [s.key, i]));
    let last = -1;
    for (const segment of input.segments) {
      const at = order.get(segment.key);
      if (at === undefined || at <= last) throw new DomainError('MINUTES_VERSION_SEGMENTS_INVALID', 422, 'A segment is not one of the published minutes, or is listed twice or out of order');
      last = at;
      const hygieneProblem = segmentTextHygieneProblem(segment.text);
      if (hygieneProblem !== null) {
        throw new DomainError(
          'MINUTES_VERSION_TEXT_REJECTED',
          422,
          `The text of segment ${segment.key} contains disallowed control, bidi, or malformed Unicode characters (${hygieneProblem})`,
        );
      }
      const problem = versionTextProblem(originalOf.get(segment.key) as string, segment.text);
      if (problem !== null) throw new DomainError('MINUTES_VERSION_TEXT_REJECTED', 422, `The text of segment ${segment.key} adds a figure or a contact that the original does not have (${problem})`);
    }
    // And every segment of the original is there: a version is the whole minutes in the other language, never a part of it (what is not sent could not be told from what the original lacks).
    const missing = missingVersionKeys(source.segments, new Set(input.segments.map((segment) => segment.key)));
    if (missing.length > 0) throw versionIncomplete(missing, 422);
    // The row holds at most this many bytes of text (the table's own CHECK is wider: jsonb overhead): refused whole, never cut.
    if (Buffer.byteLength(JSON.stringify(input.segments), 'utf8') > VERSION_BYTES_MAX) throw new DomainError('MINUTES_VERSION_TOO_LARGE', 422, 'The translated text is larger than a version holds');
    // One version a language: a new one replaces the one before (the recorder published again).
    await ctx.trx.deleteFrom('ludy_meetings.minutes_version').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('language', '=', to).execute();
    await ctx.trx
      .insertInto('ludy_meetings.minutes_version')
      .values({
        org_id: ctx.orgId,
        meeting_id: input.meetingId,
        language: to,
        source_hash: source.hash,
        body: sql`${JSON.stringify(input.segments)}::jsonb`,
        published_by: userId,
        source_run_id: input.runId ?? null,
        published_at: now,
      })
      .execute();
    ctx.audit({ meetingId: input.meetingId, language: to, segments: input.segments.length, runId: input.runId ?? null });
    return zMinutesVersionPublished.parse({ meetingId: input.meetingId, language: to, segments: input.segments.length });
  },
});

export const minutesVersionUnpublish = defineCommand({
  name: 'meetings.minutes_version.unpublish',
  input: zMinutesVersionUnpublish,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    await lockRecorderMeeting(ctx, input.meetingId, 'take down a translated version of its minutes', now);
    const res = await ctx.trx.deleteFrom('ludy_meetings.minutes_version').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('language', '=', input.language).executeTakeFirst();
    const removed = Number(res.numDeletedRows ?? 0) > 0;
    ctx.audit({ meetingId: input.meetingId, language: input.language, removed });
    return zMinutesVersionUnpublished.parse({ meetingId: input.meetingId, language: input.language, removed });
  },
});

// A read of the meeting's published text, so a sensitive read like meetings.result.get (each read leaves an audit row naming the meeting).
export const minutesVersionGet = defineQuery({
  name: 'meetings.minutes_version.get',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesVersions> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readMinutesVersionMeeting(ctx, input.meetingId, now);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.minutes_version')
      .select(['language', 'body', 'published_at'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('language')
      .limit(MINUTES_VERSIONS_READ_LIMIT)
      .execute();
    const seenLanguages = new Set<TranslationTarget>();
    const versions: MinutesVersions['versions'] = [];
    for (const r of rows) {
      const lang = zTranslationTarget.safeParse(r.language);
      if (!lang.success || seenLanguages.has(lang.data)) continue;
      const segments = normalizeStoredSegments(r.body);
      if (segments === null) continue;
      seenLanguages.add(lang.data);
      versions.push({
        language: lang.data,
        publishedAt: formatPublishedAt(r.published_at, now),
        segments,
      });
      if (versions.length >= MINUTES_VERSIONS_MAX) break;
    }
    return zMinutesVersions.parse({
      meetingId: input.meetingId,
      from: meeting.language,
      versions,
    });
  },
});

export const minutesVersionCommands = [minutesVersionPublish, minutesVersionUnpublish];
export const minutesVersionQueries = [minutesVersionGet];
