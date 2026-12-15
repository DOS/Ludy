// SPDX-License-Identifier: AGPL-3.0-only
// Open published meeting action items (#8773) and batched RLS-respecting meeting-link resolution.
//
// meetings.action_item.open_list  live audited read of still-open published action items across readable,
//                                 non-expired meetings under caller RLS. Zero AI calls, zero writes.
//
// Security and tenancy:
// - Caller-supplied entity filter IDs (partyId, dealId, projectId) are authorized under caller RLS BEFORE
//   matching `meeting_link`, preventing link-existence probing on private projects, unreadable deals, or
//   hidden/duplicate parties.
// - All linked entity titles (parties, deals, projects) are batch-resolved under caller RLS in chunks <= 50;
//   unreadable, private, deleted, or off-module targets are omitted.
// - Draft action items (`stage = 'draft'`), done/cancelled tasks, attendees-only meetings the caller cannot
//   read, and meetings past `text_retention_date` are excluded.
import { sql, type RawBuilder } from 'kysely';
import {
  OPEN_ACTIONS_OFFSET_MAX,
  OPEN_ACTIONS_OPTIONS_MAX,
  OPEN_ACTIONS_PAGE_DEFAULT,
  ITEM_FLAGS,
  OPEN_ACTIONS_WORDS_MAX,
  SERIES_TASK_STATUSES,
  zOpenActionItemsInput,
  zOpenActionItemsResponse,
  type MeetingListLink,
  type NoteMeetingHandoffActionItemTodo,
  type OpenActionFilterOption,
  type OpenActionItemRow,
  type OpenActionItemsResponse,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { itemIsClean, seatsOf, stampOf } from './results.ts';
import { VI_FOLD_FROM, VI_FOLD_TO, unfoldedSearchTerms } from './search-fold.ts';
import { vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

const HELD_AT = sql`coalesce(m.started_at, m.created_at)`;
// The day an item is due: the task's own due date once a task the caller can read exists (a person who cleared it on accept chose no date), the date spoken in the meeting otherwise (no task yet, or one the caller cannot read).
const EFFECTIVE_DUE = sql`(CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE a.when_parsed END)`;
const TITLE_BATCH_MAX = 50;
const LINKS_PER_MEETING_MAX = 10;
const LINKS_READ = 50;

const wordsOf = (q: string | undefined): string[] =>
  Array.from(new Set((q ?? '').split(/\s+/u).filter((w) => w !== ''))).slice(0, OPEN_ACTIONS_WORDS_MAX);

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (v !== null && v !== undefined && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

export async function resolvePartyNamesBatch(ctx: QueryContext, partyIds: readonly string[]): Promise<Map<string, string>> {
  const unique = uniqueStrings(partyIds);
  const out = new Map<string, string>();
  if (unique.length === 0) return out;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`id = ANY(${sql.val(unique)}::uuid[])`)
    .where('duplicate_of', 'is', null)
    .execute();
  for (const row of rows) {
    out.set(row.id, row.name);
  }
  return out;
}

export async function resolveDealTitlesBatch(
  ctx: QueryContext,
  dealIds: readonly string[],
): Promise<Map<string, { title: string; partyName: string }>> {
  const unique = uniqueStrings(dealIds);
  const out = new Map<string, { title: string; partyName: string }>();
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    try {
      const answer = await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', { dealIds: chunk });
      if (answer.status !== 'ok') break;
      for (const deal of answer.value) {
        out.set(deal.id, { title: deal.title, partyName: deal.partyName });
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'FORBIDDEN') break;
      throw error;
    }
  }
  return out;
}

export async function resolveProjectTitlesBatch(ctx: QueryContext, projectIds: readonly string[]): Promise<Map<string, string>> {
  const unique = uniqueStrings(projectIds);
  const out = new Map<string, string>();
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    try {
      const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: chunk });
      if (answer.status !== 'ok') break;
      for (const project of answer.value) {
        out.set(project.id, project.name);
      }
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'FORBIDDEN') break;
      throw error;
    }
  }
  return out;
}

async function resolveSavedTodosBatch(
  ctx: QueryContext,
  actionItemIds: readonly string[],
): Promise<Map<string, NoteMeetingHandoffActionItemTodo>> {
  const unique = uniqueStrings(actionItemIds);
  const out = new Map<string, NoteMeetingHandoffActionItemTodo>();
  if (unique.length === 0) return out;
  try {
    const answer = await ctx.query<NoteMeetingHandoffActionItemTodo[]>(
      'notes.meeting_handoff.action_item_todos',
      { actionItemIds: unique },
    );
    if (answer.status !== 'ok') return out;
    for (const todo of answer.value) {
      out.set(todo.actionItemId.toLowerCase(), todo);
    }
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'FORBIDDEN') return out;
    throw error;
  }
  return out;
}

/** Authorizes caller-supplied entity filter targets under caller RLS before matching `meeting_link`. */
export async function canReadFilterTargets(
  ctx: QueryContext,
  input: { partyId?: string | undefined; dealId?: string | undefined; projectId?: string | undefined },
): Promise<boolean> {
  // The resolvers key their maps by the id the database returns (lower case), so a UUID the caller wrote in upper case is canonicalized first; the same lower-case form is what the link filter compares.
  if (input.partyId !== undefined) {
    const partyId = input.partyId.toLowerCase();
    const parties = await resolvePartyNamesBatch(ctx, [partyId]);
    if (!parties.has(partyId)) return false;
  }
  if (input.dealId !== undefined) {
    const dealId = input.dealId.toLowerCase();
    const deals = await resolveDealTitlesBatch(ctx, [dealId]);
    if (!deals.has(dealId)) return false;
  }
  if (input.projectId !== undefined) {
    const projectId = input.projectId.toLowerCase();
    const projects = await resolveProjectTitlesBatch(ctx, [projectId]);
    if (!projects.has(projectId)) return false;
  }
  return true;
}

/** Batch-resolves accessible party, deal, and project links for a set of meetings under caller RLS (zero N+1). */
export async function resolveMeetingLinksBatch(
  ctx: QueryContext,
  meetingIds: readonly string[],
): Promise<Map<string, MeetingListLink[]>> {
  const uniqueIds = uniqueStrings(meetingIds);
  const out = new Map<string, MeetingListLink[]>();
  if (uniqueIds.length === 0) return out;

  const linkRows = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link')
    .select(['meeting_id', 'party_id', 'deal_id', 'project_id'])
    .where('org_id', '=', ctx.orgId)
    .where(sql<boolean>`meeting_id = ANY(${sql.val(uniqueIds)}::uuid[])`)
    .where((eb) => eb.or([eb('party_id', 'is not', null), eb('deal_id', 'is not', null), eb('project_id', 'is not', null)]))
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  if (linkRows.length === 0) return out;

  const partyIds = uniqueStrings(linkRows.map((r) => r.party_id));
  const dealIds = uniqueStrings(linkRows.map((r) => r.deal_id));
  const projectIds = uniqueStrings(linkRows.map((r) => r.project_id));

  const partyNames = await resolvePartyNamesBatch(ctx, partyIds);
  const dealTitles = await resolveDealTitlesBatch(ctx, dealIds);
  const projectTitles = await resolveProjectTitlesBatch(ctx, projectIds);

  const seenPerMeeting = new Map<string, Set<string>>();
  const pushLink = (meetingId: string, link: MeetingListLink) => {
    let bucket = out.get(meetingId);
    let seen = seenPerMeeting.get(meetingId);
    if (!bucket || !seen) {
      bucket = [];
      seen = new Set();
      out.set(meetingId, bucket);
      seenPerMeeting.set(meetingId, seen);
    }
    if (bucket.length >= LINKS_PER_MEETING_MAX) return;
    const key = `${link.kind}:${link.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    bucket.push(link);
  };

  for (const row of linkRows) {
    if (row.party_id !== null) {
      const name = partyNames.get(row.party_id);
      if (name !== undefined) pushLink(row.meeting_id, { kind: 'party', id: row.party_id, name });
    }
    if (row.deal_id !== null) {
      const deal = dealTitles.get(row.deal_id);
      if (deal !== undefined) pushLink(row.meeting_id, { kind: 'deal', id: row.deal_id, name: deal.title });
    }
    if (row.project_id !== null) {
      const name = projectTitles.get(row.project_id);
      if (name !== undefined) pushLink(row.meeting_id, { kind: 'project', id: row.project_id, name });
    }
  }

  return out;
}

interface RawOpenActionRow {
  id: string;
  meeting_id: string;
  meeting_title: string;
  held_at: Date | string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  flags: unknown;
  effective_due: string | null;
  overdue: boolean;
  status: string;
  task_id: string | null;
  task_status: string | null;
  seat_title: string | null;
  seat_holder: string | null;
  updated_at: string;
  is_recorder: boolean;
}

async function linkedOpenActionTargets(
  ctx: QueryContext,
  column: 'party_id' | 'deal_id' | 'project_id',
  today: string,
): Promise<string[]> {
  const { rows } = await sql<{ target_id: string }>`
    SELECT l.${sql.ref(column)} AS target_id
    FROM ludy_meetings.meeting_link l
    JOIN ludy_meetings.meeting m ON m.org_id = l.org_id AND m.id = l.meeting_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.${sql.ref(column)} IS NOT NULL
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
      AND EXISTS (
        SELECT 1
        FROM ludy_meetings.action_item a
        LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
        WHERE a.org_id = m.org_id
          AND a.meeting_id = m.id
          AND a.stage = 'published'
          AND a.status <> 'dismissed'
          AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
      )
    GROUP BY l.${sql.ref(column)}
    ORDER BY pg_catalog.max(${HELD_AT}) DESC, l.${sql.ref(column)} DESC
    LIMIT ${LINKS_READ}`.execute(ctx.trx);
  return rows.map((r) => r.target_id);
}

async function resolveFilterOptions(ctx: QueryContext, today: string): Promise<{
  partyOptions: OpenActionFilterOption[];
  dealOptions: OpenActionFilterOption[];
  projectOptions: OpenActionFilterOption[];
}> {
  const readParties = await linkedOpenActionTargets(ctx, 'party_id', today);
  const readDeals = await linkedOpenActionTargets(ctx, 'deal_id', today);
  const readProjects = await linkedOpenActionTargets(ctx, 'project_id', today);

  const partyNames = await resolvePartyNamesBatch(ctx, readParties);
  const partyOptions = readParties
    .flatMap((id) => {
      const name = partyNames.get(id);
      return name !== undefined ? [{ id, name }] : [];
    })
    .slice(0, OPEN_ACTIONS_OPTIONS_MAX);

  const dealTitles = await resolveDealTitlesBatch(ctx, readDeals);
  const dealOptions = readDeals
    .flatMap((id) => {
      const deal = dealTitles.get(id);
      if (deal === undefined) return [];
      const name = deal.partyName ? `${deal.title} (${deal.partyName})` : deal.title;
      return [{ id, name }];
    })
    .slice(0, OPEN_ACTIONS_OPTIONS_MAX);

  const projectTitles = await resolveProjectTitlesBatch(ctx, readProjects);
  const projectOptions = readProjects
    .flatMap((id) => {
      const name = projectTitles.get(id);
      return name !== undefined ? [{ id, name }] : [];
    })
    .slice(0, OPEN_ACTIONS_OPTIONS_MAX);

  return { partyOptions, dealOptions, projectOptions };
}

// The text a search word is matched against: the action's title, the meeting's title and who the action was drafted for.
const SEARCH_TEXT = sql`a.title || ' ' || m.title || ' ' || coalesce(a.who_drafted, '')`;

// The Vietnamese-only fold of a text, for terms that ludy_kernel.search_fold would empty (CJK, Hangul, Cyrillic, emoji, flags): NFC, then the same diacritic map, then lower case.
const rawFolded = (text: RawBuilder<unknown>) =>
  sql`pg_catalog.lower(pg_catalog.translate(pg_catalog.normalize(${text}, 'NFC'), ${VI_FOLD_FROM}, ${VI_FOLD_TO}))`;

/**
 * One search word as a condition, the rule of meetings.meeting.list: a word the SQL fold empties is matched on the raw text, never as "matches every row" (an empty fold is a substring of anything);
 * a mixed word keeps the folded part and also needs each unfolded run in the text.
 */
function wordCondition(word: string): RawBuilder<unknown> {
  const normalized = word.normalize('NFC');
  const extraTerms = unfoldedSearchTerms(normalized);
  if (extraTerms.length > 0) {
    return sql`((ludy_kernel.search_fold(${word}) = '' OR pg_catalog.strpos(ludy_kernel.search_fold(${SEARCH_TEXT}), ludy_kernel.search_fold(${word})) > 0)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(${sql.val(extraTerms)}::text[]) AS t(term) WHERE pg_catalog.strpos(${rawFolded(SEARCH_TEXT)}, pg_catalog.lower(pg_catalog.translate(t.term, ${VI_FOLD_FROM}, ${VI_FOLD_TO}))) = 0))`;
  }
  return sql`(CASE WHEN ludy_kernel.search_fold(${word}) = '' THEN pg_catalog.strpos(${rawFolded(SEARCH_TEXT)}, pg_catalog.lower(pg_catalog.translate(${normalized}, ${VI_FOLD_FROM}, ${VI_FOLD_TO}))) > 0 ELSE pg_catalog.strpos(ludy_kernel.search_fold(${SEARCH_TEXT}), ludy_kernel.search_fold(${word})) > 0 END)`;
}

export const openActionItemsList = defineQuery({
  name: 'meetings.action_item.open_list',
  input: zOpenActionItemsInput,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<OpenActionItemsResponse> => {
    const userId = userOf(ctx.actor);
    const today = vnDay(new Date());
    const limit = input.limit ?? OPEN_ACTIONS_PAGE_DEFAULT;
    const offset = input.offset ?? 0;
    const ownerScope = input.ownerScope ?? 'all';

    const { partyOptions, dealOptions, projectOptions } = await resolveFilterOptions(ctx, today);

    // Authorize caller-supplied entity filter targets under caller RLS before querying meeting_link.
    const targetsReadable = await canReadFilterTargets(ctx, input);
    if (!targetsReadable) {
      return zOpenActionItemsResponse.parse({
        rows: [],
        hasMore: false,
        totalOpen: 0,
        overdueCount: 0,
        partyOptions,
        dealOptions,
        projectOptions,
      });
    }

    // The filters bind the same lower-case id that passed the readable-target check above.
    const baseConditions: RawBuilder<unknown>[] = [];
    if (input.partyId !== undefined) {
      const partyId = input.partyId.toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.party_id = ${partyId}::uuid)`,
      );
    }
    if (input.dealId !== undefined) {
      const dealId = input.dealId.toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.deal_id = ${dealId}::uuid)`,
      );
    }
    if (input.projectId !== undefined) {
      const projectId = input.projectId.toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.project_id = ${projectId}::uuid)`,
      );
    }
    if (ownerScope === 'mine') {
      baseConditions.push(sql`coalesce(p.holder_user_id, a.who_parsed) = ${userId}::uuid`);
    } else if (ownerScope === 'unassigned') {
      // Nobody holds the item, and no task was made from it: an accepted item whose task the caller cannot read, or whose seat has no human holder, is assigned (the card says so) and is not listed here.
      baseConditions.push(sql`(a.status = 'suggested' AND coalesce(p.holder_user_id, a.who_parsed) IS NULL)`);
    }
    for (const word of wordsOf(input.q)) {
      baseConditions.push(wordCondition(word));
    }

    const overdueExpr = sql`(${EFFECTIVE_DUE} IS NOT NULL AND ${EFFECTIVE_DUE} < ${today}::date)`;
    const baseFilterSql = baseConditions.length === 0 ? sql`` : sql`AND ${sql.join(baseConditions, sql` AND `)}`;
    const rowFilterSql = input.overdueOnly === true ? sql`${baseFilterSql} AND ${overdueExpr}` : baseFilterSql;

    // Summary counts for the current scope (entity + owner + search), so overdueCount and totalOpen stay accurate even when overdueOnly is toggled.
    const countsRes = await sql<{ total_open: number | string; overdue_count: number | string }>`
      SELECT
        pg_catalog.count(*)::integer AS total_open,
        pg_catalog.count(*) FILTER (WHERE ${overdueExpr})::integer AS overdue_count
      FROM ludy_meetings.action_item a
      JOIN ludy_meetings.meeting m ON m.org_id = a.org_id AND m.id = a.meeting_id
      LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
      LEFT JOIN ludy_kernel.position p ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.status = 'active'
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.stage = 'published'
        AND a.status <> 'dismissed'
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
        AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
        ${baseFilterSql}`.execute(ctx.trx);

    const totalOpen = Number(countsRes.rows[0]?.total_open ?? 0);
    const overdueCount = Number(countsRes.rows[0]?.overdue_count ?? 0);

    const found = await sql<RawOpenActionRow>`
      SELECT
        a.id,
        a.meeting_id,
        m.title AS meeting_title,
        ${HELD_AT} AS held_at,
        a.title,
        a.who_drafted,
        a.who_parsed,
        a.when_drafted,
        a.flags,
        pg_catalog.to_char(${EFFECTIVE_DUE}, 'YYYY-MM-DD') AS effective_due,
        ${overdueExpr} AS overdue,
        a.status,
        a.task_id,
        t.status AS task_status,
        p.title AS seat_title,
        p.holder_user_id AS seat_holder,
        a.updated_at::text AS updated_at,
        (m.recorder_user_id = ${userId}::uuid) AS is_recorder
      FROM ludy_meetings.action_item a
      JOIN ludy_meetings.meeting m ON m.org_id = a.org_id AND m.id = a.meeting_id
      LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
      LEFT JOIN ludy_kernel.position p ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.status = 'active'
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.stage = 'published'
        AND a.status <> 'dismissed'
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
        AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
        ${rowFilterSql}
      ORDER BY
        CASE WHEN ${overdueExpr} THEN 0 WHEN ${EFFECTIVE_DUE} IS NOT NULL THEN 1 ELSE 2 END ASC,
        ${EFFECTIVE_DUE} ASC NULLS LAST,
        ${HELD_AT} DESC,
        m.id DESC,
        a.transcript_seconds ASC NULLS LAST,
        a.created_at ASC,
        a.id ASC
      LIMIT ${limit + 1} OFFSET ${offset}`.execute(ctx.trx);

    const hasMore = found.rows.length > limit && offset + limit <= OPEN_ACTIONS_OFFSET_MAX;
    const pageRaw = found.rows.slice(0, limit);
    const linksByMeeting = await resolveMeetingLinksBatch(
      ctx,
      pageRaw.map((r) => r.meeting_id),
    );
    const unassignedRows = pageRaw.filter((r) => r.status === 'suggested');
    const unassignedWhoIds = uniqueStrings(unassignedRows.map((r) => r.who_parsed));
    const unassignedIds = uniqueStrings(unassignedRows.map((r) => r.id));
    const seatsByUser = await seatsOf(ctx.trx, ctx.orgId, unassignedWhoIds);
    const savedTodosByItem = await resolveSavedTodosBatch(ctx, unassignedIds);

    const rows: OpenActionItemRow[] = pageRaw.map((r) => {
      const taskHidden = r.task_id !== null && r.task_status === null;
      const assigned = r.status === 'accepted';
      const flags = ITEM_FLAGS.filter((flag) => Array.isArray(r.flags) && r.flags.includes(flag));
      const seats = r.who_parsed !== null ? (seatsByUser.get(r.who_parsed) ?? []) : [];
      return {
        id: r.id,
        meetingId: r.meeting_id,
        meetingTitle: r.meeting_title,
        heldAt: new Date(r.held_at).toISOString(),
        title: r.title,
        who: r.who_drafted,
        whoUserId: r.seat_holder ?? r.who_parsed,
        assigneeSeat: r.seat_title ?? null,
        when: r.when_drafted,
        whenDate: r.effective_due,
        overdue: r.overdue === true,
        assigned,
        taskStatus: (r.task_status ?? null) as OpenActionItemRow['taskStatus'],
        ...(taskHidden ? { taskHidden: true } : {}),
        flags,
        clean: !assigned && itemIsClean({ flags, whoUserId: r.who_parsed, whenDate: r.effective_due }, seats.length),
        links: linksByMeeting.get(r.meeting_id) ?? [],
        updatedAt: stampOf(r.updated_at),
        ...(!assigned ? { positions: seats, savedTodo: savedTodosByItem.get(r.id.toLowerCase()) ?? null } : {}),
        isRecorder: r.is_recorder === true,
      };
    });

    return zOpenActionItemsResponse.parse({
      rows,
      hasMore,
      totalOpen,
      overdueCount,
      partyOptions,
      dealOptions,
      projectOptions,
    });
  },
});

export const openActionItemsQueries = [openActionItemsList];
