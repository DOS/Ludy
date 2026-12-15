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
  heldInSentSequence,
  plainLine,
  zMeetingPortalUpdateSource,
  zMeetingPortalUpdateSourceInput,
  type MeetingPortalUpdateAiReason,
  type MeetingPortalUpdateProject,
  type MeetingPortalUpdateSource,
  type ProjectPortalLinkListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { vnDay } from './retention.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

const DAY_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const SILENT_PROJECT_ERRORS = new Set(['PROJECT_NOT_FOUND', 'FORBIDDEN', 'MODULE_OFF']);

type PortalItem = { id: string; title: string; whenDate: string | null };

// An approximation of what the draft prompt reads of the minutes (the cut lengths of packages/agent meeting-portal-update.ts; its cleaning differs: the prompt DELETES a control or format character). It serves the code side
// (the draft and the card). What the MODEL is given is judged in apps/kernel/src/meeting-portal-update-ai.ts (`guardPortalDraftFacts`), on the texts the agent's own prompt builder produces
// (`meetingPortalUpdateSentTexts`), so the two cannot drift.
const PROMPT_SUMMARY_CHARS = 2400;
const PROMPT_DECISION_CHARS = 300;
const PROMPT_ITEM_CHARS = 260;
const sentSummary = (summary: string): string => summary.replace(/\r\n?/g, '\n').trim().slice(0, PROMPT_SUMMARY_CHARS);
const sentDecision = (decision: string): string => plainLine(decision, PROMPT_DECISION_CHARS);
const sentItem = (item: { title: string; whenDate: string | null }): string => {
  const title = plainLine(item.title, PROMPT_ITEM_CHARS);
  return title === '' ? '' : `${title}${item.whenDate ? ` (target_date=${plainLine(item.whenDate, 20)})` : ''}`;
};

/**
 * The published summary, decisions (at most MEETING_PORTAL_UPDATE_DECISIONS_MAX) and accepted items of one meeting for the draft and the model, trimmed. A fact that holds a contact detail, or holds one
 * together with its neighbours (a number or an address broken over two or three of them, #9110), is left out: a held summary is blank, a held decision or item is not in the list. The stored flag keeps an
 * item out in SQL; the rule of today judges the title again, so an item written before a rule change is left out too (#8989, as #8904 does for the MCP read). Pure.
 */
export function portalUpdateFacts(source: { summary: string; decisions: readonly unknown[]; items: readonly PortalItem[] }): {
  summary: string;
  decisions: string[];
  items: Array<{ id: string; title: string; whenDate: string | null }>;
  /** How many of the decisions were held back: the screen says how many lines were left out of the draft, and the builder cannot count a line it is not given. */
  decisionsHeld: number;
} {
  const summary = source.summary.trim();
  // Every decision and every item read is looked at, so that the held-set sees the one after the last that is kept (a number is never cut in the middle by a cap); the caps are applied to the ones that are kept.
  const decisions = source.decisions
    .filter((d): d is string => typeof d === 'string')
    .map((d) => d.trim())
    .filter(Boolean);
  const items = source.items.map((item) => ({ id: item.id, title: item.title.trim(), whenDate: item.whenDate })).filter((item) => item.title !== '');
  const facts: MinuteFact[] = [];
  if (summary !== '') facts.push({ raw: summary, shown: sentSummary(summary) });
  for (const d of decisions) facts.push({ raw: d, shown: sentDecision(d) });
  for (const item of items) facts.push({ raw: item.title, shown: sentItem(item) });
  const held = minuteFactsHeldBack(facts);
  let at = 0;
  const heldSummary = summary !== '' && held[at++] === true;
  const keptDecisions = decisions.filter(() => held[at++] !== true);
  return {
    summary: heldSummary ? '' : summary,
    decisions: keptDecisions.slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX),
    // Not capped here: the caller applies MEETING_PORTAL_UPDATE_ITEMS_MAX to the items that are kept (the query reads one row more than the cap, so the row after the last one kept is looked at).
    items: items.filter(() => held[at++] !== true),
    decisionsHeld: decisions.length - keptDecisions.length,
  };
}

/**
 * The summary, decisions and items of the draft as the prompt reads them (after the caps, in the order the prompt gives them: summary, decisions, items, each in its sent form), without any that holds a contact
 * detail alone or with its neighbours: the caps leave the last decision next to the first item, and a number can be split between the end of the summary and the first decision (#9110). A held summary is blank; a held
 * decision or item is not in the list; `decisionsHeld` counts the decisions that were left out here, so the screen can say that lines were left out. Pure.
 */
export function guardSentPortal(facts: { summary: string; decisions: readonly string[]; items: ReadonlyArray<{ id: string; title: string; whenDate: string | null }> }): {
  summary: string;
  decisions: string[];
  items: Array<{ id: string; title: string; whenDate: string | null }>;
  decisionsHeld: number;
} {
  const held = heldInSentSequence([sentSummary(facts.summary), ...facts.decisions.map(sentDecision), ...facts.items.map(sentItem)]);
  const decisions = facts.decisions.filter((_d, index) => held[1 + index] !== true);
  return {
    summary: held[0] === true ? '' : facts.summary,
    decisions,
    items: facts.items.filter((_item, index) => held[1 + facts.decisions.length + index] !== true),
    decisionsHeld: facts.decisions.length - decisions.length,
  };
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

    const read = portalUpdateFacts({
      summary: publishedResult?.summary ?? '',
      decisions: Array.isArray(publishedResult?.decisions) ? (publishedResult.decisions as unknown[]) : [],
      items: acceptedItemRows.map((row) => ({
        id: row.id,
        title: row.title,
        whenDate: row.when_parsed !== null && DAY_RE.test(row.when_parsed) ? row.when_parsed : null,
      })),
    });
    // The caps are applied to the ones that are kept, then what the prompt will read is judged once more as one sequence (the caps make neighbours that were never compared).
    const sent = guardSentPortal({ summary: read.summary, decisions: read.decisions, items: read.items.slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX) });
    const { summary, decisions, items } = sent;
    const decisionsHeld = read.decisionsHeld + sent.decisionsHeld;

    const hasPublishedMinutes =
      (publishedResult !== undefined && (publishedResult.summary.trim() !== '' || summary !== '' || decisions.length > 0 || decisionsHeld > 0)) || items.length > 0;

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
    // A decision held back here never reaches the builder, which counts the lines it leaves out: the source passes the count so the screen still says so.
    const defaultDraft = buildDeterministicPortalUpdateDraft({
      language,
      meetingTitle: minutes.title,
      meetingDate: minutes.date,
      // The summary is never copied into the draft, only reported as left out: a held one is still there to be reported.
      summary: (publishedResult?.summary ?? '').trim(),
      decisions: minutes.decisions,
      items: minutes.items,
      decisionsKeptOut: decisionsHeld,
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
