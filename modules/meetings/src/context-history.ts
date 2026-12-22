// SPDX-License-Identifier: AGPL-3.0-only
// Meeting continuity across earlier readable meetings linked to the same project, customer (party) or deal (#8698).
// Reads published decisions and still-open published action items (with live task status and `taskHidden` protection
// via `seriesCardItemsOfBatch`) from up to CONTEXT_HISTORY_MEETINGS_MAX earlier meetings sharing an authorized scope link.
//
// Security and tenancy:
// - Caller must be able to read `input.meetingId` (`openMeeting`, enforcing meeting RLS and text retention).
// - Every linked project, party and deal is authorized for the caller BEFORE querying other meetings:
//   private projects the caller cannot open (`projects.project.titles`), unreadable deals (`crm.deal.titles`),
//   and parties hidden by RLS or merged as duplicates (`duplicate_of IS NOT NULL`) are excluded so no
//   existence or meeting overlap can leak.
// - Candidate meetings and their links/results/action items are queried under caller RLS (attendees-only meetings
//   the caller cannot read never appear; draft results and draft action items never appear).
// - Pure deterministic read: no model calls, no writes.
import { sql } from 'kysely';
import {
  CONTEXT_HISTORY_DECISIONS_MAX,
  CONTEXT_HISTORY_MEETINGS_MAX,
  SERIES_TASK_STATUSES,
  zMeetingContextHistory,
  zMeetingContextHistoryInput,
  type ContextHistoryScopeKind,
  type MeetingContextHistory,
  type MeetingContextHistoryMeeting,
  type MeetingContextHistoryScope,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveDealTitlesBatch, resolvePartyNamesBatch, resolveProjectTitlesBatch, safeIsoTimestamp } from './open-action-items.ts';
import { vnDay } from './retention.ts';
import { seriesCardItemsOfBatch } from './series.ts';
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode, userOf } from './transcript.ts';

// Look back across the newest linked earlier meetings to find up to CONTEXT_HISTORY_MEETINGS_MAX that carry published decisions or open items.
export const CANDIDATE_MEETINGS_MAX = 25;
export const CONTEXT_HISTORY_CURRENT_LINKS_MAX = 200;
export const CONTEXT_HISTORY_MATCHED_LINKS_MAX = CANDIDATE_MEETINGS_MAX * CONTEXT_HISTORY_CURRENT_LINKS_MAX;

const scopeKey = (kind: ContextHistoryScopeKind, targetId: string): string => `${kind}:${targetId.toLowerCase()}`;

function uniqueIds(values: readonly (string | null | undefined)[]): string[] {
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

function emptyHistory(meetingId: string, scopes: MeetingContextHistoryScope[] = []): MeetingContextHistory {
  return zMeetingContextHistory.parse({
    meetingId,
    scopes,
    meetings: [],
    hasMore: false,
    totalDecisions: 0,
    totalOpenItems: 0,
  });
}

// Authorize and label each scope the current meeting is linked to, keeping only scopes the caller may open.
export async function resolveAuthorizedScopes(
  ctx: QueryContext,
  projectIds: readonly string[],
  dealIds: readonly string[],
  partyIds: readonly string[],
): Promise<MeetingContextHistoryScope[]> {
  const scopes: MeetingContextHistoryScope[] = [];
  const uniqueProjectIds = uniqueIds(projectIds);
  const uniqueDealIds = uniqueIds(dealIds);
  const uniquePartyIds = uniqueIds(partyIds);

  const projectTitles = await resolveProjectTitlesBatch(ctx, uniqueProjectIds);
  for (const id of uniqueProjectIds) {
    const name = projectTitles.get(id);
    if (name !== undefined) {
      scopes.push({ kind: 'project', targetId: id, label: name });
    }
  }

  const dealTitles = await resolveDealTitlesBatch(ctx, uniqueDealIds);
  for (const id of uniqueDealIds) {
    const deal = dealTitles.get(id);
    if (deal !== undefined) {
      scopes.push({ kind: 'deal', targetId: id, label: deal.title });
    }
  }

  const partyNames = await resolvePartyNamesBatch(ctx, uniquePartyIds);
  for (const id of uniquePartyIds) {
    const name = partyNames.get(id);
    if (name !== undefined) {
      scopes.push({ kind: 'party', targetId: id, label: name });
    }
  }

  return scopes;
}

export const meetingContextHistory = defineQuery({
  name: 'meetings.series.context_history',
  input: zMeetingContextHistoryInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId.trim().toLowerCase() }),
  handler: async (ctx: QueryContext, input): Promise<MeetingContextHistory> => {
    userOf(ctx.actor);
    const meetingId = input.meetingId.trim().toLowerCase();
    const now = clockNow(ctx);
    await openMeeting(ctx.trx, ctx.orgId, meetingId, now);

    const current = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select([sql<Date>`coalesce(started_at, created_at)`.as('at')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    if (!current) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }

    const currentLinks = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['project_id', 'party_id', 'deal_id'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where((eb) => eb.or([eb('project_id', 'is not', null), eb('party_id', 'is not', null), eb('deal_id', 'is not', null)]))
      .orderBy('created_at')
      .orderBy('id')
      .limit(CONTEXT_HISTORY_CURRENT_LINKS_MAX)
      .execute();

    const projectIds = uniqueIds(currentLinks.map((l) => l.project_id));
    const dealIds = uniqueIds(currentLinks.map((l) => l.deal_id));
    const partyIds = uniqueIds(currentLinks.map((l) => l.party_id));
    if (projectIds.length === 0 && dealIds.length === 0 && partyIds.length === 0) {
      return emptyHistory(meetingId);
    }

    const scopes = await resolveAuthorizedScopes(ctx, projectIds, dealIds, partyIds);
    if (scopes.length === 0) {
      return emptyHistory(meetingId);
    }

    const scopeOrder = new Map(scopes.map((s, idx) => [scopeKey(s.kind, s.targetId), idx] as const));
    const scopeByKey = new Map(scopes.map((s) => [scopeKey(s.kind, s.targetId), s] as const));
    const authProjectIds = scopes.filter((s) => s.kind === 'project').map((s) => s.targetId);
    const authDealIds = scopes.filter((s) => s.kind === 'deal').map((s) => s.targetId);
    const authPartyIds = scopes.filter((s) => s.kind === 'party').map((s) => s.targetId);
    const today = vnDay(now);

    const candidates = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select(['m.id', 'm.title', sql<Date>`coalesce(m.started_at, m.created_at)`.as('at')])
      .where('l.org_id', '=', ctx.orgId)
      .where((lb) => {
        const conds = [];
        if (authProjectIds.length > 0) conds.push(lb('l.project_id', 'in', authProjectIds));
        if (authDealIds.length > 0) conds.push(lb('l.deal_id', 'in', authDealIds));
        if (authPartyIds.length > 0) conds.push(lb('l.party_id', 'in', authPartyIds));
        return lb.or(conds);
      })
      .where('m.id', '<>', meetingId)
      .where(sql<boolean>`coalesce(m.started_at, m.created_at) < ${current.at}`)
      .where(sql<boolean>`(m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)`)
      .where(
        sql<boolean>`(
          EXISTS (
            SELECT 1
            FROM ludy_meetings.meeting_result r
            WHERE r.org_id = m.org_id
              AND r.meeting_id = m.id
              AND r.stage = 'published'
              AND pg_catalog.jsonb_typeof(r.decisions) = 'array'
              AND pg_catalog.jsonb_array_length(r.decisions) > 0
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_meetings.action_item a
            LEFT JOIN ludy_kernel.task t ON t.org_id = a.org_id AND t.id = a.task_id
            WHERE a.org_id = m.org_id
              AND a.meeting_id = m.id
              AND a.stage = 'published'
              AND a.status <> 'dismissed'
              AND (t.status IS NULL OR t.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
          )
        )`,
      )
      .groupBy(['m.id', 'm.title', 'm.started_at', 'm.created_at'])
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(CANDIDATE_MEETINGS_MAX)
      .execute();

    if (candidates.length === 0) {
      return emptyHistory(meetingId, scopes);
    }

    const candidateIds = uniqueIds(candidates.map((c) => c.id));

    // Batch 1: matched authorized scopes per candidate meeting.
    // Each link row holds one unique target per meeting, so candidateIds.length * scopes.length is an exact upper bound.
    const matchedLinksLimit = Math.min(
      CONTEXT_HISTORY_MATCHED_LINKS_MAX,
      Math.max(1, candidateIds.length * scopes.length),
    );
    const matchedLinkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['meeting_id', 'project_id', 'party_id', 'deal_id'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', 'in', candidateIds)
      .where((lb) => {
        const conds = [];
        if (authProjectIds.length > 0) conds.push(lb('project_id', 'in', authProjectIds));
        if (authDealIds.length > 0) conds.push(lb('deal_id', 'in', authDealIds));
        if (authPartyIds.length > 0) conds.push(lb('party_id', 'in', authPartyIds));
        return lb.or(conds);
      })
      .orderBy('created_at')
      .orderBy('id')
      .limit(matchedLinksLimit)
      .execute();

    const matchedByMeeting = new Map<string, Map<string, MeetingContextHistoryScope>>();
    for (const row of matchedLinkRows) {
      const rowMeetingId = row.meeting_id.toLowerCase();
      let bucket = matchedByMeeting.get(rowMeetingId);
      if (!bucket) {
        bucket = new Map();
        matchedByMeeting.set(rowMeetingId, bucket);
      }
      const keys: string[] = [];
      if (row.project_id !== null) keys.push(scopeKey('project', row.project_id));
      if (row.deal_id !== null) keys.push(scopeKey('deal', row.deal_id));
      if (row.party_id !== null) keys.push(scopeKey('party', row.party_id));
      for (const k of keys) {
        const s = scopeByKey.get(k);
        if (s) bucket.set(k, s);
      }
    }

    // Batch 2: published decisions only (drafts are never surfaced across meetings).
    const resultRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', candidateIds)
      .limit(CANDIDATE_MEETINGS_MAX)
      .execute();

    const decisionsByMeeting = new Map<string, { list: string[]; cut: boolean }>();
    for (const row of resultRows) {
      const cleaned = (Array.isArray(row.decisions) ? (row.decisions as unknown[]) : [])
        .filter((d): d is string => typeof d === 'string')
        .map((d) => stripUnsafeUnicode(d).trim())
        .filter((d) => d !== '');
      if (cleaned.length > 0) {
        decisionsByMeeting.set(row.meeting_id.toLowerCase(), {
          list: cleaned.slice(0, CONTEXT_HISTORY_DECISIONS_MAX),
          cut: cleaned.length > CONTEXT_HISTORY_DECISIONS_MAX,
        });
      }
    }

    // Batch 3: published still-open action items with live task status and `taskHidden` protection.
    const openRead = await seriesCardItemsOfBatch(ctx.trx, ctx.orgId, candidateIds);
    const openItemsByMeeting = new Map<string, SeriesOpenItem[]>();
    for (const [mid, items] of openRead.items) {
      openItemsByMeeting.set(mid.toLowerCase(), items);
    }
    const openCutMeetings = new Set<string>();
    for (const mid of openRead.cut) {
      openCutMeetings.add(mid.toLowerCase());
    }

    const qualifying: MeetingContextHistoryMeeting[] = [];
    for (const cand of candidates) {
      const candId = cand.id.toLowerCase();
      const scopeMap = matchedByMeeting.get(candId);
      if (!scopeMap || scopeMap.size === 0) continue;
      const decisionEntry = decisionsByMeeting.get(candId);
      const decisions = decisionEntry?.list ?? [];
      const openItems = openItemsByMeeting.get(candId) ?? [];
      if (decisions.length === 0 && openItems.length === 0) continue;

      const matchedScopes = [...scopeMap.entries()]
        .sort(([a], [b]) => (scopeOrder.get(a) ?? 0) - (scopeOrder.get(b) ?? 0))
        .map(([, scope]) => scope);

      qualifying.push({
        meetingId: candId,
        title: cand.title,
        startedAt: safeIsoTimestamp(cand.at),
        matchedScopes,
        decisions,
        ...(decisionEntry?.cut ? { decisionsCut: true } : {}),
        openItems,
        ...(openCutMeetings.has(candId) ? { openItemsCut: true } : {}),
      });
    }

    const hasMore = qualifying.length > CONTEXT_HISTORY_MEETINGS_MAX;
    const shown = qualifying.slice(0, CONTEXT_HISTORY_MEETINGS_MAX);
    const totalDecisions = shown.reduce((sum, m) => sum + m.decisions.length, 0);
    // Items with `taskHidden: true` are not counted as open, matching the series card rule (#7448).
    const totalOpenItems = shown.reduce((sum, m) => sum + m.openItems.filter((item) => item.taskHidden !== true).length, 0);

    return zMeetingContextHistory.parse({
      meetingId,
      scopes,
      meetings: shown,
      hasMore,
      totalDecisions,
      totalOpenItems,
    });
  },
});

export const contextHistoryQueries = [meetingContextHistory];
