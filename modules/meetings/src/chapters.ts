// SPDX-License-Identifier: AGPL-3.0-only
// The table of contents of a meeting (#3844, ADR-0049 stage A): a short title and the second of the transcript line each chapter starts at. This is the part the recorder types and the readers read;
// the recorder's own Vy fills the same table in a later step. Who may read or write what is decided by the row policies of ludy_meetings.meeting_chapter (the recorder every stage, a reader of the
// meeting the published rows, a user context only), and these commands check it again. The chapters are published with the minutes (meetings.result.publish), replace the set published before, go
// with the meeting, and expire as a draft after 30 days. A start second must be the start of a real line of the transcript (the recorder reads every line of their meeting), each second once; a
// title holds no email address and no run of eight or more digits (the personal-data finder and erasure reach a title anyway, so nothing rests on that rule). Audit rows carry the meeting id and counts, never a title.
import { CHAPTERS_MAX, chapterTitleProblem, zChapters, zChaptersSave, zChaptersSaved, zMeetingRef, type Chapter, type Chapters } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { dayText, vnDay } from './retention.ts';
import { ROLES, missingAnchors, userOf } from './transcript.ts';

const TITLE_MESSAGES = {
  empty: 'A chapter needs a title',
  too_long: 'A chapter title is too long',
  multiline: 'A chapter title is one line',
  control: 'A chapter title holds a character that cannot be shown',
  contact: 'A chapter title holds no email address or phone number',
} as const;

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

// Leading/trailing whitespace (ASCII spaces, tabs, line breaks, Unicode inline spaces) trimmed on paste,
// excluding BOM/ZWSP/bidi/control/lone-surrogate characters so chapterTitleProblem rejects those explicitly.
const OUTER_WS_RE = /^[ \t\r\n\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[ \t\r\n\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
// Unicode inline space separators (excluding interior line breaks, tabs, C0/C1 controls, BOM, and invisible/bidi characters
// so chapterTitleProblem still rejects those explicitly as CHAPTER_TITLE_MULTILINE / CHAPTER_TITLE_CONTROL).
const INLINE_SPACE_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

/**
 * Normalizes a chapter title for validation, storage, and AI taint comparison:
 * normalizes Vietnamese text to NFC, trims outer whitespace, and collapses interior Unicode inline space
 * separators to a single ASCII space, while preserving interior line breaks and all control, bidi,
 * zero-width, BOM, invisible, and lone-surrogate characters so `chapterTitleProblem` rejects them explicitly.
 */
export function normalizeChapterTitle(raw: string): string {
  return raw.normalize('NFC').replace(OUTER_WS_RE, '').replace(INLINE_SPACE_RE, ' ');
}

export interface ChapterMeetingRow {
  id: string;
  recorder_user_id: string;
}

/**
 * Loads meeting metadata (id, recorder_user_id, text_retention_date) under caller RLS without acquiring row locks,
 * failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date relative to `now`.
 */
export async function readChapterMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  now: Date,
): Promise<ChapterMeetingRow> {
  const meeting = await trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
  };
}

// Re-reads the meeting without a row lock when a recorder-scoped FOR NO KEY UPDATE returns 0 rows under
// meeting_update RLS, distinguishing a non-recorder or concurrent recorder transfer on a still-readable
// unexpired meeting (403 FORBIDDEN) from an unreadable, deleted, or expired meeting (404 MEETING_NOT_FOUND).
async function failClosedMissingMeeting(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
  what: string,
): Promise<never> {
  const readable = await readChapterMeeting(trx, orgId, meetingId, now);
  if (readable.recorder_user_id !== userId) throw recorderOnly(what);
  throw notFound();
}

// Names the draft set as it is now: how many chapters it has and when the last of them changed (null when there is no draft or no valid timestamp).
// A form sends it back as `basedOn` (#5926); a redaction, an erase, a new draft or another save changes it. The stamp is read the way notes.get reads
// its own, to the millisecond (#5786). A read makes it from the stamps of the very rows it returns, so the version belongs to the rows; a save reads
// it in the database, under the meeting's lock.
export function versionOf(stamps: readonly (string | Date)[]): string | null {
  if (stamps.length === 0) return null;
  let maxMs = Number.NEGATIVE_INFINITY;
  let found = false;
  for (const stamp of stamps) {
    const ms = stamp instanceof Date ? stamp.getTime() : new Date(stamp).getTime();
    if (Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS && (!found || ms > maxMs)) {
      maxMs = ms;
      found = true;
    }
  }
  if (!found) return null;
  return `${stamps.length}:${new Date(maxMs).toISOString()}`;
}

async function draftVersion(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<string> {
  const row = await trx
    .selectFrom('ludy_meetings.meeting_chapter')
    .select([sql<string>`count(*)::text`.as('n'), sql<string | null>`max(updated_at)::text`.as('last')])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .executeTakeFirstOrThrow();
  if (row.last === null) return '';
  const lastMs = new Date(row.last).getTime();
  if (!Number.isFinite(lastMs) || lastMs < MIN_VALID_DATE_MS || lastMs > MAX_VALID_DATE_MS) return '';
  return `${row.n}:${new Date(lastMs).toISOString()}`;
}

export const chaptersSave = defineCommand({
  name: 'meetings.chapters.save',
  input: zChaptersSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // Lock the meeting row first so recorder ownership, text retention, draft version, anchors, and replacement run
    // under the same serialized row hold (matching publish, delete, and erase). When meeting_update RLS yields 0 rows,
    // re-read without a lock to distinguish a non-recorder (403 FORBIDDEN) from missing/unreadable/expired (404).
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!locked) {
      return await failClosedMissingMeeting(ctx.trx, ctx.orgId, input.meetingId, userId, now, 'write its chapters');
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly('write its chapters');
    }
    const chapters = input.chapters
      .map((c) => ({ title: normalizeChapterTitle(c.title), startSeconds: c.startSeconds }))
      .sort((a, b) => a.startSeconds - b.startSeconds);
    for (const chapter of chapters) {
      const problem = chapterTitleProblem(chapter.title);
      if (problem) throw new DomainError(`CHAPTER_TITLE_${problem.toUpperCase()}`, 422, TITLE_MESSAGES[problem]);
    }
    if (new Set(chapters.map((c) => c.startSeconds)).size !== chapters.length) {
      throw new DomainError('CHAPTER_DUPLICATE_SECOND', 422, 'Two chapters start at the same second');
    }
    // Checked under that lock: an erase or a redaction of the draft is before this save or after it (#5926).
    if (input.basedOn !== undefined && (await draftVersion(ctx.trx, ctx.orgId, input.meetingId)) !== input.basedOn) {
      throw new DomainError('DRAFT_STALE', 409, 'This draft changed since you opened it; read it again before saving');
    }
    if (chapters.length > 0) {
      // Each second must be the start (to the whole second) of a line of this meeting's transcript, which the recorder reads in full.
      const missing = await missingAnchors(ctx, input.meetingId, chapters.map((c) => c.startSeconds));
      if (missing.length > 0) throw new DomainError('CHAPTER_NOT_ANCHORED', 422, 'A chapter must start at a line of the transcript');
    }
    // The draft set is replaced whole. A chapter that starts at the second of a chapter the model wrote, or that carries its normalized title,
    // keeps the mark (and the run it came from) even when the other is edited: only the recorder's review (meetings.draft.review) clears it,
    // never a save. A chapter at any other second with another title is the recorder's own.
    const runBySecond = new Map<number, string | null>();
    const runByTitle = new Map<string, string | null>();
    if (chapters.length > 0) {
      const marked = await ctx.trx
        .selectFrom('ludy_meetings.meeting_chapter')
        .select(['start_seconds', 'title', 'source_run_id'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .where('tainted', '=', true)
        .orderBy('position')
        .orderBy('id')
        .limit(CHAPTERS_MAX)
        .execute();
      for (const m of marked) {
        if (!runBySecond.has(m.start_seconds)) runBySecond.set(m.start_seconds, m.source_run_id);
        const key = normalizeChapterTitle(m.title);
        if (!runByTitle.has(key)) runByTitle.set(key, m.source_run_id);
      }
    }
    // The mark follows the chapter by its second or by its normalized title: moving a chapter to another line, or changing only its title, never clears it.
    const markOf = (c: { title: string; startSeconds: number }): { marked: boolean; fromRunId: string | null } => {
      const bySecond = runBySecond.has(c.startSeconds);
      const byTitle = runByTitle.has(c.title);
      return {
        marked: bySecond || byTitle,
        fromRunId: bySecond ? (runBySecond.get(c.startSeconds) ?? null) : (runByTitle.get(c.title) ?? null),
      };
    };
    await ctx.trx.deleteFrom('ludy_meetings.meeting_chapter').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').execute();
    if (chapters.length > 0) {
      // Keep created_at / updated_at on the database clock (pg_catalog.now() column default) so draftVersion
      // stays monotonic with redact.ts, personal_erase, draft_review, and chaptersCopy even under app/DB clock skew.
      await ctx.trx
        .insertInto('ludy_meetings.meeting_chapter')
        .values(
          chapters.map((c, i) => {
            const mark = markOf(c);
            return {
              org_id: ctx.orgId,
              meeting_id: input.meetingId,
              stage: 'draft' as const,
              position: i + 1,
              title: c.title,
              start_seconds: c.startSeconds,
              tainted: mark.marked,
              source_run_id: mark.fromRunId,
            };
          }),
        )
        .execute();
    }
    ctx.audit({ meetingId: input.meetingId, chapters: chapters.length });
    return zChaptersSaved.parse({ meetingId: input.meetingId, chapters: chapters.length });
  },
});

// What the caller may read of the meeting's chapters: the recorder the draft beside the published set, a reader the published set only (the table's row policy decides; the draft is then empty).
// A sensitive read, as the summary's: it leaves an audit row naming the meeting.
export const chaptersGet = defineQuery({
  name: 'meetings.chapters.get',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<Chapters> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    await readChapterMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_chapter')
      .select(['id', 'stage', 'position', 'title', 'start_seconds', 'tainted', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('position')
      .orderBy('id')
      .limit(CHAPTERS_MAX * 2)
      .execute();
    const draftRows = rows.filter((r) => r.stage === 'draft').slice(0, CHAPTERS_MAX);
    const publishedRows = rows.filter((r) => r.stage === 'published').slice(0, CHAPTERS_MAX);
    const toChapter = (r: (typeof rows)[number]): Chapter => ({
      id: r.id,
      position: r.position,
      title: r.title,
      startSeconds: r.start_seconds,
      tainted: r.tainted,
    });
    return zChapters.parse({
      meetingId: input.meetingId,
      draft: draftRows.map(toChapter),
      published: publishedRows.map(toChapter),
      draftVersion: versionOf(draftRows.map((r) => r.updated_at)) ?? '',
    });
  },
});

export const chaptersCommands = [chaptersSave];
export const chaptersQueries = [chaptersGet];
