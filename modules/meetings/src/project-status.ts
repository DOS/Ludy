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
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { projectIsOpen } from './links.ts';
import { dayAfter, vnDay, vnDayStart } from './retention.ts';
import { seriesCardItemsOfBatch } from './series.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const PROJECT_STATUS_FEATURE = 'meetings.project_status';

// The most published action items read for the window.
const ITEMS_MAX = 2_000;

// One sentence of a published summary: a heading line ("## Tóm tắt") is no sentence, and the markers in front of a line (a bullet, a dash, a quote mark, a list number, several of them: "- 1. foo") are taken off, a line with nothing
// left is dropped. Anchored, and the loop is bounded.
const LEADING_MARKS = /^(?:[\s\p{Pd}•·*>]+|\d{1,2}[.)]\s+)/u;
const HEADING_LINE = /^\s*#{1,6}(?:\s|$)/u;
function summarySentences(summary: string): string[] {
  return summary
    .split(/\r?\n+/u)
    .filter((line) => !HEADING_LINE.test(line))
    .map((line) => {
      let text = line;
      for (let pass = 0; pass < 4; pass += 1) {
        const next = text.replace(LEADING_MARKS, '');
        if (next === text) break;
        text = next;
      }
      return text.trim();
    })
    .filter((line) => line !== '');
}

const asStrings = (value: unknown): string[] => (Array.isArray(value) ? (value as unknown[]).filter((d): d is string => typeof d === 'string' && d.trim() !== '') : []);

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
    const now = new Date();
    const since = new Date(vnDayStart(dayAfter(now, -(PROJECT_STATUS_DAYS - 1))));
    // The meetings the caller reads (the join runs under the policies of both tables), not yet past their text date, linked to this project, with a published result, newest first. One more than the limit is read,
    // to know whether the limit cut. The day is the one the project's card uses: a meeting with no start time shows the day it was made.
    const readable = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select(['m.id', 'm.title', sql<Date | string>`coalesce(m.started_at, m.created_at)`.as('held_at')])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.project_id', '=', input.projectId)
      .where(sql<boolean>`coalesce(m.started_at, m.created_at) >= ${since}`)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(now))]))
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
    // Published results and published action item titles only, read under the caller's own row security (a published row is read by the readers of its meeting).
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .orderBy('meeting_id')
      .orderBy('id')
      .execute();
    const items = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['meeting_id', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      // An item whose title carries a phone number, an email or a link (flag contact_in_title) is not given to the model, nor shown: left out in SQL, whatever the rule of today says of its title (as the org-wide
      // minutes read does). Not `flags = '[]'`: that would also drop an item with another flag.
      .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
      .orderBy('meeting_id')
      .orderBy('created_at')
      .orderBy('id')
      .limit(ITEMS_MAX + 1)
      .execute();
    let cut = readable.length > PROJECT_STATUS_MEETINGS_MAX || items.length > ITEMS_MAX;
    const itemsOf = new Map<string, string[]>();
    for (const item of items.slice(0, ITEMS_MAX)) {
      const list = itemsOf.get(item.meeting_id);
      if (list) list.push(item.title);
      else itemsOf.set(item.meeting_id, [item.title]);
    }
    const resultsOf = new Map<string, { decisions: string[]; summary: string[] }>();
    for (const result of results) {
      const held = resultsOf.get(result.meeting_id) ?? { decisions: [], summary: [] };
      held.decisions.push(...asStrings(result.decisions));
      held.summary.push(...summarySentences(result.summary));
      resultsOf.set(result.meeting_id, held);
    }
    // What is still open: the published items of these meetings that no one has finished, by the open-items read the series and the week's card use (so the three agree). It is code's block: Vy is not asked about it.
    const open = await seriesCardItemsOfBatch(ctx.trx, ctx.orgId, ids);
    // The open items flagged contact_in_title when they were written (read in SQL, as the items above are).
    const openIds = [...open.items.values()].flatMap((list) => list.map((item) => item.id));
    const flaggedIds = new Set<string>();
    if (openIds.length > 0) {
      const flagged = await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', openIds)
        .where(sql<boolean>`pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
        .execute();
      for (const row of flagged) flaggedIds.add(row.id);
    }
    const out: ProjectStatusMeeting[] = [];
    for (const meeting of meetings) {
      const held = resultsOf.get(meeting.id) ?? { decisions: [], summary: [] };
      // Decisions first (what was agreed), then what the minutes say, then what was asked to be done: the cap keeps the first of them.
      const all: Array<{ kind: ProjectStatusKind; text: string }> = [
        ...held.decisions.map((text) => ({ kind: 'decision' as const, text })),
        ...held.summary.map((text) => ({ kind: 'summary' as const, text })),
        ...(itemsOf.get(meeting.id) ?? []).map((text) => ({ kind: 'item' as const, text })),
      ]
        // A sentence longer than the contract's limit (a paragraph with no line break) is cut to it, never left to fail the parse of the whole read; one cut never leaves half of a surrogate pair.
        .map((fact) => ({ kind: fact.kind, text: projectStatusCut(fact.text.trim(), PROJECT_STATUS_FACT_CHARS_MAX) }))
        .filter((fact) => fact.text !== '');
      if (all.length > PROJECT_STATUS_FACTS_PER_MEETING_MAX) cut = true;
      const openAll = open.items.get(meeting.id) ?? [];
      // An open item flagged contact_in_title is not given or shown, and is counted among the ones not shown.
      const flaggedOpen = openAll.filter((item) => flaggedIds.has(item.id)).length;
      const openTitles = openAll.filter((item) => !flaggedIds.has(item.id)).map((item) => projectStatusCut(item.title.trim(), PROJECT_STATUS_FACT_CHARS_MAX)).filter((title) => title !== '');
      const shownOpen = openTitles.slice(0, PROJECT_STATUS_OPEN_PER_MEETING_MAX);
      const facts = all.slice(0, PROJECT_STATUS_FACTS_PER_MEETING_MAX);
      // The cap must not cut a number or an address in the middle: a kept fact that ends in a digit or an "@" may be the first half of one whose second half is the fact cut off, and the neighbour check never sees that
      // half. The trailing run of such facts is left out too.
      if (all.length > facts.length) {
        while (facts.length > 0 && /[\d@]$/u.test(projectStatusFlat((facts[facts.length - 1] as { text: string }).text).normalize('NFKC'))) facts.pop();
      }
      // The open items the cap above left out, the ones the open-items read itself stopped at, and the ones flagged for a contact: said, never hidden.
      const openMore = openTitles.length - shownOpen.length + flaggedOpen + (open.cut.has(meeting.id) ? 1 : 0);
      // A meeting with nothing to give and nothing to show but open items that are kept out still has its row: the card must not say nothing is open.
      if (facts.length === 0 && shownOpen.length === 0 && openMore === 0) continue;
      out.push({
        meetingId: meeting.id,
        title: meeting.title,
        startedAt: new Date(meeting.held_at as Date | string).toISOString(),
        facts,
        open: shownOpen,
        openMore,
      });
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

// Starts the member's own Vy run for one status: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the budget,
// makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.project_status' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts only (the route
// stores them), never a fact or a point.
export const projectStatusStart = defineCommand({
  name: 'meetings.project_status.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('PROJECT_STATUS_OFF', 422, 'Vy writing the status of a project is not turned on here');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: PROJECT_STATUS_FEATURE, subjectType: PROJECT_STATUS_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

export const projectStatusCommands = [projectStatusStart];
export const projectStatusQueries = [projectStatusFacts, projectStatusStatus];
