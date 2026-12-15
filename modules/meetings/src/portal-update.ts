// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for Client Portal status update drafts from linked published project meetings (#6674, Round 4 #932).
// Enforces meeting RLS + text_retention_date via openMeeting, reads ONLY published meeting_result and published+accepted
// action_items (explicitly excluding contact_in_title rows, drafts, internal notes, and transcripts), and resolves linked
// projects through caller-scoped projects.* queries (failing closed on private, off-module, or archived projects).
import { sql } from 'kysely';
import {
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  MEETING_PORTAL_UPDATE_LINKS_MAX,
  MEETING_PORTAL_UPDATE_PROJECTS_MAX,
  buildDeterministicPortalUpdateDraft,
  factsHeldBack,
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
const SILENT_PROJECT_ERRORS = new Set(['PROJECT_NOT_FOUND', 'FORBIDDEN', 'MODULE_OFF']);

/**
 * The decisions and accepted action items the portal update draws from: at most the caps, none that holds a contact detail alone or with its neighbours (the shared guard `factsHeldBack`, #9110: a number or an
 * address broken over two or three decisions, or over two or three item titles, reads whole once the model or the customer puts them together). The held-set is computed over everything read, before the caps, so a
 * cap never cuts a number in the middle and a left-out line takes no place. The stored flag keeps an item out in SQL; the rule of today judges the title again, so an item written before a rule change is left out
 * too (#8989, as #8904 does for the MCP read). Pure.
 */
export function portalMinutesOf(
  rawDecisions: unknown,
  itemRows: ReadonlyArray<{ id: string; title: string; when_parsed: string | null }>,
): { decisions: string[]; decisionsKeptOut: number; items: Array<{ id: string; title: string; whenDate: string | null }> } {
  const texts = Array.isArray(rawDecisions)
    ? (rawDecisions as unknown[])
        .filter((d): d is string => typeof d === 'string')
        .map((d) => d.trim())
        .filter(Boolean)
    : [];
  const decisionHeld = factsHeldBack(texts);
  const kept = texts.filter((_text, index) => decisionHeld[index] !== true);
  const decisions = kept.slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX);
  // The draft says how many decisions were kept out for a contact detail, as it did when it read them itself.
  const decisionsKeptOut = texts.length - kept.length;
  const rows = itemRows.map((row) => ({ id: row.id, title: row.title.trim(), whenDate: row.when_parsed !== null && DAY_RE.test(row.when_parsed) ? row.when_parsed : null }));
  const itemHeld = factsHeldBack(rows.map((row) => row.title));
  const items = rows.filter((row, index) => row.title !== '' && itemHeld[index] !== true && !holdsContactDetail(row.title)).slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX);
  return { decisions, decisionsKeptOut, items };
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
        // One row more than the cap is read, so the neighbour check sees the row after the last one kept (a number is never cut in the middle by the cap).
        .limit(MEETING_PORTAL_UPDATE_ITEMS_MAX + 1)
        .execute(),
      ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .select('project_id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('project_id', 'is not', null)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(MEETING_PORTAL_UPDATE_PROJECTS_MAX)
        .execute(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'meetings', NULL::uuid) AS budget_spent`.execute(ctx.trx),
    ]);

    const summary = (publishedResult?.summary ?? '').trim();
    const { decisions, decisionsKeptOut, items } = portalMinutesOf(publishedResult?.decisions, acceptedItemRows);

    const hasPublishedMinutes =
      (publishedResult !== undefined && (summary !== '' || decisions.length > 0)) || items.length > 0;

    const aiMeta = aiMetaRows.rows[0];
    const aiReason: MeetingPortalUpdateAiReason | null =
      aiMeta?.ai_stopped === true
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
        const [projRes, linksRes] = await Promise.all([
          ctx.query<{ id: string; name: string }>('projects.project.get', { id: projectId }),
          ctx.query<ProjectPortalLinkListResult>('projects.portal.link.list', { projectId }),
        ]);
        if (projRes.status !== 'ok' || linksRes.status !== 'ok') continue;
        const projectValue = projRes.value as { id: string; name: string; status: string };
        if (projectValue.status === 'archived' || !linksRes.value.canWrite) continue;

        const liveLinks = linksRes.value.links
          .filter((l) => l.state === 'live' && l.canManage)
          .slice(0, MEETING_PORTAL_UPDATE_LINKS_MAX)
          .map((l) => ({ portalLinkId: l.id, label: l.label }));
        if (liveLinks.length === 0) continue;

        projects.push({
          projectId: projRes.value.id,
          projectName: projRes.value.name,
          links: liveLinks,
        });
      } catch (error: unknown) {
        if (error instanceof DomainError && SILENT_PROJECT_ERRORS.has(error.code)) {
          continue;
        }
        throw error;
      }
    }

    const language: 'vi' | 'en' = meetingRow.language === 'en' ? 'en' : 'vi';
    const meetingDate = vnDay(new Date(meetingRow.started_at ?? meetingRow.created_at));
    const minutes = {
      title: meetingRow.title.trim(),
      date: meetingDate,
      language,
      summary,
      decisions,
      items,
    };
    const defaultDraft = buildDeterministicPortalUpdateDraft({
      language,
      meetingTitle: minutes.title,
      meetingDate: minutes.date,
      summary: minutes.summary,
      decisions: minutes.decisions,
      items: minutes.items,
      decisionsKeptOut,
    });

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
