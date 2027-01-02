// SPDX-License-Identifier: AGPL-3.0-only
// Open published meeting action items (#8773) and batched RLS-respecting meeting-link resolution.
//
// meetings.action_item.open_list  live audited read of still-open published action items across readable,
//                                 non-expired meetings under caller RLS. Zero AI calls, zero writes.
//
// Security and tenancy:
// - Caller-supplied entity filter IDs (partyId, dealId, projectId) are authorized under caller RLS BEFORE
//   matching `meeting_link`, preventing link-existence probing on private projects, unreadable deals, or
//   hidden/duplicate/erased parties.
// - All linked entity titles (parties, deals, projects) are batch-resolved under caller RLS in chunks <= 50;
//   unreadable, private, deleted, erased, or off-module targets are omitted.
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
import { itemIsClean, seatsOf } from './results.ts';
import { VI_FOLD_FROM, VI_FOLD_TO, unfoldedSearchTerms } from './search-fold.ts';
import { vnDay } from './retention.ts';
import { ROLES, clockNow, stripUnsafeUnicode, userOf } from './transcript.ts';

const HELD_AT = sql`coalesce(m.started_at, m.created_at)`;
// The day an item is due: the task's own due date once a task the caller can read exists (a person who cleared it on accept chose no date), the date spoken in the meeting otherwise (no task yet, or one the caller cannot read).
const EFFECTIVE_DUE = sql`(CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE a.when_parsed END)`;
export const TITLE_BATCH_MAX = 50;
const LINKS_PER_MEETING_MAX = 10;
export const MEETING_LINKS_BATCH_LIMIT = TITLE_BATCH_MAX * LINKS_PER_MEETING_MAX * 2;
const LINKS_READ = 50;
// Intentional hard scan ceiling for cross-module deal/project filter options (5 * 50 = 250 distinct targets).
const TARGET_SCAN_BATCHES_MAX = 5;

const MODULE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set(['FORBIDDEN', 'MODULE_OFF']);
const DEAL_EMPTY_CODES: ReadonlySet<string> = new Set(['NOT_FOUND', 'DEAL_NOT_FOUND']);
const PROJECT_EMPTY_CODES: ReadonlySet<string> = new Set(['NOT_FOUND', 'PROJECT_NOT_FOUND']);
const NOTES_EMPTY_CODES: ReadonlySet<string> = new Set(['NOT_FOUND']);

function isDomainErrorCode(error: unknown, codes: ReadonlySet<string>): boolean {
  return error instanceof DomainError && codes.has(error.code);
}

interface BatchTitlesResult<T> {
  titles: Map<string, T>;
  moduleUnavailable: boolean;
}

/** Converts a DB timestamp (`Date`, ISO string, or finite epoch ms) to ISO 8601 without throwing `RangeError`, falling back to empty string when invalid. */
export function safeIsoTimestamp(raw: unknown): string {
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString() : '';
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : '';
  }
  return '';
}

export function wordsOf(q: string | undefined): string[] {
  if (typeof q !== 'string' || q === '') return [];
  const cleaned = stripUnsafeUnicode(q);
  if (cleaned === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of cleaned.split(/\s+/u)) {
    if (token === '') continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
    if (out.length >= OPEN_ACTIONS_WORDS_MAX) break;
  }
  return out;
}

function uniqueStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (v === null || v === undefined) continue;
    const normalized = v.trim().toLowerCase();
    if (normalized !== '' && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export async function resolvePartyNamesBatch(ctx: QueryContext, partyIds: readonly string[]): Promise<Map<string, string>> {
  const unique = uniqueStrings(partyIds);
  const out = new Map<string, string>();
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where(sql<boolean>`id = ANY(${sql.val(chunk)}::uuid[])`)
      .where('duplicate_of', 'is', null)
      .where('erased_at', 'is', null)
      .limit(TITLE_BATCH_MAX)
      .execute();
    for (const row of rows) {
      out.set(row.id.toLowerCase(), row.name);
    }
  }
  return out;
}

async function resolveDealTitlesBatchWithStatus(
  ctx: QueryContext,
  dealIds: readonly string[],
): Promise<BatchTitlesResult<{ title: string; partyName: string }>> {
  const unique = uniqueStrings(dealIds);
  const titles = new Map<string, { title: string; partyName: string }>();
  let moduleUnavailable = false;
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    try {
      const answer = await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', { dealIds: chunk });
      if (answer.status !== 'ok') {
        moduleUnavailable = true;
        break;
      }
      for (const deal of answer.value) {
        titles.set(deal.id.toLowerCase(), { title: deal.title, partyName: deal.partyName });
      }
    } catch (error: unknown) {
      if (isDomainErrorCode(error, MODULE_UNAVAILABLE_CODES)) {
        moduleUnavailable = true;
        break;
      }
      if (isDomainErrorCode(error, DEAL_EMPTY_CODES)) continue;
      throw error;
    }
  }
  return { titles, moduleUnavailable };
}

export async function resolveDealTitlesBatch(
  ctx: QueryContext,
  dealIds: readonly string[],
): Promise<Map<string, { title: string; partyName: string }>> {
  return (await resolveDealTitlesBatchWithStatus(ctx, dealIds)).titles;
}

async function resolveProjectTitlesBatchWithStatus(
  ctx: QueryContext,
  projectIds: readonly string[],
): Promise<BatchTitlesResult<string>> {
  const unique = uniqueStrings(projectIds);
  const titles = new Map<string, string>();
  let moduleUnavailable = false;
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    try {
      const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: chunk });
      if (answer.status !== 'ok') {
        moduleUnavailable = true;
        break;
      }
      for (const project of answer.value) {
        titles.set(project.id.toLowerCase(), project.name);
      }
    } catch (error: unknown) {
      if (isDomainErrorCode(error, MODULE_UNAVAILABLE_CODES)) {
        moduleUnavailable = true;
        break;
      }
      if (isDomainErrorCode(error, PROJECT_EMPTY_CODES)) continue;
      throw error;
    }
  }
  return { titles, moduleUnavailable };
}

export async function resolveProjectTitlesBatch(ctx: QueryContext, projectIds: readonly string[]): Promise<Map<string, string>> {
  return (await resolveProjectTitlesBatchWithStatus(ctx, projectIds)).titles;
}

export async function resolveSavedTodosBatch(
  ctx: QueryContext,
  actionItemIds: readonly string[],
): Promise<Map<string, NoteMeetingHandoffActionItemTodo>> {
  const unique = uniqueStrings(actionItemIds);
  const out = new Map<string, NoteMeetingHandoffActionItemTodo>();
  for (let i = 0; i < unique.length; i += TITLE_BATCH_MAX) {
    const chunk = unique.slice(i, i + TITLE_BATCH_MAX);
    try {
      const answer = await ctx.query<NoteMeetingHandoffActionItemTodo[]>(
        'notes.meeting_handoff.action_item_todos',
        { actionItemIds: chunk },
      );
      if (answer.status !== 'ok') break;
      for (const todo of answer.value) {
        out.set(todo.actionItemId.toLowerCase(), todo);
      }
    } catch (error: unknown) {
      if (isDomainErrorCode(error, MODULE_UNAVAILABLE_CODES)) break;
      if (isDomainErrorCode(error, NOTES_EMPTY_CODES)) continue;
      throw error;
    }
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
    const partyId = input.partyId.trim().toLowerCase();
    const parties = await resolvePartyNamesBatch(ctx, [partyId]);
    if (!parties.has(partyId)) return false;
  }
  if (input.dealId !== undefined) {
    const dealId = input.dealId.trim().toLowerCase();
    const deals = await resolveDealTitlesBatch(ctx, [dealId]);
    if (!deals.has(dealId)) return false;
  }
  if (input.projectId !== undefined) {
    const projectId = input.projectId.trim().toLowerCase();
    const projects = await resolveProjectTitlesBatch(ctx, [projectId]);
    if (!projects.has(projectId)) return false;
  }
  return true;
}

export interface MeetingLinkPresence {
  readonly hasCrmLink: boolean;
  readonly hasProjectLink: boolean;
}

export interface MeetingLinksAndPresenceBatchResult {
  readonly links: Map<string, MeetingListLink[]>;
  readonly presence: Map<string, MeetingLinkPresence>;
}

/**
 * Batch-resolves accessible party, deal, and project links (capped at 10 display badges per meeting)
 * and aggregate link-kind presence flags across all authorized links under caller RLS (#12554, zero N+1).
 */
export async function resolveMeetingLinksAndPresenceBatch(
  ctx: QueryContext,
  meetingIds: readonly string[],
  options?: { readonly includePresenceOverflow?: boolean },
): Promise<MeetingLinksAndPresenceBatchResult> {
  const uniqueIds = uniqueStrings(meetingIds);
  const links = new Map<string, MeetingListLink[]>();
  const presence = new Map<string, MeetingLinkPresence>();
  if (uniqueIds.length === 0) return { links, presence };

  const includePresenceOverflow = options?.includePresenceOverflow ?? true;
  const linkRows: Array<{
    meeting_id: string;
    party_id: string | null;
    deal_id: string | null;
    project_id: string | null;
  }> = [];
  const overflowMeetingIds: string[] = [];
  const sawDealMeetings = new Set<string>();
  const sawProjectMeetings = new Set<string>();

  for (let i = 0; i < uniqueIds.length; i += TITLE_BATCH_MAX) {
    const chunk = uniqueIds.slice(i, i + TITLE_BATCH_MAX);
    const chunkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['meeting_id', 'party_id', 'deal_id', 'project_id'])
      .where('org_id', '=', ctx.orgId)
      .where(sql<boolean>`meeting_id = ANY(${sql.val(chunk)}::uuid[])`)
      .where((eb) => eb.or([eb('party_id', 'is not', null), eb('deal_id', 'is not', null), eb('project_id', 'is not', null)]))
      .orderBy('created_at')
      .orderBy('id')
      .limit(MEETING_LINKS_BATCH_LIMIT)
      .execute();
    for (const row of chunkRows) {
      const mid = row.meeting_id.toLowerCase();
      if (row.deal_id !== null) sawDealMeetings.add(mid);
      if (row.project_id !== null) sawProjectMeetings.add(mid);
    }
    if (chunkRows.length === MEETING_LINKS_BATCH_LIMIT) {
      overflowMeetingIds.push(...chunk);
    }
    linkRows.push(...chunkRows);
  }

  if (linkRows.length === 0) return { links, presence };

  const partyIds = uniqueStrings(linkRows.map((r) => r.party_id));
  const dealIds = uniqueStrings(linkRows.map((r) => r.deal_id));
  const projectIds = uniqueStrings(linkRows.map((r) => r.project_id));

  const partyNames = await resolvePartyNamesBatch(ctx, partyIds);
  const dealResult = await resolveDealTitlesBatchWithStatus(ctx, dealIds);
  const projectResult = await resolveProjectTitlesBatchWithStatus(ctx, projectIds);

  const mutablePresence = new Map<string, { hasCrmLink: boolean; hasProjectLink: boolean }>();
  const markPresence = (meetingId: string, kind: 'crm' | 'project') => {
    let entry = mutablePresence.get(meetingId);
    if (!entry) {
      entry = { hasCrmLink: false, hasProjectLink: false };
      mutablePresence.set(meetingId, entry);
    }
    if (kind === 'crm') entry.hasCrmLink = true;
    else entry.hasProjectLink = true;
  };

  const seenPerMeeting = new Map<string, Set<string>>();
  const pushLink = (meetingId: string, link: MeetingListLink) => {
    let bucket = links.get(meetingId);
    let seen = seenPerMeeting.get(meetingId);
    if (!bucket || !seen) {
      bucket = [];
      seen = new Set();
      links.set(meetingId, bucket);
      seenPerMeeting.set(meetingId, seen);
    }
    if (bucket.length >= LINKS_PER_MEETING_MAX) return;
    const key = `${link.kind}:${link.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    bucket.push(link);
  };

  for (const row of linkRows) {
    const meetingId = row.meeting_id.toLowerCase();
    if (row.party_id !== null) {
      const partyId = row.party_id.toLowerCase();
      const name = partyNames.get(partyId);
      if (name !== undefined) {
        markPresence(meetingId, 'crm');
        pushLink(meetingId, { kind: 'party', id: partyId, name });
      }
    }
    if (row.deal_id !== null) {
      const dealId = row.deal_id.toLowerCase();
      const deal = dealResult.titles.get(dealId);
      if (deal !== undefined) {
        markPresence(meetingId, 'crm');
        pushLink(meetingId, { kind: 'deal', id: dealId, name: deal.title });
      }
    }
    if (row.project_id !== null) {
      const projectId = row.project_id.toLowerCase();
      const name = projectResult.titles.get(projectId);
      if (name !== undefined) {
        markPresence(meetingId, 'project');
        pushLink(meetingId, { kind: 'project', id: projectId, name });
      }
    }
  }

  // Overflow path: only runs when a chunk hit MEETING_LINKS_BATCH_LIMIT (zero extra SQL on normal pages).
  // Relies on the partial unique indexes (at most one deal and one project per meeting) and an RLS-filtered
  // party join so every query stays bounded at TITLE_BATCH_MAX rows with zero unbounded scans.
  if (includePresenceOverflow && overflowMeetingIds.length > 0) {
    const missingPartyMeetings = overflowMeetingIds.filter((id) => !mutablePresence.get(id)?.hasCrmLink);
    for (let i = 0; i < missingPartyMeetings.length; i += TITLE_BATCH_MAX) {
      const chunk = missingPartyMeetings.slice(i, i + TITLE_BATCH_MAX);
      const { rows } = await sql<{ meeting_id: string }>`
        SELECT m.id AS meeting_id
        FROM pg_catalog.unnest(${sql.val(chunk)}::uuid[]) AS m(id)
        WHERE EXISTS (
          SELECT 1
          FROM ludy_meetings.meeting_link l
          JOIN ludy_kernel.party p
            ON p.org_id = l.org_id
            AND p.id = l.party_id
            AND p.duplicate_of IS NULL
            AND p.erased_at IS NULL
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.meeting_id = m.id
            AND l.party_id IS NOT NULL
        )
        LIMIT ${TITLE_BATCH_MAX}`.execute(ctx.trx);
      for (const row of rows) {
        markPresence(row.meeting_id.toLowerCase(), 'crm');
      }
    }

    if (!dealResult.moduleUnavailable) {
      const missingDealMeetings = overflowMeetingIds.filter(
        (id) => !mutablePresence.get(id)?.hasCrmLink && !sawDealMeetings.has(id),
      );
      let dealUnavailable = false;
      for (let i = 0; i < missingDealMeetings.length && !dealUnavailable; i += TITLE_BATCH_MAX) {
        const chunk = missingDealMeetings.slice(i, i + TITLE_BATCH_MAX);
        const dealRows = await ctx.trx
          .selectFrom('ludy_meetings.meeting_link')
          .select(['meeting_id', 'deal_id'])
          .where('org_id', '=', ctx.orgId)
          .where(sql<boolean>`meeting_id = ANY(${sql.val(chunk)}::uuid[])`)
          .where('deal_id', 'is not', null)
          .limit(TITLE_BATCH_MAX)
          .execute();
        const chunkDealIds = dealRows.flatMap((r) => (r.deal_id !== null ? [r.deal_id] : []));
        if (chunkDealIds.length === 0) continue;
        const resolved = await resolveDealTitlesBatchWithStatus(ctx, chunkDealIds);
        dealUnavailable = resolved.moduleUnavailable;
        for (const row of dealRows) {
          if (row.deal_id !== null && resolved.titles.has(row.deal_id.toLowerCase())) {
            markPresence(row.meeting_id.toLowerCase(), 'crm');
          }
        }
      }
    }

    if (!projectResult.moduleUnavailable) {
      const missingProjectMeetings = overflowMeetingIds.filter(
        (id) => !mutablePresence.get(id)?.hasProjectLink && !sawProjectMeetings.has(id),
      );
      let projectUnavailable = false;
      for (let i = 0; i < missingProjectMeetings.length && !projectUnavailable; i += TITLE_BATCH_MAX) {
        const chunk = missingProjectMeetings.slice(i, i + TITLE_BATCH_MAX);
        const projectRows = await ctx.trx
          .selectFrom('ludy_meetings.meeting_link')
          .select(['meeting_id', 'project_id'])
          .where('org_id', '=', ctx.orgId)
          .where(sql<boolean>`meeting_id = ANY(${sql.val(chunk)}::uuid[])`)
          .where('project_id', 'is not', null)
          .limit(TITLE_BATCH_MAX)
          .execute();
        const chunkProjectIds = projectRows.flatMap((r) => (r.project_id !== null ? [r.project_id] : []));
        if (chunkProjectIds.length === 0) continue;
        const resolved = await resolveProjectTitlesBatchWithStatus(ctx, chunkProjectIds);
        projectUnavailable = resolved.moduleUnavailable;
        for (const row of projectRows) {
          if (row.project_id !== null && resolved.titles.has(row.project_id.toLowerCase())) {
            markPresence(row.meeting_id.toLowerCase(), 'project');
          }
        }
      }
    }
  }

  for (const [id, entry] of mutablePresence) {
    presence.set(id, entry);
  }

  return { links, presence };
}

/** Batch-resolves accessible party, deal, and project links for a set of meetings under caller RLS (zero N+1). */
export async function resolveMeetingLinksBatch(
  ctx: QueryContext,
  meetingIds: readonly string[],
): Promise<Map<string, MeetingListLink[]>> {
  return (await resolveMeetingLinksAndPresenceBatch(ctx, meetingIds, { includePresenceOverflow: false })).links;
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

const openActionMeetingPredicate = (today: string): RawBuilder<unknown> => sql`
  (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
  AND EXISTS (
    SELECT 1
    FROM ludy_meetings.action_item a
    LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
    WHERE a.org_id = m.org_id
      AND a.meeting_id = m.id
      AND a.stage = 'published'
      AND a.status <> 'dismissed'
      AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
  )`;

async function linkedOpenActionPartyOptions(ctx: QueryContext, today: string): Promise<OpenActionFilterOption[]> {
  const { rows } = await sql<{ id: string; name: string }>`
    SELECT p.id, p.name
    FROM ludy_meetings.meeting_link l
    JOIN ludy_meetings.meeting m ON m.org_id = l.org_id AND m.id = l.meeting_id
    JOIN ludy_kernel.party p
      ON p.org_id = l.org_id
      AND p.id = l.party_id
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.party_id IS NOT NULL
      AND ${openActionMeetingPredicate(today)}
    GROUP BY p.id, p.name
    ORDER BY pg_catalog.max(${HELD_AT}) DESC, p.id DESC
    LIMIT ${OPEN_ACTIONS_OPTIONS_MAX}`.execute(ctx.trx);
  return rows.map((r) => ({ id: r.id.toLowerCase(), name: r.name }));
}

async function linkedOpenActionTargets(
  ctx: QueryContext,
  column: 'deal_id' | 'project_id',
  today: string,
  offset: number,
): Promise<string[]> {
  const { rows } = await sql<{ target_id: string }>`
    SELECT l.${sql.ref(column)} AS target_id
    FROM ludy_meetings.meeting_link l
    JOIN ludy_meetings.meeting m ON m.org_id = l.org_id AND m.id = l.meeting_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.${sql.ref(column)} IS NOT NULL
      AND ${openActionMeetingPredicate(today)}
    GROUP BY l.${sql.ref(column)}
    ORDER BY pg_catalog.max(${HELD_AT}) DESC, l.${sql.ref(column)} DESC
    LIMIT ${LINKS_READ}
    OFFSET ${offset}`.execute(ctx.trx);
  return rows.map((r) => r.target_id);
}

async function scanFilterTargetOptions<T>(
  ctx: QueryContext,
  column: 'deal_id' | 'project_id',
  today: string,
  resolveBatch: (ids: readonly string[]) => Promise<BatchTitlesResult<T>>,
  formatName: (value: T) => string,
): Promise<OpenActionFilterOption[]> {
  const options: OpenActionFilterOption[] = [];
  const seen = new Set<string>();
  for (let batchIndex = 0; batchIndex < TARGET_SCAN_BATCHES_MAX && options.length < OPEN_ACTIONS_OPTIONS_MAX; batchIndex += 1) {
    const targetIds = await linkedOpenActionTargets(ctx, column, today, batchIndex * LINKS_READ);
    if (targetIds.length === 0) break;
    const { titles, moduleUnavailable } = await resolveBatch(targetIds);
    for (const rawId of targetIds) {
      const id = rawId.toLowerCase();
      if (seen.has(id)) continue;
      const value = titles.get(id);
      if (value === undefined) continue;
      seen.add(id);
      options.push({ id, name: formatName(value) });
      if (options.length >= OPEN_ACTIONS_OPTIONS_MAX) break;
    }
    if (moduleUnavailable || targetIds.length < LINKS_READ) break;
  }
  return options;
}

async function openActionMeetingOptions(ctx: QueryContext, today: string): Promise<OpenActionFilterOption[]> {
  const { rows } = await sql<{ id: string; name: string }>`
    SELECT m.id, m.title AS name
    FROM ludy_meetings.meeting m
    WHERE m.org_id = ${ctx.orgId}::uuid
      AND ${openActionMeetingPredicate(today)}
    ORDER BY ${HELD_AT} DESC, m.id DESC
    LIMIT ${OPEN_ACTIONS_OPTIONS_MAX}`.execute(ctx.trx);
  return rows.map((r) => ({ id: r.id.toLowerCase(), name: r.name }));
}

async function openActionAssigneeOptions(ctx: QueryContext, today: string): Promise<OpenActionFilterOption[]> {
  const { rows } = await sql<{ id: string; fallback_name: string | null }>`
    SELECT
      coalesce(p.holder_user_id, a.who_parsed) AS id,
      pg_catalog.max(NULLIF(pg_catalog.btrim(a.who_drafted), '')) AS fallback_name
    FROM ludy_meetings.action_item a
    JOIN ludy_meetings.meeting m ON m.org_id = a.org_id AND m.id = a.meeting_id
    LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
    LEFT JOIN ludy_kernel.position p ON p.org_id = t.org_id AND p.id = t.assignee_position_id AND p.status = 'active'
    WHERE a.org_id = ${ctx.orgId}::uuid
      AND a.stage = 'published'
      AND a.status <> 'dismissed'
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
      AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
      AND coalesce(p.holder_user_id, a.who_parsed) IS NOT NULL
    GROUP BY coalesce(p.holder_user_id, a.who_parsed)
    ORDER BY pg_catalog.count(*) DESC, coalesce(p.holder_user_id, a.who_parsed) ASC
    LIMIT ${OPEN_ACTIONS_OPTIONS_MAX}`.execute(ctx.trx);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id.toLowerCase());
  const { rows: profiles } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${sql.val(ids)}::uuid[])`.execute(ctx.trx);
  const byId = new Map<string, string>();
  for (const profile of profiles) {
    const label = (profile.display_name ?? '').trim() || (profile.email ?? '').trim();
    if (label !== '') byId.set(profile.user_id.toLowerCase(), label);
  }
  return rows.map((r) => {
    const id = r.id.toLowerCase();
    const name = byId.get(id) || (r.fallback_name ?? '').trim() || id.slice(0, 8);
    return { id, name };
  });
}

async function resolveFilterOptions(ctx: QueryContext, today: string): Promise<{
  partyOptions: OpenActionFilterOption[];
  dealOptions: OpenActionFilterOption[];
  projectOptions: OpenActionFilterOption[];
  assigneeOptions: OpenActionFilterOption[];
  meetingOptions: OpenActionFilterOption[];
}> {
  const partyOptions = await linkedOpenActionPartyOptions(ctx, today);
  const dealOptions = await scanFilterTargetOptions(
    ctx,
    'deal_id',
    today,
    (ids) => resolveDealTitlesBatchWithStatus(ctx, ids),
    (deal) => (deal.partyName ? `${deal.title} (${deal.partyName})` : deal.title),
  );
  const projectOptions = await scanFilterTargetOptions(
    ctx,
    'project_id',
    today,
    (ids) => resolveProjectTitlesBatchWithStatus(ctx, ids),
    (name) => name,
  );
  const assigneeOptions = await openActionAssigneeOptions(ctx, today);
  const meetingOptions = await openActionMeetingOptions(ctx, today);
  return { partyOptions, dealOptions, projectOptions, assigneeOptions, meetingOptions };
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
export function wordCondition(word: string): RawBuilder<unknown> {
  const normalized = stripUnsafeUnicode(word);
  const extraTerms = unfoldedSearchTerms(normalized);
  if (extraTerms.length > 0) {
    return sql`((ludy_kernel.search_fold(${normalized}) = '' OR pg_catalog.strpos(ludy_kernel.search_fold(${SEARCH_TEXT}), ludy_kernel.search_fold(${normalized})) > 0)
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(${sql.val(extraTerms)}::text[]) AS t(term) WHERE pg_catalog.strpos(${rawFolded(SEARCH_TEXT)}, pg_catalog.lower(pg_catalog.translate(t.term, ${VI_FOLD_FROM}, ${VI_FOLD_TO}))) = 0))`;
  }
  return sql`(CASE WHEN ludy_kernel.search_fold(${normalized}) = '' THEN pg_catalog.strpos(${rawFolded(SEARCH_TEXT)}, pg_catalog.lower(pg_catalog.translate(${normalized}, ${VI_FOLD_FROM}, ${VI_FOLD_TO}))) > 0 ELSE pg_catalog.strpos(ludy_kernel.search_fold(${SEARCH_TEXT}), ludy_kernel.search_fold(${normalized})) > 0 END)`;
}

export const openActionItemsList = defineQuery({
  name: 'meetings.action_item.open_list',
  input: zOpenActionItemsInput,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<OpenActionItemsResponse> => {
    const userId = userOf(ctx.actor);
    const today = vnDay(clockNow(ctx));
    const limit = input.limit ?? OPEN_ACTIONS_PAGE_DEFAULT;
    const offset = input.offset ?? 0;
    const ownerScope = input.ownerScope ?? 'all';

    const { partyOptions, dealOptions, projectOptions, assigneeOptions, meetingOptions } = await resolveFilterOptions(
      ctx,
      today,
    );

    // Authorize caller-supplied entity filter targets under caller RLS before querying meeting_link.
    const targetsReadable = await canReadFilterTargets(ctx, input);
    if (!targetsReadable) {
      return zOpenActionItemsResponse.parse({
        rows: [],
        hasMore: false,
        totalOpen: 0,
        overdueCount: 0,
        todayCount: 0,
        thisWeekCount: 0,
        partyOptions,
        dealOptions,
        projectOptions,
        assigneeOptions,
        meetingOptions,
      });
    }

    // The filters bind the same lower-case id that passed the readable-target check above.
    const baseConditions: RawBuilder<unknown>[] = [];
    if (input.partyId !== undefined) {
      const partyId = input.partyId.trim().toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.party_id = ${partyId}::uuid)`,
      );
    }
    if (input.dealId !== undefined) {
      const dealId = input.dealId.trim().toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.deal_id = ${dealId}::uuid)`,
      );
    }
    if (input.projectId !== undefined) {
      const projectId = input.projectId.trim().toLowerCase();
      baseConditions.push(
        sql`EXISTS (SELECT 1 FROM ludy_meetings.meeting_link l WHERE l.org_id = m.org_id AND l.meeting_id = m.id AND l.project_id = ${projectId}::uuid)`,
      );
    }
    if (input.meetingId !== undefined) {
      const meetingId = input.meetingId.trim().toLowerCase();
      baseConditions.push(sql`m.id = ${meetingId}::uuid`);
    }
    if (input.assigneeUserId !== undefined) {
      const assigneeUserId = input.assigneeUserId.trim().toLowerCase();
      baseConditions.push(sql`coalesce(p.holder_user_id, a.who_parsed) = ${assigneeUserId}::uuid`);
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
    const todayExpr = sql`(${EFFECTIVE_DUE} IS NOT NULL AND ${EFFECTIVE_DUE} = ${today}::date)`;
    const thisWeekExpr = sql`(${EFFECTIVE_DUE} IS NOT NULL AND ${EFFECTIVE_DUE} >= ${today}::date AND ${EFFECTIVE_DUE} <= (${today}::date + 6))`;
    const effectiveUrgency = input.overdueOnly === true ? 'overdue' : (input.urgency ?? 'all');
    const baseFilterSql = baseConditions.length === 0 ? sql`` : sql`AND ${sql.join(baseConditions, sql` AND `)}`;
    const rowFilterSql =
      effectiveUrgency === 'overdue'
        ? sql`${baseFilterSql} AND ${overdueExpr}`
        : effectiveUrgency === 'today'
          ? sql`${baseFilterSql} AND ${todayExpr}`
          : effectiveUrgency === 'this_week'
            ? sql`${baseFilterSql} AND ${thisWeekExpr}`
            : baseFilterSql;

    // Summary counts for the current scope (entity + owner + assignee + meeting + search), so urgency bucket counts stay accurate across all pages when urgency/overdueOnly is toggled.
    const countsRes = await sql<{
      total_open: number | string;
      overdue_count: number | string;
      today_count?: number | string;
      this_week_count?: number | string;
    }>`
      SELECT
        pg_catalog.count(*)::integer AS total_open,
        pg_catalog.count(*) FILTER (WHERE ${overdueExpr})::integer AS overdue_count,
        pg_catalog.count(*) FILTER (WHERE ${todayExpr})::integer AS today_count,
        pg_catalog.count(*) FILTER (WHERE ${thisWeekExpr})::integer AS this_week_count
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
    const todayCount = Number(countsRes.rows[0]?.today_count ?? 0);
    const thisWeekCount = Number(countsRes.rows[0]?.this_week_count ?? 0);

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
    const seatsByUserLower = new Map<string, Array<{ id: string; title: string }>>();
    for (const [uid, list] of seatsByUser) {
      seatsByUserLower.set(uid.toLowerCase(), list);
    }
    const savedTodosByItem = await resolveSavedTodosBatch(ctx, unassignedIds);

    const rows: OpenActionItemRow[] = pageRaw.map((r) => {
      const taskHidden = r.task_id !== null && r.task_status === null;
      const assigned = r.status === 'accepted';
      const taskId = assigned && !taskHidden && r.task_id !== null ? r.task_id.trim().toLowerCase() : null;
      const flags = ITEM_FLAGS.filter((flag) => Array.isArray(r.flags) && r.flags.includes(flag));
      const seats = r.who_parsed !== null ? (seatsByUserLower.get(r.who_parsed.toLowerCase()) ?? []) : [];
      const rowId = r.id.toLowerCase();
      const rowMeetingId = r.meeting_id.toLowerCase();
      return {
        id: rowId,
        meetingId: rowMeetingId,
        meetingTitle: r.meeting_title,
        heldAt: safeIsoTimestamp(r.held_at),
        title: r.title,
        who: r.who_drafted,
        whoUserId: r.seat_holder ?? r.who_parsed,
        assigneeSeat: r.seat_title ?? null,
        when: r.when_drafted,
        whenDate: r.effective_due,
        overdue: r.overdue === true,
        assigned,
        taskId,
        taskStatus: (r.task_status ?? null) as OpenActionItemRow['taskStatus'],
        ...(taskHidden ? { taskHidden: true } : {}),
        flags,
        clean: !assigned && itemIsClean({ flags, whoUserId: r.who_parsed, whenDate: r.effective_due }, seats.length),
        links: linksByMeeting.get(rowMeetingId) ?? [],
        updatedAt: safeIsoTimestamp(r.updated_at),
        ...(!assigned ? { positions: seats, savedTodo: savedTodosByItem.get(rowId) ?? null } : {}),
        isRecorder: r.is_recorder === true,
      };
    });

    return zOpenActionItemsResponse.parse({
      rows,
      hasMore,
      totalOpen,
      overdueCount,
      todayCount,
      thisWeekCount,
      partyOptions,
      dealOptions,
      projectOptions,
      assigneeOptions,
      meetingOptions,
    });
  },
});

export const openActionItemsQueries = [openActionItemsList];
