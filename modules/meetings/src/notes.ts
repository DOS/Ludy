// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" (Meetings A5, #3163, plan docs/plan/meetings-integrations.md section 4.4): the recorder's own rough notes of a meeting. They are theirs alone to read and write (row
// security on ludy_meetings.meeting_note says so for every other member, owner and admin included, and for any agent context), typed by hand and never the model's, so there is no
// taint here and nothing needs AI. Saving an empty text deletes them. The notes go with the meeting (cascade: the recorder's delete, an owner's delete, the retention shred, the org purge).
// Vy's expansion of them is a separate run of the recorder's own Vy (apps/kernel member-vy-ports.ts) and lands in a Vy result the recorder copies into their draft, as the summary does.
// Audit rows carry the meeting id and a length, never the text.
import { NOTES_BODY_MAX, zMeetingRef, zNotes, zNotesAppend, zNotesAppended, zNotesSave, zNotesSaved, type Notes } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const WRITERS = ROLES;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

/** Maximum elapsed recording seconds accepted by note timestamp formatting (99:59:59). */
export const NOTE_ELAPSED_SECONDS_MAX = 359_999;

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const NOTE_LINE_BREAK_RE = /\r\n|\r|[\u0085\u2028\u2029]/g;
const INLINE_BREAK_WS_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
// Deliberately strips all Unicode format chars (\p{Cf}, including U+00AD soft hyphen, U+200B..U+200F zero-width/joiner
// chars, bidi overrides/isolates, and BOM), unassigned Tags block code points (U+E0000..U+E007F), and U+034F (CGJ,
// kept outside [...] to avoid misleading-character-class lint) so zero-width-only input cannot persist ghost notes.
const UNSAFE_NOTE_INLINE_RE = /(?:[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;
const UNSAFE_NOTE_BODY_RE = /(?:(?![\t\n])\p{Cc}|[\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;
const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|([+-])(\d{2}):(\d{2}))$/;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);
const notesStale = () => new DomainError('NOTES_STALE', 409, 'The notes changed since you opened them; read them again before saving');

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

function isMeetingTextExpired(textDay: string | null, now: Date): boolean {
  return textDay !== null && dayText(textDay) <= vnDay(now);
}

function countCodePoints(text: string): number {
  return Array.from(text).length;
}

/** Clamps elapsed recording seconds to a finite integer in [0, NOTE_ELAPSED_SECONDS_MAX] (non-finite or negative -> 0). */
export function clampNoteElapsedSeconds(elapsedSeconds: number): number {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return 0;
  return Math.min(NOTE_ELAPSED_SECONDS_MAX, Math.floor(elapsedSeconds));
}

/** Formats elapsed recording seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching the web recorder and desktop pill. */
export function formatNoteTimestamp(elapsedSeconds: number): string {
  const total = clampNoteElapsedSeconds(elapsedSeconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `[${h}:${two(m)}:${two(s)}]` : `[${two(m)}:${two(s)}]`;
}

/** Sanitizes optional quick-note text and formats one timestamped private-note line (`[mm:ss] <text>` or `[mm:ss] ★`). */
export function formatNoteAppendLine(elapsedSeconds: number, text?: string): string {
  const stamp = formatNoteTimestamp(elapsedSeconds);
  const cleanText = (text ?? '')
    .replace(LONE_SURROGATE_RE, '')
    .replace(INLINE_BREAK_WS_RE, ' ')
    .replace(UNSAFE_NOTE_INLINE_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  return `${stamp} ${cleanText || '★'}`;
}

/**
 * Sanitizes a full personal note body for storage: strips lone UTF-16 surrogates, normalizes line breaks
 * (`\r\n`, `\r`, U+0085, U+2028, U+2029) to `\n`, strips unsafe control/format/bidi/zero-width/tag characters
 * while preserving `\n` and `\t`, composes Vietnamese text to NFC, and trims outer whitespace so invisible-only
 * bodies normalize to `''`.
 */
export function sanitizeNoteBody(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(NOTE_LINE_BREAK_RE, '\n')
    .replace(UNSAFE_NOTE_BODY_RE, '')
    .normalize('NFC')
    .trim();
}

/**
 * Strictly parses an RFC 3339 timestamp string (`YYYY-MM-DDTHH:MM:SS(.frac)?(Z|[+-]HH:MM)`) into UTC epoch
 * milliseconds, returning `null` for malformed strings, missing timezone offsets, calendar rollovers, or out-of-range dates.
 */
export function parseNoteBasedOnMs(raw: string): number | null {
  const match = RFC3339_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7];
  const tz = match[8] as string;
  const offsetSign = match[9];
  const offsetHour = match[10] !== undefined ? Number(match[10]) : 0;
  const offsetMinute = match[11] !== undefined ? Number(match[11]) : 0;

  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (tz !== 'Z' && tz !== 'z' && (offsetHour > 23 || offsetMinute > 59)) return null;

  const ms = fraction ? Number(fraction.slice(0, 3).padEnd(3, '0')) : 0;
  const base = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (base.getUTCFullYear() !== year || base.getUTCMonth() !== month - 1 || base.getUTCDate() !== day) {
    return null;
  }

  const offsetMs =
    tz === 'Z' || tz === 'z'
      ? 0
      : (offsetSign === '+' ? 1 : -1) * (offsetHour * 60 + offsetMinute) * 60_000;
  const epochMs = base.getTime() - offsetMs;
  if (!Number.isFinite(epochMs) || epochMs < MIN_VALID_DATE_MS || epochMs > MAX_VALID_DATE_MS) {
    return null;
  }
  return epochMs;
}

// Plain unlocked read under caller RLS (never FOR SHARE), checking text retention against `now`.
async function readMeetingAt(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<{ id: string; recorder_user_id: string }> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || isMeetingTextExpired(meeting.text_day, now)) throw notFound();
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

// Acquires the meeting row lock FOR NO KEY UPDATE before checking ownership or retention so concurrent
// deletes, recorder transfers, retention updates, and note writes serialize without TOCTOU.
// When meeting_update RLS yields 0 rows, re-read unlocked to distinguish a non-recorder on a readable
// unexpired meeting (403 FORBIDDEN) from an unreadable, deleted, or expired meeting (404 MEETING_NOT_FOUND).
async function lockRecorderMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  what: string,
): Promise<{ id: string; recorder_user_id: string }> {
  const locked = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!locked) {
    const readable = await readMeetingAt(trx, orgId, meetingId, now);
    if (readable.recorder_user_id !== userId) throw recorderOnly(what);
    throw notFound();
  }
  if (isMeetingTextExpired(locked.text_day, now)) throw notFound();
  if (locked.recorder_user_id !== userId) throw recorderOnly(what);
  return { id: locked.id, recorder_user_id: locked.recorder_user_id };
}

export const notesSave = defineCommand({
  name: 'meetings.notes.save',
  input: zNotesSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // Lock the meeting row first so ownership, retention, basedOn check, and write serialize cleanly against
    // put_to_notes (#5786), redaction (#6056), meeting delete, and retention shred (zero TOCTOU).
    await lockRecorderMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'write its notes');
    const body = sanitizeNoteBody(input.body);
    // The limit is in code points, as the contract's and put_to_notes' (#5785): an astral character is one.
    const codePointCount = countCodePoints(body);
    if (codePointCount > NOTES_BODY_MAX) throw new DomainError('NOTES_TOO_LONG', 422, 'The notes are too long');
    // The note the editor loaded must still be the note: a put_to_notes, a redaction (#6056) or another tab wrote since, and a save from older text (or omitting basedOn, #6060) would silently
    // put removed text back. Omitting basedOn is treated as null ("no note yet"), so initial saves succeed while any overwrite or clear of an existing note must carry its current updatedAt stamp.
    const current = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select(sql<string>`updated_at::text`.as('updated_at'))
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    const currentMs = current ? new Date(current.updated_at).getTime() : null;
    if (currentMs !== null && !Number.isFinite(currentMs)) throw notesStale();
    if (input.basedOn === undefined || input.basedOn === null) {
      if (currentMs !== null) throw notesStale();
    } else {
      const expectedMs = parseNoteBasedOnMs(input.basedOn);
      if (expectedMs === null || currentMs === null || currentMs !== expectedMs) throw notesStale();
    }
    if (body === '') {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_note').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).execute();
      ctx.audit({ meetingId: input.meetingId, length: 0 });
      return zNotesSaved.parse({ meetingId: input.meetingId, saved: false, updatedAt: null });
    }
    // One row a meeting: a second save at the same moment waits on the first's row and then replaces it.
    const row = await ctx.trx
      .insertInto('ludy_meetings.meeting_note')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, body, created_at: now, updated_at: now })
      .onConflict((oc) => oc.columns(['org_id', 'meeting_id']).doUpdateSet({ body, updated_at: now }))
      .returning(sql<string>`updated_at::text`.as('updated_at'))
      .executeTakeFirstOrThrow();
    ctx.audit({ meetingId: input.meetingId, length: codePointCount });
    return zNotesSaved.parse({ meetingId: input.meetingId, saved: true, updatedAt: new Date(row.updated_at).toISOString() });
  },
});

// The recorder's own notes of the meeting; any other member is refused (the table shows them none either), and the read leaves an audit row naming the meeting.
export const notesGet = defineQuery({
  name: 'meetings.notes.get',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<Notes> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readMeetingAt(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw recorderOnly('read its notes');
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select(['body', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    return zNotes.parse({ meetingId: input.meetingId, body: row?.body ?? '', updatedAt: row ? new Date(row.updated_at).toISOString() : null });
  },
});

// Write-only live quick note or timestamp bookmark append from Ludy Desktop or Chrome Extension (#8827, ADR-0047 point 10).
// Appends one `[mm:ss]` line to the recorder's private notes (`ludy_meetings.meeting_note`) and NEVER reads or returns note content.
export const notesAppend = defineCommand({
  name: 'meetings.notes.append',
  input: zNotesAppend,
  extension: { scope: 'meetings' },
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (ctx.actor.type === 'user' && ctx.actor.extension) {
      // Acquire the meeting row lock BEFORE checking ended_at, retention, or reading notes so appends serialize cleanly against
      // meetings.media.record, meetings.meeting.recording_stopped, and concurrent meetings.notes.save calls (zero TOCTOU).
      // RLS UPDATE policy on ludy_meetings.meeting admits only the recorder, so non-recorders receive uniform 404 here.
      const meeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', 'extension_token_id', 'ended_at', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !meeting ||
        meeting.recorder_user_id !== userId ||
        meeting.extension_token_id !== ctx.actor.extension.tokenId ||
        isMeetingTextExpired(meeting.text_day, now)
      ) {
        throw notFound();
      }
      if (meeting.ended_at !== null) {
        throw new DomainError('MEETING_CAPTURE_ENDED', 409, 'This recording has already ended');
      }
    } else {
      await lockRecorderMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'write its notes');
    }

    const clampedElapsedSeconds = clampNoteElapsedSeconds(input.elapsedSeconds);
    const line = formatNoteAppendLine(clampedElapsedSeconds, input.text);
    const existingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select('body')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    const existing = existingRow?.body ?? '';
    const nextBody = existing ? `${existing}\n${line}` : line;
    const codePointCount = countCodePoints(nextBody);
    if (codePointCount < 1 || codePointCount > NOTES_BODY_MAX) {
      throw new DomainError('NOTES_TOO_LONG', 422, 'The notes are too long');
    }

    const row = await ctx.trx
      .insertInto('ludy_meetings.meeting_note')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, body: nextBody, created_at: now, updated_at: now })
      .onConflict((oc) => oc.columns(['org_id', 'meeting_id']).doUpdateSet({ body: nextBody, updated_at: now }))
      .returning(sql<string>`updated_at::text`.as('updated_at'))
      .executeTakeFirstOrThrow();
    ctx.audit({ meetingId: input.meetingId, length: codePointCount, elapsedSeconds: clampedElapsedSeconds });
    return zNotesAppended.parse({
      meetingId: input.meetingId,
      saved: true,
      updatedAt: new Date(row.updated_at).toISOString(),
    });
  },
});

export const notesCommands = [notesSave, notesAppend];
export const notesQueries = [notesGet];
