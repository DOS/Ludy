// SPDX-License-Identifier: AGPL-3.0-only
// Highlights on a transcript line or range (#4819, plan docs/plan/meetings.md L21): the recorder of a meeting or a reader of it marks a line, or a run of lines, and the meeting's readers see the
// mark on the meeting page. A highlight is an anchor (the start second of the first and of the last line) and the member who made it; it holds no text, so what a reader sees under it is the
// transcript they read now (a redacted line shows redacted, a line the recorder replaced shows what is there now), and the marks go with the meeting (the text retention shred, a delete, the org
// purge) because the row cascades. Who may read, add and remove is decided by the row policies of ludy_meetings.meeting_highlight (user context only; the recorder and the readers read and add for
// themselves; the author or the recorder removes; nobody edits), and these commands check it again. Each anchor must be the start second of a published line (a reader reads published lines only, and a mark on the recorder's
// draft would tell them where it is). One member has at most 50 marks in a meeting, and marking the same range twice is one mark. An audit row carries the meeting id and the two seconds, never a line.
import {
  HIGHLIGHTS_PER_MEMBER_MAX,
  zHighlightAdd,
  zHighlightAdded,
  zHighlightRemove,
  zHighlightRemoved,
  zHighlights,
  zMeetingRef,
  type Highlight,
  type HighlightAdded,
  type HighlightRemoved,
  type Highlights,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { dayText, vnDay } from './retention.ts';
import { cleanName } from './speaker.ts';
import { ROLES, lockPublishedLines, userOf } from './transcript.ts';

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const ERROR_CAUSE_MAX_DEPTH = 8;

/** Maximum distinct author UUIDs queried per ludy_kernel.member_profiles batch. */
export const HIGHLIGHT_AUTHORS_BATCH = 500;

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

/** Org-, meeting-, and member-scoped lowercase transaction advisory lock key for highlight adds. */
export function highlightMemberLockKey(orgId: string, meetingId: string, userId: string): string {
  return `meetings.highlight:${orgId.trim().toLowerCase()}:${meetingId.trim().toLowerCase()}:${userId.trim().toLowerCase()}`;
}

/** Deduplicates start and end anchor seconds when marking a single published line. */
export function distinctAnchorSeconds(startSeconds: number, endSeconds: number): number[] {
  return startSeconds === endSeconds ? [startSeconds] : [startSeconds, endSeconds];
}

function hasPgErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth <= ERROR_CAUSE_MAX_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (visited.has(current)) return false;
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && codes.has(candidate.code)) return true;
    current = candidate.cause;
  }
  return false;
}

const CONCURRENT_MEETING_GONE_PG_CODES = new Set(['23503', '42501']);

// Loads meeting readability metadata under caller RLS without acquiring row locks, failing closed with 404 MEETING_NOT_FOUND
// when unreadable, deleted, or past its text retention date relative to `now`.
async function readHighlightMeeting(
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
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return { id: meeting.id, recorder_user_id: meeting.recorder_user_id };
}

/** Loads cleaned author display names via ludy_kernel.member_profiles sequentially in bounded chunks, keyed by lowercase user ID. */
export async function loadHighlightAuthorNames(
  trx: QueryContext['trx'],
  authorIds: readonly string[],
  batchSize: number = HIGHLIGHT_AUTHORS_BATCH,
): Promise<Map<string, string>> {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of authorIds) {
    const id = raw.trim();
    const key = id.toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    unique.push(id);
  }
  const names = new Map<string, string>();
  const step = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : HIGHLIGHT_AUTHORS_BATCH;
  for (let i = 0; i < unique.length; i += step) {
    const chunk = unique.slice(i, i + step);
    const { rows: profiles } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${chunk}::uuid[])`.execute(trx);
    for (const p of profiles) {
      const name = cleanName(p.display_name);
      if (name !== '') names.set(p.user_id.trim().toLowerCase(), name);
    }
  }
  return names;
}

export const highlightAdd = defineCommand({
  name: 'meetings.highlight.add',
  input: zHighlightAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<HighlightAdded> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    // 404 when the caller cannot read the meeting or its text period has ended (checked before any advisory lock so non-readers cannot hold meeting locks).
    await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    // The published lines are held steady while they are read: a publish that replaces them waits for this transaction, or has finished and the lines read below are its new ones (#4971). The meeting row
    // itself cannot be locked here (a reader may add, and only the recorder may update the row), so the lock is the advisory one the publish takes too.
    await lockPublishedLines(ctx.trx, ctx.orgId, input.meetingId, 'read');
    // Re-verify meeting readability and retention after waiting for the published-lines lock.
    await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    // Both ends must be the start (to the whole second) of a PUBLISHED line: the readers of the meeting read published lines only, so a mark on a draft line would tell them where the recorder's draft
    // lines are, and a re-transcription would leave it pointing at nothing. The transcript's row security still decides which lines the caller reads.
    const targetSeconds = distinctAnchorSeconds(input.startSeconds, input.endSeconds);
    const found = await sql<{ second: number }>`
      SELECT DISTINCT pg_catalog.floor(s.start_seconds)::int AS second
        FROM ludy_meetings.transcript_segment s
       WHERE s.org_id = ${ctx.orgId}::uuid AND s.meeting_id = ${input.meetingId}::uuid AND s.stage = 'published'
         AND pg_catalog.floor(s.start_seconds)::int = ANY(${sql.val(targetSeconds)}::int[])`.execute(ctx.trx);
    const anchored = new Set(found.rows.map((r) => r.second));
    if (!targetSeconds.every((second) => anchored.has(second))) throw new DomainError('HIGHLIGHT_NOT_ANCHORED', 422, 'A highlight must start and end at a published line of the transcript');
    // One member's adds in one meeting are serialized under an org-namespaced, lowercase advisory lock BEFORE checking duplicates or the cap,
    // so concurrent duplicate adds at 49/50 return { created: false } idempotently instead of racing into 422 HIGHLIGHT_LIMIT.
    const memberLockKey = highlightMemberLockKey(ctx.orgId, input.meetingId, userId);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${memberLockKey}, 0))`.execute(ctx.trx);
    // Re-verify readability and retention after waiting on the member advisory lock (catches concurrent expiry, delete, or reader removal).
    await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const base = () =>
      ctx.trx.selectFrom('ludy_meetings.meeting_highlight').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('created_by', '=', userId);
    const mine = () => base().select(['id', 'start_seconds', 'end_seconds']);
    const again = await mine().where('start_seconds', '=', input.startSeconds).where('end_seconds', '=', input.endSeconds).executeTakeFirst();
    if (again) return zHighlightAdded.parse({ meetingId: input.meetingId, highlightId: again.id, created: false });
    const have = await base().select(sql<number>`pg_catalog.count(*)::int`.as('n')).executeTakeFirstOrThrow();
    if (have.n >= HIGHLIGHTS_PER_MEMBER_MAX) throw new DomainError('HIGHLIGHT_LIMIT', 422, `A member can have at most ${HIGHLIGHTS_PER_MEMBER_MAX} highlights in one meeting`);
    let row: { id: string } | undefined;
    try {
      row = await ctx.trx
        .insertInto('ludy_meetings.meeting_highlight')
        .values({ org_id: ctx.orgId, meeting_id: input.meetingId, created_by: userId, start_seconds: input.startSeconds, end_seconds: input.endSeconds, created_at: now })
        // A conflicting concurrent write (e.g. outside this advisory lock) lands on the unique constraint rather than failing with 23505.
        .onConflict((oc) => oc.columns(['org_id', 'meeting_id', 'created_by', 'start_seconds', 'end_seconds']).doNothing())
        .returning('id')
        .executeTakeFirst();
    } catch (error) {
      // A concurrent meeting delete or reader removal triggers FK 23503 or RLS 42501: fail closed as 404.
      if (hasPgErrorCode(error, CONCURRENT_MEETING_GONE_PG_CODES)) throw notFound();
      throw error;
    }
    if (!row) {
      const existing = await mine().where('start_seconds', '=', input.startSeconds).where('end_seconds', '=', input.endSeconds).executeTakeFirst();
      if (!existing) {
        // Distinguish concurrent meeting delete/expiry (404) from concurrent deletion of the conflicting highlight row (409).
        await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
        throw new DomainError('CONFLICT', 409, 'This highlight was changed concurrently; retry');
      }
      return zHighlightAdded.parse({ meetingId: input.meetingId, highlightId: existing.id, created: false });
    }
    ctx.audit({ meetingId: input.meetingId, highlightId: row.id, startSeconds: input.startSeconds, endSeconds: input.endSeconds, created: true });
    return zHighlightAdded.parse({ meetingId: input.meetingId, highlightId: row.id, created: true });
  },
});

export const highlightRemove = defineCommand({
  name: 'meetings.highlight.remove',
  input: zHighlightRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<HighlightRemoved> => {
    const userId = userOf(ctx.actor);
    const userKey = userId.trim().toLowerCase();
    const now = clockNow(ctx);
    const meeting = await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting_highlight')
      .select(['id', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('id', '=', input.highlightId)
      .executeTakeFirst();
    // A mark the caller cannot read is a mark that is not there, whatever its id.
    if (!row) throw new DomainError('HIGHLIGHT_NOT_FOUND', 404, 'Highlight not found');
    if (row.created_by.trim().toLowerCase() !== userKey && meeting.recorder_user_id.trim().toLowerCase() !== userKey) {
      throw new DomainError('FORBIDDEN', 403, 'Only the member who marked it or the recorder can remove a highlight');
    }
    // Atomic scoped delete (respecting REVOKE UPDATE on ludy_meetings.meeting_highlight): fails closed with 404 if removed concurrently.
    const deleted = await ctx.trx
      .deleteFrom('ludy_meetings.meeting_highlight')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('id', '=', row.id)
      .returning('id')
      .executeTakeFirst();
    if (!deleted) throw new DomainError('HIGHLIGHT_NOT_FOUND', 404, 'Highlight not found');
    ctx.audit({ meetingId: input.meetingId, highlightId: deleted.id });
    return zHighlightRemoved.parse({ meetingId: input.meetingId, highlightId: deleted.id });
  },
});

// The marks of the meeting the caller may read (the table's row policy decides), in the order of the transcript. No line text: the page reads the lines itself, the same ones the transcript panel shows.
// Not a sensitive read: a mark is two seconds and a name the org already knows the member by.
export const highlightList = defineQuery({
  name: 'meetings.highlight.list',
  input: zMeetingRef,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<Highlights> => {
    const userId = userOf(ctx.actor);
    const userKey = userId.trim().toLowerCase();
    const now = clockNow(ctx);
    await readHighlightMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_highlight')
      .select(['id', 'created_by', 'start_seconds', 'end_seconds'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('start_seconds')
      .orderBy('end_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .limit(2000)
      .execute();
    const authors = rows.map((r) => r.created_by).filter((id) => id.trim().toLowerCase() !== userKey);
    const names = await loadHighlightAuthorNames(ctx.trx, authors);
    const highlights: Highlight[] = rows.map((r) => {
      const authorKey = r.created_by.trim().toLowerCase();
      const mine = authorKey === userKey;
      return {
        id: r.id,
        startSeconds: r.start_seconds,
        endSeconds: r.end_seconds,
        mine,
        markedBy: mine ? null : (names.get(authorKey) ?? null),
      };
    });
    return zHighlights.parse({ meetingId: input.meetingId, highlights });
  },
});

export const highlightsCommands = [highlightAdd, highlightRemove];
export const highlightsQueries = [highlightList];
