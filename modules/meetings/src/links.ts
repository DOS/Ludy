// SPDX-License-Identifier: AGPL-3.0-only
// Links of a meeting to a party, to at most one deal and to the calendar event it came from (L1, issue #2587, plan docs/plan/meetings.md section 15, ADR-0024).
// The meetings module owns the write path. The recorder sets and removes links; a link is read only by the readers of its meeting (the table's policy runs the
// meeting's own reader check), so a deal page, a viewer and an agent get no row and no title of an attendees-only meeting they do not read. A deal belongs to the
// CRM module, so it is checked through that module's query (a deployment without CRM cannot link one) and has no foreign key: modules name no other module's schema.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zMeetingLinkAdd,
  zMeetingLinkRemove,
  zMeetingRef,
  zMeetingsOfTargetInput,
  zProjectMeetingsInput,
  PROJECT_MEETINGS_MAX,
  type ProjectMeeting,
  MEETING_LINK_PAGE,
  MEETING_LINK_SUGGEST_MAX,
  MEETING_LINK_TARGETS_MAX,
  zMeetingLinkTargets,
  zMeetingLinkTargetsInput,
  type MeetingLinkTargets,
  type MeetingFactsContact,
  type MeetingFactsOutput,
  type MeetingLinkSuggested,
  type MeetingLink,
  type MeetingLinkKind,
  type MeetingLinkRemoved,
  type MeetingOfTarget,
  type MeetingStatus,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { vnDay } from './retention.ts';
import { readingStage } from './reading-stage.ts';
import { openItemsOfBatch } from './series.ts';
import { lockMeeting, openMeeting } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface LinkRow {
  id: string;
  meeting_id: string;
  party_id: string | null;
  deal_id: string | null;
  calendar_event_id: string | null;
  project_id: string | null;
  created_by: string;
  created_at: Date | string;
}

const COLUMN: Record<MeetingLinkKind, 'party_id' | 'deal_id' | 'calendar_event_id' | 'project_id'> = {
  party: 'party_id',
  deal: 'deal_id',
  calendar_event: 'calendar_event_id',
  project: 'project_id',
};

function kindOf(row: LinkRow): MeetingLinkKind {
  if (row.party_id !== null) return 'party';
  if (row.deal_id !== null) return 'deal';
  if (row.project_id !== null) return 'project';
  return 'calendar_event';
}

function toLink(row: LinkRow, label: string | null = null): MeetingLink {
  const kind = kindOf(row);
  return {
    id: row.id,
    meetingId: row.meeting_id,
    kind,
    targetId: (row[COLUMN[kind]] as string),
    label,
    createdBy: row.created_by,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function userOf(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
  return actor.userId;
}

function isModuleOffOrForbidden(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN');
}

// Truncates to at most `max` UTF-16 code units without splitting a surrogate pair, avoiding unpaired lone high surrogates before UTF-8 encoding and PostgreSQL search_fold.
function sliceUtf16Safe(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = max > 0 && text.charCodeAt(max - 1) >= 0xd800 && text.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return text.slice(0, end);
}

// The meeting, as the caller may read it (the table's own policy and text-retention gate): one the caller does not read or whose text period has ended is not found, so a link cannot tell that it exists.
async function recordedMeeting(ctx: CommandContext, meetingId: string, userId: string): Promise<void> {
  const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId);
  if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can change its links');
}

const targetMissing = () => new DomainError('LINK_TARGET_NOT_FOUND', 404, 'The party, deal, project or calendar event to link was not found');

// The target exists and the caller may read it: a party by the caller's own read (its policy decides), a calendar event only the caller's own and of kind manual or
// booking (a synced busy block is deleted and rewritten by every calendar sync, and would take the link with it), a deal by the CRM module's query and a project by the Projects module's query
// (as the caller: the project's own policies and role rules decide, so a project the caller cannot open is not found).
async function checkTarget(ctx: CommandContext, kind: MeetingLinkKind, targetId: string, userId: string): Promise<void> {
  if (kind === 'party') {
    const found = await ctx.trx.selectFrom('ludy_kernel.party').select('id').where('org_id', '=', ctx.orgId).where('id', '=', targetId).where('erased_at', 'is', null).where('duplicate_of', 'is', null).executeTakeFirst();
    if (!found) throw targetMissing();
    return;
  }
  if (kind === 'calendar_event') {
    const found = await ctx.trx.selectFrom('ludy_kernel.calendar_event').select('id').where('org_id', '=', ctx.orgId).where('id', '=', targetId).where('status', '=', 'active').where('user_id', '=', userId).where('kind', 'in', ['manual', 'booking']).executeTakeFirst();
    if (!found) throw targetMissing();
    return;
  }
  if (kind === 'project') {
    let found;
    try {
      found = await ctx.query<{ id: string }>('projects.project.get', { id: targetId });
    } catch (error) {
      if (error instanceof DomainError && error.code === 'PROJECT_NOT_FOUND') throw targetMissing();
      throw error;
    }
    if (found.status === 'not_installed') {
      throw new DomainError('PROJECT_LINK_UNAVAILABLE', 400, 'This deployment has no Projects module, so a meeting cannot be linked to a project');
    }
    return;
  }
  let answer;
  try {
    answer = await ctx.query<{ id: string }>('crm.deal.get', { dealId: targetId });
  } catch (error) {
    if (error instanceof DomainError && error.code === 'DEAL_NOT_FOUND') throw targetMissing();
    throw error;
  }
  if (answer.status === 'not_installed') {
    throw new DomainError('DEAL_LINK_UNAVAILABLE', 400, 'This deployment has no CRM module, so a meeting cannot be linked to a deal');
  }
}

// Whether a deal is gone: the CRM module answers that it does not have it. Any other answer (found, no CRM, another error) is not "gone".
async function dealIsGone(ctx: CommandContext, dealId: string): Promise<boolean> {
  try {
    await ctx.query('crm.deal.get', { dealId });
    return false;
  } catch (error) {
    return error instanceof DomainError && error.code === 'DEAL_NOT_FOUND';
  }
}

// Whether the recorder can no longer open a project: the Projects module answers that it does not have it, as the recorder. That is a project deleted or one the recorder lost access to (the module does not
// say which), so it is named as that and never as a deletion. Any other answer (found, no Projects module, another error) is not "gone".
async function projectIsGone(ctx: CommandContext, projectId: string): Promise<boolean> {
  try {
    await ctx.query('projects.project.get', { id: projectId });
    return false;
  } catch (error) {
    return error instanceof DomainError && error.code === 'PROJECT_NOT_FOUND';
  }
}

// Whether the caller may open a project, for a read that must say nothing about a project they cannot open (a private project of others, one that is gone, a deployment without Projects): it is the same
// answer as for a project with no meetings, so a read never confirms that a project exists or which meetings are linked to it. It asks for the one title (projects.project.titles, the same row
// security and the same template rule as projects.project.get) and not for the whole project (its owner's profile, its goals), which this read never uses (#7517).
export async function projectIsOpen(ctx: QueryContext, projectId: string): Promise<boolean> {
  const normalizedId = projectId.toLowerCase();
  try {
    const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: [normalizedId] });
    return answer.status === 'ok' && answer.value.some((p) => p.id.toLowerCase() === normalizedId);
  } catch (error: unknown) {
    if (isModuleOffOrForbidden(error)) return false;
    throw error;
  }
}

// Whether the caller may read a link target before listing meetings linked to it (#10069):
// returns false (so by_target answers []) whenever the target is missing, erased, merged, owned by another member,
// hidden by RLS, or its owning module is uninstalled, disabled, or forbidden.
async function targetReadable(ctx: QueryContext, kind: MeetingLinkKind, targetId: string, userId: string): Promise<boolean> {
  const normalizedId = targetId.toLowerCase();
  if (kind === 'project') {
    return projectIsOpen(ctx, normalizedId);
  }
  if (kind === 'party') {
    const found = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', normalizedId)
      .where('erased_at', 'is', null)
      .where('duplicate_of', 'is', null)
      .executeTakeFirst();
    return Boolean(found);
  }
  if (kind === 'calendar_event') {
    const found = await ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', normalizedId)
      .where('status', '=', 'active')
      .where('user_id', '=', userId)
      .where('kind', 'in', ['manual', 'booking'])
      .executeTakeFirst();
    return Boolean(found);
  }
  try {
    const answer = await ctx.query<Array<{ id: string; title: string; partyName: string }>>('crm.deal.titles', { dealIds: [normalizedId] });
    return answer.status === 'ok' && answer.value.some((d) => d.id.toLowerCase() === normalizedId);
  } catch (error: unknown) {
    if (isModuleOffOrForbidden(error) || (error instanceof DomainError && (error.code === 'NOT_FOUND' || error.code === 'DEAL_NOT_FOUND'))) {
      return false;
    }
    throw error;
  }
}

export const meetingLinkAdd = defineCommand({
  name: 'meetings.link.add',
  input: zMeetingLinkAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingLink> => {
    const userId = userOf(ctx.actor);
    await recordedMeeting(ctx, input.meetingId, userId);
    await checkTarget(ctx, input.kind, input.targetId, userId);

    // Serialize link writes per meeting. Single-slot deal/project links may drop a stale link, so acquire lockDyBundleMeeting('write') strictly BEFORE lockMeeting (Lock DAG in followup-erase.ts).
    if (input.kind === 'deal' || input.kind === 'project') {
      await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
    }
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    await recordedMeeting(ctx, input.meetingId, userId);

    const column = COLUMN[input.kind];
    const same = await ctx.trx.selectFrom('ludy_meetings.meeting_link').selectAll().where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where(column, '=', input.targetId).executeTakeFirst();
    // The same link again is the same link: nothing is written or audited twice.
    if (same) return toLink(same as unknown as LinkRow);
    if (input.kind === 'deal') {
      const other = await ctx.trx.selectFrom('ludy_meetings.meeting_link').select(['id', 'deal_id']).where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('deal_id', 'is not', null).executeTakeFirst();
      if (other) {
        // A deal that was deleted left its link behind (a deal has no foreign key): such a link is dropped, not a reason to refuse the new one. The dropped link's ids get their own names: a command's audit calls merge into one detail and a later field wins, so linkId and targetId are the new link's (#5933).
        if (await dealIsGone(ctx, other.deal_id as string)) {
          await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('id', '=', other.id).execute();
          ctx.audit({ meetingId: input.meetingId, droppedLinkId: other.id, droppedTargetId: other.deal_id, kind: 'deal', removed: true, reason: 'DEAL_DELETED' });
        } else {
          throw new DomainError('MEETING_HAS_DEAL', 409, 'This meeting is already linked to a deal; remove that link first');
        }
      }
    }

    if (input.kind === 'project') {
      const other = await ctx.trx.selectFrom('ludy_meetings.meeting_link').select(['id', 'project_id']).where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('project_id', 'is not', null).executeTakeFirst();
      if (other) {
        // A project the recorder can no longer open (deleted, or access lost; a project has no foreign key, so the link stayed): such a link is dropped, not a reason to refuse the new one.
        if (await projectIsGone(ctx, other.project_id as string)) {
          await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('id', '=', other.id).execute();
          ctx.audit({ meetingId: input.meetingId, droppedLinkId: other.id, droppedTargetId: other.project_id, kind: 'project', removed: true, reason: 'PROJECT_NOT_OPEN' });
        } else {
          throw new DomainError('MEETING_HAS_PROJECT', 409, 'This meeting is already linked to a project; remove that link first');
        }
      }
    }

    // ON CONFLICT DO NOTHING absorbs any residual unique-index race (23505) without aborting the transaction, so we can return the same link idempotently or throw 409 for a competing deal/project.
    const row = (await ctx.trx
      .insertInto('ludy_meetings.meeting_link')
      .values({ org_id: ctx.orgId, id: randomUUID(), meeting_id: input.meetingId, [column]: input.targetId, created_by: userId } as never)
      .onConflict((oc) => oc.doNothing())
      .returningAll()
      .executeTakeFirst()) as unknown as LinkRow | undefined;
    if (!row) {
      const existing = await ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where(column, '=', input.targetId)
        .executeTakeFirst();
      if (existing) return toLink(existing as unknown as LinkRow);
      if (input.kind === 'deal') {
        throw new DomainError('MEETING_HAS_DEAL', 409, 'This meeting is already linked to a deal; remove that link first');
      }
      if (input.kind === 'project') {
        throw new DomainError('MEETING_HAS_PROJECT', 409, 'This meeting is already linked to a project; remove that link first');
      }
      throw new DomainError('LINK_CONFLICT', 409, 'This meeting link was updated concurrently; retry');
    }
    // Ids only: the audit row names no title.
    ctx.audit({ meetingId: input.meetingId, linkId: row.id, kind: input.kind, targetId: input.targetId });
    return toLink(row);
  },
});

export const meetingLinkRemove = defineCommand({
  name: 'meetings.link.remove',
  input: zMeetingLinkRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingLinkRemoved> => {
    const userId = userOf(ctx.actor);
    await recordedMeeting(ctx, input.meetingId, userId);
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    await recordedMeeting(ctx, input.meetingId, userId);
    const row = await ctx.trx.selectFrom('ludy_meetings.meeting_link').selectAll().where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('id', '=', input.linkId).executeTakeFirst();
    if (!row) throw new DomainError('LINK_NOT_FOUND', 404, 'Link not found');
    await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('id', '=', input.linkId).execute();
    const removed = toLink(row as unknown as LinkRow);
    // Removing a link is audited (L1): who, which meeting, which target (ids only).
    ctx.audit({ meetingId: input.meetingId, linkId: input.linkId, kind: removed.kind, targetId: removed.targetId, removed: true });
    return { meetingId: input.meetingId, linkId: input.linkId, removed: true };
  },
});

// The links of one meeting: its readers see them all, anyone else sees none (the table's policy).
export const meetingLinkList = defineQuery({
  name: 'meetings.link.list',
  input: zMeetingRef,
  access: READERS,
  handler: async (ctx: QueryContext, input): Promise<MeetingLink[]> => {
    const rows = await ctx.trx.selectFrom('ludy_meetings.meeting_link').selectAll().where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).orderBy('created_at').orderBy('id').execute();
    const links = rows as unknown as LinkRow[];
    // Names for display. A party is read under the caller's own policies. A calendar event title is shared on purpose with every reader of this meeting: the recorder
    // linked their own event (link.add takes no other), and the meeting's readers are the people the recorder chose.
    const partyIds = links.flatMap((l) => (l.party_id ? [l.party_id] : []));
    const eventIds = links.flatMap((l) => (l.calendar_event_id ? [l.calendar_event_id] : []));
    const parties = partyIds.length ? await ctx.trx.selectFrom('ludy_kernel.party').select(['id', 'name']).where('org_id', '=', ctx.orgId).where('id', 'in', partyIds).execute() : [];
    const events = eventIds.length ? await ctx.trx.selectFrom('ludy_kernel.calendar_event').select(['id', 'title']).where('org_id', '=', ctx.orgId).where('id', 'in', eventIds).execute() : [];
    const names = new Map<string, string | null>([...parties.map((p) => [p.id, p.name] as const), ...events.map((e) => [e.id, e.title] as const)]);
    return links.map((l) => toLink(l, names.get((l.party_id ?? l.calendar_event_id) ?? '') ?? null));
  },
});

// For some meetings the caller reads: how many decisions of the published minutes each holds and how many published action items are still open (the same open-items read as the series and the week's card, so
// the cards agree). Counts only: no decision and no item text. Read under the caller's own row security (a published result is read by the readers of its meeting); `ids` are meetings the caller already reads.
async function publishedCountsOf(ctx: QueryContext, ids: readonly string[]): Promise<Map<string, { decisions: number; openItems: number }>> {
  const out = new Map<string, { decisions: number; openItems: number }>();
  if (ids.length === 0) return out;
  const results = await ctx.trx.selectFrom('ludy_meetings.meeting_result').select(['meeting_id', 'decisions']).where('org_id', '=', ctx.orgId).where('stage', '=', 'published').where('meeting_id', 'in', [...ids]).execute();
  const decisionsOf = new Map(results.map((r) => [r.meeting_id, (Array.isArray(r.decisions) ? (r.decisions as unknown[]) : []).filter((d): d is string => typeof d === 'string' && d.trim() !== '').length] as const));
  const openByMeeting = await openItemsOfBatch(ctx.trx, ctx.orgId, [...ids]);
  for (const id of ids) out.set(id, { decisions: decisionsOf.get(id) ?? 0, openItems: (openByMeeting.get(id) ?? []).length });
  return out;
}

// The meetings linked to one party, deal or calendar event, as the caller may read them. The join runs under the policies of both tables, so a meeting the
// caller does not read (attendees-only, someone else's) is not a row here, and neither is its title.
export const meetingsOfTarget = defineQuery({
  name: 'meetings.link.by_target',
  input: zMeetingsOfTargetInput,
  access: READERS,
  handler: async (ctx: QueryContext, input): Promise<MeetingOfTarget[]> => {
    const userId = userOf(ctx.actor);
    const column = COLUMN[input.kind];
    // A target the caller cannot read (or whose module is off/forbidden) lists nothing, so probing targetIds never confirms linked meetings (#10069).
    if (!(await targetReadable(ctx, input.kind, input.targetId, userId))) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select(['l.id as link_id', 'm.id as meeting_id', 'm.title', 'm.started_at', 'm.status', 'm.visibility', 'm.recorder_user_id'])
      .where('l.org_id', '=', ctx.orgId)
      .where(`l.${column}`, '=', input.targetId)
      // A meeting past its text date is gone from its day, not from the nightly job's run (#2579).
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(new Date()))]))
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(input.limit ?? MEETING_LINK_PAGE)
      .execute();
    // The card's two counts (L47, as the project card shows them): how many decisions are published and how many published action items are still open, so a contact's or a deal's panel says what was agreed and what is
    // still open without opening each meeting. Counts only; a meeting the caller does not read is no row here, so it has no count either.
    const counts = await publishedCountsOf(ctx, rows.map((r) => r.meeting_id));
    return rows.map((r) => ({
      linkId: r.link_id,
      meetingId: r.meeting_id,
      title: r.title,
      startedAt: r.started_at ? new Date(r.started_at).toISOString() : null,
      status: r.status as MeetingStatus,
      visibility: r.visibility as MeetingVisibility,
      recorderUserId: r.recorder_user_id,
      decisions: counts.get(r.meeting_id)?.decisions ?? 0,
      openItems: counts.get(r.meeting_id)?.openItems ?? 0,
    }));
  },
});

// The card of a project's meetings (#5887): the meetings linked to the project that the caller may read (the join runs under the policies of both tables, as meetingsOfTarget does, so a meeting the
// caller does not read is not a row and neither is its title), newest first, each with the number of its published decisions and of its published action items still open (the same open-items read
// as the series and the week's card, so the three agree). Counts and a title: no decision and no item text. A meeting past its text date is gone from its day. Nothing is written or audited.
export const meetingLinkProjectCard = defineQuery({
  name: 'meetings.link.project_card',
  input: zProjectMeetingsInput,
  access: READERS,
  handler: async (ctx: QueryContext, input): Promise<ProjectMeeting[]> => {
    // A project the caller cannot open has no card (see projectIsOpen).
    if (!(await projectIsOpen(ctx, input.projectId))) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      // The day is the one the order uses: a meeting with no start time shows the day it was made (#7516).
      .select(['m.id as meeting_id', 'm.title', sql<Date | string>`coalesce(m.started_at, m.created_at)`.as('started_at'), 'm.visibility'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.project_id', '=', input.projectId)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', vnDay(new Date()))]))
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(PROJECT_MEETINGS_MAX)
      .execute();
    if (rows.length === 0) return [];
    const counts = await publishedCountsOf(ctx, rows.map((r) => r.meeting_id));
    return rows.map((r) => ({
      meetingId: r.meeting_id,
      title: r.title,
      startedAt: new Date(r.started_at).toISOString(),
      visibility: r.visibility as MeetingVisibility,
      decisions: counts.get(r.meeting_id)?.decisions ?? 0,
      openItems: counts.get(r.meeting_id)?.openItems ?? 0,
    }));
  },
});

// How many times a folded name stands in a folded body (both wrapped in single spaces), as a whole phrase. A repeat right after a mention counts: the space that ends one
// mention may start the next.
function mentionsOf(body: string, name: string): number {
  if (name.length < 3) return 0;
  const needle = ` ${name} `;
  let count = 0;
  for (let at = body.indexOf(needle); at >= 0; at = body.indexOf(needle, at + needle.length - 1)) count += 1;
  return count;
}
const TRANSCRIPT_SCAN_MAX = 400_000;
const PARTY_SCAN_MAX = 500;

type NamedSuggestion = {
  parties: { partyId: string; name: string; mentions: number }[];
  deals: { dealId: string; title: string; partyId: string; partyName: string }[];
};

// What the recorder's transcript names (L1, #2587): the contacts whose name it says and the deals whose title it says. Empty when there is no transcript text.
async function namedByTranscript(ctx: QueryContext, meetingId: string, linkedParties: readonly string[], hasDeal: boolean): Promise<NamedSuggestion> {
  const none: NamedSuggestion = { parties: [], deals: [] };
  // One stage, the recorder's working draft while one exists, else the published lines (#4910): not the shared text and a newer draft of it read together.
  const stage = await readingStage(ctx.trx, ctx.orgId, meetingId);
  const segments = await ctx.trx.selectFrom('ludy_meetings.transcript_segment').select('text').where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('stage', '=', stage).orderBy('start_seconds').orderBy('id').execute();
  const raw = sliceUtf16Safe(segments.map((r) => r.text).join(' '), TRANSCRIPT_SCAN_MAX);
  if (raw.trim() === '') return none;
  // One fold for the transcript and the names alike (the search's own, in SQL), so a name and the text are always read the same way.
  const folded = await sql<{ body: string }>`SELECT ludy_kernel.search_fold(${raw}) AS body`.execute(ctx.trx);
  const body = ` ${folded.rows[0]?.body ?? ''} `;
  if (body.trim() === '') return none;

  // Contacts: the folded name, as a whole phrase, of at least three characters, not yet linked. The kernel party table is read under the recorder's own policies.
  const { rows } = await sql<{ id: string; name: string; folded: string }>`
    SELECT p.id, p.name, f.folded FROM ludy_kernel.party p
    CROSS JOIN LATERAL (SELECT ludy_kernel.search_fold(p.name) AS folded) f
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND p.erased_at IS NULL AND p.id <> ALL(${linkedParties}::uuid[])
      AND pg_catalog.length(f.folded) >= 3 AND pg_catalog.strpos(${body}, ' ' || f.folded || ' ') > 0
    ORDER BY p.id LIMIT ${PARTY_SCAN_MAX}`.execute(ctx.trx);
  const parties = rows
    .map((r) => ({ partyId: r.id, name: r.name, mentions: mentionsOf(body, r.folded) }))
    .filter((p) => p.mentions > 0)
    .sort((a, b) => b.mentions - a.mentions || a.name.localeCompare(b.name))
    .slice(0, MEETING_LINK_SUGGEST_MAX);

  // Deals: of the suggested and the linked contacts, by title; a meeting holds one deal, so none is suggested once it has one. The CRM module answers as the caller.
  type DealView = { id: string; title: string; partyId: string; partyName: string; stageKind: string };
  const open: DealView[] = [];
  if (!hasDeal) {
    for (const partyId of [...new Set([...linkedParties, ...parties.map((p) => p.partyId)])].slice(0, 10)) {
      let answer;
      try {
        answer = await ctx.query<DealView[]>('crm.party.deals', { partyId });
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') break;
        if (error instanceof DomainError && error.code === 'FORBIDDEN') continue;
        throw error;
      }
      if (answer.status !== 'ok') break;
      open.push(...answer.value.filter((d) => d.stageKind === 'open'));
    }
  }
  const deals: NamedSuggestion['deals'] = [];
  if (open.length > 0) {
    const titles = await sql<{ i: string; folded: string }>`
      SELECT t.i::text AS i, ludy_kernel.search_fold(t.title) AS folded FROM unnest(${open.map((d) => d.title)}::text[]) WITH ORDINALITY AS t(title, i)`.execute(ctx.trx);
    for (const row of titles.rows) {
      const d = open[Number(row.i) - 1];
      if (d && mentionsOf(body, row.folded) > 0) deals.push({ dealId: d.id, title: d.title, partyId: d.partyId, partyName: d.partyName });
    }
  }
  return { parties, deals };
}

// The contacts (and their open deals) whose email is among the invitees of the calendar event this meeting is linked to (#6057): a deterministic match of the invitees' keyed
// email hashes, which the CRM module resolves for the pre-meeting brief (crm.contact.meeting_facts). It is asked as the caller, so the CRM's own read rules decide: a member who
// cannot read the CRM, or a deployment or org without it, gets none, and the transcript part still answers. It needs no transcript and no model.
async function invitedContacts(ctx: QueryContext, meetingId: string): Promise<MeetingFactsContact[]> {
  try {
    const answer = await ctx.query<MeetingFactsOutput>('crm.contact.meeting_facts', { targetKind: 'meeting', targetId: meetingId, includeLinked: false });
    return answer.status === 'ok' ? answer.value.contacts : [];
  } catch (error: unknown) {
    if (error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF')) return [];
    throw error;
  }
}

// Vy's suggestion (L1, #2587), for the recorder only: the contacts the calendar invitees name (#6057, no transcript needed), then the contacts whose name the transcript says and the deals (of those contacts and of the linked ones) whose title it
// says, each with how often. It is TAINTED (the transcript is what people said, and the matching is a plain reading of it) and it reads only: nothing is linked
// here, and a contact or deal already linked is left out. The recorder links with a click on meetings.link.add, which checks the target again. It calls no model, so the
// AI budget meter has nothing to meter and the core works with AI off. The transcript is read under the recorder's own policies and audited like its own read.
export const meetingLinkSuggest = defineQuery({
  name: 'meetings.link.suggest',
  input: zMeetingRef,
  access: READERS,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: QueryContext, input): Promise<MeetingLinkSuggested> => {
    const userId = userOf(ctx.actor);
    // The text-retention gate, as for every other read of a meeting's text: past its day the transcript is gone from the meeting, so nothing is derived from it.
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder gets suggestions');
    const none: MeetingLinkSuggested = { tainted: true, ai: 'off', parties: [], deals: [] };
    const linked = await ctx.trx.selectFrom('ludy_meetings.meeting_link').select(['party_id', 'deal_id']).where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).execute();
    const linkedParties = linked.flatMap((l) => (l.party_id ? [l.party_id] : []));
    const hasDeal = linked.some((l) => l.deal_id !== null);

    const named = await namedByTranscript(ctx, input.meetingId, linkedParties, hasDeal);
    // The invitees' contacts first (a contact or deal already linked is left out), each with how often the transcript also names it.
    // The open deals of an invited contact are offered whether or not the contact is linked yet (the natural first click is the contact; #7441), so they come from every invited contact; only the contacts
    // themselves are left out once linked.
    const invitedAll = await invitedContacts(ctx, input.meetingId);
    const invited = invitedAll.filter((c) => !linkedParties.includes(c.partyId));
    const mentionsBy = new Map(named.parties.map((p) => [p.partyId, p.mentions]));
    const parties: MeetingLinkSuggested['parties'] = [
      ...invited.map((c) => ({ partyId: c.partyId, name: c.contactName, mentions: mentionsBy.get(c.partyId) ?? 0, invited: true })),
      ...named.parties.filter((p) => !invited.some((c) => c.partyId === p.partyId)).map((p) => ({ ...p, invited: false })),
    ].slice(0, MEETING_LINK_SUGGEST_MAX);
    // A meeting holds one deal, so none is suggested once it has one.
    const deals: MeetingLinkSuggested['deals'] = [];
    if (!hasDeal) {
      for (const c of invitedAll) {
        for (const d of c.deals) {
          // One deal once, even when two invited contacts both lead to it.
          if (!deals.some((x) => x.dealId === d.dealId)) deals.push({ dealId: d.dealId, title: d.title, partyId: c.partyId, partyName: c.contactName, invited: true });
        }
      }
      for (const d of named.deals) {
        if (!deals.some((x) => x.dealId === d.dealId)) deals.push({ ...d, invited: false });
      }
    }
    if (parties.length === 0 && deals.length === 0) return none;
    return { tainted: true, ai: 'off', parties, deals: deals.slice(0, MEETING_LINK_SUGGEST_MAX) };
  },
});

// Bounded, least-privilege picker targets for Chrome Extension and Ludy Desktop pre-tagging (#8723, ADR-0047 point 10):
// up to 20 active readable projects (via narrow id+name Projects query) and up to 20 customers (ludy_kernel.party) previously
// linked on this calling member's own non-expired recorded meetings, re-checked under caller RLS (id+name only, zero PII directory).
export const meetingLinkTargets = defineQuery({
  name: 'meetings.meeting.link_targets',
  input: zMeetingLinkTargetsInput,
  access: READERS,
  sensitive: true,
  extension: { scope: 'meetings' },
  handler: async (ctx: QueryContext): Promise<MeetingLinkTargets> => {
    const userId = userOf(ctx.actor);
    const projects: MeetingLinkTargets['projects'] = [];
    try {
      const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.extension_link_targets', {});
      if (answer.status === 'ok') {
        for (const p of answer.value) {
          const name = sliceUtf16Safe(p.name.trim(), 200);
          if (name === '') continue;
          projects.push({ id: p.id, name });
          if (projects.length >= MEETING_LINK_TARGETS_MAX) break;
        }
      }
    } catch (error: unknown) {
      if (!isModuleOffOrForbidden(error)) {
        throw error;
      }
    }

    const today = vnDay(new Date());
    const { rows: partyRows } = await sql<{ id: string; name: string }>`
      SELECT p.id, p.name
      FROM ludy_meetings.meeting_link l
      JOIN ludy_meetings.meeting m
        ON m.org_id = l.org_id AND m.id = l.meeting_id
      JOIN ludy_kernel.party p
        ON p.org_id = l.org_id AND p.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.party_id IS NOT NULL
        AND m.recorder_user_id = ${userId}::uuid
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${today}::date)
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
      GROUP BY p.id, p.name
      ORDER BY max(coalesce(m.started_at, m.created_at)) DESC, p.id DESC
      LIMIT ${MEETING_LINK_TARGETS_MAX}`.execute(ctx.trx);

    const parties: MeetingLinkTargets['parties'] = [];
    for (const r of partyRows) {
      const name = sliceUtf16Safe(r.name.trim(), 200);
      if (name === '') continue;
      parties.push({ id: r.id, name });
    }

    return zMeetingLinkTargets.parse({ projects, parties });
  },
});

export const linkCommands = [meetingLinkAdd, meetingLinkRemove];
export const linkQueries = [meetingLinkList, meetingsOfTarget, meetingLinkProjectCard, meetingLinkSuggest, meetingLinkTargets];
