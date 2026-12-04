// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (#6257, slice 1): the decisions of the published minutes the caller can read, newest meeting first, as one read. Plan docs/plan/meetings.md.
//
// meetings.decisions.list   a page of decisions with the filters (series, linked deal, linked project, held between two days, words of the decision) and the series the caller can filter by.
//
// NOTHING IS STORED OR COPIED. Every row is read at the time of the question from the published `meeting_result` of a meeting, in the caller's own transaction, so row security decides which meetings exist
// for the caller (an attendees-only meeting they do not read is not a row, not even in the count of a series), a line a person's erasure redacted shows its redaction mark, and a meeting that was deleted,
// erased or is past its text date is gone with no code of its own. The recorder's own draft is never read here, whatever the policy lets the recorder see: `stage = 'published'` is part of the query.
// No model is used, so the page works with AI off. The read is audited like the other reads of published minutes (a sensitive read: the audit row holds a hash of the input, never the words typed).
import { sql, type RawBuilder } from 'kysely';
import { DECISIONS_LINKS_MAX, DECISIONS_OFFSET_MAX, DECISIONS_PAGE_DEFAULT, DECISIONS_SERIES_MAX, DECISION_TEXT_MAX, zDecisionRegister, zDecisionRegisterInput, type DecisionRegister } from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const HELD_AT = sql`coalesce(m.started_at, m.created_at)`;
// The day the meeting was held, in Vietnam.
const HELD_ON = sql`(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;

const clean = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/gu, ' ').trim();
  return text === '' ? null : Array.from(text).slice(0, DECISION_TEXT_MAX).join('');
};

const WORDS_MAX = 8;
const wordsOf = (q: string | undefined): string[] => Array.from(new Set((q ?? '').split(/\s+/u).filter((w) => w !== ''))).slice(0, WORDS_MAX);

interface DecisionRow {
  meeting_id: string;
  title: string;
  held_at: Date | string;
  held_on: string;
  series_id: string | null;
  position: number | string;
  text: string;
}

// The ids a meeting with published decisions is linked to through one column of ludy_meetings.meeting_link.
async function linkedTargets(ctx: QueryContext, column: 'deal_id' | 'project_id', live: RawBuilder<unknown>): Promise<string[]> {
  const found = await sql<{ target_id: string }>`
    SELECT l.${sql.ref(column)} AS target_id
    FROM ludy_meetings.meeting_link l
    JOIN ludy_meetings.meeting m ON m.org_id = l.org_id AND m.id = l.meeting_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.${sql.ref(column)} IS NOT NULL
      AND ${live}
      AND EXISTS (
        SELECT 1 FROM ludy_meetings.meeting_result r
        WHERE r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published' AND pg_catalog.jsonb_array_length(r.decisions) > 0
      )
    GROUP BY l.${sql.ref(column)}
    ORDER BY pg_catalog.max(${HELD_AT}) DESC, l.${sql.ref(column)} DESC
    LIMIT ${DECISIONS_LINKS_MAX}`.execute(ctx.trx);
  return found.rows.map((r) => r.target_id);
}

export const decisionRegisterList = defineQuery({
  name: 'meetings.decisions.list',
  input: zDecisionRegisterInput,
  access: ROLES,
  // Audited like the other reads of published minutes (meetings.result.get, meetings.ask.lines): the row holds the input's hash, never the words typed.
  sensitive: true,
  handler: async (ctx, input): Promise<DecisionRegister> => {
    userOf(ctx.actor);
    const limit = input.limit ?? DECISIONS_PAGE_DEFAULT;
    const offset = input.offset ?? 0;
    // A meeting past its text date is gone for every reader; the nightly purge may not have run yet.
    const today = vnDay(new Date());
    const live = sql`(m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)`;

    const conditions: RawBuilder<unknown>[] = [];
    if (input.seriesId !== undefined) conditions.push(sql`m.series_id = ${input.seriesId}::uuid`);
    // A link is read under its own policy (the readers of its meeting); a meeting has at most one deal and at most one project.
    if (input.dealId !== undefined) {
      conditions.push(sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.deal_id = ${input.dealId}::uuid)`);
    }
    if (input.projectId !== undefined) {
      conditions.push(sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.project_id = ${input.projectId}::uuid)`);
    }
    if (input.from !== undefined) conditions.push(sql`${HELD_ON} >= ${input.from}::date`);
    if (input.to !== undefined) conditions.push(sql`${HELD_ON} <= ${input.to}::date`);
    // Every word typed (at most WORDS_MAX) must be in the decision, folded as search folds (case and Vietnamese marks; every run of other characters is one space); found by position, so no character typed is
    // ever a pattern. A word that folds to nothing ("%", "-") is no filter: strpos finds an empty string everywhere, so it is skipped here instead of matching by accident.
    for (const word of wordsOf(input.q)) {
      conditions.push(sql`(ludy_kernel.search_fold(${word}) = '' OR pg_catalog.strpos(ludy_kernel.search_fold(d.value #>> '{}'), ludy_kernel.search_fold(${word})) > 0)`);
    }
    const filters = conditions.length === 0 ? sql`` : sql`AND ${sql.join(conditions, sql` AND `)}`;

    // One more than a page, to know whether there is a next one. Newest meeting first, then the place in the minutes.
    const found = await sql<DecisionRow>`
      SELECT m.id AS meeting_id, m.title, ${HELD_AT} AS held_at, pg_catalog.to_char(${HELD_ON}, 'YYYY-MM-DD') AS held_on, m.series_id, d.ord::integer AS position, d.value #>> '{}' AS text
      FROM ludy_meetings.meeting_result r
      JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.decisions) WITH ORDINALITY AS d(value, ord)
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.stage = 'published'
        AND pg_catalog.jsonb_typeof(d.value) = 'string'
        AND (d.value #>> '{}') !~ '^[[:space:]]*$'
        AND ${live}
        ${filters}
      ORDER BY ${HELD_AT} DESC, m.id DESC, d.ord ASC
      LIMIT ${limit + 1} OFFSET ${offset}`.execute(ctx.trx);

    const rows: DecisionRegister['rows'] = [];
    for (const r of found.rows.slice(0, limit)) {
      const text = clean(r.text);
      // A line that is only spaces is no decision; it is dropped from this page (never counted as a row).
      if (text === null) continue;
      rows.push({
        meetingId: r.meeting_id,
        meetingTitle: r.title,
        heldAt: new Date(r.held_at).toISOString(),
        heldOn: r.held_on,
        seriesId: r.series_id,
        position: Number(r.position),
        text,
      });
    }

    // The series the caller can filter by: those of the meetings they read with published decisions, named by the newest of those meetings (a series has no name of its own).
    const series = await sql<{ series_id: string; title: string; meetings: number | string }>`
      SELECT m.series_id, (pg_catalog.array_agg(m.title ORDER BY ${HELD_AT} DESC, m.id DESC))[1] AS title, pg_catalog.count(*)::integer AS meetings
      FROM ludy_meetings.meeting_result r
      JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.stage = 'published'
        AND m.series_id IS NOT NULL
        AND pg_catalog.jsonb_array_length(r.decisions) > 0
        AND ${live}
      GROUP BY m.series_id
      ORDER BY pg_catalog.max(${HELD_AT}) DESC, m.series_id DESC
      LIMIT ${DECISIONS_SERIES_MAX}`.execute(ctx.trx);

    // The deals and projects linked to those meetings (a link is read under its own policy: the readers of its meeting), newest meeting first.
    const deals = await linkedTargets(ctx, 'deal_id', live);
    const projects = await linkedTargets(ctx, 'project_id', live);

    return zDecisionRegister.parse({
      rows,
      // A page past the offset cap cannot be asked for, so the last reachable page says there is no next one.
      hasMore: found.rows.length > limit && offset + limit <= DECISIONS_OFFSET_MAX,
      series: series.rows.map((s) => ({ seriesId: s.series_id, title: s.title, meetings: Number(s.meetings) })),
      deals,
      projects,
    });
  },
});

export const decisionRegisterQueries = [decisionRegisterList];
