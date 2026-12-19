// SPDX-License-Identifier: AGPL-3.0-only
// Sổ quyết định, the decision register (#6257): the decisions of the published minutes the caller can read, newest meeting first, as one read. Plan docs/plan/meetings.md.
//
// meetings.decisions.list       a page of decisions with the filters (series, linked deal, linked project, held between two days, words of the decision) and the series the caller can filter by.
// meetings.decisions.ask_lines  the matching or recent published decisions for "Hỏi Vy về các quyết định", at most ASK_LINES_MAX across up to ASK_MEETINGS_MAX meetings.
//
// NOTHING IS STORED OR COPIED. Every row is read at the time of the question from the published `meeting_result` of a meeting, in the caller's own transaction, so row security decides which meetings exist
// for the caller (an attendees-only meeting they do not read is not a row, not even in the count of a series), a line a person's erasure redacted shows its redaction mark, and a meeting that was deleted,
// erased or is past its text date is gone with no code of its own. The recorder's own draft is never read here, whatever the policy lets the recorder see: `stage = 'published'` is part of the query.
// No model is used here, so the register works with AI off. Both reads are audited like the other reads of published minutes (sensitive reads: the audit row holds a hash of the input, never the words typed).
import { sql, type RawBuilder } from 'kysely';
import {
  ASK_LINES_MAX,
  ASK_MEETINGS_MAX,
  DECISIONS_LINKS_MAX,
  DECISIONS_OFFSET_MAX,
  DECISIONS_PAGE_DEFAULT,
  DECISIONS_SERIES_MAX,
  DECISIONS_WORDS_MAX,
  DECISION_TEXT_MAX,
  askKeywords,
  askQueries,
  askRank,
  zDecisionAskInput,
  zDecisionAskLines,
  zDecisionRegister,
  zDecisionRegisterInput,
  type DecisionAskLines,
  type DecisionRegister,
  type DecisionRegisterRow,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { unfoldedMeaningfulRuns } from './search-fold.ts';
import { ROLES, userOf } from './transcript.ts';

const HELD_AT = sql`coalesce(m.started_at, m.created_at)`;
// The day the meeting was held, in Vietnam.
const HELD_ON = sql`(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date`;
// Requires at least one published decision that is a non-blank string, matching queryDecisionRows.
const hasNonBlankDecisionSql = sql`EXISTS (
  SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(value)
  WHERE pg_catalog.jsonb_typeof(d.value) = 'string'
    AND (d.value #>> '{}') !~ '^[[:space:]]*$'
)`;

const clean = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/gu, ' ').trim();
  return text === '' ? null : Array.from(text).slice(0, DECISION_TEXT_MAX).join('');
};

const wordsOf = (q: string | undefined): string[] => Array.from(new Set((q ?? '').split(/\s+/u).filter((w) => w !== ''))).slice(0, DECISIONS_WORDS_MAX);
// The link ids read before they are named: a target the caller cannot resolve (private, deleted, module off) must not use up one of the DECISIONS_LINKS_MAX places of one they can (#7571).
const LINKS_READ = 50;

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
        WHERE r.org_id = m.org_id
          AND r.meeting_id = m.id
          AND r.stage = 'published'
          AND pg_catalog.jsonb_array_length(r.decisions) > 0
          AND ${hasNonBlankDecisionSql}
      )
    GROUP BY l.${sql.ref(column)}
    ORDER BY pg_catalog.max(${HELD_AT}) DESC, l.${sql.ref(column)} DESC
    LIMIT ${LINKS_READ}`.execute(ctx.trx);
  return found.rows.map((r) => r.target_id);
}

interface ScopeInput {
  seriesId?: string | undefined;
  dealId?: string | undefined;
  projectId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

function liveFilter(): RawBuilder<unknown> {
  // A meeting past its text date is gone for every reader; the nightly purge may not have run yet.
  const today = vnDay(new Date());
  return sql`(m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)`;
}

// Authorizes caller-supplied deal/project filter targets under caller RLS before querying meeting_link,
// preventing link-existence probing on private projects or unreadable deals when those modules are installed.
// When CRM or Projects is not installed, raw dealId/projectId filtering is preserved.
async function canReadFilterTargets(
  ctx: QueryContext,
  input: Pick<ScopeInput, 'dealId' | 'projectId'>,
): Promise<boolean> {
  if (input.dealId !== undefined) {
    const dealId = input.dealId.toLowerCase();
    try {
      const resolved = await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', {
        dealIds: [dealId],
      });
      if (resolved.status === 'ok') {
        if (!resolved.value.some((d) => d.id.toLowerCase() === dealId)) return false;
      } else if (resolved.status !== 'not_installed') {
        return false;
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'FORBIDDEN') return false;
      throw error;
    }
  }
  if (input.projectId !== undefined) {
    const projectId = input.projectId.toLowerCase();
    try {
      const resolved = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', {
        projectIds: [projectId],
      });
      if (resolved.status === 'ok') {
        if (!resolved.value.some((p) => p.id.toLowerCase() === projectId)) return false;
      } else if (resolved.status !== 'not_installed') {
        return false;
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'FORBIDDEN') return false;
      throw error;
    }
  }
  return true;
}

function scopeConditions(input: ScopeInput): RawBuilder<unknown>[] {
  const conditions: RawBuilder<unknown>[] = [];
  if (input.seriesId !== undefined) conditions.push(sql`m.series_id = ${input.seriesId}::uuid`);
  // A link is read under its own policy (the readers of its meeting); a meeting has at most one deal and at most one project.
  if (input.dealId !== undefined) {
    const dealId = input.dealId.toLowerCase();
    conditions.push(sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.deal_id = ${dealId}::uuid)`);
  }
  if (input.projectId !== undefined) {
    const projectId = input.projectId.toLowerCase();
    conditions.push(sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.project_id = ${projectId}::uuid)`);
  }
  if (input.from !== undefined) conditions.push(sql`${HELD_ON} >= ${input.from}::date`);
  if (input.to !== undefined) conditions.push(sql`${HELD_ON} <= ${input.to}::date`);
  return conditions;
}

function toDecisionRows(rawRows: ReadonlyArray<DecisionRow>): DecisionRegisterRow[] {
  const rows: DecisionRegisterRow[] = [];
  for (const r of rawRows) {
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
  return rows;
}

async function queryDecisionRows(
  ctx: QueryContext,
  live: RawBuilder<unknown>,
  conditions: ReadonlyArray<RawBuilder<unknown>>,
  q: string | undefined,
  limit: number,
  offset: number,
): Promise<{ rawCount: number; rows: DecisionRegisterRow[] }> {
  const allConditions = [...conditions];
  // Every word typed (at most DECISIONS_WORDS_MAX) must be in the decision, folded as search folds (case and Vietnamese marks; every run of other characters is one space); found by position, so no character typed is
  // ever a pattern. Pure ASCII punctuation tokens that fold to nothing ("%", "_", "-") remain no-ops, while tokens carrying meaningful non-Latin/CJK/Cyrillic/emoji runs enforce case-insensitive matches on the raw text.
  for (const word of wordsOf(q)) {
    allConditions.push(sql`(ludy_kernel.search_fold(${word}) = '' OR pg_catalog.strpos(ludy_kernel.search_fold(d.value #>> '{}'), ludy_kernel.search_fold(${word})) > 0)`);
    const runs = unfoldedMeaningfulRuns(word);
    if (runs.length > 0) {
      allConditions.push(
        sql`NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(${sql.val(runs)}::text[]) AS t(term) WHERE COALESCE(pg_catalog.strpos(pg_catalog.lower(pg_catalog.normalize(d.value #>> '{}', 'NFC')), pg_catalog.lower(t.term)), 0) = 0)`,
      );
    }
  }
  const filters = allConditions.length === 0 ? sql`` : sql`AND ${sql.join(allConditions, sql` AND `)}`;
  const found = await sql<DecisionRow>`
    SELECT m.id AS meeting_id, m.title, ${HELD_AT} AS held_at, pg_catalog.to_char(${HELD_ON}, 'YYYY-MM-DD') AS held_on, m.series_id, d.ord::integer AS position, d.value #>> '{}' AS text
    FROM ludy_meetings.meeting_result r
    JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.decisions) WITH ORDINALITY AS d(value, ord)
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.stage = 'published'
      AND pg_catalog.jsonb_array_length(r.decisions) > 0
      AND pg_catalog.jsonb_typeof(d.value) = 'string'
      AND (d.value #>> '{}') !~ '^[[:space:]]*$'
      AND ${live}
      ${filters}
    ORDER BY ${HELD_AT} DESC, m.id DESC, d.ord ASC
    LIMIT ${limit} OFFSET ${offset}`.execute(ctx.trx);
  return { rawCount: found.rows.length, rows: toDecisionRows(found.rows) };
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
    const live = liveFilter();
    const conditions = scopeConditions(input);
    const targetsReadable = await canReadFilterTargets(ctx, input);

    // One more than a page, to know whether there is a next one. Newest meeting first, then the place in the minutes.
    const { rawCount, rows } = targetsReadable
      ? await queryDecisionRows(ctx, live, conditions, input.q, limit + 1, offset)
      : { rawCount: 0, rows: [] };
    const pageRows = rows.slice(0, limit);

    // The series the caller can filter by: those of the meetings they read with published decisions, named by the newest of those meetings (a series has no name of its own).
    const series = await sql<{ series_id: string; title: string; meetings: number | string }>`
      SELECT m.series_id, (pg_catalog.array_agg(m.title ORDER BY ${HELD_AT} DESC, m.id DESC))[1] AS title, pg_catalog.count(*)::integer AS meetings
      FROM ludy_meetings.meeting_result r
      JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.stage = 'published'
        AND m.series_id IS NOT NULL
        AND pg_catalog.jsonb_array_length(r.decisions) > 0
        AND ${hasNonBlankDecisionSql}
        AND ${live}
      GROUP BY m.series_id
      ORDER BY pg_catalog.max(${HELD_AT}) DESC, m.series_id DESC
      LIMIT ${DECISIONS_SERIES_MAX}`.execute(ctx.trx);

    // A card always shows its series (#7571): the series of this page's rows that the newest DECISIONS_SERIES_MAX above does not hold are named the same way, by their ids.
    const listedSeries = new Set(series.rows.map((s) => s.series_id));
    const missingSeries = [...new Set(pageRows.flatMap((r) => (r.seriesId !== null && !listedSeries.has(r.seriesId) ? [r.seriesId] : [])))];
    const rowSeries =
      missingSeries.length === 0
        ? []
        : (
            await sql<{ series_id: string; title: string; meetings: number | string }>`
              SELECT m.series_id, (pg_catalog.array_agg(m.title ORDER BY ${HELD_AT} DESC, m.id DESC))[1] AS title, pg_catalog.count(*)::integer AS meetings
              FROM ludy_meetings.meeting_result r
              JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
              WHERE r.org_id = ${ctx.orgId}::uuid
                AND r.stage = 'published'
                AND m.series_id = ANY (${missingSeries}::uuid[])
                AND pg_catalog.jsonb_array_length(r.decisions) > 0
                AND ${hasNonBlankDecisionSql}
                AND ${live}
              GROUP BY m.series_id
              ORDER BY pg_catalog.max(${HELD_AT}) DESC, m.series_id DESC`.execute(ctx.trx)
          ).rows;

    // The deals and projects linked to those meetings (a link is read under its own policy: the readers of its meeting), newest meeting first. About LINKS_READ ids are read and named under the
    // caller's own RLS; the first DECISIONS_LINKS_MAX that resolve are the options, so a target they cannot read does not take a place from one they can (#7571).
    const readDeals = await linkedTargets(ctx, 'deal_id', live);
    const readProjects = await linkedTargets(ctx, 'project_id', live);
    let deals = readDeals.slice(0, DECISIONS_LINKS_MAX);
    let projects = readProjects.slice(0, DECISIONS_LINKS_MAX);

    // Resolve deal and project display titles in one batched query per module under the caller's own RLS; missing, deleted, private, forbidden, or off-module targets are omitted.
    let dealOptions: Array<{ id: string; name: string }> = [];
    if (readDeals.length > 0) {
      try {
        const resolved = await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', { dealIds: readDeals });
        if (resolved.status === 'ok') {
          const byId = new Map(resolved.value.map((d) => [d.id.toLowerCase(), d]));
          dealOptions = readDeals
            .flatMap((id) => {
              const deal = byId.get(id.toLowerCase());
              if (!deal) return [];
              const partyName = deal.partyName.trim();
              return [{ id, name: partyName !== '' ? `${deal.title} (${partyName})` : deal.title }];
            })
            .slice(0, DECISIONS_LINKS_MAX);
          deals = dealOptions.map((d) => d.id);
        }
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'FORBIDDEN') {
          dealOptions = [];
          deals = [];
        } else {
          throw error;
        }
      }
    }

    let projectOptions: Array<{ id: string; name: string }> = [];
    if (readProjects.length > 0) {
      try {
        const resolved = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: readProjects });
        if (resolved.status === 'ok') {
          const byId = new Map(resolved.value.map((p) => [p.id.toLowerCase(), p]));
          projectOptions = readProjects
            .flatMap((id) => {
              const project = byId.get(id.toLowerCase());
              return project ? [{ id, name: project.name }] : [];
            })
            .slice(0, DECISIONS_LINKS_MAX);
          projects = projectOptions.map((p) => p.id);
        }
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'FORBIDDEN') {
          projectOptions = [];
          projects = [];
        } else {
          throw error;
        }
      }
    }

    return zDecisionRegister.parse({
      rows: pageRows,
      // A page past the offset cap cannot be asked for, so the last reachable page says there is no next one.
      hasMore: rawCount > limit && offset + limit <= DECISIONS_OFFSET_MAX,
      // More match than the pages reach: the screen says to narrow the filters instead of stopping with no word (#7574).
      ...(rawCount > limit && offset + limit > DECISIONS_OFFSET_MAX ? { capped: true as const } : {}),
      series: series.rows.map((s) => ({ seriesId: s.series_id, title: s.title, meetings: Number(s.meetings) })),
      ...(rowSeries.length > 0 ? { rowSeries: rowSeries.map((s) => ({ seriesId: s.series_id, title: s.title, meetings: Number(s.meetings) })) } : {}),
      deals,
      projects,
      dealOptions,
      projectOptions,
    });
  },
});

function pickDecisionLines(found: ReadonlyArray<DecisionRegisterRow>, words: readonly string[]): DecisionRegisterRow[] {
  const ranked = found.map((row, order) => ({ row, order, rank: askRank(row.text, words) })).sort((a, b) => b.rank - a.rank || a.order - b.order);
  const meetings = new Set<string>();
  const picked: DecisionRegisterRow[] = [];
  for (const { row } of ranked) {
    if (picked.length >= ASK_LINES_MAX) break;
    if (!meetings.has(row.meetingId) && meetings.size >= ASK_MEETINGS_MAX) continue;
    meetings.add(row.meetingId);
    picked.push(row);
  }
  return picked;
}

function balanceDecisionLines(rows: ReadonlyArray<DecisionRegisterRow>): DecisionRegisterRow[] {
  const byMeeting = new Map<string, DecisionRegisterRow[]>();
  for (const row of rows) {
    let list = byMeeting.get(row.meetingId);
    if (!list) {
      if (byMeeting.size >= ASK_MEETINGS_MAX) continue;
      list = [];
      byMeeting.set(row.meetingId, list);
    }
    list.push(row);
  }
  const queues = [...byMeeting.values()];
  const picked: DecisionRegisterRow[] = [];
  let round = 0;
  while (picked.length < ASK_LINES_MAX) {
    let added = false;
    for (const q of queues) {
      if (picked.length >= ASK_LINES_MAX) break;
      const item = q[round];
      if (item) {
        picked.push(item);
        added = true;
      }
    }
    if (!added) break;
    round += 1;
  }
  const meetingOrder = new Map([...byMeeting.keys()].map((id, i) => [id, i]));
  return picked.sort((a, b) => (meetingOrder.get(a.meetingId) ?? 0) - (meetingOrder.get(b.meetingId) ?? 0) || a.position - b.position);
}

/**
 * Collect up to ASK_LINES_MAX rows per keyword query pass before ranking so older higher-ranked
 * or secondary-pass decisions behind >15 newer partial matches are not truncated prior to pickDecisionLines.
 * Stops right after pass 0 only when the all-keywords pass already fills ASK_LINES_MAX.
 */
export async function collectKeywordDecisionLines(
  words: readonly string[],
  fetchPass: (q: string, limit: number) => Promise<ReadonlyArray<DecisionRegisterRow>>,
): Promise<DecisionRegisterRow[]> {
  const queries = askQueries(words);
  const passes = queries.length > 0 ? queries : [words.join(' ')];
  const found = new Map<string, DecisionRegisterRow>();
  for (const [index, q] of passes.entries()) {
    if (index === 1 && found.size >= ASK_LINES_MAX) break;
    const rows = await fetchPass(q, ASK_LINES_MAX);
    for (const row of rows) {
      const key = `${row.meetingId}:${row.position}`;
      if (!found.has(key)) found.set(key, row);
    }
  }
  return pickDecisionLines([...found.values()], words);
}

// The published decisions a question reads, under the caller's own row security: sensitive read (the question is hashed into its audit row, never kept).
export const decisionAskLines = defineQuery({
  name: 'meetings.decisions.ask_lines',
  input: zDecisionAskInput,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<DecisionAskLines> => {
    userOf(ctx.actor);
    if (!(await canReadFilterTargets(ctx, input))) {
      return zDecisionAskLines.parse({ lines: [] });
    }
    const live = liveFilter();
    const conditions = scopeConditions(input);
    const words = askKeywords(input.question);
    if (words.length > 0) {
      const lines = await collectKeywordDecisionLines(words, async (q, limit) => {
        const { rows } = await queryDecisionRows(ctx, live, conditions, q, limit, 0);
        return rows;
      });
      return zDecisionAskLines.parse({ lines });
    }

    // General question with no search keywords: take newest readable published decisions balanced across up to ASK_MEETINGS_MAX meetings.
    const scopeSql = conditions.length === 0 ? sql`` : sql`AND ${sql.join(conditions, sql` AND `)}`;
    const recent = await sql<DecisionRow>`
      WITH candidate_meetings AS (
        SELECT m.id, m.title, ${HELD_AT} AS held_at, pg_catalog.to_char(${HELD_ON}, 'YYYY-MM-DD') AS held_on, m.series_id
        FROM ludy_meetings.meeting_result r
        JOIN ludy_meetings.meeting m ON m.org_id = r.org_id AND m.id = r.meeting_id
        WHERE r.org_id = ${ctx.orgId}::uuid
          AND r.stage = 'published'
          AND pg_catalog.jsonb_array_length(r.decisions) > 0
          AND ${hasNonBlankDecisionSql}
          AND ${live}
          ${scopeSql}
        ORDER BY ${HELD_AT} DESC, m.id DESC
        LIMIT ${ASK_MEETINGS_MAX}
      ),
      ranked AS (
        SELECT cm.id AS meeting_id, cm.title, cm.held_at, cm.held_on, cm.series_id, d.ord::integer AS position, d.value #>> '{}' AS text,
               pg_catalog.row_number() OVER (PARTITION BY cm.id ORDER BY d.ord ASC) AS rn
        FROM candidate_meetings cm
        JOIN ludy_meetings.meeting_result r ON r.org_id = ${ctx.orgId}::uuid AND r.meeting_id = cm.id AND r.stage = 'published'
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(r.decisions) WITH ORDINALITY AS d(value, ord)
        WHERE pg_catalog.jsonb_typeof(d.value) = 'string'
          AND (d.value #>> '{}') !~ '^[[:space:]]*$'
      )
      SELECT meeting_id, title, held_at, held_on, series_id, position, text
      FROM ranked
      WHERE rn <= ${ASK_LINES_MAX}
      ORDER BY held_at DESC, meeting_id DESC, position ASC`.execute(ctx.trx);
    return zDecisionAskLines.parse({ lines: balanceDecisionLines(toDecisionRows(recent.rows)) });
  },
});

export const decisionRegisterQueries = [decisionRegisterList, decisionAskLines];
