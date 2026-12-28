// SPDX-License-Identifier: AGPL-3.0-only
// "Tiến độ dự án qua các cuộc họp", the module's side (#9051, plan docs/plan/meetings.md). The caller's own Vy writes the status of one project from the published minutes of the meetings linked to it. It reads no
// private Vy result row and writes nothing of its own: the facts are read by code in the caller's own transaction, and the start of a status is the member's own click.
//
// meetings.project_status.facts   one project the caller can open (a private project the caller is not in is an empty answer, as the project's meetings card does): the meetings linked to it that the caller reads
//                                 (row security: a meeting the caller does not read is not there; a meeting past its text date is gone) that started in the last 30 Vietnam calendar days and have a PUBLISHED result (never a
//                                 draft). Each with its published decisions, summary lines and action item titles (at most 12, each with its kind), and its published action items that are still open (the read of the series
//                                 and the week's card), at most 8. Newest meeting first, at most 20 meetings, and the answer says when it cut. Nothing is stored; with no meeting the answer says `empty`. No transcript is read.
// meetings.project_status.status  whether Vy may write now (the same switches as asking across meetings). The code-only blocks work with AI off, so the button shows either way and this answer only says which it gets.
// meetings.project_status.start   starts the member's own Vy run for one status (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks of its points and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meeting-project-status.ts).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  PROJECT_STATUS_DAYS,
  PROJECT_STATUS_FACTS_PER_MEETING_MAX,
  PROJECT_STATUS_MEETINGS_MAX,
  PROJECT_STATUS_OPEN_PER_MEETING_MAX,
  PROJECT_STATUS_FACT_CHARS_MAX,
  projectStatusCut,
  projectStatusFlat,
  zAskStarted,
  zBriefEmpty,
  zProjectStatusFacts,
  zProjectStatusInput,
  zProjectStatusStatus,
  type ProjectStatusFacts,
  type ProjectStatusKind,
  type ProjectStatusMeeting,
  type ProjectStatusStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { projectIsOpen } from './links.ts';
import { dayAfter, vnDay, vnDayStart } from './retention.ts';
import { seriesCardItemsOfBatch } from './series.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const PROJECT_STATUS_FEATURE = 'meetings.project_status';

/** Maximum published action_item rows fetched per meeting (per-meeting fact cap + 1 truncation sentinel). */
export const PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT = PROJECT_STATUS_FACTS_PER_MEETING_MAX + 1;

const SQL_WS = ' \t\r\n';
const OPEN_MORE_MAX = 100_000;

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor a valid ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date }): Date {
  return 'now' in ctx && ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date();
}

// One sentence of a published summary: a heading line ("## Tóm tắt") is no sentence, and the markers in front of a line (a bullet, a dash, a quote mark, a list number, several of them: "- 1. foo") are taken off, a line with nothing
// visible left is dropped. Anchored, line-scanned without splitting the full string into an unbounded array, and bounded to at most `max` kept sentences.
const LEADING_MARKS = /^(?:[\s\p{Pd}•·*>]+|\d{1,2}[.)]\s+)/u;
const HEADING_LINE = /^\s*#{1,6}(?:\s|$)/u;

const normalizeLimit = (max: number): number => (Number.isFinite(max) ? Math.max(0, Math.trunc(max)) : 0);

export function extractSummarySentences(
  summary: string,
  max: number = PROJECT_STATUS_FACTS_PER_MEETING_MAX,
): { items: string[]; truncated: boolean } {
  const limit = normalizeLimit(max);
  const items: string[] = [];
  const len = summary.length;
  let pos = 0;
  while (pos < len) {
    const nl = summary.indexOf('\n', pos);
    const end = nl === -1 ? len : nl;
    const lineEnd = end > pos && summary.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const rawLine = summary.slice(pos, lineEnd);
    pos = nl === -1 ? len : nl + 1;
    if (rawLine === '' || HEADING_LINE.test(rawLine)) continue;
    let text = rawLine;
    for (let pass = 0; pass < 4; pass += 1) {
      const next = text.replace(LEADING_MARKS, '');
      if (next === text) break;
      text = next;
    }
    const cleaned = projectStatusCut(text.trim(), PROJECT_STATUS_FACT_CHARS_MAX);
    if (projectStatusFlat(cleaned) === '') continue;
    if (items.length >= limit) {
      return { items, truncated: true };
    }
    items.push(cleaned);
  }
  return { items, truncated: false };
}

/** Extracts at most `max` non-blank decision strings from a JSONB array without allocating an unbounded intermediate array. */
export function extractDecisions(
  value: unknown,
  max: number = PROJECT_STATUS_FACTS_PER_MEETING_MAX,
): { items: string[]; truncated: boolean } {
  if (!Array.isArray(value)) return { items: [], truncated: false };
  const limit = normalizeLimit(max);
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const entry: unknown = value[i];
    if (typeof entry !== 'string') continue;
    const cleaned = projectStatusCut(entry.trim(), PROJECT_STATUS_FACT_CHARS_MAX);
    if (projectStatusFlat(cleaned) === '') continue;
    if (items.length >= limit) {
      return { items, truncated: true };
    }
    items.push(cleaned);
  }
  return { items, truncated: false };
}

/**
 * Groups per-meeting bounded action-item rows into clean titles (up to `perMeetingMax` per meeting)
 * and tracks every meeting whose SQL read hit the per-meeting truncation sentinel (> `perMeetingMax` raw rows).
 */
export function groupBoundedActionItems(
  rows: ReadonlyArray<{ meeting_id: string; title: string }>,
  perMeetingMax: number = PROJECT_STATUS_FACTS_PER_MEETING_MAX,
): { itemsOf: Map<string, string[]>; itemsCutIds: Set<string> } {
  const limit = normalizeLimit(perMeetingMax);
  const rawCountOf = new Map<string, number>();
  const itemsOf = new Map<string, string[]>();
  const itemsCutIds = new Set<string>();
  for (const row of rows) {
    const seen = (rawCountOf.get(row.meeting_id) ?? 0) + 1;
    rawCountOf.set(row.meeting_id, seen);
    if (seen > limit) {
      itemsCutIds.add(row.meeting_id);
    }
    if (limit === 0) continue;
    const list = itemsOf.get(row.meeting_id);
    if (list !== undefined && list.length >= limit) continue;
    const cleaned = projectStatusCut(row.title.trim(), PROJECT_STATUS_FACT_CHARS_MAX);
    if (projectStatusFlat(cleaned) === '') continue;
    if (list) list.push(cleaned);
    else itemsOf.set(row.meeting_id, [cleaned]);
  }
  return { itemsOf, itemsCutIds };
}

/**
 * When a meeting's facts were truncated (either in memory or by the per-meeting SQL limit), pops trailing facts
 * ending in a digit or "@" (checked after flattening and NFKC normalization) so a phone number or address split
 * across the truncation boundary cannot survive with its first half exposed.
 */
export function trimTrailingBoundaryFacts(
  facts: ReadonlyArray<{ kind: ProjectStatusKind; text: string }>,
  truncated: boolean,
): Array<{ kind: ProjectStatusKind; text: string }> {
  const kept = facts.slice();
  if (!truncated) return kept;
  while (kept.length > 0 && /[\d@]$/u.test(projectStatusFlat((kept[kept.length - 1] as { text: string }).text).normalize('NFKC'))) {
    kept.pop();
  }
  return kept;
}

export interface ProjectStatusMeetingInput {
  meetingId: string;
  title: string;
  heldAt: Date | string;
  results: ReadonlyArray<{ summary: string; decisions: unknown }>;
  itemTitles: readonly string[];
  itemsTruncatedInSql: boolean;
  openItems: ReadonlyArray<{ id: string; title: string }>;
  flaggedOpenIds: ReadonlySet<string>;
  openCut: boolean;
}

/**
 * Pure per-meeting assembly for `meetings.project_status.facts`: prioritizes decisions, then summary sentences,
 * then action-item titles up to `PROJECT_STATUS_FACTS_PER_MEETING_MAX`, records `cut: true` on truncation so the
 * contract's post-guard `leaveOutCutEdge` trims the cut boundary after `factsHeldBack` reads every kept fact (#9150),
 * filters invisible/control-only titles consistently via `projectStatusFlat`, and accounts for every unshown open item
 * (flagged, blank/invisible, capped, or open-read cut) in `openMore`.
 */
export function buildProjectStatusMeeting(
  input: ProjectStatusMeetingInput,
): { meeting: ProjectStatusMeeting | null; cut: boolean } {
  const factsRaw: Array<{ kind: ProjectStatusKind; text: string }> = [];
  let factsTruncated = input.itemsTruncatedInSql;

  // Decisions first (what was agreed), bounded to remaining slots.
  for (const result of input.results) {
    const remaining = PROJECT_STATUS_FACTS_PER_MEETING_MAX - factsRaw.length;
    const extracted = extractDecisions(result.decisions, remaining);
    for (const text of extracted.items) factsRaw.push({ kind: 'decision', text });
    if (extracted.truncated) {
      factsTruncated = true;
      break;
    }
  }

  // Summary sentences next (what the minutes say), still probing with remaining = 0 when not yet marked truncated
  // so overflow past the 12-fact cap sets `cut` and triggers the trailing digit/"@" boundary guard.
  for (const result of input.results) {
    const remaining = PROJECT_STATUS_FACTS_PER_MEETING_MAX - factsRaw.length;
    if (remaining === 0 && factsTruncated) break;
    const extracted = extractSummarySentences(result.summary, remaining);
    for (const text of extracted.items) factsRaw.push({ kind: 'summary', text });
    if (extracted.truncated) {
      factsTruncated = true;
      break;
    }
  }

  // Action item titles last (what was asked to be done), bounded to remaining slots.
  for (const rawTitle of input.itemTitles) {
    const remaining = PROJECT_STATUS_FACTS_PER_MEETING_MAX - factsRaw.length;
    if (remaining === 0 && factsTruncated) break;
    const cleaned = projectStatusCut(rawTitle.trim(), PROJECT_STATUS_FACT_CHARS_MAX);
    if (projectStatusFlat(cleaned) === '') continue;
    if (factsRaw.length >= PROJECT_STATUS_FACTS_PER_MEETING_MAX) {
      factsTruncated = true;
      break;
    }
    factsRaw.push({ kind: 'item', text: cleaned });
  }

  // The cap may cut a number or an address in the middle: the meeting says so (`cut`), and the contract leaves out the end of what was kept after the guard has read all of it (#9150).
  const facts = factsRaw;

  // An open item flagged contact_in_title or whose title is blank/control/zero-width/bidi-only is never shown in `open`,
  // and every open item not in `shownOpen` (flagged, blank/invisible, capped, or cut by the open-items read) is counted in `openMore`.
  const openTitles: string[] = [];
  for (const item of input.openItems) {
    if (input.flaggedOpenIds.has(item.id)) continue;
    const cleaned = projectStatusCut(item.title.trim(), PROJECT_STATUS_FACT_CHARS_MAX);
    if (projectStatusFlat(cleaned) === '') continue;
    openTitles.push(cleaned);
  }
  const shownOpen = openTitles.slice(0, PROJECT_STATUS_OPEN_PER_MEETING_MAX);
  const openMore = Math.min(
    OPEN_MORE_MAX,
    Math.max(0, input.openItems.length - shownOpen.length) + (input.openCut ? 1 : 0),
  );

  // A meeting with nothing to give and nothing to show but open items that are kept out still has its row: the card must not say nothing is open.
  if (facts.length === 0 && shownOpen.length === 0 && openMore === 0) {
    return { meeting: null, cut: factsTruncated };
  }

  return {
    meeting: {
      meetingId: input.meetingId,
      title: input.title,
      startedAt: new Date(input.heldAt).toISOString(),
      facts,
      open: shownOpen,
      openMore,
      ...(factsTruncated ? { cut: true } : {}),
    },
    cut: factsTruncated,
  };
}

// One start of a member's project status at a time: a transaction-level advisory lock per (org, member).
// Without it two starts (double click or parallel tabs) can both pass the live check and race past monthly AI budget
// or supersede each other's in-flight model call. Released at commit or rollback.
export async function lockProjectStatusStart(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = `${PROJECT_STATUS_FEATURE}:${orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export const projectStatusFacts = defineQuery({
  name: 'meetings.project_status.facts',
  input: zProjectStatusInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectStatusFacts> => {
    userOf(ctx.actor);
    const empty = zProjectStatusFacts.parse({ projectId: input.projectId, meetings: [], cut: false, empty: true });
    // A project the caller cannot open has no status (see projectIsOpen): the same empty answer as a project with no meeting, so nothing says whether it exists.
    if (!(await projectIsOpen(ctx, input.projectId))) return empty;
    // The window is Vietnam calendar days, as the digest's is: "30 days" is today and the 29 days before it, from the start of that day.
    const now = clockNow(ctx);
    const since = new Date(vnDayStart(dayAfter(now, -(PROJECT_STATUS_DAYS - 1))));
    const todayVn = vnDay(now);
    // The meetings the caller reads (the join runs under the policies of both tables), not yet past their text date, linked to this project, with a published result, newest first. One more than the limit is read,
    // to know whether the limit cut. The day is the one the project's card uses: a meeting with no start time shows the day it was made.
    const readable = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select(['m.id', 'm.title', sql<Date | string>`coalesce(m.started_at, m.created_at)`.as('held_at')])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.project_id', '=', input.projectId)
      .where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${since}`)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', todayVn)]))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_meetings.meeting_result as r')
            .select('r.id')
            .whereRef('r.org_id', '=', 'm.org_id')
            .whereRef('r.meeting_id', '=', 'm.id')
            .where('r.stage', '=', 'published'),
        ),
      )
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(PROJECT_STATUS_MEETINGS_MAX + 1)
      .execute();
    const meetings = readable.slice(0, PROJECT_STATUS_MEETINGS_MAX);
    if (meetings.length === 0) return empty;
    const ids = meetings.map((m) => m.id);
    // Published results and non-dismissed published action item titles only, read under the caller's own row security
    // (a published row is read by the readers of its meeting). Action items are bounded per meeting via LATERAL
    // so one heavy meeting can never starve other meetings in the same project.
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .orderBy('meeting_id')
      .orderBy('id')
      .limit(ids.length)
      .execute();
    const itemRows = (
      await sql<{ meeting_id: string; title: string }>`
        SELECT m_ids.meeting_id, a.title
        FROM pg_catalog.unnest(${sql.val(ids)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
        CROSS JOIN LATERAL (
          SELECT ai.title, ai.created_at, ai.id
          FROM ludy_meetings.action_item ai
          WHERE ai.org_id = ${ctx.orgId}::uuid
            AND ai.stage = 'published'
            AND ai.status <> 'dismissed'
            AND ai.meeting_id = m_ids.meeting_id
            -- An item whose title carries a phone number, an email or a link (flag contact_in_title) is not given to the model, nor shown: left out in SQL, whatever the rule of today says of its title (as the org-wide
            -- minutes read does). Not flags = '[]': that would also drop an item with another flag.
            AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
            AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
          ORDER BY ai.created_at, ai.id
          LIMIT ${PROJECT_STATUS_ITEMS_PER_MEETING_LIMIT}
        ) AS a
        ORDER BY m_ids.ord, a.created_at, a.id
      `.execute(ctx.trx)
    ).rows;
    let cut = readable.length > PROJECT_STATUS_MEETINGS_MAX;
    const { itemsOf, itemsCutIds } = groupBoundedActionItems(itemRows, PROJECT_STATUS_FACTS_PER_MEETING_MAX);
    const resultsOf = new Map<string, Array<{ summary: string; decisions: unknown }>>();
    for (const result of results) {
      const list = resultsOf.get(result.meeting_id);
      if (list) list.push(result);
      else resultsOf.set(result.meeting_id, [result]);
    }
    // What is still open: the published items of these meetings that no one has finished, by the open-items read the series and the week's card use (so the three agree). It is code's block: Vy is not asked about it.
    const open = await seriesCardItemsOfBatch(ctx.trx, ctx.orgId, ids);
    // The open items flagged contact_in_title when they were written (read in SQL, as the items above are).
    const openIds = [...new Set([...open.items.values()].flatMap((list) => list.map((item) => item.id)))];
    const flaggedIds = new Set<string>();
    if (openIds.length > 0) {
      const flagged = await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('stage', '=', 'published')
        .where('status', '<>', 'dismissed')
        .where('id', 'in', openIds)
        .where(sql<boolean>`pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
        .limit(openIds.length)
        .execute();
      for (const row of flagged) flaggedIds.add(row.id);
    }
    const out: ProjectStatusMeeting[] = [];
    for (const meeting of meetings) {
      const built = buildProjectStatusMeeting({
        meetingId: meeting.id,
        title: meeting.title,
        heldAt: meeting.held_at as Date | string,
        results: resultsOf.get(meeting.id) ?? [],
        itemTitles: itemsOf.get(meeting.id) ?? [],
        itemsTruncatedInSql: itemsCutIds.has(meeting.id),
        openItems: open.items.get(meeting.id) ?? [],
        flaggedOpenIds: flaggedIds,
        openCut: open.cut.has(meeting.id),
      });
      if (built.cut) cut = true;
      if (built.meeting !== null) out.push(built.meeting);
    }
    return zProjectStatusFacts.parse({ projectId: input.projectId, meetings: out, cut, empty: out.length === 0 });
  },
});

// Whether Vy may write now: the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the org or the module. The kernel's
// run.start decides again at the click, so this is the answer for the route, not the gate. The module gives no figure for the cost (`estimate` is null here): the kernel adds the expected cost of one run in projectStatusStatusOf, for the card.
export const projectStatusStatus = defineQuery({
  name: 'meetings.project_status.status',
  input: zBriefEmpty,
  access: ROLES,
  handler: async (ctx): Promise<ProjectStatusStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zProjectStatusStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for one status: any member with the deployment's switch on. Serialized per (org, member)
// by a transaction advisory lock + live-run check so double-clicks or parallel tabs reject cleanly with VY_RUN_BUSY (409)
// instead of superseding an active run or racing past monthly AI budget. The kernel's run.start then checks vy.use, the org,
// module and agent kill switches, the global ai switch and the budget, makes the member's Vy and this run, and binds the run
// to a fresh subject ('meetings.project_status' and an id no screen sees). Nothing is read or sent here, and the run's result
// row will hold counts only (the route stores them), never a fact or a point.
export const projectStatusStart = defineCommand({
  name: 'meetings.project_status.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('PROJECT_STATUS_OFF', 422, 'Vy writing the status of a project is not turned on here');
    await lockProjectStatusStart(ctx.trx, ctx.orgId, userId);
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: PROJECT_STATUS_FEATURE });
    if (live.status !== 'ok' || live.value.live) {
      throw new DomainError('VY_RUN_BUSY', 409, 'Vy is already writing a project status for you; wait for it to finish');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: PROJECT_STATUS_FEATURE,
      subjectType: PROJECT_STATUS_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const projectStatusCommands = [projectStatusStart];
export const projectStatusQueries = [projectStatusFacts, projectStatusStatus];
