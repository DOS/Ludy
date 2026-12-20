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
// Complete Unicode Cc (excluding NUL, forbidden in PG text), Cf, and White_Space ranges so SQL
// blank-row filtering is in exact parity with JS clean() on every valid PostgreSQL UTF-8 string.
const SQL_BLANK_ONLY_PATTERN =
  '^[\u0001-\u0020\u007F-\u00A0\u00AD\u0600-\u0605\u061C\u06DD\u070F\u0890-\u0891\u08E2\u1680\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u2066-\u206F\u3000\uFEFF\uFFF9-\uFFFB\u{110BD}\u{110CD}\u{13430}-\u{1343F}\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0001}\u{E0020}-\u{E007F}]*$';
const nonBlankDecisionTextSql = sql`(d.value #>> '{}') !~ ${SQL_BLANK_ONLY_PATTERN}`;
// Requires at least one published decision that is a non-blank string, matching queryDecisionRows.
const hasNonBlankDecisionSql = sql`EXISTS (
  SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) AS d(value)
  WHERE pg_catalog.jsonb_typeof(d.value) = 'string'
    AND ${nonBlankDecisionTextSql}
)`;

const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

// Matches any valid UTF-16 surrogate pair (preserved) or any lone high/low surrogate (stripped).
const SURROGATE_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g;
// Replaces line/tab breaks (including C1 NEL and Unicode line/paragraph separators) with ASCII space before stripping
// remaining \p{Cc} characters so adjacent words never merge.
const LINE_BREAK_OR_TAB_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
// Strips C0/C1 control characters (\p{Cc}) and Unicode format characters (\p{Cf}: ZWSP, BOM, bidi, soft hyphen).
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}]+/gu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function unpackLookup(resolved: unknown): { status: string; value: unknown } {
  if (!isRecord(resolved) || typeof resolved.status !== 'string') {
    return { status: 'error', value: undefined };
  }
  return { status: resolved.status, value: resolved.value };
}

function isModuleOffOrForbidden(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF');
}

function isValidDate(value: Date): boolean {
  if (!(value instanceof Date)) return false;
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidDate(ctx.now) ? ctx.now : new Date();
}

function stripLoneSurrogates(value: string): string {
  return value.replace(SURROGATE_RE, (match) => (match.length === 2 ? match : ''));
}

function sanitizeText(value: string): string {
  return stripLoneSurrogates(value)
    .replace(LINE_BREAK_OR_TAB_RE, ' ')
    .replace(CONTROL_OR_FORMAT_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

// Truncates to at most `max` UTF-16 code units without splitting a surrogate pair, matching Zod's z.string().max().
function sliceUtf16Safe(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const prev = text.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function clean(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = sanitizeText(value);
  return text === '' ? null : sliceUtf16Safe(text, DECISION_TEXT_MAX);
}

export function wordsOf(q: string | undefined): string[] {
  if (typeof q !== 'string' || q === '') return [];
  const normalized = sanitizeText(q);
  if (normalized === '') return [];
  const seen = new Set<string>();
  const words: string[] = [];
  for (const token of normalized.split(' ')) {
    if (token === '') continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(token);
    if (words.length >= DECISIONS_WORDS_MAX) break;
  }
  return words;
}
// The link ids read before they are named: a target the caller cannot resolve (private, deleted, module off) must not use up one of the DECISIONS_LINKS_MAX places of one they can (#7571).
const LINKS_READ = 50;

export interface DecisionRow {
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

function liveFilter(now: Date): RawBuilder<unknown> {
  // A meeting past its text date is gone for every reader; the nightly purge may not have run yet.
  const safeNow = isValidDate(now) ? now : new Date();
  const today = vnDay(safeNow);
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
      const { status, value } = unpackLookup(
        await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', {
          dealIds: [dealId],
        }),
      );
      if (status === 'ok') {
        if (!Array.isArray(value) || !value.some((d) => isRecord(d) && typeof d.id === 'string' && d.id.toLowerCase() === dealId)) {
          return false;
        }
      } else if (status !== 'not_installed') {
        return false;
      }
    } catch (error: unknown) {
      if (isModuleOffOrForbidden(error)) return false;
      throw error;
    }
  }
  if (input.projectId !== undefined) {
    const projectId = input.projectId.toLowerCase();
    try {
      const { status, value } = unpackLookup(
        await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', {
          projectIds: [projectId],
        }),
      );
      if (status === 'ok') {
        if (!Array.isArray(value) || !value.some((p) => isRecord(p) && typeof p.id === 'string' && p.id.toLowerCase() === projectId)) {
          return false;
        }
      } else if (status !== 'not_installed') {
        return false;
      }
    } catch (error: unknown) {
      if (isModuleOffOrForbidden(error)) return false;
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

function formatHeldAt(value: unknown): string | null {
  if (value instanceof Date) {
    return isValidDate(value) ? value.toISOString() : null;
  }
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = new Date(value);
  return isValidDate(parsed) ? parsed.toISOString() : null;
}

function parsePosition(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

export function toDecisionRows(rawRows: ReadonlyArray<DecisionRow>): DecisionRegisterRow[] {
  const rows: DecisionRegisterRow[] = [];
  for (const r of rawRows) {
    const text = clean(r.text);
    // A line that is only spaces or invisible characters is no decision; it is dropped from this page (never counted as a row).
    if (text === null) continue;
    const heldAt = formatHeldAt(r.held_at);
    const position = parsePosition(r.position);
    if (heldAt === null || position === null) continue;
    rows.push({
      meetingId: r.meeting_id,
      meetingTitle: r.title,
      heldAt,
      heldOn: r.held_on,
      seriesId: r.series_id,
      position,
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
      AND ${nonBlankDecisionTextSql}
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
    const live = liveFilter(clockNow(ctx));
    const conditions = scopeConditions(input);
    const targetsReadable = await canReadFilterTargets(ctx, input);

    // One more than a page, to know whether there is a next one. Newest meeting first, then the place in the minutes.
    const { rawCount, rows } = targetsReadable
      ? await queryDecisionRows(ctx, live, conditions, input.q, limit + 1, offset)
      : { rawCount: 0, rows: [] };
    // Compute pagination from post-clean rows so invisible-only trailing rows never trigger false next pages.
    // When SQL filled limit + 1 but toDecisionRows dropped >= 1 row (corrupt timestamp/position or invisible text),
    // run one bounded lookahead probe past offset + rawCount so genuine later rows are never silently hidden.
    let hasNext = rows.length > limit;
    if (!hasNext && targetsReadable && rawCount > limit) {
      const probe = await queryDecisionRows(ctx, live, conditions, input.q, limit + 1, offset + rawCount);
      hasNext = probe.rows.length > 0 || probe.rawCount > limit;
    }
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
        const { status, value } = unpackLookup(
          await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', { dealIds: readDeals }),
        );
        if (status === 'ok') {
          if (Array.isArray(value)) {
            const byId = new Map<string, { title: string; partyName: string }>();
            for (const entry of value) {
              if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.title !== 'string') continue;
              const title = sanitizeText(entry.title);
              if (title === '') continue;
              const partyName = typeof entry.partyName === 'string' ? sanitizeText(entry.partyName) : '';
              byId.set(entry.id.toLowerCase(), { title, partyName });
            }
            dealOptions = readDeals
              .flatMap((id) => {
                const deal = byId.get(id.toLowerCase());
                if (!deal) return [];
                return [{ id, name: deal.partyName !== '' ? `${deal.title} (${deal.partyName})` : deal.title }];
              })
              .slice(0, DECISIONS_LINKS_MAX);
            deals = dealOptions.map((d) => d.id);
          } else {
            dealOptions = [];
            deals = [];
          }
        } else if (status !== 'not_installed') {
          dealOptions = [];
          deals = [];
        }
      } catch (error: unknown) {
        if (isModuleOffOrForbidden(error)) {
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
        const { status, value } = unpackLookup(
          await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: readProjects }),
        );
        if (status === 'ok') {
          if (Array.isArray(value)) {
            const byId = new Map<string, { name: string }>();
            for (const entry of value) {
              if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') continue;
              const name = sanitizeText(entry.name);
              if (name === '') continue;
              byId.set(entry.id.toLowerCase(), { name });
            }
            projectOptions = readProjects
              .flatMap((id) => {
                const project = byId.get(id.toLowerCase());
                return project ? [{ id, name: project.name }] : [];
              })
              .slice(0, DECISIONS_LINKS_MAX);
            projects = projectOptions.map((p) => p.id);
          } else {
            projectOptions = [];
            projects = [];
          }
        } else if (status !== 'not_installed') {
          projectOptions = [];
          projects = [];
        }
      } catch (error: unknown) {
        if (isModuleOffOrForbidden(error)) {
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
      hasMore: hasNext && offset + limit <= DECISIONS_OFFSET_MAX,
      // More match than the pages reach: the screen says to narrow the filters instead of stopping with no word (#7574).
      ...(hasNext && offset + limit > DECISIONS_OFFSET_MAX ? { capped: true as const } : {}),
      series: series.rows.map((s) => ({ seriesId: s.series_id, title: s.title, meetings: Number(s.meetings) })),
      ...(rowSeries.length > 0 ? { rowSeries: rowSeries.map((s) => ({ seriesId: s.series_id, title: s.title, meetings: Number(s.meetings) })) } : {}),
      deals,
      projects,
      dealOptions,
      projectOptions,
    });
  },
});

function compareFiniteAsc(a: number, b: number): number {
  const aFinite = Number.isFinite(a);
  const bFinite = Number.isFinite(b);
  if (!aFinite && !bFinite) return 0;
  if (!aFinite) return 1;
  if (!bFinite) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFiniteDesc(a: number, b: number): number {
  const aFinite = Number.isFinite(a);
  const bFinite = Number.isFinite(b);
  if (!aFinite && !bFinite) return 0;
  if (!aFinite) return 1;
  if (!bFinite) return -1;
  return a > b ? -1 : a < b ? 1 : 0;
}

export function pickDecisionLines(
  found: ReadonlyArray<DecisionRegisterRow>,
  words: readonly string[],
  rankFn: (text: string, terms: readonly string[]) => number = askRank,
): DecisionRegisterRow[] {
  const ranked = found
    .map((row, order) => ({ row, order, rank: rankFn(row.text, words) }))
    .sort((a, b) => compareFiniteDesc(a.rank, b.rank) || compareFiniteAsc(a.order, b.order));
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

export function balanceDecisionLines(rows: ReadonlyArray<DecisionRegisterRow>): DecisionRegisterRow[] {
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
  return picked
    .map((row, order) => ({ row, order }))
    .sort(
      (a, b) =>
        compareFiniteAsc(meetingOrder.get(a.row.meetingId) ?? Number.POSITIVE_INFINITY, meetingOrder.get(b.row.meetingId) ?? Number.POSITIVE_INFINITY) ||
        compareFiniteAsc(a.row.position, b.row.position) ||
        compareFiniteAsc(a.order, b.order),
    )
    .map(({ row }) => row);
}

function sanitizeKeywords(words: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of words) {
    if (typeof raw !== 'string') continue;
    const cleaned = sanitizeText(raw);
    if (cleaned === '') continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
  }
  return unique;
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
  const sanitizedWords = sanitizeKeywords(words);
  if (sanitizedWords.length === 0) return [];
  const queries = askQueries(sanitizedWords);
  const fallback = sanitizedWords.join(' ').trim();
  const passes = queries.length > 0 ? queries : fallback !== '' ? [fallback] : [];
  if (passes.length === 0) return [];
  const found = new Map<string, DecisionRegisterRow>();
  for (const [index, q] of passes.entries()) {
    if (index === 1 && found.size >= ASK_LINES_MAX) break;
    const rows = await fetchPass(q, ASK_LINES_MAX);
    for (const row of rows) {
      const key = `${row.meetingId}:${row.position}`;
      if (!found.has(key)) found.set(key, row);
    }
  }
  return pickDecisionLines([...found.values()], sanitizedWords);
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
    const live = liveFilter(clockNow(ctx));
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
          AND ${nonBlankDecisionTextSql}
      )
      SELECT meeting_id, title, held_at, held_on, series_id, position, text
      FROM ranked
      WHERE rn <= ${ASK_LINES_MAX}
      ORDER BY held_at DESC, meeting_id DESC, position ASC`.execute(ctx.trx);
    return zDecisionAskLines.parse({ lines: balanceDecisionLines(toDecisionRows(recent.rows)) });
  },
});

export const decisionRegisterQueries = [decisionRegisterList, decisionAskLines];
