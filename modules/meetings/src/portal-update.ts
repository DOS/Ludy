// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for Client Portal status update drafts from linked published project meetings (#6674, Round 4 #932).
// Enforces meeting RLS + text_retention_date via openMeeting, reads ONLY published meeting_result and published+accepted
// action_items (explicitly excluding contact_in_title rows, drafts, internal notes, and transcripts), and resolves linked
// projects through caller-scoped projects.* queries (failing closed on private, off-module, or archived projects).
import { sql } from 'kysely';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  MEETING_PORTAL_UPDATE_LINKS_MAX,
  MEETING_PORTAL_UPDATE_PROJECTS_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  buildDeterministicPortalUpdateDraft,
  holdsContactDetail,
  zMeetingPortalUpdateSource,
  zMeetingPortalUpdateSourceInput,
  type MeetingPortalUpdateAiReason,
  type MeetingPortalUpdateProject,
  type MeetingPortalUpdateSource,
  type ProjectPortalLinkListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { vnDay } from './retention.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const SKIP_PROJECT_ERRORS = new Set(['PROJECT_NOT_FOUND', 'FORBIDDEN']);
const ITEMS_FETCH_LIMIT = 100;
const PROJECTS_FETCH_LIMIT = 50;
const SUMMARY_MAX_UTF16 = 8000;
const DECISION_MAX_UTF16 = 500;
const ITEM_TITLE_MAX_UTF16 = 300;
const MEETING_TITLE_MAX_UTF16 = 300;
const PROJECT_NAME_MAX_UTF16 = 200;
const PORTAL_LINK_LABEL_MAX_UTF16 = 120;

// Truncates a string to at most maxUnits UTF-16 code units without splitting a surrogate pair.
function truncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

export const portalUpdateSource = defineQuery({
  name: 'meetings.portal_update.source',
  input: zMeetingPortalUpdateSourceInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingPortalUpdateSource> => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);

    const meetingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'title', 'language', 'started_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirstOrThrow();

    const [publishedResult, acceptedItemRows, linkRows, aiMetaRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_meetings.meeting_result')
        .select(['summary', 'decisions'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'published')
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select(['id', 'title', sql<string | null>`when_parsed::text`.as('when_parsed')])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'published')
        .where('status', '=', 'accepted')
        .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
        .orderBy('transcript_seconds')
        .orderBy('created_at')
        .orderBy('id')
        .limit(ITEMS_FETCH_LIMIT)
        .execute(),
      ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .select('project_id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('project_id', 'is not', null)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(PROJECTS_FETCH_LIMIT)
        .execute(),
      sql<{ ai_stopped: boolean; vy_allowed: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'meetings'))
            )
          ) AS ai_stopped,
          ludy_kernel.ctx_vy_use() AS vy_allowed,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'meetings', NULL::uuid) AS budget_spent`.execute(ctx.trx),
    ]);

    const summary = truncateUtf16((publishedResult?.summary ?? '').trim(), SUMMARY_MAX_UTF16).trimEnd();
    const decisions = Array.isArray(publishedResult?.decisions)
      ? (publishedResult.decisions as unknown[])
          .filter((d): d is string => typeof d === 'string')
          .map((d) => truncateUtf16(d.trim(), DECISION_MAX_UTF16).trimEnd())
          .filter(Boolean)
          .slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX)
      : [];
    const items = acceptedItemRows
      .map((row) => ({
        id: row.id,
        rawTitle: row.title.trim(),
        whenDate: row.when_parsed !== null && DAY_RE.test(row.when_parsed) ? row.when_parsed : null,
      }))
      // The stored flag keeps an item out in SQL; the rule of today judges the full untruncated title before UTF-16 clamping so truncation can never clip a trailing contact detail (#8989, #10258).
      .filter((item) => item.rawTitle !== '' && !holdsContactDetail(item.rawTitle))
      .slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX)
      .map((item) => ({
        id: item.id,
        title: truncateUtf16(item.rawTitle, ITEM_TITLE_MAX_UTF16).trimEnd(),
        whenDate: item.whenDate,
      }))
      .filter((item) => item.title !== '');

    const hasPublishedMinutes =
      (publishedResult !== undefined && (summary !== '' || decisions.length > 0)) || items.length > 0;

    const aiMeta = aiMetaRows.rows[0];
    const aiReason: MeetingPortalUpdateAiReason | null =
      aiMeta?.ai_stopped === true || aiMeta?.vy_allowed !== true
        ? 'paused'
        : aiMeta?.budget_spent === true
          ? 'budget'
          : null;

    if (!hasPublishedMinutes) {
      return zMeetingPortalUpdateSource.parse({
        meetingId: input.meetingId,
        hasPublishedMinutes: false,
        projects: [],
        defaultDraft: null,
        ai: { enabled: aiReason === null, reason: aiReason, estimate: null },
        minutes: null,
      });
    }

    const seenProjects = new Set<string>();
    const projects: MeetingPortalUpdateProject[] = [];
    for (const row of linkRows) {
      const projectId = row.project_id;
      if (!projectId || seenProjects.has(projectId)) continue;
      seenProjects.add(projectId);

      try {
        const linksRes = await ctx.query<ProjectPortalLinkListResult>('projects.portal.link.list', { projectId });
        if (linksRes.status !== 'ok') break;
        if (!linksRes.value.canWrite) continue;

        const liveLinks = linksRes.value.links
          .filter((l) => l.state === 'live' && l.canManage)
          .slice(0, MEETING_PORTAL_UPDATE_LINKS_MAX)
          .map((l) => ({
            portalLinkId: l.id,
            label: truncateUtf16(l.label.trim(), PORTAL_LINK_LABEL_MAX_UTF16).trimEnd(),
          }));
        if (liveLinks.length === 0) continue;

        const projRes = await ctx.query<{ id: string; name: string; status: string }>('projects.project.get', {
          id: projectId,
        });
        if (projRes.status !== 'ok') break;
        if (projRes.value.status === 'archived') continue;

        projects.push({
          projectId: projRes.value.id,
          projectName: truncateUtf16(projRes.value.name.trim(), PROJECT_NAME_MAX_UTF16).trimEnd(),
          links: liveLinks,
        });
        if (projects.length >= MEETING_PORTAL_UPDATE_PROJECTS_MAX) break;
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          break;
        }
        if (error instanceof DomainError && SKIP_PROJECT_ERRORS.has(error.code)) {
          continue;
        }
        throw error;
      }
    }

    const language: 'vi' | 'en' = meetingRow.language === 'en' ? 'en' : 'vi';
    const meetingDate = vnDay(new Date(meetingRow.started_at ?? meetingRow.created_at));
    const rawMeetingTitle = meetingRow.title.trim();
    const minutes = {
      title: truncateUtf16(rawMeetingTitle, MEETING_TITLE_MAX_UTF16).trimEnd(),
      date: meetingDate,
      language,
      summary,
      decisions,
      items,
    };
    const rawDraft = buildDeterministicPortalUpdateDraft({
      language,
      meetingTitle: rawMeetingTitle,
      meetingDate: minutes.date,
      summary: minutes.summary,
      decisions: minutes.decisions,
      items: minutes.items,
    });
    const defaultDraft = {
      ...rawDraft,
      title: truncateUtf16(rawDraft.title, MEETING_PORTAL_UPDATE_TITLE_MAX).trimEnd(),
      bodyMd: truncateUtf16(rawDraft.bodyMd, MEETING_PORTAL_UPDATE_BODY_MAX).trimEnd(),
    };

    return zMeetingPortalUpdateSource.parse({
      meetingId: input.meetingId,
      hasPublishedMinutes: true,
      projects,
      defaultDraft,
      ai: { enabled: aiReason === null, reason: aiReason, estimate: null },
      minutes,
    });
  },
});

export const portalUpdateQueries = [portalUpdateSource] as const;
