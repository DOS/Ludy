// SPDX-License-Identifier: AGPL-3.0-only
// Search across the transcript lines the caller reads (#2589, ADR-0047 point 2, meetings plan L2). A plain text search: no model call, no AI meter, and it works with
// AI off. The typed words are folded in SQL the way every line was folded when it was stored (ludy_kernel.search_fold: lower case, Vietnamese marks and đ removed), so
// "chiet khau" finds "chiết khấu". Which lines are found is decided twice. First by ludy_meetings.search_segment_ids (migration 20261226000000, restated by 20270117140000 and, for the one stage of the recorder, 20270326240000), a definer that finds the
// hits by the index and keeps the ones the caller reads (the recorder: one stage of their own meeting, their working draft while a draft line exists in it and the published lines otherwise (#4940); any other reader: published lines of a meeting they read; an owner
// or admin who is no reader finds nothing; a meeting past its text date is left out) and answers ids only. Then this query reads those ids under row security, which decides
// again for every row it returns. The audit row of a sensitive read hashes the typed words, so no query text lands in the audit log.
import { sql } from 'kysely';
import {
  MEETING_SEARCH_HITS_MAX,
  cleanLabelText,
  zMeetingSearchInput,
  type MeetingSearchHit,
  type MeetingSearchResult,
  type TranscriptStage,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { ROLES, clockNow, userOf } from './transcript.ts';

type Trx = QueryContext['trx'];

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay stays within 4-digit YYYY-MM-DD.
const MAX_VN_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');
const MAX_ISO_DATE_MS = Date.parse('9999-12-31T23:59:59.999Z');

function resolveClock(now?: Date): Date {
  if (!(now instanceof Date)) return new Date();
  const ms = now.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VN_DATE_MS ? now : new Date();
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

function safeHeldAtIso(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_ISO_DATE_MS ? raw.toISOString() : null;
  }
  if (typeof raw !== 'string') return null;
  const parsed = new Date(raw);
  const ms = parsed.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_ISO_DATE_MS ? parsed.toISOString() : null;
}

function safeStartSeconds(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * The hits of one page of the search, for the caller's own transaction: `size + 1` ids from the definer (which keeps the lines the caller reads), then those rows read under row security, which
 * decides again for every row. A line a row-security policy hides, or one of a meeting past its text date, is simply not there. Shared by the search and by the question box (A3, #3161), so both
 * see exactly the same lines and no other door to a meeting's text exists.
 */
export async function findSearchHits(
  trx: Trx,
  orgId: string,
  q: string,
  size: number,
  offset: number,
  now: Date = new Date(),
): Promise<{ hits: MeetingSearchHit[]; hasMore: boolean }> {
  const clock = resolveClock(now);
  const found = await sql<{ id: string }>`SELECT id FROM ludy_meetings.search_segment_ids(${q}, ${size + 1}, ${offset})`.execute(trx);
  const ids = dedupeIds(found.rows.map((r) => r.id));
  if (ids.length === 0) return { hits: [], hasMore: false };
  const hits = await readHits(trx, orgId, ids.slice(0, size), null, clock);
  return { hits, hasMore: ids.length > size };
}

// (#11635) The label the filter is given is cleaned (cleanLabelText): every run of spaces and tabs, the no-break space and the Unicode space separators (U+1680, U+2000 to U+200A, U+202F, U+205F, U+3000) becomes one ASCII space, and the ends are trimmed. A label stored BEFORE that clean (#11611) may still hold such a space, so the stored text is read the same way here (the same characters, the same runs,
// the same trim) and the two forms of one label match. The class is bound as a parameter (real characters, no escape to get wrong). The filter reads the labels of one meeting at a time (the join is on the meeting), so the extra work is a few short strings per candidate line and no index is used or needed.
const LABEL_SPACES_RE = '[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+';
/**
 * The rows of the given segment ids, in the order of the ids, read under the caller's row security (#4965: with a label, only the lines of the meetings that carry it, the label being read under its own
 * row policy too, so a label the caller cannot read matches nothing). A row row security hides, or one of a meeting past its text date, is simply not there: the answer for it is the answer for no match.
 */
async function readHits(trx: Trx, orgId: string, ids: readonly string[], label: string | null, now: Date = new Date()): Promise<MeetingSearchHit[]> {
  const uniqueIds = dedupeIds(ids);
  if (uniqueIds.length === 0) return [];
  const today = vnDay(resolveClock(now));
  let query = trx
    .selectFrom('ludy_meetings.transcript_segment as s')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 's.org_id').onRef('m.id', '=', 's.meeting_id'))
    .select([
      's.id as segment_id',
      's.meeting_id',
      's.speaker_label',
      's.text',
      's.stage',
      sql<string>`s.start_seconds::text`.as('start_seconds'),
      'm.title',
      sql<string>`COALESCE(m.started_at, m.created_at)`.as('held_at'),
    ])
    .where('s.org_id', '=', orgId)
    .where('s.id', 'in', uniqueIds)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]));
  if (label !== null) {
    // One label of a meeting matches by its lower-cased text (the table's unique index is on it), so a segment joins at most one label row.
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_meetings.meeting_label as l')
          .select('l.id')
          .whereRef('l.org_id', '=', 's.org_id')
          .whereRef('l.meeting_id', '=', 's.meeting_id')
          .where(sql<boolean>`pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(l.label, ${LABEL_SPACES_RE}::text, ' ', 'g'), ' ')) = pg_catalog.lower(${label})`),
      ),
    );
  }
  const rows = await query.execute();
  const byId = new Map(rows.map((r) => [r.segment_id, r]));
  const hits: MeetingSearchHit[] = [];
  for (const id of uniqueIds) {
    const r = byId.get(id);
    if (!r) continue;
    const heldAt = safeHeldAtIso(r.held_at);
    if (heldAt === null) continue;
    hits.push({
      meetingId: r.meeting_id,
      meetingTitle: r.title,
      heldAt,
      segmentId: r.segment_id,
      startSeconds: safeStartSeconds(r.start_seconds),
      speakerLabel: r.speaker_label,
      text: r.text,
      stage: r.stage as TranscriptStage,
    });
  }
  return hits;
}

// The definer answers a page of at most 51 ids from an offset of at most 200 (migration 20261226000000), and at most MEETING_SEARCH_HITS_MAX hits can be paged.
const DEFINER_PAGE = 51;

/**
 * The hits of one page of the search restricted to the meetings that carry a label (#4965), with no change to the definer: the ids of the hits the search can reach (the first MEETING_SEARCH_HITS_MAX, in
 * its order) are asked of the definer page by page, read under row security joined to the label, and the filtered list is paged here. The answer is exact within those reachable hits: `capped` (on the last page)
 * says there were more hits than that, which may hold more lines of the labelled meetings than the list shows.
 */
async function findLabelledSearchHits(
  trx: Trx,
  orgId: string,
  q: string,
  label: string,
  size: number,
  offset: number,
  now: Date = new Date(),
): Promise<{ hits: MeetingSearchHit[]; hasMore: boolean; capped: boolean }> {
  const clock = resolveClock(now);
  const seen = new Set<string>();
  const ids: string[] = [];
  for (let at = 0; at <= MEETING_SEARCH_HITS_MAX; at += DEFINER_PAGE) {
    const found = await sql<{ id: string }>`SELECT id FROM ludy_meetings.search_segment_ids(${q}, ${DEFINER_PAGE}, ${at})`.execute(trx);
    for (const row of found.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      ids.push(row.id);
    }
    if (found.rows.length < DEFINER_PAGE || ids.length > MEETING_SEARCH_HITS_MAX) break;
  }
  const reachable = ids.slice(0, MEETING_SEARCH_HITS_MAX);
  const hits = await readHits(trx, orgId, reachable, label, clock);
  const hasMore = hits.length > offset + size;
  // Like the unlabelled search, `capped` is said on the last page the filtered list can give (the client stops paging on it), and only when the search had more distinct hits than it can reach.
  return { hits: hits.slice(offset, offset + size), hasMore, capped: !hasMore && ids.length > MEETING_SEARCH_HITS_MAX };
}

export const meetingSearch = defineQuery({
  name: 'meetings.search',
  input: zMeetingSearchInput,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<MeetingSearchResult> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    // At most MEETING_SEARCH_HITS_MAX hits can be paged: a page ends there, and `capped` says there were more.
    const size = Math.min(input.limit, MEETING_SEARCH_HITS_MAX - input.offset);
    if (size < 1) return { hits: [], hasMore: false, capped: true };
    if (input.label !== undefined) {
      // A label that cleans to nothing matches no meeting: no hits, never the unfiltered search (the contract's trim keeps this from happening today; it is here so a change there cannot widen the search).
      const label = cleanLabelText(input.label);
      if (label === '') return { hits: [], hasMore: false, capped: false };
      // With a label (#4965) the page is made of the lines of the labelled meetings, from the hits the search can reach.
      const found = await findLabelledSearchHits(ctx.trx, ctx.orgId, input.q, label, size, input.offset, now);
      return { hits: found.hits, hasMore: found.hasMore, capped: found.capped };
    }
    const { hits, hasMore } = await findSearchHits(ctx.trx, ctx.orgId, input.q, size, input.offset, now);
    return { hits, hasMore, capped: hasMore && input.offset + size >= MEETING_SEARCH_HITS_MAX };
  },
});
