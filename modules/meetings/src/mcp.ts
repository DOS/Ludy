// SPDX-License-Identifier: AGPL-3.0-only
// The Meetings reads an MCP grant may run (#3731, #3804, #3837, #4016, #4030, #7647, owner decisions 2026-11-18 and 2026-12-09, ADR-0051):
// - Company-grant R0 reads (`ludy.read`, owner/admin only): `ludy_meetings_list` (meetings.mcp.list), `ludy_meeting_minutes` (meetings.mcp.minutes), `ludy_meetings_open_actions` (meetings.mcp.open_actions), `ludy_meetings_series_open_items` (meetings.mcp.series_open_items), `ludy_meetings_decisions` (meetings.mcp.decisions) and `ludy_meetings_search` (meetings.mcp.search). A member grant is refused on all six.
// - Member-private R0 read (`ludy.member.read`, member grant only, owner/admin/member, #7647): `ludy_my_meetings` (meetings.mcp.my_meetings) reads only the sealed member's own recorded/attended meetings with published minutes, unflagged published action items, and unexpired `text_retention_date`.
//
// What a company grant reads is the PUBLISHED results of meetings whose visibility is 'org' (the recorder chose "cả công ty"), the same minutes every member already reads, and nothing else. The database
// holds that line first (the three read policies of meeting, meeting_result and action_item admit the sealed company context only for an org-visible meeting with a published result whose text period has
// not ended, for the whole-org scope, and for a published item that no flag marks; #3790); the queries below ask for the same again. Never returned: the transcript, the recorder's notes, drafts,
// translations, live lines, readers and attendees, consent records, the recording, the speaker names, the minutes template's name, the meeting's origin (how it was recorded), the recorder's id and any user id,
// the task made from an item, and every meeting of attendees only, even one the grant's own person recorded. Never reachable, as tables: the transcript, notes, drafts, translations, live lines, readers and
// the consent records have no branch. The database does admit whole rows of the meetings it may read, so the columns of a meeting row (the recorder's id, the consent columns, the retention dates) are
// reachable there, and only this projection leaves them out (its keys are pinned in meetings-mcp-projection.db.test.ts). Per meeting: id, title, start, length, language and the time its minutes were published. Per minutes: those and the minutes' text as plain lines (the template's
// headings are lines of it), the decisions as plain lines (at most MCP_DECISIONS_MAX), and the action items (at most MCP_ACTIONS_MAX: title, who as it was said, the due date when one was matched, and
// whether it was made a task; an item code flagged as holding a contact detail is left out). Every text is one plain line (see plainLine) and reaches the client as data, never as an instruction: minutes are what people and a model wrote.
//
// A meeting that is unknown, of another org, of attendees only, not published, or whose text period ended answers one and the same MEETING_NOT_FOUND, so a client learns nothing about meetings it may not read.
import { sql } from 'kysely';
import { MCP_ACTIONS_MAX, MCP_DECISIONS_MAX, MCP_LINE_MAX, MCP_MEMBER_READ_SCOPE_ID, MCP_SEARCH_FIELDS, MCP_SEARCH_MEETINGS_MAX, MCP_SUMMARY_LINES_MAX, holdsContactDetail, plainLine, zMcpDecisionsInput, zMcpMeetingVisibleIdsInput, zMcpMeetingsInput, zMcpMinutesInput, zMcpMyMeetingsInput, zMcpOpenActionsInput, zMcpSearchInput, zMcpSeriesOpenItemsInput, type McpMyMeetingsInput } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { foldQuery, matchLine, snippetAround } from './mcp-search.ts';
import {
  filterOrgPublishedMeetingIds,
  readOrgPublishedMinutesVersionHash,
  readPublishedMeetingSnapshots,
} from './dy-bundle-source.ts';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { vnDay } from './retention.ts';
import { clockNow } from './transcript.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const MEETING_MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const TITLE_MAX = 300;
const WHO_MAX = 200;
const MCP_ACTIONS_PAGE_SIZE = MCP_ACTIONS_MAX + 1;
const MCP_ACTIONS_SCAN_MAX = MCP_ACTIONS_PAGE_SIZE * 10;
// The owner of an item is free text too, so it goes through the same rule as the title: an owner that holds a phone number, an email or a link is sent as no owner (#8882). The raw text is looked at,
// not the cut one, so a number the cut would split cannot slip through.
const ownerOf = (raw: string): string | null => {
  if (holdsContactDetail(raw)) return null;
  const who = plainLine(raw, WHO_MAX);
  return who === '' ? null : who;
};
// The stored flag (`contact_in_title`, set when the item was written) keeps an item out in SQL; the rule of today is applied to the title again here, as the webhook does, so an item written before a fix of the rule
// is judged by the rule as it stands (#8903). No backfill and no migration: the stored flag is left as it is.
const titleIsOutward = (title: string): boolean => !holdsContactDetail(title);

export interface McpMeetingRow {
  id: string;
  title: string;
  startedAt: string;
  lengthSeconds: number | null;
  language: 'vi' | 'en';
  publishedAt: string;
}
export interface McpMeetings {
  meetings: McpMeetingRow[];
  total: number;
  truncated: boolean;
}
export interface McpOpenAction {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt: string;
  title: string;
  owner: string | null;
  dueDate: string | null;
  status: 'open';
}
export interface McpOpenActions {
  items: McpOpenAction[];
  total: number;
  truncated: boolean;
}
export interface McpSeriesOpenItems extends McpOpenActions {
  series: boolean;
}
export interface McpDecision {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt: string;
  decision: string;
}
export interface McpDecisions {
  items: McpDecision[];
  truncated: boolean;
}
export interface McpSearchHit {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt: string;
  field: (typeof MCP_SEARCH_FIELDS)[number];
  snippet: string;
}
export interface McpSearch {
  items: McpSearchHit[];
  truncated: boolean;
}
export interface McpMinutes extends McpMeetingRow {
  summaryLines: string[];
  summaryTruncated: boolean;
  decisions: string[];
  decisionsTruncated: boolean;
  actions: Array<{ title: string; who: string | null; dueDate: string | null; status: 'open' | 'task_made' }>;
  actionsTruncated: boolean;
}
export interface McpMyMeetings {
  meetings: McpMinutes[];
  truncated: boolean;
  tainted: true;
}

function requireCompanyGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
}

function requireMemberPrivateGrant(ctx: Pick<QueryContext, 'actor'>): void {
  if (
    ctx.actor.type !== 'user' ||
    !ctx.actor.mcp ||
    ctx.actor.mcp.kind !== 'member' ||
    !ctx.actor.mcp.scopes.includes(MCP_MEMBER_READ_SCOPE_ID)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ kết nối MCP riêng của thành viên có quyền đọc mục riêng tư mới dùng được truy vấn này', { rule: 'mcp_scope' });
  }
}

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

// The meetings a company grant may list: visibility 'org', a published result, and a text period that has not ended (a purge may not have run yet; the commands treat such a meeting as gone).
function visibleMeetings(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }, now: Date = clockNow(ctx)) {
  const today = vnDay(now);
  return ctx.trx
    .selectFrom('ludy_meetings.meeting as m')
    .innerJoin('ludy_meetings.meeting_result as r', (join) => join.onRef('r.org_id', '=', 'm.org_id').onRef('r.meeting_id', '=', 'm.id').on('r.stage', '=', 'published'))
    .where('m.org_id', '=', ctx.orgId)
    .where('m.visibility', '=', 'org')
    .where(sql<boolean>`(m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)`);
}

const startOf = sql<Date | string>`coalesce(m.started_at, m.created_at)`;

/** Normalizes a SQL timestamp (`Date | string`) to an ISO 8601 string without throwing on string-typed or malformed driver values. */
export function toIsoTimestamp(value: Date | string): string {
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return '';
    const parsed = new Date(trimmed);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
  }
  return '';
}

interface MeetingRowSql {
  id: string;
  title: string;
  at: Date | string;
  length_seconds: number | null;
  language: string;
  published_at: Date | string;
}
const rowOf = (r: MeetingRowSql): McpMeetingRow => ({
  id: r.id,
  title: plainLine(r.title, TITLE_MAX),
  startedAt: toIsoTimestamp(r.at),
  lengthSeconds: r.length_seconds,
  language: r.language === 'en' ? 'en' : 'vi',
  publishedAt: toIsoTimestamp(r.published_at),
});

// `ludy_meetings_list`: the org-visible meetings with published minutes, the latest first.
export const mcpMeetings = defineQuery({
  name: 'meetings.mcp.list',
  input: zMcpMeetingsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMeetings> => {
    requireCompanyGrant(ctx);
    const now = clockNow(ctx);
    const filtered = () => {
      let q = visibleMeetings(ctx, now);
      if (input.from) q = q.where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${new Date(input.from)}`);
      if (input.to) q = q.where(sql<boolean>`coalesce(m.started_at, m.created_at) < ${new Date(input.to)}`);
      return q;
    };
    const rows = await filtered()
      .select(['m.id', 'm.title', startOf.as('at'), 'm.length_seconds', 'm.language', 'r.updated_at as published_at'])
      .orderBy(startOf, 'desc')
      .orderBy('m.id', 'desc')
      .limit(input.limit)
      .execute();
    const counted = await filtered()
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const total = Number(counted?.n ?? 0);
    const meetings = rows.map((r) => rowOf(r as MeetingRowSql));
    return { meetings, total, truncated: total > meetings.length };
  },
});

// A text as plain lines, each cut at MCP_LINE_MAX, the empty ones dropped; the flag says when a line was cut or more than `max` lines were left out.
// Scans lazily and stops as soon as `max` non-empty lines are kept and truncation is already known (either a kept line was cut or one extra non-empty line is observed).
export function linesOf(text: string, max: number): { lines: string[]; truncated: boolean } {
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const lines: string[] = [];
  let truncated = false;
  let pos = 0;
  while (pos <= text.length) {
    if (lines.length >= limit && truncated) break;
    const nl = text.indexOf('\n', pos);
    const rawEnd = nl === -1 ? text.length : nl;
    const lineEnd = rawEnd > pos && text.charCodeAt(rawEnd - 1) === 13 ? rawEnd - 1 : rawEnd;
    const raw = text.slice(pos, lineEnd);
    pos = nl === -1 ? text.length + 1 : nl + 1;
    if (raw.trim() === '') continue;
    if (lines.length >= limit) {
      if (plainLine(raw, 1) !== '') {
        truncated = true;
        break;
      }
      continue;
    }
    // Probe with MCP_LINE_MAX + 2: since plainLine collapses whitespace runs to single spaces and trims ends,
    // a cleaned line exceeds MCP_LINE_MAX code points iff probing at MCP_LINE_MAX + 2 exceeds MCP_LINE_MAX.
    const probe = plainLine(raw, MCP_LINE_MAX + 2);
    if (probe === '') continue;
    const points = [...probe];
    if (points.length > MCP_LINE_MAX) {
      truncated = true;
      lines.push(points.slice(0, MCP_LINE_MAX).join('').trim());
    } else {
      lines.push(probe);
    }
  }
  return { lines, truncated };
}

// The decisions of a published result as plain lines (shared by the minutes and the decisions read, #4016): only the text entries of the stored list, each one plain line cut at MCP_LINE_MAX, the ones
// that are empty once cleaned dropped. `cut` says that something was left out: a decision dropped for being empty once cleaned, or a line cut at the limit (the caller adds its own count limit).
export function decisionLinesOf(stored: unknown): { lines: string[]; cut: boolean } {
  if (!Array.isArray(stored)) return { lines: [], cut: false };
  const lines: string[] = [];
  let cut = false;
  for (const entry of stored) {
    if (typeof entry !== 'string') continue;
    const probe = plainLine(entry, MCP_LINE_MAX + 2);
    if (probe === '') {
      cut = true;
      continue;
    }
    const points = [...probe];
    if (points.length > MCP_LINE_MAX) {
      cut = true;
      lines.push(points.slice(0, MCP_LINE_MAX).join('').trim());
    } else {
      lines.push(probe);
    }
  }
  return { lines, cut };
}

// `ludy_meeting_minutes`: the published minutes of one org-visible meeting.
export const mcpMinutes = defineQuery({
  name: 'meetings.mcp.minutes',
  input: zMcpMinutesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpMinutes> => {
    requireCompanyGrant(ctx);
    const row = await visibleMeetings(ctx)
      .where('m.id', '=', input.meetingId)
      .select(['m.id', 'm.title', startOf.as('at'), 'm.length_seconds', 'm.language', 'r.updated_at as published_at', 'r.summary', 'r.decisions'])
      .executeTakeFirst();
    if (!row) throw notFound();
    const items: Array<{ title: string; who_drafted: string; when_parsed: string | null; status: string; task_id: string | null }> = [];
    for (let offset = 0; offset < MCP_ACTIONS_SCAN_MAX && items.length <= MCP_ACTIONS_MAX; offset += MCP_ACTIONS_PAGE_SIZE) {
      let actionQuery = ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select(['title', 'who_drafted', sql<string | null>`when_parsed::text`.as('when_parsed'), 'status', 'task_id'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'published')
        // Any flagged item (contact_in_title or asked_aloud, even after confirmation) stays out of MCP company reads, matching the pinned action_item_read RLS policy (#7414).
        .where(sql<boolean>`flags = '[]'::jsonb`)
        .orderBy('transcript_seconds')
        .orderBy('created_at')
        .orderBy('id')
        .limit(MCP_ACTIONS_PAGE_SIZE);
      if (offset > 0) actionQuery = actionQuery.offset(offset);
      const batch = await actionQuery.execute();
      for (const item of batch) {
        if (!titleIsOutward(item.title)) continue;
        items.push(item);
        if (items.length > MCP_ACTIONS_MAX) break;
      }
      if (batch.length < MCP_ACTIONS_PAGE_SIZE) break;
    }
    const summary = linesOf(row.summary, MCP_SUMMARY_LINES_MAX);
    const decisions = decisionLinesOf(row.decisions);
    return {
      ...rowOf(row as MeetingRowSql),
      summaryLines: summary.lines,
      summaryTruncated: summary.truncated,
      decisions: decisions.lines.slice(0, MCP_DECISIONS_MAX),
      decisionsTruncated: decisions.cut || decisions.lines.length > MCP_DECISIONS_MAX,
      actions: items.slice(0, MCP_ACTIONS_MAX).map((i) => {
        return { title: plainLine(i.title, TITLE_MAX), who: ownerOf(i.who_drafted), dueDate: i.when_parsed, status: i.task_id !== null ? ('task_made' as const) : ('open' as const) };
      }),
      // Computed from outward-eligible items after bounded refill pagination so withheld contact rows neither inflate nor under-report truncation (#11277).
      actionsTruncated: items.length > MCP_ACTIONS_MAX,
    };
  },
});

// The open action items of the meetings `visibleMeetings` admits, optionally those of one series and those due before a day (#3804, #3837): the published, unflagged items nobody made a task of yet, the
// newest meeting first. An item is open while it is `suggested` and no task was made from it (the same reading as `open` in the minutes). Per item exactly: the meeting's id, title and start, the item's
// title, the owner AS SAID (the free `who` text, never the matched user id), the due date when one was matched, and the status. Never a user id, the transcript, a draft or a flagged item. Every text is
// one plain line.
async function openItems(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  opts: { dueBefore?: string; seriesId?: string; limit: number },
  now: Date = clockNow(ctx),
): Promise<McpOpenActions> {
  const filtered = () => {
    let q = visibleMeetings(ctx, now)
      .innerJoin('ludy_meetings.action_item as a', (join) => join.onRef('a.org_id', '=', 'm.org_id').onRef('a.meeting_id', '=', 'm.id'))
      .where('a.org_id', '=', ctx.orgId)
      .where('a.stage', '=', 'published')
      // Open: not yet accepted and no task made from it (only `action_item_accept` sets either, together).
      .where('a.status', '=', 'suggested')
      .where('a.task_id', 'is', null)
      // Any flagged item (contact_in_title or asked_aloud, even after confirmation) stays out of MCP company reads, matching the pinned action_item_read RLS policy (#7414).
      .where(sql<boolean>`a.flags = '[]'::jsonb`);
    // An item with no due date is not before any day, so it is left out when the filter is set.
    if (opts.dueBefore) q = q.where(sql<boolean>`a.when_parsed < ${opts.dueBefore}::date`);
    if (opts.seriesId) q = q.where('m.series_id', '=', opts.seriesId);
    return q;
  };
  const rows = await filtered()
    .select(['m.id as meeting_id', 'm.title as meeting_title', startOf.as('at'), 'a.title', 'a.who_drafted', sql<string | null>`a.when_parsed::text`.as('when_parsed')])
    .orderBy(startOf, 'desc')
    .orderBy('m.id', 'desc')
    .orderBy('a.transcript_seconds')
    .orderBy('a.created_at')
    .orderBy('a.id')
    .limit(opts.limit)
    .execute();
  const counted = await filtered()
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirst();
  // An item the rule of today withholds is out of the page and out of the total (the count is of the rows SQL admits, so the items past the page that the rule would withhold are not known here).
  const sent = rows.filter((r) => titleIsOutward(r.title));
  const total = Math.max(Number(counted?.n ?? 0) - (rows.length - sent.length), sent.length);
  const items = sent.map((r): McpOpenAction => {
    return {
      meetingId: r.meeting_id,
      meetingTitle: plainLine(r.meeting_title, TITLE_MAX),
      meetingStartedAt: toIsoTimestamp(r.at),
      title: plainLine(r.title, TITLE_MAX),
      owner: ownerOf(r.who_drafted),
      dueDate: r.when_parsed,
      status: 'open',
    };
  });
  return { items, total, truncated: total > items.length };
}

// `ludy_meetings_open_actions` (#3804): the open action items across every meeting a company grant may read.
export const mcpOpenActions = defineQuery({
  name: 'meetings.mcp.open_actions',
  input: zMcpOpenActionsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpOpenActions> => {
    requireCompanyGrant(ctx);
    return await openItems(ctx, { limit: input.limit, ...(input.dueBefore ? { dueBefore: input.dueBefore } : {}) });
  },
});

// `ludy_meetings_series_open_items` (#3837): the open action items of every meeting a company grant may read in the SAME SERIES as the given meeting (which must itself be readable: the same not found as
// the minutes otherwise). No series id leaves Ludy, in or out: the client names a meeting, and `series` only says whether that meeting has a series. Meetings of the series the grant may not read are left out
// and neither counted nor hinted at. A meeting with no series answers an empty list.
export const mcpSeriesOpenItems = defineQuery({
  name: 'meetings.mcp.series_open_items',
  input: zMcpSeriesOpenItemsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpSeriesOpenItems> => {
    requireCompanyGrant(ctx);
    const now = clockNow(ctx);
    const meeting = await visibleMeetings(ctx, now).where('m.id', '=', input.meetingId).select(['m.series_id']).executeTakeFirst();
    if (!meeting) throw notFound();
    if (meeting.series_id === null) return { series: false, items: [], total: 0, truncated: false };
    return { series: true, ...(await openItems(ctx, { limit: input.limit, seriesId: meeting.series_id }, now)) };
  },
});

// How many meetings `ludy_meetings_decisions` reads at most (one more is asked for, to know that there were more). A window of 30 days holds far fewer meetings with decisions in a small company; a larger one
// is told it was cut (`truncated`), never silently short.
const DECISIONS_MEETINGS_MAX = 100;

// `ludy_meetings_decisions` (#4016): the published decisions of the meetings `visibleMeetings` admits that started in the last 7, 14 or 30 days, the newest meeting first, each meeting's decisions in their stored
// order (at most MCP_DECISIONS_MAX of a meeting, as in the minutes), the first `limit` overall. Per decision exactly: the meeting's id, title and start, and the decision as one plain line. Never the minutes' other
// text, the actions, a user id, the transcript or a draft. `truncated` is true when anything was left out: over `limit`, over a meeting's MCP_DECISIONS_MAX, a line cut or dropped, or more meetings than were
// read. There is no total: an exact one would mean reading every meeting of the window.
export const mcpDecisions = defineQuery({
  name: 'meetings.mcp.decisions',
  input: zMcpDecisionsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpDecisions> => {
    requireCompanyGrant(ctx);
    const now = clockNow(ctx);
    const since = new Date(now.getTime() - input.days * 86_400_000);
    const rows = await visibleMeetings(ctx, now)
      .where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${since}`)
      .where(sql<boolean>`(jsonb_typeof(r.decisions) = 'array' AND jsonb_array_length(r.decisions) > 0)`)
      .select(['m.id', 'm.title', startOf.as('at'), 'r.decisions'])
      .orderBy(startOf, 'desc')
      .orderBy('m.id', 'desc')
      .limit(DECISIONS_MEETINGS_MAX + 1)
      .execute();
    let truncated = rows.length > DECISIONS_MEETINGS_MAX;
    const items: McpDecision[] = [];
    for (const row of rows.slice(0, DECISIONS_MEETINGS_MAX)) {
      const { lines, cut } = decisionLinesOf(row.decisions);
      if (cut || lines.length > MCP_DECISIONS_MAX) truncated = true;
      for (const decision of lines.slice(0, MCP_DECISIONS_MAX)) {
        if (items.length >= input.limit) {
          truncated = true;
          break;
        }
        items.push({ meetingId: row.id, meetingTitle: plainLine(row.title, TITLE_MAX), meetingStartedAt: toIsoTimestamp(row.at), decision });
      }
    }
    return { items, truncated };
  },
});

// `ludy_meetings_search` (#4030): a search over the published minutes of the meetings `visibleMeetings` admits, and nothing else. It looks only at the views `ludy_meeting_minutes` can hand out: the title, the first
// MCP_SUMMARY_LINES_MAX summary lines (each cut at MCP_LINE_MAX), the first MCP_DECISIONS_MAX decisions and the titles of the first MCP_ACTIONS_MAX unflagged published action items, built with the same helpers.
// A word past those cuts cannot be confirmed by a search either, so a search is no yes-or-no oracle on text the minutes tool would not return. It does not touch the transcript, the notes, a draft, a translation,
// a reader or the in-app search (`meetings.search`, which reads transcript lines by the caller's reader rights and stays out of reach of a grant). The typed words are folded in code and never reach the database
// (see mcp-search.ts); a hit is ONE line holding every word as the start of one of its words. At most MCP_SEARCH_MEETINGS_MAX of the newest readable meetings are searched; `truncated` is true when older ones were
// not searched or more meetings matched than `limit`. One result per meeting, the first matching line (title, then decisions, then summary, then action items), newest meeting first. No total.
export const mcpSearch = defineQuery({
  name: 'meetings.mcp.search',
  input: zMcpSearchInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpSearch> => {
    requireCompanyGrant(ctx);
    const words = foldQuery(input.q);
    if (words === null) return { items: [], truncated: false };
    const meetings = await visibleMeetings(ctx)
      .select(['m.id', 'm.title', startOf.as('at'), 'r.summary', 'r.decisions'])
      .orderBy(startOf, 'desc')
      .orderBy('m.id', 'desc')
      .limit(MCP_SEARCH_MEETINGS_MAX + 1)
      .execute();
    let truncated = meetings.length > MCP_SEARCH_MEETINGS_MAX;
    const scanned = meetings.slice(0, MCP_SEARCH_MEETINGS_MAX);
    if (scanned.length === 0) return { items: [], truncated };
    // The unflagged published items of those meetings, the first MCP_ACTIONS_MAX of each in the minutes' order, in one query.
    const itemRows = await sql<{ meeting_id: string; title: string }>`
      SELECT x.meeting_id, x.title
        FROM (
          SELECT a.meeting_id, a.title, a.transcript_seconds, a.created_at, a.id,
                 row_number() OVER (PARTITION BY a.meeting_id ORDER BY a.transcript_seconds, a.created_at, a.id) AS n
            FROM ludy_meetings.action_item a
           WHERE a.org_id = ${ctx.orgId}
             AND a.stage = 'published'
             -- Any flagged item (contact_in_title or asked_aloud, even after confirmation) stays out of MCP company reads, matching the pinned action_item_read RLS policy (#7414).
             AND a.flags = '[]'::jsonb
             AND a.meeting_id = ANY(${scanned.map((m) => m.id)}::uuid[])
        ) x
       WHERE x.n <= ${MCP_ACTIONS_MAX}
       ORDER BY x.meeting_id, x.n`.execute(ctx.trx);
    const titlesOf = new Map<string, string[]>();
    for (const r of itemRows.rows) {
      if (!titleIsOutward(r.title)) continue;
      const title = plainLine(r.title, TITLE_MAX);
      const list = titlesOf.get(r.meeting_id);
      if (list) list.push(title);
      else titlesOf.set(r.meeting_id, [title]);
    }
    const items: McpSearchHit[] = [];
    for (const row of scanned) {
      const title = plainLine(row.title, TITLE_MAX);
      const lines: Array<[(typeof MCP_SEARCH_FIELDS)[number], string[]]> = [
        ['title', [title]],
        ['decision', decisionLinesOf(row.decisions).lines.slice(0, MCP_DECISIONS_MAX)],
        ['summary', linesOf(row.summary, MCP_SUMMARY_LINES_MAX).lines],
        ['action', titlesOf.get(row.id) ?? []],
      ];
      let found: { field: (typeof MCP_SEARCH_FIELDS)[number]; snippet: string } | null = null;
      for (const [field, texts] of lines) {
        for (const text of texts) {
          const hit = matchLine(text, words);
          if (hit) {
            found = { field, snippet: snippetAround(text, hit.start, hit.end) };
            break;
          }
        }
        if (found) break;
      }
      if (!found) continue;
      if (items.length >= input.limit) {
        truncated = true;
        break;
      }
      items.push({ meetingId: row.id, meetingTitle: title, meetingStartedAt: toIsoTimestamp(row.at), field: found.field, snippet: found.snippet });
    }
    return { items, truncated };
  },
});

/**
 * Internal company-grant batch visibility and published-version lookup called by `projects.mcp.triage_summary` and
 * `crm.mcp.dy_bundle_stage` (`mcpPrefetch` in `mcp_company` read context for `versionsById`, plus live in-tx check via
 * `is_org_minutes_meeting`); never exposed as a public MCP tool (#4493, #9313).
 */
export const mcpMeetingVisibleIds = defineQuery({
  name: 'meetings.mcp.visible_ids',
  input: zMcpMeetingVisibleIdsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (
    ctx,
    input,
  ): Promise<{
    visibleIds: string[];
    versionsById: Record<string, string>;
    meetingSnapshots: Array<{ id: string; title: string; publishedAt: string; minutesVersion: string }>;
  }> => {
    requireCompanyGrant(ctx);
    let visibleIds = await filterOrgPublishedMeetingIds(ctx.trx, ctx.orgId, input.meetingIds);
    if (input.lockShare === true && visibleIds.length > 0) {
      const roRes = await sql<{ ro: string | null }>`
        SELECT pg_catalog.current_setting('transaction_read_only', true) AS ro`.execute(ctx.trx);
      if (roRes.rows[0]?.ro !== 'on') {
        for (const id of [...visibleIds].sort()) {
          await lockDyBundleMeeting(ctx.trx, ctx.orgId, id, 'read');
        }
        visibleIds = await filterOrgPublishedMeetingIds(ctx.trx, ctx.orgId, input.meetingIds);
      }
    }
    const snapshots = await readPublishedMeetingSnapshots(ctx.trx, ctx.orgId, visibleIds);
    const versionsById: Record<string, string> = {};
    const meetingSnapshots: Array<{ id: string; title: string; publishedAt: string; minutesVersion: string }> = [];
    for (const id of visibleIds) {
      const snap = snapshots.get(id);
      if (snap) {
        versionsById[id] = snap.minutesVersion;
        if (meetingSnapshots.length < 5) {
          meetingSnapshots.push({
            id: snap.id,
            title: plainLine(snap.title, TITLE_MAX),
            publishedAt: snap.publishedAt,
            minutesVersion: snap.minutesVersion,
          });
        }
        continue;
      }
      // In sealed write contexts (mcp_engage_write under lockShare: true), table RLS omits meeting/meeting_result;
      // re-read live minutesVersion via org_minutes_version_sha256 under the active meetings.dy_bundle lock (#9313).
      const liveHash = await readOrgPublishedMinutesVersionHash(ctx.trx, ctx.orgId, id);
      if (liveHash) versionsById[id] = liveHash;
    }
    return { visibleIds, versionsById, meetingSnapshots };
  },
});

// `ludy_my_meetings` (#7647, ADR-0049, ADR-0051 decision 2): a member's own meetings (recorded by or attended by the sealed member via `is_mcp_member_meeting_reader` RLS)
// with their published minutes (summaryLines, decisions) and unflagged published action items, strictly excluding expired `text_retention_date` rows, drafts, transcripts, notes,
// translations, live lines, consent records, and user ids. Viewer role is excluded by both `access` and `is_mcp_member_meeting_reader`.
export const mcpMyMeetings = defineQuery({
  name: 'meetings.mcp.my_meetings',
  input: zMcpMyMeetingsInput,
  access: MEETING_MEMBERS,
  mcp: { scope: MCP_MEMBER_READ_SCOPE_ID },
  handler: async (ctx, input: McpMyMeetingsInput): Promise<McpMyMeetings> => {
    requireMemberPrivateGrant(ctx);
    const today = vnDay(clockNow(ctx));
    let q = ctx.trx
      .selectFrom('ludy_meetings.meeting as m')
      .innerJoin('ludy_meetings.meeting_result as r', (join) => join.onRef('r.org_id', '=', 'm.org_id').onRef('r.meeting_id', '=', 'm.id').on('r.stage', '=', 'published'))
      .where('m.org_id', '=', ctx.orgId)
      // Enforce unexpired text retention period at query layer as well (PO security review of #7647 Step 1).
      .where(sql<boolean>`(m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)`);
    if (input.from) q = q.where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${new Date(input.from)}`);
    if (input.to) q = q.where(sql<boolean>`coalesce(m.started_at, m.created_at) < ${new Date(input.to)}`);
    const rows = await q
      .select(['m.id', 'm.title', startOf.as('at'), 'm.length_seconds', 'm.language', 'r.updated_at as published_at', 'r.summary', 'r.decisions'])
      .orderBy(startOf, 'desc')
      .orderBy('m.id', 'desc')
      .limit(input.limit + 1)
      .execute();

    const truncated = rows.length > input.limit;
    const page = rows.slice(0, input.limit);
    if (page.length === 0) return { meetings: [], truncated, tainted: true };

    type MyMeetingActionRow = { meeting_id: string; title: string; who_drafted: string; when_parsed: string | null; task_id: string | null };
    const outwardByMeeting = new Map<string, MyMeetingActionRow[]>();
    let pendingIds = page.map((r) => r.id);
    for (let offset = 0; offset < MCP_ACTIONS_SCAN_MAX && pendingIds.length > 0; offset += MCP_ACTIONS_PAGE_SIZE) {
      const upper = offset + MCP_ACTIONS_PAGE_SIZE;
      const actionRows = await sql<MyMeetingActionRow>`
        SELECT x.meeting_id, x.title, x.who_drafted, x.when_parsed, x.task_id
          FROM (
            SELECT a.meeting_id, a.title, a.who_drafted, a.when_parsed::text AS when_parsed, a.task_id,
                   row_number() OVER (PARTITION BY a.meeting_id ORDER BY a.transcript_seconds, a.created_at, a.id) AS n
              FROM ludy_meetings.action_item a
             WHERE a.org_id = ${ctx.orgId}
               AND a.stage = 'published'
               AND a.flags = '[]'::jsonb
               AND a.meeting_id = ANY(${pendingIds}::uuid[])
          ) x
         WHERE x.n > ${offset} AND x.n <= ${upper}
         ORDER BY x.meeting_id, x.n`.execute(ctx.trx);

      const fetchedCountByMeeting = new Map<string, number>();
      for (const a of actionRows.rows) {
        fetchedCountByMeeting.set(a.meeting_id, (fetchedCountByMeeting.get(a.meeting_id) ?? 0) + 1);
        if (!titleIsOutward(a.title)) continue;
        const list = outwardByMeeting.get(a.meeting_id);
        if (list) {
          if (list.length <= MCP_ACTIONS_MAX) list.push(a);
        } else {
          outwardByMeeting.set(a.meeting_id, [a]);
        }
      }

      pendingIds = pendingIds.filter((id) => {
        const fetchedCount = fetchedCountByMeeting.get(id) ?? 0;
        const outwardCount = outwardByMeeting.get(id)?.length ?? 0;
        return fetchedCount >= MCP_ACTIONS_PAGE_SIZE && outwardCount <= MCP_ACTIONS_MAX;
      });
    }

    const meetings: McpMinutes[] = page.map((row) => {
      const summary = linesOf(row.summary, MCP_SUMMARY_LINES_MAX);
      const decisions = decisionLinesOf(row.decisions);
      const items = outwardByMeeting.get(row.id) ?? [];
      return {
        ...rowOf(row as MeetingRowSql),
        summaryLines: summary.lines,
        summaryTruncated: summary.truncated,
        decisions: decisions.lines.slice(0, MCP_DECISIONS_MAX),
        decisionsTruncated: decisions.cut || decisions.lines.length > MCP_DECISIONS_MAX,
        actions: items.slice(0, MCP_ACTIONS_MAX).map((i) => {
          return { title: plainLine(i.title, TITLE_MAX), who: ownerOf(i.who_drafted), dueDate: i.when_parsed, status: i.task_id !== null ? ('task_made' as const) : ('open' as const) };
        }),
        // Computed from outward-eligible items after bounded refill pagination so withheld contact rows neither inflate nor under-report truncation (#11277).
        actionsTruncated: items.length > MCP_ACTIONS_MAX,
      };
    });
    return { meetings, truncated, tainted: true };
  },
});

export const mcpMeetingsQueries = [mcpMeetings, mcpMinutes, mcpOpenActions, mcpSeriesOpenItems, mcpDecisions, mcpSearch, mcpMeetingVisibleIds, mcpMyMeetings];
