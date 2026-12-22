// SPDX-License-Identifier: AGPL-3.0-only
// Keyword trackers across meetings (#4818, plan docs/plan/meetings.md L22). The contract is packages/kernel-contract/src/meeting-trackers.ts.
//
// meetings.tracker.add      an owner or admin adds a keyword or phrase (at most 20 an org, one row per term whatever the case)
// meetings.tracker.remove   deletes a term
// meetings.tracker.list     the terms, for every member of the org (a viewer must know the words to read a count)
// meetings.tracker.hits     for one meeting: each term that came up, how often and the seconds of the lines; read under the caller's own row security, so a reader counts the published lines and the
//                           recorder the draft (as the transcript panel shows it); sensitive (an audit row names the meeting). A word typed with marks ("giá") is found with its marks only.
// meetings.tracker.week     for a week: each term that came up in the meetings the caller reads, with the count and the meetings (title as the caller already reads it); sensitive
//
// Everything is counted by code in the caller's own transaction from lines the caller may read: nothing about a hit is stored, no meeting text is returned (only seconds, counts and titles), no model
// is called, and an owner or an admin has no extra right to read a meeting. The audit row of a command carries the term's id and the number of terms, never the word (it can be a competitor's name).
import { sql } from 'kysely';
import {
  TRACKER_SECONDS_MAX,
  TRACKER_TERMS_MAX,
  TRACKER_WEEK_LISTED_MAX,
  TRACKER_WEEK_MEETINGS_MAX,
  glossaryTermProblem,
  zTrackerAdd,
  zTrackerDone,
  zTrackerHits,
  zTrackerList,
  zTrackerMeetingInput,
  zTrackerRemove,
  zTrackerTerms,
  zTrackerWeek,
  zTrackerWeekInput,
  type TrackerHits,
  type TrackerTerms,
  type TrackerWeek,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { weekBounds } from './load.ts';
import { vnDay, vnDayStart } from './retention.ts';
import { countNeedle, lineWords, needleOf, type Needle } from './tracker-count.ts';
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

// The most lines one meeting counts, and the most a week counts (the week says so when it hit the limit).
const MEETING_LINES_MAX = 20_000;
const WEEK_LINES_MAX = 60_000;
const ERROR_CAUSE_MAX_DEPTH = 8;
// Strip variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), invisible Hangul/Mongolian/Braille fillers,
// and Mongolian free variation selectors (U+180B..U+180D kept outside [...] for lint) in addition to stripUnsafeUnicode.
const EXTRA_INVISIBLE_RE = /(?:[\u115f\u1160\u180e\u180f\u2800\u3164\uffa0]|[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\u180b|\u180c|\u180d)+/gu;

const notFound = () => new DomainError('TRACKER_TERM_NOT_FOUND', 404, 'Term not found');
const taken = () => new DomainError('TRACKER_TERM_TAKEN', 409, 'This word is already tracked');

function readProp(target: unknown, key: string): unknown {
  if (typeof target !== 'object' || target === null) return undefined;
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function canonicalUuid(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Strips lone surrogates, controls, BiDi/zero-width invisibles, tags, variation selectors, and invisible fillers, collapses whitespace, composes NFC, and trims. */
export function cleanTrackerText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeUnicode(raw)
    .replace(EXTRA_INVISIBLE_RE, '')
    .replace(/[\p{Zl}\p{Zp}\s]+/gu, ' ')
    .normalize('NFC')
    .trim();
}

/** Canonical case-folded advisory lock key serializing tracker mutations per organization. */
export function trackerOrgLockKey(orgId: string): string {
  return `ludy.meetings.tracker:${canonicalUuid(orgId)}`;
}

export interface TrackerTermInput {
  readonly id: string;
  readonly term: string;
}

export interface MeetingTrackerSegmentInput {
  readonly second: number;
  readonly text: unknown;
}

export interface WeeklyTrackerMeetingInput {
  readonly id: string;
  readonly title: string;
}

export interface WeeklyTrackerSegmentInput {
  readonly meeting_id: string;
  readonly text: unknown;
}

export interface TrackerMeetingRankable {
  readonly meetingId: string;
  readonly count: number;
}

export interface TrackerTermRankable {
  readonly id: string;
  readonly term: string;
  readonly count: number;
}

/** True when an error (or its nested `cause` chain, bounded and cycle-safe) carries Postgres unique violation code `23505`. */
export function isUniqueViolationError(error: unknown): boolean {
  let current: unknown = error;
  const visited = new Set<object>();
  for (let depth = 0; depth <= ERROR_CAUSE_MAX_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    if (visited.has(current)) return false;
    visited.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    let code: unknown;
    try {
      code = candidate.code;
    } catch {
      code = undefined;
    }
    if (code === '23505') return true;
    try {
      current = candidate.cause;
    } catch {
      return false;
    }
  }
  return false;
}

/** Clamp a transcript timestamp second to a non-negative safe integer compatible with `zTrackerHits`. */
export function clampSecond(second: number): number {
  return typeof second === 'number' && Number.isFinite(second) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(second))) : 0;
}

function safeCount(count: unknown): number {
  return typeof count === 'number' && Number.isFinite(count) ? count : 0;
}

/** Strict weak-ordering comparator for meetings under a weekly tracked term (count desc, canonical meetingId asc). */
export function compareTrackerMeetings(a: TrackerMeetingRankable, b: TrackerMeetingRankable): number {
  const countA = safeCount(readProp(a, 'count'));
  const countB = safeCount(readProp(b, 'count'));
  if (countA !== countB) return countB > countA ? 1 : -1;
  const idA = canonicalUuid(readProp(a, 'meetingId'));
  const idB = canonicalUuid(readProp(b, 'meetingId'));
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

/** Strict weak-ordering comparator for weekly tracked terms (count desc, sanitized Vietnamese NFC lowercase term asc, canonical id asc). */
export function compareTrackerTerms(a: TrackerTermRankable, b: TrackerTermRankable): number {
  const countA = safeCount(readProp(a, 'count'));
  const countB = safeCount(readProp(b, 'count'));
  if (countA !== countB) return countB > countA ? 1 : -1;
  const termA = cleanTrackerText(readProp(a, 'term')).toLowerCase();
  const termB = cleanTrackerText(readProp(b, 'term')).toLowerCase();
  if (termA < termB) return -1;
  if (termA > termB) return 1;
  const idA = canonicalUuid(readProp(a, 'id'));
  const idB = canonicalUuid(readProp(b, 'id'));
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

async function requireOwnerOrAdmin(trx: Trx, orgId: string, userId: string): Promise<void> {
  // Lock the caller's membership row FOR SHARE so both concurrent role demotions (UPDATE role / FOR NO KEY UPDATE
  // or FOR UPDATE) and member removals (DELETE) serialize with this mutation and cannot slip past the role check.
  const row = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .forShare()
    .executeTakeFirst();
  if (row?.role !== 'owner' && row?.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'Only an owner or admin chooses the tracked words');
}

async function acquireTrackerOrgLock(trx: Trx, orgId: string): Promise<void> {
  // Serialize tracker adds and removes per org so concurrent mutations cannot race at TRACKER_TERMS_MAX or skew termCount audits.
  const key = trackerOrgLockKey(orgId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

function termTaken(error: unknown): never {
  if (isUniqueViolationError(error)) throw taken();
  throw error;
}

async function readTerms(trx: Trx, orgId: string): Promise<Array<{ id: string; term: string }>> {
  const rows = await trx
    .selectFrom('ludy_meetings.tracker_term')
    .select(['id', 'term'])
    .where('org_id', '=', orgId)
    .orderBy(sql`pg_catalog.lower(term)`)
    .orderBy('id')
    .limit(TRACKER_TERMS_MAX)
    .execute();
  return rows.flatMap((row) => {
    const id = canonicalUuid(readProp(row, 'id'));
    const term = cleanTrackerText(readProp(row, 'term'));
    return id === '' || term === '' ? [] : [{ id, term }];
  });
}

// The needles of the terms, and the terms that have one.
function needles(terms: ReadonlyArray<TrackerTermInput>): Array<{ id: string; term: string; target: Needle }> {
  return terms.flatMap((t) => {
    const id = canonicalUuid(readProp(t, 'id'));
    const term = cleanTrackerText(readProp(t, 'term'));
    if (id === '' || term === '') return [];
    const target = needleOf(term);
    return target === null ? [] : [{ id, term, target }];
  });
}

/** Aggregate per-meeting tracker hits with clamped timestamps and non-adjacent duplicate deduplication. */
export function collectMeetingTrackerHits(
  terms: ReadonlyArray<TrackerTermInput>,
  rows: ReadonlyArray<MeetingTrackerSegmentInput>,
  secondsMax: number = TRACKER_SECONDS_MAX,
): TrackerHits['hits'] {
  const tracked = needles(terms);
  if (tracked.length === 0 || rows.length === 0) return [];
  const maxSeconds = Number.isFinite(secondsMax) ? Math.max(0, Math.floor(secondsMax)) : TRACKER_SECONDS_MAX;
  const lines: Array<{ second: number; words: { strict: string; loose: string } }> = [];
  for (const row of rows) {
    const text = readProp(row, 'text');
    if (typeof text !== 'string' || text.length === 0) continue;
    const rawSecond = readProp(row, 'second');
    lines.push({ second: clampSecond(rawSecond as number), words: lineWords(text.replace(EXTRA_INVISIBLE_RE, '')) });
  }
  if (lines.length === 0) return [];
  return tracked.flatMap((t) => {
    let count = 0;
    const seen = new Set<number>();
    const seconds: number[] = [];
    for (const line of lines) {
      const n = countNeedle(line.words, t.target);
      if (n === 0) continue;
      count += n;
      if (seen.size <= maxSeconds && !seen.has(line.second)) {
        seen.add(line.second);
        if (seconds.length < maxSeconds) seconds.push(line.second);
      }
    }
    return count === 0 ? [] : [{ id: t.id, term: t.term, count, seconds, more: seen.size > seconds.length }];
  });
}

/** Aggregate and deterministically rank weekly tracker hits across meetings. */
export function rankWeeklyTrackerHits(
  terms: ReadonlyArray<TrackerTermInput>,
  meetings: ReadonlyArray<WeeklyTrackerMeetingInput>,
  segments: ReadonlyArray<WeeklyTrackerSegmentInput>,
  listedMax: number = TRACKER_WEEK_LISTED_MAX,
): TrackerWeek['terms'] {
  const tracked = needles(terms);
  if (tracked.length === 0 || meetings.length === 0) return [];
  const maxListed = Number.isFinite(listedMax) ? Math.max(0, Math.floor(listedMax)) : TRACKER_WEEK_LISTED_MAX;
  const byMeeting = new Map<string, string[]>();
  for (const seg of segments) {
    const meetingId = canonicalUuid(readProp(seg, 'meeting_id'));
    const text = readProp(seg, 'text');
    if (meetingId === '' || typeof text !== 'string' || text.length === 0) continue;
    const list = byMeeting.get(meetingId);
    if (list) list.push(text);
    else byMeeting.set(meetingId, [text]);
  }
  const seenMeetings = new Set<string>();
  const perTerm = new Map<string, Array<{ meetingId: string; title: string; count: number }>>();
  for (const m of meetings) {
    const meetingId = canonicalUuid(readProp(m, 'id'));
    if (meetingId === '' || seenMeetings.has(meetingId)) continue;
    seenMeetings.add(meetingId);
    const words = (byMeeting.get(meetingId) ?? []).map((text) => lineWords(text.replace(EXTRA_INVISIBLE_RE, '')));
    if (words.length === 0) continue;
    const title = cleanTrackerText(readProp(m, 'title'));
    for (const t of tracked) {
      const count = words.reduce((sum, w) => sum + countNeedle(w, t.target), 0);
      if (count > 0) {
        const list = perTerm.get(t.id);
        if (list) list.push({ meetingId, title, count });
        else perTerm.set(t.id, [{ meetingId, title, count }]);
      }
    }
  }
  const result = tracked.flatMap((t) => {
    const hit = perTerm.get(t.id);
    if (!hit) return [];
    const ranked = [...hit].sort(compareTrackerMeetings);
    return [
      {
        id: t.id,
        term: t.term,
        count: hit.reduce((sum, h) => sum + h.count, 0),
        meetings: ranked.slice(0, maxListed),
        moreMeetings: Math.max(0, ranked.length - maxListed),
      },
    ];
  });
  result.sort(compareTrackerTerms);
  return result;
}

export const trackerAdd = defineCommand({
  name: 'meetings.tracker.add',
  input: zTrackerAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input) => {
    const orgId = canonicalUuid(ctx.orgId);
    const userId = canonicalUuid(userOf(ctx.actor));
    await requireOwnerOrAdmin(ctx.trx, orgId, userId);
    const term = cleanTrackerText(readProp(input, 'term'));
    const problem = glossaryTermProblem(term);
    if (problem !== null || needleOf(term) === null) {
      throw new DomainError('INVALID', 422, problem ?? 'A term cannot be empty');
    }
    await acquireTrackerOrgLock(ctx.trx, orgId);
    const have = await ctx.trx.selectFrom('ludy_meetings.tracker_term').select(sql<number>`pg_catalog.count(*)::int`.as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    if (have.n >= TRACKER_TERMS_MAX) throw new DomainError('TRACKER_MAX', 422, `An organization tracks at most ${TRACKER_TERMS_MAX} words; remove one first`);
    const row = await ctx.trx
      .insertInto('ludy_meetings.tracker_term')
      .values({ org_id: orgId, term, created_by: userId })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch(termTaken);
    const termId = canonicalUuid(row.id);
    ctx.audit({ termId, termCount: have.n + 1 });
    return zTrackerDone.parse({ termId });
  },
});

export const trackerRemove = defineCommand({
  name: 'meetings.tracker.remove',
  input: zTrackerRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  handler: async (ctx, input) => {
    const orgId = canonicalUuid(ctx.orgId);
    const userId = canonicalUuid(userOf(ctx.actor));
    const termId = canonicalUuid(input.termId);
    await requireOwnerOrAdmin(ctx.trx, orgId, userId);
    await acquireTrackerOrgLock(ctx.trx, orgId);
    const gone = await ctx.trx.deleteFrom('ludy_meetings.tracker_term').where('org_id', '=', orgId).where('id', '=', termId).returning('id').executeTakeFirst();
    if (!gone) throw notFound();
    const removedId = canonicalUuid(gone.id) || termId;
    const left = await ctx.trx.selectFrom('ludy_meetings.tracker_term').select(sql<number>`pg_catalog.count(*)::int`.as('n')).where('org_id', '=', orgId).executeTakeFirstOrThrow();
    ctx.audit({ termId: removedId, termCount: left.n });
    return zTrackerDone.parse({ termId: removedId });
  },
});

export const trackerList = defineQuery({
  name: 'meetings.tracker.list',
  input: zTrackerList,
  access: ROLES,
  handler: async (ctx): Promise<TrackerTerms> => {
    userOf(ctx.actor);
    const orgId = canonicalUuid(ctx.orgId);
    return zTrackerTerms.parse({ terms: await readTerms(ctx.trx, orgId) });
  },
});

export const trackerHits = defineQuery({
  name: 'meetings.tracker.hits',
  input: zTrackerMeetingInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: canonicalUuid(input.meetingId) }),
  handler: async (ctx, input): Promise<TrackerHits> => {
    const orgId = canonicalUuid(ctx.orgId);
    const userId = canonicalUuid(userOf(ctx.actor));
    const meetingId = canonicalUuid(input.meetingId);
    const now = clockNow(ctx);
    // 404 when the caller cannot read the meeting or its text period has ended.
    const meeting = await openMeeting(ctx.trx, orgId, meetingId, now);
    const canonicalMeetingId = canonicalUuid(meeting.id) || meetingId;
    const terms = await readTerms(ctx.trx, orgId);
    const tracked = needles(terms);
    if (tracked.length === 0) return zTrackerHits.parse({ meetingId: canonicalMeetingId, tracked: terms.length, hits: [] });
    // Select the caller's active stage in SQL before the line cap, so a dual-stage meeting never truncates across both stages combined.
    // Only the recorder can read draft rows under RLS, so non-recorder readers filter directly to 'published' without scanning hidden draft rows.
    const isRecorder = canonicalUuid(meeting.recorder_user_id) === userId;
    let segQuery = ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select(['text', sql<number>`pg_catalog.floor(start_seconds)::int`.as('second')])
      .where('org_id', '=', orgId)
      .where('meeting_id', '=', canonicalMeetingId);
    segQuery = isRecorder
      ? segQuery.where(
          'stage',
          '=',
          sql<'draft' | 'published'>`CASE WHEN EXISTS (
            SELECT 1
            FROM ludy_meetings.transcript_segment d
            WHERE d.org_id = ${orgId}::uuid
              AND d.meeting_id = ${canonicalMeetingId}::uuid
              AND d.stage = 'draft'
          ) THEN 'draft' ELSE 'published' END`,
        )
      : segQuery.where('stage', '=', 'published');
    const rows = await segQuery.orderBy('start_seconds').orderBy('id').limit(MEETING_LINES_MAX).execute();
    const hits = collectMeetingTrackerHits(terms, rows);
    return zTrackerHits.parse({ meetingId: canonicalMeetingId, tracked: terms.length, hits });
  },
});

export const trackerWeek = defineQuery({
  name: 'meetings.tracker.week',
  input: zTrackerWeekInput,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<TrackerWeek> => {
    const orgId = canonicalUuid(ctx.orgId);
    const userId = canonicalUuid(userOf(ctx.actor));
    const now = clockNow(ctx);
    const week = weekBounds(now, input.weeksBack);
    const terms = await readTerms(ctx.trx, orgId);
    const tracked = needles(terms);
    const empty = { weekStart: week.start, weekEnd: week.last, tracked: terms.length, meetings: 0, cut: false, terms: [] };
    if (tracked.length === 0) return zTrackerWeek.parse(empty);
    // A meeting whose text period has ended is gone for every reader (as in openMeeting); the nightly purge may not have run yet. The meetings are the ones the caller reads (row security).
    const today = vnDay(now);
    const weekStart = new Date(vnDayStart(week.start));
    const weekEnd = new Date(vnDayStart(week.end));
    const heldAt = sql`COALESCE(m.started_at, m.created_at)`;
    const meetings = await ctx.trx
      .selectFrom('ludy_meetings.meeting as m')
      .select(['m.id', 'm.title', 'm.recorder_user_id'])
      .where('m.org_id', '=', orgId)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]))
      .where(sql<boolean>`${heldAt} >= ${weekStart}`)
      .where(sql<boolean>`${heldAt} < ${weekEnd}`)
      .orderBy(heldAt, 'asc')
      .orderBy('m.id', 'asc')
      .limit(TRACKER_WEEK_MEETINGS_MAX + 1)
      .execute();
    const cut = meetings.length > TRACKER_WEEK_MEETINGS_MAX;
    const counted = meetings.slice(0, TRACKER_WEEK_MEETINGS_MAX).flatMap((m) => {
      const id = canonicalUuid(readProp(m, 'id'));
      if (id === '') return [];
      return [{ id, title: cleanTrackerText(readProp(m, 'title')), recorder_user_id: canonicalUuid(readProp(m, 'recorder_user_id')) }];
    });
    if (counted.length === 0) return zTrackerWeek.parse(empty);
    const meetingIds = counted.map((m) => m.id);
    const isRecorders = counted.map((m) => m.recorder_user_id === userId);
    // Select each meeting's active stage once before the line cap, and keep the chronological meeting order so a cap trims the last meetings cleanly and never falls back to stale published lines.
    // Guard EXISTS with nested CASE on p.is_recorder so non-recorder readers never evaluate RLS across hidden draft rows.
    const { rows: lines } = await sql<{ meeting_id: string; text: string }>`
      WITH picked(meeting_id, is_recorder, ord) AS (
        SELECT t.meeting_id, t.is_recorder, t.ord
        FROM ROWS FROM (
          pg_catalog.unnest(${sql.val(meetingIds)}::uuid[]),
          pg_catalog.unnest(${sql.val(isRecorders)}::boolean[])
        ) WITH ORDINALITY AS t(meeting_id, is_recorder, ord)
      ),
      active AS MATERIALIZED (
        SELECT
          p.meeting_id,
          p.ord,
          CASE
            WHEN p.is_recorder THEN
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM ludy_meetings.transcript_segment d
                  WHERE d.org_id = ${orgId}::uuid
                    AND d.meeting_id = p.meeting_id
                    AND d.stage = 'draft'
                ) THEN 'draft'
                ELSE 'published'
              END
            ELSE 'published'
          END AS stage
        FROM picked p
      )
      SELECT s.meeting_id, s.text
      FROM active a
      INNER JOIN ludy_meetings.transcript_segment s
        ON s.org_id = ${orgId}::uuid
       AND s.meeting_id = a.meeting_id
       AND s.stage = a.stage
      ORDER BY a.ord ASC, s.start_seconds ASC, s.id ASC
      LIMIT ${WEEK_LINES_MAX + 1}
    `.execute(ctx.trx);
    // More lines than the limit: the counts of the last meetings are partial, and the screen says so.
    const linesCut = lines.length > WEEK_LINES_MAX;
    const kept = linesCut ? lines.slice(0, WEEK_LINES_MAX) : lines;
    const result = rankWeeklyTrackerHits(terms, counted, kept);
    return zTrackerWeek.parse({ ...empty, meetings: counted.length, cut: cut || linesCut, terms: result });
  },
});

export const trackersCommands = [trackerAdd, trackerRemove];
export const trackersQueries = [trackerList, trackerHits, trackerWeek];
