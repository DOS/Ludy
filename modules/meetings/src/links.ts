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
  SERIES_TASK_STATUSES,
  TRANSCRIPT_SEGMENTS_MAX,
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
import { clockNow, lockMeeting, openMeeting, stripUnsafeUnicode } from './transcript.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
export const MEETING_LINK_LIST_MAX = 200;
export const MEETING_LINK_DEAL_UNNEST_MAX = 200;
export const MEETING_LINK_TARGETS_PARTY_SCAN_MAX = MEETING_LINK_TARGETS_MAX * 3;
export const TRANSCRIPT_SCAN_MAX = 400_000;
const PARTY_SCAN_MAX = 500;

function normalizeId(id: string): string {
  return id.trim().toLowerCase();
}

/** Converts a DB timestamp (`Date`, ISO string, or finite epoch ms) to ISO 8601, returning `null` on missing or invalid values without throwing `RangeError`. */
export function safeOptionalIsoTimestamp(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? raw.toISOString() : null;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const parsed = new Date(raw);
    const ms = parsed.getTime();
    return Number.isFinite(ms) ? parsed.toISOString() : null;
  }
  return null;
}

/** Converts a DB timestamp to ISO 8601 without throwing `RangeError`, falling back to empty string when invalid. */
export function safeIsoTimestamp(raw: unknown): string {
  return safeOptionalIsoTimestamp(raw) ?? '';
}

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
    createdAt: safeIsoTimestamp(row.created_at),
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
  const meeting = await openMeeting(ctx.trx, ctx.orgId, normalizeId(meetingId), clockNow(ctx));
  if (normalizeId(meeting.recorder_user_id) !== normalizeId(userId)) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can change its links');
  }
}

const targetMissing = () => new DomainError('LINK_TARGET_NOT_FOUND', 404, 'The party, deal, project or calendar event to link was not found');

// The target exists and the caller may read it: a party by the caller's own read (its policy decides), a calendar event only the caller's own and of kind manual or
// booking (a synced busy block is deleted and rewritten by every calendar sync, and would take the link with it), a deal by the CRM module's query and a project by the Projects module's query
// (as the caller: the project's own policies and role rules decide, so a project the caller cannot open is not found).
async function checkTarget(ctx: CommandContext, kind: MeetingLinkKind, targetId: string, userId: string): Promise<void> {
  const normalizedTargetId = normalizeId(targetId);
  if (kind === 'party') {
    const found = await ctx.trx.selectFrom('ludy_kernel.party').select('id').where('org_id', '=', ctx.orgId).where('id', '=', normalizedTargetId).where('erased_at', 'is', null).where('duplicate_of', 'is', null).executeTakeFirst();
    if (!found) throw targetMissing();
    return;
  }
  if (kind === 'calendar_event') {
    const found = await ctx.trx.selectFrom('ludy_kernel.calendar_event').select('id').where('org_id', '=', ctx.orgId).where('id', '=', normalizedTargetId).where('status', '=', 'active').where('user_id', '=', userId).where('kind', 'in', ['manual', 'booking']).executeTakeFirst();
    if (!found) throw targetMissing();
    return;
  }
  if (kind === 'project') {
    let found;
    try {
      found = await ctx.query<{ id: string }>('projects.project.get', { id: normalizedTargetId });
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        if (error.code === 'PROJECT_NOT_FOUND' || error.code === 'NOT_FOUND') throw targetMissing();
        if (error.code === 'MODULE_OFF') {
          throw new DomainError('PROJECT_LINK_UNAVAILABLE', 400, 'This deployment has no Projects module, so a meeting cannot be linked to a project');
        }
      }
      throw error;
    }
    if (found.status === 'not_installed') {
      throw new DomainError('PROJECT_LINK_UNAVAILABLE', 400, 'This deployment has no Projects module, so a meeting cannot be linked to a project');
    }
    return;
  }
  let answer;
  try {
    answer = await ctx.query<{ id: string }>('crm.deal.get', { dealId: normalizedTargetId });
  } catch (error: unknown) {
    if (error instanceof DomainError) {
      if (error.code === 'DEAL_NOT_FOUND' || error.code === 'NOT_FOUND') throw targetMissing();
      if (error.code === 'MODULE_OFF') {
        throw new DomainError('DEAL_LINK_UNAVAILABLE', 400, 'This deployment has no CRM module, so a meeting cannot be linked to a deal');
      }
    }
    throw error;
  }
  if (answer.status === 'not_installed') {
    throw new DomainError('DEAL_LINK_UNAVAILABLE', 400, 'This deployment has no CRM module, so a meeting cannot be linked to a deal');
  }
}

// Whether a deal is gone: the CRM module answers that it does not have it. Any other answer (found, no CRM, another error) is not "gone".
async function dealIsGone(ctx: CommandContext, dealId: string): Promise<boolean> {
  try {
    await ctx.query('crm.deal.get', { dealId: normalizeId(dealId) });
    return false;
  } catch (error: unknown) {
    return error instanceof DomainError && (error.code === 'DEAL_NOT_FOUND' || error.code === 'NOT_FOUND');
  }
}

// Whether the recorder can no longer open a project: the Projects module answers that it does not have it, as the recorder. That is a project deleted or one the recorder lost access to (the module does not
// say which), so it is named as that and never as a deletion. Any other answer (found, no Projects module, another error) is not "gone".
async function projectIsGone(ctx: CommandContext, projectId: string): Promise<boolean> {
  try {
    await ctx.query('projects.project.get', { id: normalizeId(projectId) });
    return false;
  } catch (error: unknown) {
    return error instanceof DomainError && (error.code === 'PROJECT_NOT_FOUND' || error.code === 'NOT_FOUND');
  }
}

// Whether the caller may open a project, for a read that must say nothing about a project they cannot open (a private project of others, one that is gone, a deployment without Projects): it is the same
// answer as for a project with no meetings, so a read never confirms that a project exists or which meetings are linked to it. It asks for the one title (projects.project.titles, the same row
// security and the same template rule as projects.project.get) and not for the whole project (its owner's profile, its goals), which this read never uses (#7517).
export async function projectIsOpen(ctx: QueryContext, projectId: string): Promise<boolean> {
  const normalizedId = normalizeId(projectId);
  try {
    const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.titles', { projectIds: [normalizedId] });
    return answer.status === 'ok' && answer.value.some((p) => normalizeId(p.id) === normalizedId);
  } catch (error: unknown) {
    if (isModuleOffOrForbidden(error)) return false;
    throw error;
  }
}

// Whether the caller may read a link target before listing meetings linked to it (#10069):
// returns false (so by_target answers []) whenever the target is missing, erased, merged, owned by another member,
// hidden by RLS, or its owning module is uninstalled, disabled, or forbidden.
async function targetReadable(ctx: QueryContext, kind: MeetingLinkKind, targetId: string, userId: string): Promise<boolean> {
  const normalizedId = normalizeId(targetId);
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
    return answer.status === 'ok' && answer.value.some((d) => normalizeId(d.id) === normalizedId);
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
  target: (input) => ({ type: 'meetings.meeting', id: normalizeId(input.meetingId) }),
  handler: async (ctx, input): Promise<MeetingLink> => {
    const userId = userOf(ctx.actor);
    const meetingId = normalizeId(input.meetingId);
    const targetId = normalizeId(input.targetId);
    await recordedMeeting(ctx, meetingId, userId);
    await checkTarget(ctx, input.kind, targetId, userId);

    // Serialize link writes per meeting. Single-slot deal/project links may drop a stale link, so acquire lockDyBundleMeeting('write') strictly BEFORE lockMeeting (Lock DAG in followup-erase.ts).
    if (input.kind === 'deal' || input.kind === 'project') {
      await lockDyBundleMeeting(ctx.trx, ctx.orgId, meetingId, 'write');
    }
    await lockMeeting(ctx.trx, ctx.orgId, meetingId);
    await recordedMeeting(ctx, meetingId, userId);
    await checkTarget(ctx, input.kind, targetId, userId);

    const column = COLUMN[input.kind];
    const same = await ctx.trx.selectFrom('ludy_meetings.meeting_link').selectAll().where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where(column, '=', targetId).executeTakeFirst();
    // The same link again is the same link: nothing is written or audited twice.
    if (same) return toLink(same as unknown as LinkRow);
    if (input.kind === 'deal') {
      const other = await ctx.trx.selectFrom('ludy_meetings.meeting_link').select(['id', 'deal_id']).where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('deal_id', 'is not', null).executeTakeFirst();
      if (other) {
        // A deal that was deleted left its link behind (a deal has no foreign key): such a link is dropped, not a reason to refuse the new one. The dropped link's ids get their own names: a command's audit calls merge into one detail and a later field wins, so linkId and targetId are the new link's (#5933).
        if (await dealIsGone(ctx, other.deal_id as string)) {
          await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('id', '=', other.id).execute();
          ctx.audit({ meetingId, droppedLinkId: other.id, droppedTargetId: other.deal_id, kind: 'deal', removed: true, reason: 'DEAL_DELETED' });
        } else {
          throw new DomainError('MEETING_HAS_DEAL', 409, 'This meeting is already linked to a deal; remove that link first');
        }
      }
    }

    if (input.kind === 'project') {
      const other = await ctx.trx.selectFrom('ludy_meetings.meeting_link').select(['id', 'project_id']).where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('project_id', 'is not', null).executeTakeFirst();
      if (other) {
        // A project the recorder can no longer open (deleted, or access lost; a project has no foreign key, so the link stayed): such a link is dropped, not a reason to refuse the new one.
        if (await projectIsGone(ctx, other.project_id as string)) {
          await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('id', '=', other.id).execute();
          ctx.audit({ meetingId, droppedLinkId: other.id, droppedTargetId: other.project_id, kind: 'project', removed: true, reason: 'PROJECT_NOT_OPEN' });
        } else {
          throw new DomainError('MEETING_HAS_PROJECT', 409, 'This meeting is already linked to a project; remove that link first');
        }
      }
    }

    // ON CONFLICT DO NOTHING absorbs any residual unique-index race (23505) without aborting the transaction, so we can return the same link idempotently or throw 409 for a competing deal/project.
    const row = (await ctx.trx
      .insertInto('ludy_meetings.meeting_link')
      .values({ org_id: ctx.orgId, id: randomUUID(), meeting_id: meetingId, [column]: targetId, created_by: userId } as never)
      .onConflict((oc) => oc.doNothing())
      .returningAll()
      .executeTakeFirst()) as unknown as LinkRow | undefined;
    if (!row) {
      const existing = await ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', meetingId)
        .where(column, '=', targetId)
        .executeTakeFirst();
      if (existing) return toLink(existing as unknown as LinkRow);
      if (input.kind === 'deal') {
        throw new DomainError('MEETING_HAS_DEAL', 409, 'This meeting is already linked to a deal; remove that link first');
      }
      if (input.kind === 'project') {
        throw new DomainError('MEETING_HAS_PROJECT', 409, 'This meeting is already linked to a project; remove that link first');
      }
      throw new DomainError('CONFLICT', 409, 'This meeting link was updated concurrently; retry');
    }
    // Ids only: the audit row names no title.
    ctx.audit({ meetingId, linkId: row.id, kind: input.kind, targetId });
    return toLink(row);
  },
});

export const meetingLinkRemove = defineCommand({
  name: 'meetings.link.remove',
  input: zMeetingLinkRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: normalizeId(input.meetingId) }),
  handler: async (ctx, input): Promise<MeetingLinkRemoved> => {
    const userId = userOf(ctx.actor);
    const meetingId = normalizeId(input.meetingId);
    const linkId = normalizeId(input.linkId);
    await recordedMeeting(ctx, meetingId, userId);
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, meetingId, 'write');
    await lockMeeting(ctx.trx, ctx.orgId, meetingId);
    await recordedMeeting(ctx, meetingId, userId);
    const row = await ctx.trx.selectFrom('ludy_meetings.meeting_link').selectAll().where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('id', '=', linkId).executeTakeFirst();
    if (!row) throw new DomainError('LINK_NOT_FOUND', 404, 'Link not found');
    await ctx.trx.deleteFrom('ludy_meetings.meeting_link').where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('id', '=', linkId).execute();
    const removed = toLink(row as unknown as LinkRow);
    // Removing a link is audited (L1): who, which meeting, which target (ids only).
    ctx.audit({ meetingId, linkId, kind: removed.kind, targetId: removed.targetId, removed: true });
    return { meetingId, linkId, removed: true };
  },
});

// The links of one meeting: its readers see them all while the meeting is within text retention; non-readers or expired meetings see none.
export const meetingLinkList = defineQuery({
  name: 'meetings.link.list',
  input: zMeetingRef,
  access: READERS,
  handler: async (ctx: QueryContext, input): Promise<MeetingLink[]> => {
    const meetingId = normalizeId(input.meetingId);
    try {
      await openMeeting(ctx.trx, ctx.orgId, meetingId, clockNow(ctx));
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') return [];
      throw error;
    }
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(MEETING_LINK_LIST_MAX)
      .execute();
    const links = rows as unknown as LinkRow[];
    // Names for display. A party is read under the caller's own policies and PDPL/duplicate filters so erased or merged contacts never leak names.
    // A calendar event title is shared on purpose with every reader of this meeting: the recorder linked their own event (link.add takes no other),
    // and the meeting's readers are the people the recorder chose.
    const partyIds = [...new Set(links.flatMap((l) => (l.party_id ? [normalizeId(l.party_id)] : [])))];
    const eventIds = [...new Set(links.flatMap((l) => (l.calendar_event_id ? [normalizeId(l.calendar_event_id)] : [])))];
    const parties = partyIds.length
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'name'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', partyIds)
          .where('erased_at', 'is', null)
          .where('duplicate_of', 'is', null)
          .execute()
      : [];
    const events = eventIds.length
      ? await ctx.trx.selectFrom('ludy_kernel.calendar_event').select(['id', 'title']).where('org_id', '=', ctx.orgId).where('id', 'in', eventIds).execute()
      : [];
    const names = new Map<string, string | null>([
      ...parties.map((p) => [normalizeId(p.id), p.name] as const),
      ...events.map((e) => [normalizeId(e.id), e.title] as const),
    ]);
    return links.map((l) => {
      const lookupId = l.party_id ?? l.calendar_event_id;
      return toLink(l, lookupId ? (names.get(normalizeId(lookupId)) ?? null) : null);
    });
  },
});

// For some meetings the caller reads: how many decisions of the published minutes each holds and how many published action items are still open (the same open-items read as the series and the week's card, so
// the cards agree). Counts only: no decision and no item text. Read under the caller's own row security (a published result is read by the readers of its meeting); `ids` are meetings the caller already reads.
async function publishedCountsOf(ctx: QueryContext, ids: readonly string[]): Promise<Map<string, { decisions: number; openItems: number }>> {
  const out = new Map<string, { decisions: number; openItems: number }>();
  const normalizedIds = [...new Set(ids.map(normalizeId).filter((id) => id !== ''))];
  if (normalizedIds.length === 0) return out;
  const results = await ctx.trx.selectFrom('ludy_meetings.meeting_result').select(['meeting_id', 'decisions']).where('org_id', '=', ctx.orgId).where('stage', '=', 'published').where('meeting_id', 'in', normalizedIds).execute();
  const decisionsOf = new Map(
    results.map((r) => [
      normalizeId(r.meeting_id),
      (Array.isArray(r.decisions) ? (r.decisions as unknown[]) : []).filter((d): d is string => typeof d === 'string' && d.trim() !== '').length,
    ] as const),
  );
  const openByMeeting = await openItemsOfBatch(ctx.trx, ctx.orgId, normalizedIds);
  const openCountById = new Map<string, number>();
  for (const [k, items] of openByMeeting) {
    openCountById.set(normalizeId(k), items.length);
  }
  for (const id of normalizedIds) out.set(id, { decisions: decisionsOf.get(id) ?? 0, openItems: openCountById.get(id) ?? 0 });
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
    const targetId = normalizeId(input.targetId);
    const column = COLUMN[input.kind];
    // A target the caller cannot read (or whose module is off/forbidden) lists nothing, so probing targetIds never confirms linked meetings (#10069).
    if (!(await targetReadable(ctx, input.kind, targetId, userId))) return [];
    const today = vnDay(clockNow(ctx));
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select([
        'l.id as link_id',
        'm.id as meeting_id',
        'm.title',
        'm.started_at',
        'm.status',
        'm.visibility',
        'm.recorder_user_id',
        sql<string>`pg_catalog.to_char((coalesce(m.started_at, m.created_at)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('sort_at'),
      ])
      .where('l.org_id', '=', ctx.orgId)
      .where(`l.${column}`, '=', targetId)
      // A meeting past its text date is gone from its day, not from the nightly job's run (#2579).
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]))
      // Only the meetings with an open item (#12260): a published item, not dismissed, whose task is absent or still in a status the cards list as open: the predicate of `readOpenItems`, in this transaction (the
      // caller's own context, so a task the caller may not read has no visible status and keeps its item open, as the card shows it). It is one more AND, so it can only drop rows from the answer.
      .$if(input.onlyOpenItems === true, (qb) =>
        qb.where(
          sql<boolean>`EXISTS (
            SELECT 1
            FROM "ludy_meetings"."action_item" AS "oi"
            LEFT JOIN "ludy_kernel"."task" AS "ot" ON ot.org_id = oi.org_id AND ot.id = oi.task_id
            WHERE oi.org_id = l.org_id
              AND oi.meeting_id = m.id
              AND oi.stage = 'published'
              AND oi.status <> 'dismissed'
              AND (ot.status IS NULL OR ot.status = ANY(${sql.val([...SERIES_TASK_STATUSES])}::text[]))
          )`,
        ),
      )
      // Keyset paging (#9579): the rows strictly after `before` in (the meeting's day, the link id) descending. Both filters above and the row policies hold on every page, so an unreadable meeting is
      // never a row and never shortens a page; the order is total because a link id is unique.
      .$if(input.keyset?.before !== undefined, (qb) => {
        const before = input.keyset?.before as { at: string; linkId: string };
        return qb.where(sql<boolean>`(coalesce(m.started_at, m.created_at), l.id) < (${before.at}::timestamptz, ${normalizeId(before.linkId)}::uuid)`);
      })
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy(input.keyset === undefined ? 'm.id' : 'l.id', 'desc')
      .limit(input.limit ?? MEETING_LINK_PAGE)
      .execute();
    // The card's two counts (L47, as the project card shows them): how many decisions are published and how many published action items are still open, so a contact's or a deal's panel says what was agreed and what is
    // still open without opening each meeting. Counts only; a meeting the caller does not read is no row here, so it has no count either.
    const counts = await publishedCountsOf(ctx, rows.map((r) => r.meeting_id));
    return rows.map((r) => {
      const count = counts.get(normalizeId(r.meeting_id));
      return {
        linkId: r.link_id,
        meetingId: r.meeting_id,
        title: r.title,
        startedAt: safeOptionalIsoTimestamp(r.started_at),
        status: r.status as MeetingStatus,
        visibility: r.visibility as MeetingVisibility,
        recorderUserId: r.recorder_user_id,
        decisions: count?.decisions ?? 0,
        openItems: count?.openItems ?? 0,
        ...(input.keyset === undefined ? {} : { sortAt: r.sort_at }),
      };
    });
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
    const projectId = normalizeId(input.projectId);
    // A project the caller cannot open has no card (see projectIsOpen).
    if (!(await projectIsOpen(ctx, projectId))) return [];
    const today = vnDay(clockNow(ctx));
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      // The day is the one the order uses: a meeting with no start time shows the day it was made (#7516).
      .select(['m.id as meeting_id', 'm.title', sql<Date | string>`coalesce(m.started_at, m.created_at)`.as('started_at'), 'm.visibility'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.project_id', '=', projectId)
      .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]))
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(PROJECT_MEETINGS_MAX)
      .execute();
    if (rows.length === 0) return [];
    const counts = await publishedCountsOf(ctx, rows.map((r) => r.meeting_id));
    return rows.map((r) => {
      const count = counts.get(normalizeId(r.meeting_id));
      return {
        meetingId: r.meeting_id,
        title: r.title,
        startedAt: safeOptionalIsoTimestamp(r.started_at),
        visibility: r.visibility as MeetingVisibility,
        decisions: count?.decisions ?? 0,
        openItems: count?.openItems ?? 0,
      };
    });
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

/** Builds a space-joined transcript scan buffer incrementally up to `maxUnits` UTF-16 code units without bisecting surrogate pairs or allocating unbounded joins. */
export function buildBoundedTranscriptScan(segments: readonly { text: string }[], maxUnits = TRANSCRIPT_SCAN_MAX): string {
  if (maxUnits <= 0 || segments.length === 0) return '';
  const chunks: string[] = [];
  let len = 0;
  for (const seg of segments) {
    if (len >= maxUnits) break;
    const text = typeof seg.text === 'string' ? seg.text : '';
    if (chunks.length > 0) {
      if (len + 1 >= maxUnits) break;
      chunks.push(' ');
      len += 1;
    }
    const remaining = maxUnits - len;
    if (text.length <= remaining) {
      chunks.push(text);
      len += text.length;
    } else {
      chunks.push(sliceUtf16Safe(text, remaining));
      len = maxUnits;
      break;
    }
  }
  return chunks.join('');
}

type NamedSuggestion = {
  parties: { partyId: string; name: string; mentions: number }[];
  deals: { dealId: string; title: string; partyId: string; partyName: string }[];
};

// What the recorder's transcript names (L1, #2587): the contacts whose name it says and the deals whose title it says. Empty when there is no transcript text.
async function namedByTranscript(ctx: QueryContext, meetingId: string, linkedParties: readonly string[], hasDeal: boolean): Promise<NamedSuggestion> {
  const none: NamedSuggestion = { parties: [], deals: [] };
  const normalizedLinkedParties = [...new Set(linkedParties.map(normalizeId).filter((id) => id !== ''))];
  // One stage, the recorder's working draft while one exists, else the published lines (#4910): not the shared text and a newer draft of it read together.
  const stage = await readingStage(ctx.trx, ctx.orgId, meetingId);
  const segments = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('text')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .orderBy('start_seconds')
    .orderBy('id')
    .limit(TRANSCRIPT_SEGMENTS_MAX)
    .execute();
  const raw = buildBoundedTranscriptScan(segments, TRANSCRIPT_SCAN_MAX);
  if (raw.trim() === '') return none;
  // One fold for the transcript and the names alike (the search's own, in SQL), so a name and the text are always read the same way.
  const folded = await sql<{ body: string }>`SELECT ludy_kernel.search_fold(${raw}) AS body`.execute(ctx.trx);
  const body = ` ${folded.rows[0]?.body ?? ''} `;
  if (body.trim() === '') return none;

  // Contacts: the folded name, as a whole phrase, of at least three characters, not yet linked. The kernel party table is read under the recorder's own policies.
  const { rows } = await sql<{ id: string; name: string; folded: string }>`
    SELECT p.id, p.name, f.folded FROM ludy_kernel.party p
    CROSS JOIN LATERAL (SELECT ludy_kernel.search_fold(p.name) AS folded) f
    WHERE p.org_id = ${ctx.orgId}::uuid AND p.duplicate_of IS NULL AND p.erased_at IS NULL AND p.id <> ALL(${normalizedLinkedParties}::uuid[])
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
  const seenOpenDeals = new Set<string>();
  if (!hasDeal) {
    for (const partyId of [...new Set([...normalizedLinkedParties, ...parties.map((p) => normalizeId(p.partyId))])].slice(0, 10)) {
      if (open.length >= MEETING_LINK_DEAL_UNNEST_MAX) break;
      let answer;
      try {
        answer = await ctx.query<DealView[]>('crm.party.deals', { partyId });
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') break;
        if (error instanceof DomainError && error.code === 'FORBIDDEN') continue;
        throw error;
      }
      if (answer.status !== 'ok') break;
      for (const d of answer.value) {
        if (d.stageKind !== 'open') continue;
        const dealKey = normalizeId(d.id);
        if (seenOpenDeals.has(dealKey)) continue;
        seenOpenDeals.add(dealKey);
        open.push(d);
        if (open.length >= MEETING_LINK_DEAL_UNNEST_MAX) break;
      }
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
  target: (input) => ({ type: 'meetings.meeting', id: normalizeId(input.meetingId) }),
  handler: async (ctx: QueryContext, input): Promise<MeetingLinkSuggested> => {
    const userId = userOf(ctx.actor);
    const meetingId = normalizeId(input.meetingId);
    // The text-retention gate, as for every other read of a meeting's text: past its day the transcript is gone from the meeting, so nothing is derived from it.
    const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId, clockNow(ctx));
    if (normalizeId(meeting.recorder_user_id) !== normalizeId(userId)) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder gets suggestions');
    }
    const none: MeetingLinkSuggested = { tainted: true, ai: 'off', parties: [], deals: [] };
    const linked = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['party_id', 'deal_id'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .orderBy(sql`deal_id IS NOT NULL`, 'desc')
      .orderBy('created_at')
      .orderBy('id')
      .limit(MEETING_LINK_LIST_MAX)
      .execute();
    const linkedParties = [...new Set(linked.flatMap((l) => (l.party_id ? [normalizeId(l.party_id)] : [])))];
    const linkedPartySet = new Set(linkedParties);
    const hasDeal = linked.some((l) => l.deal_id !== null);

    const named = await namedByTranscript(ctx, meetingId, linkedParties, hasDeal);
    // The invitees' contacts first (a contact or deal already linked is left out), each with how often the transcript also names it.
    // The open deals of an invited contact are offered whether or not the contact is linked yet (the natural first click is the contact; #7441), so they come from every invited contact; only the contacts
    // themselves are left out once linked.
    const invitedAll = await invitedContacts(ctx, meetingId);
    const invitedPartyIds = new Set<string>();
    const invited: MeetingFactsContact[] = [];
    for (const c of invitedAll) {
      const pid = normalizeId(c.partyId);
      if (linkedPartySet.has(pid) || invitedPartyIds.has(pid)) continue;
      invitedPartyIds.add(pid);
      invited.push(c);
    }
    const mentionsBy = new Map(named.parties.map((p) => [normalizeId(p.partyId), p.mentions] as const));
    const parties: MeetingLinkSuggested['parties'] = [
      ...invited.map((c) => ({ partyId: c.partyId, name: c.contactName, mentions: mentionsBy.get(normalizeId(c.partyId)) ?? 0, invited: true })),
      ...named.parties.filter((p) => !invitedPartyIds.has(normalizeId(p.partyId))).map((p) => ({ ...p, invited: false })),
    ].slice(0, MEETING_LINK_SUGGEST_MAX);
    // A meeting holds one deal, so none is suggested once it has one.
    const deals: MeetingLinkSuggested['deals'] = [];
    const seenDealIds = new Set<string>();
    if (!hasDeal) {
      for (const c of invitedAll) {
        for (const d of c.deals) {
          const key = normalizeId(d.dealId);
          // One deal once, even when two invited contacts both lead to it.
          if (!seenDealIds.has(key)) {
            seenDealIds.add(key);
            deals.push({ dealId: d.dealId, title: d.title, partyId: c.partyId, partyName: c.contactName, invited: true });
          }
        }
      }
      for (const d of named.deals) {
        const key = normalizeId(d.dealId);
        if (!seenDealIds.has(key)) {
          seenDealIds.add(key);
          deals.push({ ...d, invited: false });
        }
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
    const seenProjects = new Set<string>();
    try {
      const answer = await ctx.query<Array<{ id: string; name: string }>>('projects.project.extension_link_targets', {});
      if (answer.status === 'ok') {
        for (const p of answer.value) {
          const id = normalizeId(p.id);
          if (seenProjects.has(id)) continue;
          const name = sliceUtf16Safe(stripUnsafeUnicode(p.name), 200).trim();
          if (name === '') continue;
          seenProjects.add(id);
          projects.push({ id, name });
          if (projects.length >= MEETING_LINK_TARGETS_MAX) break;
        }
      }
    } catch (error: unknown) {
      if (!isModuleOffOrForbidden(error)) {
        throw error;
      }
    }

    const today = vnDay(clockNow(ctx));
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
        AND pg_catalog.btrim(p.name) <> ''
      GROUP BY p.id, p.name
      ORDER BY max(coalesce(m.started_at, m.created_at)) DESC, p.id DESC
      LIMIT ${MEETING_LINK_TARGETS_PARTY_SCAN_MAX}`.execute(ctx.trx);

    const parties: MeetingLinkTargets['parties'] = [];
    const seenParties = new Set<string>();
    for (const r of partyRows) {
      const id = normalizeId(r.id);
      if (seenParties.has(id)) continue;
      const name = sliceUtf16Safe(stripUnsafeUnicode(r.name), 200).trim();
      if (name === '') continue;
      seenParties.add(id);
      parties.push({ id, name });
      if (parties.length >= MEETING_LINK_TARGETS_MAX) break;
    }

    return zMeetingLinkTargets.parse({ projects, parties });
  },
});

export const linkCommands = [meetingLinkAdd, meetingLinkRemove];
export const linkQueries = [meetingLinkList, meetingsOfTarget, meetingLinkProjectCard, meetingLinkSuggest, meetingLinkTargets];
