// SPDX-License-Identifier: AGPL-3.0-only
// The summary, the decisions and the action items of a meeting (issue #2580, M6 part A, ADR-0047 points 2 and 8, ADR-0049 decision 8, meetings plan sections
// 5.3 and 8). Everything here is the recorder's own work or a reader's own click, in a signed-in member's context; none of it needs an AI:
//   meetings.minutes.set_template the recorder picks the minutes template of their meeting (A4, #3162): the code only; text already saved is not touched.
//   meetings.summary.save         the recorder types the summary (or, on a template, its sections) and the decisions: the draft (a new save replaces it).
//   meetings.action_item.create / edit / delete   the recorder's draft items. An edit clears the taint of that item; code recomputes its flags.
//   meetings.result.publish       the recorder's one click (`confirmed: true`): the drafts become published rows, which the meeting's readers read.
//   meetings.action_item.accept   a person makes a team task from an item with the title they confirmed, the date and the seat they picked: the recorder
//                                 from a draft, any reader once it is published. kernel.task.create_from_meeting makes the task (the transcript is never
//                                 copied into it), and the database function action_item_accept marks the item, once.
//   meetings.action_item.accept_clean   the same for every clean item at once (its attendee holds exactly one seat, its date is parsed, its title carries no
//                                 link, email or phone, no flag): never a seat picked for an attendee who holds none or several.
//   meetings.action_item.dismiss  the recorder hides a published unaccepted item non-destructively from Open actions without deleting rows or minutes (#9022).
//   meetings.result.get / meetings.action_item.source   what the caller may read, and where a task came from.
// The model's output (part B) lands in the recorder's own member_vy_result and the recorder's own command copies it into the draft rows here, as the
// transcript's does; no agent context writes these tables. Audit rows carry ids and counts, never the text.
import { sql } from 'kysely';
import {
  DEFAULT_TIME_ZONE,
  ITEMS_PER_MEETING_MAX,
  formatMeetingSummaryNote,
  holdsContactDetail,
  parseStoredSections,
  zActionItemAccept,
  zActionItemAcceptClean,
  zActionItemCreate,
  zActionItemDismiss,
  zActionItemEdit,
  zActionItemRef,
  zActionItemSource,
  sectionsToText,
  templateSections,
  zMeetingRef,
  zMeetingResultSave,
  zMeetingTemplateSet,
  zMeetingTemplateSetDone,
  zMinutesPublishedEvent,
  zResultPublish,
  type ActionItemView,
  type ItemFlag,
  type MeetingResults,
  type NoteWritten,
  type TodoFromMeetingActionItemsResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { enqueueMinutesHook, lockMeetingHookOrgIfEnabled } from './hook.ts';
import { dayText, vnDay, vnDayStart } from './retention.ts';
import { suggestAssignee, type Person, type Suggested } from './assignee-match.ts';
import { attendeeNames, cleanName } from './speaker.ts';
import { emitTrackerAlert } from './tracker-alerts.ts';
import { ROLES, clockNow, draftLineState, lockPublishedLines, missingAnchors, openMeeting, userOf } from './transcript.ts';

export const SEATS_LOOKUP_LIMIT = 1000;
export const ACTION_ITEMS_READ_LIMIT = 200;
export const MEETING_RESULTS_READ_LIMIT = 2;
export const CHAPTERS_READ_LIMIT = 100;

/**
 * The flags an item has after its title was looked at again: what code finds in the title now, plus the mark that it was asked for out loud (#4807), which a title or a date edited by the recorder, or a title
 * redacted, does not take away (the mark says where the item came from, not what its title holds).
 */
export function flagsAfterEdit(existing: unknown, title: string): ItemFlag[] {
  const kept = Array.isArray(existing) && existing.includes('asked_aloud') ? (['asked_aloud'] as const) : [];
  return [...new Set<ItemFlag>([...itemFlags(title), ...kept])];
}
// What code finds wrong with an item's text: a link, an email address or a phone number in a title (a task is read by every member, and a title the model wrote from a transcript must not carry a way to reach
// someone off the page). Fixed words, never the text. The rule itself is `holdsContactDetail` of the contract package.
export function itemFlags(title: string): ItemFlag[] {
  return holdsContactDetail(title) ? ['contact_in_title'] : [];
}

// A clean item: no flag, an attendee matched, a date parsed, exactly one seat held by that attendee. Anything else a person decides one by one.
export function itemIsClean(item: { flags: readonly string[]; whoUserId: string | null; whenDate: string | null }, seats: number): boolean {
  return item.flags.length === 0 && item.whoUserId !== null && item.whenDate !== null && seats === 1;
}

const meetingNotFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);
const itemNotFound = () => new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Action item not found');
// A form sends back the `updatedAt` it was shown (#5926); a row that has changed since (a redaction, an erase, a new draft, another tab) is refused, so what is saved is never the text of a screen that is out of date.
const draftStale = () => new DomainError('DRAFT_STALE', 409, 'This draft changed since you opened it; read it again before saving');
// A row's stamp as the forms hold it: the text of its updated_at, to the millisecond (the way notes.get reads it, #5786).
// Guard against invalid timestamps instead of throwing an unhandled RangeError.
export function stampOf(text: string): string {
  const d = new Date(text);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function sameUuid(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

type Trx = QueryContext['trx'];

// The meeting, and that the caller is its recorder (404 when they cannot read it at all).
export async function recorderMeeting(ctx: CommandContext, meetingId: string, what: string) {
  const userId = userOf(ctx.actor);
  const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId, clockNow(ctx));
  if (!sameUuid(meeting.recorder_user_id, userId)) throw recorderOnly(what);
  return { userId, meeting };
}

// An attendee the item may name: the recorder or a reader of the meeting.
async function checkAttendee(trx: Trx, orgId: string, meetingId: string, recorder: string, userId: string | null): Promise<void> {
  if (userId === null || sameUuid(userId, recorder)) return;
  const row = await trx
    .selectFrom('ludy_meetings.meeting_reader')
    .select('id')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('user_id', '=', userId)
    .limit(1)
    .executeTakeFirst();
  if (!row) throw new DomainError('INVALID_READER', 422, 'An action item can name only the recorder or an attendee of the meeting');
}

export const meetingSummarySave = defineCommand({
  name: 'meetings.summary.save',
  input: zMeetingResultSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const { userId } = await recorderMeeting(ctx, input.meetingId, 'write its summary');
    // On a template the recorder types its sections and code makes the one summary text from them (the headings are code's); on the general template the recorder types
    // the summary itself. The two are never mixed, so a result is one text however it was typed.
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['summary_template', 'minutes_template_sections', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) {
      const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
      if (!sameUuid(readable.recorder_user_id, userId)) throw recorderOnly('write its summary');
      throw meetingNotFound();
    }
    if (row.text_day !== null && dayText(row.text_day) <= vnDay(now)) throw meetingNotFound();
    if (!sameUuid(row.recorder_user_id, userId)) throw recorderOnly('write its summary');
    // The meeting row is held, so an erase or a redaction of the draft is before this save or after it, never between the check and the write (#5926).
    if (input.basedOn !== undefined) {
      const current = await ctx.trx
        .selectFrom('ludy_meetings.meeting_result')
        .select(sql<string>`updated_at::text`.as('updated_at'))
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .limit(1)
        .executeTakeFirst();
      const currentStamp = current ? stampOf(current.updated_at) : null;
      if (currentStamp === '' || currentStamp !== input.basedOn) throw draftStale();
    }
    // On a custom template (#3578) the sections are the meeting's own copy, so the recorder types under the headings the meeting was given, whatever the org's template says now.
    const copy = row.minutes_template_sections === null ? null : parseStoredSections(row.minutes_template_sections);
    const defs = templateSections(row.summary_template, copy);
    let summary = input.summary;
    if (defs.length === 0) {
      if (input.sections.length > 0) throw new DomainError('TEMPLATE_MISMATCH', 422, 'This meeting uses the general summary; it has no sections');
    } else {
      if (input.summary !== '') throw new DomainError('TEMPLATE_MISMATCH', 422, 'This meeting uses a template; type its sections');
      if (input.sections.some((s) => !defs.some((d) => d.key === s.key))) throw new DomainError('TEMPLATE_MISMATCH', 422, 'A section is not one of this template\'s');
      summary = sectionsToText(row.summary_template, input.sections, copy);
      if (summary === '') throw new DomainError('SUMMARY_REQUIRED', 422, 'Write at least one section');
    }
    // A new save replaces the earlier draft; what the recorder typed is the recorder's own text, so it is not tainted.
    await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').execute();
    await ctx.trx
      .insertInto('ludy_meetings.meeting_result')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, summary, decisions: sql`${JSON.stringify(input.decisions)}::jsonb`, feature: 'manual', stage: 'draft', tainted: false })
      .execute();
    ctx.audit({ meetingId: input.meetingId, decisionCount: input.decisions.length });
    return { meetingId: input.meetingId, decisions: input.decisions.length };
  },
});

// The recorder picks the minutes template (A4, #3162): a code on the meeting, changed by the recorder only (the database policy says the same). It takes effect for the next
// summary run and for the headings the recorder types under; a summary already saved or published keeps its text, which the minutes page shows as it is when the headings
// no longer match.
export const meetingTemplateSet = defineCommand({
  name: 'meetings.minutes.set_template',
  input: zMeetingTemplateSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    await recorderMeeting(ctx, input.meetingId, 'pick its minutes template');
    // A template the org wrote (#3578) is read by (org, id) in the caller's own org, so another org's template is not there to copy (row security) and answers as not found. The meeting keeps
    // its OWN copy of the name and the sections, with their hash, and never refers back to the template: a later edit or archive changes nothing it was summarized with.
    let copy: { minutes_template_name: string | null; minutes_template_sections: string | null; minutes_template_hash: ReturnType<typeof sql<string>> | null } = {
      minutes_template_name: null,
      minutes_template_sections: null,
      minutes_template_hash: null,
    };
    if (input.summaryTemplate === 'custom') {
      const template = await ctx.trx
        .selectFrom('ludy_meetings.minutes_template')
        .select(['name', 'sections', 'archived_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.templateId as string)
        .limit(1)
        .executeTakeFirst();
      if (!template) throw new DomainError('MINUTES_TEMPLATE_NOT_FOUND', 404, 'Template not found');
      if (template.archived_at !== null) throw new DomainError('MINUTES_TEMPLATE_ARCHIVED', 409, 'An archived template cannot be picked');
      const json = JSON.stringify(parseStoredSections(template.sections));
      copy = { minutes_template_name: template.name, minutes_template_sections: json, minutes_template_hash: sql<string>`pg_catalog.md5((${json}::jsonb)::text)` };
    }
    const updated = await ctx.trx
      .updateTable('ludy_meetings.meeting')
      .set({ summary_template: input.summaryTemplate, ...copy, updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (Number(updated?.numUpdatedRows ?? 0) === 0) throw meetingNotFound();
    ctx.audit({ meetingId: input.meetingId, summaryTemplate: input.summaryTemplate, ...(input.templateId ? { templateId: input.templateId } : {}) });
    return zMeetingTemplateSetDone.parse({ meetingId: input.meetingId, summaryTemplate: input.summaryTemplate });
  },
});

export const actionItemCreate = defineCommand({
  name: 'meetings.action_item.create',
  input: zActionItemCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const { userId } = await recorderMeeting(ctx, input.meetingId, 'add action items');
    // Lock the meeting row FOR NO KEY UPDATE before counting so concurrent creates serialize and cannot bypass ITEMS_PER_MEETING_MAX.
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!locked) {
      const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
      if (!sameUuid(readable.recorder_user_id, userId)) throw recorderOnly('add action items');
      throw meetingNotFound();
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) throw meetingNotFound();
    if (!sameUuid(locked.recorder_user_id, userId)) throw recorderOnly('add action items');
    await checkAttendee(ctx.trx, ctx.orgId, input.meetingId, userId, input.whoUserId);
    const count = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(sql<string>`count(*)::text`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    if (Number(count?.n ?? 0) >= ITEMS_PER_MEETING_MAX) throw new DomainError('TOO_MANY_ITEMS', 422, 'A meeting holds at most 100 action items');
    const row = await ctx.trx
      .insertInto('ludy_meetings.action_item')
      .values({
        org_id: ctx.orgId,
        meeting_id: input.meetingId,
        title: input.title,
        who_drafted: input.who,
        who_parsed: input.whoUserId,
        when_drafted: input.when,
        when_parsed: input.whenDate,
        transcript_seconds: input.transcriptSeconds,
        flags: sql`${JSON.stringify(itemFlags(input.title))}::jsonb`,
        stage: 'draft',
        status: 'suggested',
        tainted: false,
      })
      .returning('id')
      .executeTakeFirst();
    if (!row) throw itemNotFound();
    ctx.audit({ meetingId: input.meetingId, itemId: row.id });
    return { itemId: row.id };
  },
});

export const actionItemEdit = defineCommand({
  name: 'meetings.action_item.edit',
  input: zActionItemEdit,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const userId = userOf(ctx.actor);
    // RLS shows a draft to its recorder only, so any other caller meets the same answer as for an unknown id.
    // Always hold the draft row FOR NO KEY UPDATE so a concurrent publish, delete, redaction, or erase serializes with this edit (#5926).
    const item = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['meeting_id', 'title', 'flags', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('stage', '=', 'draft')
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!item) throw itemNotFound();
    const meeting = await openMeeting(ctx.trx, ctx.orgId, item.meeting_id, now);
    if (!sameUuid(meeting.recorder_user_id, userId)) throw itemNotFound();
    if (input.basedOn !== undefined) {
      const currentStamp = stampOf(item.updated_at);
      if (currentStamp === '' || currentStamp !== input.basedOn) throw draftStale();
    }
    if (input.whoUserId !== undefined) await checkAttendee(ctx.trx, ctx.orgId, item.meeting_id, userId, input.whoUserId);
    const title = input.title ?? item.title;
    // Code looks at the title again on every edit. The update stays stage-scoped to draft and says how many rows it changed: a line another transaction deleted or published since the read above
    // is gone, and the edit then answers "not found" instead of reporting a success it did not do (#5884).
    const updated = await ctx.trx
      .updateTable('ludy_meetings.action_item')
      .set({
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.who === undefined ? {} : { who_drafted: input.who }),
        ...(input.whoUserId === undefined ? {} : { who_parsed: input.whoUserId }),
        ...(input.when === undefined ? {} : { when_drafted: input.when }),
        ...(input.whenDate === undefined ? {} : { when_parsed: input.whenDate }),
        ...(input.transcriptSeconds === undefined ? {} : { transcript_seconds: input.transcriptSeconds }),
        flags: sql`${JSON.stringify(flagsAfterEdit(item.flags, title))}::jsonb`,
        updated_at: sql<Date>`GREATEST(${now}::timestamptz, created_at + interval '1 microsecond')`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('stage', '=', 'draft')
      .executeTakeFirst();
    if (Number(updated?.numUpdatedRows ?? 0) === 0) throw itemNotFound();
    // Only a changed title is the recorder's own text; fixing a date or an attendee leaves the model's title tainted. The mark is cleared by the recorder's
    // review (a definer: the tenant context cannot change it), here for this one item.
    if (input.title !== undefined && input.title !== item.title) {
      await sql`SELECT ludy_meetings.draft_review(${ctx.orgId}::uuid, ${item.meeting_id}::uuid, ARRAY[${input.itemId}]::uuid[])`.execute(ctx.trx);
    }
    ctx.audit({ itemId: input.itemId, meetingId: item.meeting_id });
    return { itemId: input.itemId };
  },
});

export const actionItemDelete = defineCommand({
  name: 'meetings.action_item.delete',
  input: zActionItemRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const userId = userOf(ctx.actor);
    const item = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select('meeting_id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('stage', '=', 'draft')
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!item) throw itemNotFound();
    const meeting = await openMeeting(ctx.trx, ctx.orgId, item.meeting_id, now);
    if (!sameUuid(meeting.recorder_user_id, userId)) throw itemNotFound();
    const deleted = await ctx.trx
      .deleteFrom('ludy_meetings.action_item')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .where('stage', '=', 'draft')
      .executeTakeFirst();
    if (Number(deleted?.numDeletedRows ?? 0) === 0) throw itemNotFound();
    ctx.audit({ itemId: input.itemId, meetingId: item.meeting_id });
    return { itemId: input.itemId, deleted: true as const };
  },
});

export const resultPublish = defineCommand({
  name: 'meetings.result.publish',
  input: zResultPublish,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const { userId } = await recorderMeeting(ctx, input.meetingId, 'share its summary');
    const wantsHandoff = Boolean(input.createNote || input.createPersonalTodos);
    // Lock DAG: acquire notes.erase:<org> SHARED before locking ludy_meetings.meeting FOR NO KEY UPDATE,
    // matching packages/kernel/src/personal-data.ts (notes.erase EXCLUSIVE -> meetings.meeting FOR NO KEY UPDATE).
    if (wantsHandoff) {
      const notesEraseKey = `notes.erase:${ctx.orgId.toLowerCase()}`;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${notesEraseKey}, 0))`.execute(ctx.trx);
    }
    await lockDyBundleMeeting(ctx.trx, ctx.orgId, input.meetingId, 'write');
    // The meeting row is held first, before any row of it is locked, in the order the personal-data erasure and a meeting's delete take (the meeting, then its rows), so a publish cannot deadlock with
    // them; meetings.chapters.save holds it too, so a save and this publish are one after the other.
    const meetingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'title', 'started_at', 'created_at', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day'), 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!meetingRow) {
      const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
      if (!sameUuid(readable.recorder_user_id, userId)) throw recorderOnly('share its summary');
      throw meetingNotFound();
    }
    if (meetingRow.text_day !== null && dayText(meetingRow.text_day) <= vnDay(now)) throw meetingNotFound();
    if (!sameUuid(meetingRow.recorder_user_id, userId)) throw recorderOnly('share its summary');
    // Then the published lines, exclusively: a highlight added at this moment (by a reader, who cannot hold the row) is checked against the lines before this publish or the ones it leaves, never half of each (#4971).
    await lockPublishedLines(ctx.trx, ctx.orgId, input.meetingId, 'replace');
    // Text the model wrote is shared only after the recorder has read it (meetings.draft.review) or rewritten it; the database refuses it too.
    const unread = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('tainted', '=', true)
      .unionAll(ctx.trx.selectFrom('ludy_meetings.action_item').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('tainted', '=', true))
      .executeTakeFirst();
    // The same for the draft chapters (#3844); the database refuses a tainted draft chapter too.
    const unreadChapter = await ctx.trx
      .selectFrom('ludy_meetings.meeting_chapter')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('tainted', '=', true)
      .limit(1)
      .executeTakeFirst();
    // And for the draft transcript lines (#4899): a transcript a machine wrote is shared only after the recorder has read it (the review with `transcript`); the database refuses a tainted draft line too.
    const unreadLine = await ctx.trx.selectFrom('ludy_meetings.transcript_segment').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('tainted', '=', true).limit(1).executeTakeFirst();
    if (unread || unreadChapter || unreadLine) throw new DomainError('DRAFT_NOT_REVIEWED', 409, 'Read the draft Vy wrote before sharing it');
    // The draft is locked first: the nightly expiry (meetings.retention.shred, kind 'draft') then waits for this publish, or has already deleted the draft, in which
    // case none is found here and the summary published before it is not replaced by nothing.
    const draft = await ctx.trx.selectFrom('ludy_meetings.meeting_result').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').forUpdate().executeTakeFirst();
    // The draft replaces the summary published before it (one published summary a meeting).
    let results = 0;
    let published: { summary: string; decisions: unknown; updated_at: Date } | null = null;
    if (draft) {
      // Lock DAG: acquire meetings.hook.org:<orgId> before UPDATE meeting_result fires meeting_result_hook_drop_on_publish (hook_drop_queued),
      // matching the meetings.hook.org -> hook_delivery lock order of meetings.hooks.switch.set / meetings.hook.set / meetings.hook.clear.
      await lockMeetingHookOrgIfEnabled(ctx.trx, ctx.orgId);
      await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'published').execute();
      published =
        (await ctx.trx
          .updateTable('ludy_meetings.meeting_result')
          .set({ stage: 'published', updated_at: now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', draft.id)
          .returning(['summary', 'decisions', 'updated_at'])
          .executeTakeFirst()) ?? null;
      results = 1;
    }
    // The items the recorder accepted in the draft are the meeting's own action items and are shared with it (#7522): the tenant role's update policy covers suggested items only, so a recorder-only database function
    // moves them (it locks them, refuses one still unread and returns ids, never text); their text is read back below, as the recorder, once they are published. The same transaction holds both moves.
    let acceptedIds: string[];
    try {
      acceptedIds = (await sql<{ item_id: string }>`SELECT item_id FROM ludy_meetings.action_item_publish_accepted(${input.meetingId}::uuid)`.execute(ctx.trx)).rows.map((r) => r.item_id);
    } catch (error: unknown) {
      // The unread check above refuses first; a tainted accepted item that appears between that check and the lock is the same refusal.
      if (error instanceof Error && error.message.includes('MEETINGS_DRAFT_NOT_REVIEWED')) throw new DomainError('DRAFT_NOT_REVIEWED', 409, 'Read the draft Vy wrote before sharing it');
      // The command's own recorder check ran first; a recorder who changed in between (or a context the definer refuses) is the same refusal as everywhere else.
      if (error instanceof Error && error.message.includes('MEETINGS_FORBIDDEN')) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can share its summary');
      throw error;
    }
    const acceptedRows =
      acceptedIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_meetings.action_item')
            .select(['id', 'title', 'who_drafted', 'who_parsed', 'when_parsed', 'tainted', 'source_run_id', 'flags'])
            .where('org_id', '=', ctx.orgId)
            .where('meeting_id', '=', input.meetingId)
            .where('id', 'in', acceptedIds)
            .where('stage', '=', 'published')
            .orderBy('created_at')
            .orderBy('id')
            .limit(ACTION_ITEMS_READ_LIMIT)
            .execute();
    const suggestedRows = await ctx.trx
      .updateTable('ludy_meetings.action_item')
      .set({ stage: 'published', updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('status', '=', 'suggested')
      .returning(['id', 'title', 'who_drafted', 'who_parsed', 'when_parsed', 'tainted', 'source_run_id', 'flags'])
      .execute();
    const items = [...acceptedRows, ...suggestedRows];
    // The draft transcript lines (#4899) replace the lines published before them, as the summary and the chapters do: a reader reads the transcript only once the recorder has shared it (ADR-0047 point 3).
    // The tenant role may not set a line's stage nor delete a published line, so the database function does the move (the recorder's user context, the draft lines locked first, the whole publish refused
    // while a line is still the model's and unread); the chapters below are checked against the lines as they stand after the move (the lines this publish shares), so a chapter saved against a line that this publish replaces is refused, not left pointing at nothing.
    let lines = 0;
    try {
      lines = (await sql<{ n: number }>`SELECT ludy_meetings.transcript_publish(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS n`.execute(ctx.trx)).rows[0]?.n ?? 0;
    } catch (error: unknown) {
      if (error instanceof Error && error.message.includes('MEETINGS_DRAFT_NOT_REVIEWED')) throw new DomainError('DRAFT_NOT_REVIEWED', 409, 'Read the draft Vy wrote before sharing it');
      throw error;
    }
    // The draft chapters (#3844) replace the chapters published before them, as the summary does.
    const draftChapters = await ctx.trx
      .selectFrom('ludy_meetings.meeting_chapter')
      .select(['id', 'start_seconds'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .orderBy('position')
      .orderBy('id')
      .limit(CHAPTERS_READ_LIMIT)
      .forUpdate()
      .execute();
    let chapters = 0;
    if (draftChapters.length > 0) {
      // Each chapter must still start at a line of the transcript: a re-transcription since the save may have replaced the lines (#3881). Refused as a whole, and nothing of this publish is kept (the same
      // transaction), so the recorder saves the chapters again and publishes once.
      if ((await missingAnchors(ctx, input.meetingId, draftChapters.map((c) => c.start_seconds))).length > 0) {
        throw new DomainError('CHAPTER_ANCHOR_LOST', 409, 'A chapter no longer starts at a line of the transcript (the transcript changed): save the chapters again, then share');
      }
      await ctx.trx.deleteFrom('ludy_meetings.meeting_chapter').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'published').execute();
      const flipped = await ctx.trx
        .updateTable('ludy_meetings.meeting_chapter')
        .set({ stage: 'published', updated_at: now })
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'draft')
        .returning('id')
        .execute();
      chapters = flipped.length;
    }
    // A publish that replaces the lines and brings no new chapters leaves the chapters published before it where they are, so each must still start at a line of the transcript as it now stands (#4915): refused as a
    // whole, as for a draft chapter above, and the recorder saves the chapters against the new lines and publishes once. A table of contents that points at a line that is no longer there is worse than a short refusal.
    if (lines > 0 && draftChapters.length === 0) {
      const kept = await ctx.trx
        .selectFrom('ludy_meetings.meeting_chapter')
        .select('start_seconds')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('stage', '=', 'published')
        .orderBy('position')
        .orderBy('id')
        .limit(CHAPTERS_READ_LIMIT)
        .execute();
      if ((await missingAnchors(ctx, input.meetingId, kept.map((c) => c.start_seconds))).length > 0) {
        throw new DomainError('CHAPTER_ANCHOR_LOST', 409, 'A published chapter no longer starts at a line of the transcript (the lines changed): save the chapters again against the new lines, then share');
      }
    }
    // The highlights readers marked (#4819) are an anchor in seconds and no text, so a replaced line leaves a mark that points at nothing (or, worse, at whichever new line starts at that second). A mark whose start or
    // end second no longer starts a published line is removed with the lines it marked; the recorder may remove any mark of their meeting, and the people who made them find the others as they were.
    let highlightsRemoved = 0;
    if (lines > 0) {
      const gone = await sql<{ one: number }>`
          DELETE FROM ludy_meetings.meeting_highlight h
           WHERE h.org_id = ${ctx.orgId}::uuid AND h.meeting_id = ${input.meetingId}::uuid
             AND (
               NOT EXISTS (SELECT 1 FROM ludy_meetings.transcript_segment s WHERE s.org_id = h.org_id AND s.meeting_id = h.meeting_id AND s.stage = 'published' AND pg_catalog.floor(s.start_seconds)::int = h.start_seconds)
               OR NOT EXISTS (SELECT 1 FROM ludy_meetings.transcript_segment s WHERE s.org_id = h.org_id AND s.meeting_id = h.meeting_id AND s.stage = 'published' AND pg_catalog.floor(s.start_seconds)::int = h.end_seconds)
             )
          RETURNING 1 AS one
          `.execute(ctx.trx);
      // A count, never a word: the audit row says how many marks went with the replaced lines (#7432).
      highlightsRemoved = gone.rows.length;
    }
    if (results === 0 && items.length === 0 && chapters === 0 && lines === 0) throw new DomainError('NOTHING_TO_PUBLISH', 409, 'There is no draft to share');
    // A publish that republishes a result drops the queued event of the version it replaces (#8880, the trigger of the member hook), and the items that event carried are still current: so this event, and only this
    // kind of publish, carries a snapshot of every published item of the meeting, the newest 100 (the items of the dropped event are the older ones, but the cut keeps the newest, so they are not the ones lost). Any
    // other publish (the transcript lines or the chapters alone, items alone) drops nothing and keeps its own items, so a receiver that deduplicates on the event id never sees an item twice and items published
    // while the hook was off do not leave on a later unrelated publish.
    type EventItem = { title: string; who_drafted: string; when_parsed: string | null; flags: unknown };
    const snapshot = results === 1;
    const eventItems: EventItem[] = snapshot
      ? await ctx.trx
          .selectFrom('ludy_meetings.action_item')
          .select(['title', 'who_drafted', 'when_parsed', 'flags'])
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('stage', '=', 'published')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(ACTION_ITEMS_READ_LIMIT)
          .execute()
      : items;
    const eventSent = eventItems
      .filter((i) => !(Array.isArray(i.flags) && i.flags.includes('contact_in_title')) && !itemFlags(i.title).includes('contact_in_title'))
      .slice(0, 100);
    // The snapshot was read newest first to cut at 100; the receiver gets it oldest first, as the items of a single publish always were.
    if (snapshot) eventSent.reverse();
    // The recorder's own webhook (A6, #3164): when they have one that stands, the event for this publish is stored in this same transaction, and nowhere else. No model, no other reader.
    await enqueueMinutesHook(ctx, {
      meetingId: input.meetingId,
      resultId: draft?.id ?? null,
      summary: published && published.summary.length > 0 ? published.summary : null,
      decisions: published && Array.isArray(published.decisions) ? published.decisions.filter((d): d is string => typeof d === 'string') : null,
      // An item whose title holds a phone number, an email or a link stays out of the payload (#7589), as it stays out of the portal update, the deal update, the quote check and the MCP read: the receiver is a machine the recorder does not read.
      // It is left out when the stored flag says so (what the other readers go by) or when the rule says so now for its title, so an item flagged by an earlier version of the rule still stays out.
      // The owner is free text too: one that holds a phone number, an email or a link is sent as no owner (#8882).
      items: eventSent.map((i) => ({ title: i.title, whoDrafted: holdsContactDetail(i.who_drafted) ? '' : i.who_drafted, whenParsed: i.when_parsed })),
    });
    // The wake-up for an agent (#3803): when this call published a result of a meeting the recorder shared with the whole company, one event with the meeting's id and the instant, and no word of the minutes.
    // A publish of items alone, an attendees-only meeting and a refused publish emit nothing. The same transaction stores it, so a rollback sends nothing.
    if (published !== null && meetingRow.visibility === 'org') {
      const publishedAt =
        published.updated_at instanceof Date && !Number.isNaN(published.updated_at.getTime())
          ? published.updated_at.toISOString()
          : stampOf(String(published.updated_at)) || now.toISOString();
      await ctx.emit('meetings.minutes.published', zMinutesPublishedEvent.parse({ meetingId: input.meetingId, publishedAt }));
    }
    // The alert for a tracked word in the minutes (#4873): one event with the meeting's id when this call published a summary (the minutes only: a publish of items or of the transcript lines alone emits nothing, #7434). Who is told, and
    // what they may read, is decided by the worker's dispatch when it runs.
    if (published !== null) await emitTrackerAlert(ctx, input.meetingId);

    let handoffNoteId: string | null = null;
    let handoffTodoIds: string[] = [];
    if (wantsHandoff) {
      const notesOn = ctx.appEnabled ? await ctx.appEnabled('notes') : ctx.installed('notes');
      if (notesOn) {
        const publishedItems = await ctx.trx
          .selectFrom('ludy_meetings.action_item')
          .select(['id', 'title', 'who_drafted', 'who_parsed', 'status', sql<string | null>`when_parsed::text`.as('when_parsed'), 'tainted', 'source_run_id'])
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .where('stage', '=', 'published')
          .orderBy('created_at')
          .orderBy('id')
          .limit(ACTION_ITEMS_READ_LIMIT)
          .execute();
        if (input.createNote) {
          const summarySource =
            published ??
            (await ctx.trx
              .selectFrom('ludy_meetings.meeting_result')
              .select(['summary', 'decisions'])
              .where('org_id', '=', ctx.orgId)
              .where('meeting_id', '=', input.meetingId)
              .where('stage', '=', 'published')
              .limit(1)
              .executeTakeFirst()) ??
            null;
          const formatted = summarySource
            ? formatMeetingSummaryNote({
                meetingTitle: meetingRow.title,
                summary: summarySource.summary,
                decisions: Array.isArray(summarySource.decisions) ? summarySource.decisions.filter((d): d is string => typeof d === 'string') : [],
                heldAt: meetingRow.started_at ?? meetingRow.created_at,
                actionItems: publishedItems.map((item) => ({
                  title: item.title,
                  dueOn: item.when_parsed,
                  ownerName: item.who_drafted?.trim() || null,
                })),
              })
            : null;
          if (formatted) {
            const noteRes = await ctx.tryRun<NoteWritten>(
              'notes.note.from_meeting_summary',
              {
                meetingId: input.meetingId,
                title: formatted.title,
                body: formatted.body,
                ...(input.notebookId !== undefined ? { notebookId: input.notebookId } : {}),
              },
              { recover: (r) => r.code === 'MODULE_OFF' || r.code === 'COMMAND_NOT_FOUND' },
            );
            if (noteRes.status === 'ok') {
              handoffNoteId = noteRes.value.noteId;
            }
          }
        }
        if (input.createPersonalTodos) {
          const eligible = publishedItems.filter(
            // An accepted item already has its team task (#7522) and a dismissed item was closed (#9022); only open suggestions become personal to-dos.
            (item) => item.status === 'suggested' && (item.who_parsed === null || sameUuid(item.who_parsed, userId)) && item.title.trim() !== '',
          );
          if (eligible.length > 0) {
            const todoRes = await ctx.tryRun<TodoFromMeetingActionItemsResult>(
              'notes.todo.from_meeting_action_item',
              {
                meetingId: input.meetingId,
                items: eligible.map((item) => ({
                  actionItemId: item.id,
                  title: item.title.trim(),
                  dueOn: item.when_parsed,
                  tainted: item.source_run_id !== null || item.tainted,
                })),
                timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
              },
              { recover: (r) => r.code === 'MODULE_OFF' || r.code === 'COMMAND_NOT_FOUND' },
            );
            if (todoRes.status === 'ok') {
              handoffTodoIds = todoRes.value.todos.map((t) => t.todoId);
            }
          }
        }
      }
    }

    ctx.audit({
      meetingId: input.meetingId,
      results,
      items: items.length,
      chapters,
      lines,
      highlightsRemoved,
      ...(wantsHandoff ? { handoffNoteCreated: handoffNoteId !== null, handoffTodoCount: handoffTodoIds.length } : {}),
    });
    return {
      meetingId: input.meetingId,
      results,
      items: items.length,
      chapters,
      lines,
      ...(wantsHandoff ? { handoff: { noteId: handoffNoteId, todoIds: handoffTodoIds } } : {}),
    };
  },
});

// Makes the task of one item, and marks the item (once). The caller has read the item under RLS; the database function checks again that they may accept it.
async function acceptItem(ctx: CommandContext, itemId: string, choice: { title: string; due: string | null; positionId: string; basedOn?: string | undefined }): Promise<string> {
  // The row is not locked here: an assignee who is no recorder reads a published item and may accept it, and a lock needs the right to update the row. Only a draft can be redacted, and only its recorder does that,
  // so what these checks can miss is a redaction by the same person in the milliseconds between this read and the lock the database function takes; the title is read again after it (#6000).
  const item = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'meeting_id', 'title', 'status', 'tainted', sql<string>`updated_at::text`.as('updated_at')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', itemId)
    .executeTakeFirst();
  if (!item) throw itemNotFound();
  await openMeeting(ctx.trx, ctx.orgId, item.meeting_id, clockNow(ctx)); // the text-retention gate, as for every other read and write of a meeting's text
  if (item.status === 'dismissed') throw new DomainError('ACTION_ITEM_DISMISSED', 409, 'This action item has already been dismissed');
  if (item.status !== 'suggested') throw new DomainError('ACTION_ITEM_ACCEPTED', 409, 'A task was already made from this action item');
  // The title the person confirmed is the title of the item they were shown: one a redaction has changed since is not put on a task (#5926). With the stamp of the item they saw, a title that differs from the item's is
  // their own edit and they are the author of it. Without a stamp (a caller that does not send one: the mobile app until it does, an agent) nothing shows that the title was ever seen, so it must be the item's own title as read
  // here: a stale or redacted text the caller still holds is never put on a task by a side door (#6000).
  if (choice.basedOn !== undefined) {
    const currentStamp = stampOf(item.updated_at);
    if (currentStamp === '' || currentStamp !== choice.basedOn) throw draftStale();
  } else if (choice.title !== item.title.trim()) {
    throw draftStale();
  }
  // `tainted` stays while the model's text is unedited: the item still holds it and the person kept the title.
  const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_meeting', {
    itemId,
    title: choice.title,
    positionId: choice.positionId,
    due: choice.due === null ? null : vnDayStart(choice.due),
    // The title is compared as the screen sends it (trimmed), so a stored title with a stray space is not taken for an edit.
    tainted: item.tainted && choice.title === item.title.trim(),
  });
  try {
    await sql`SELECT ludy_meetings.action_item_accept(${ctx.orgId}::uuid, ${itemId}::uuid, ${created.taskId}::uuid)`.execute(ctx.trx);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : '';
    if (message.includes('MEETINGS_ITEM_ACCEPTED')) throw new DomainError('ACTION_ITEM_ACCEPTED', 409, 'A task was already made from this action item');
    if (message.includes('MEETINGS_ITEM_')) throw itemNotFound();
    throw error;
  }
  // The checks above ran before the function locked the item's row, so a redaction by the recorder may have committed in between. The row is held now: read the title once more and, if it is no longer the one this accept
  // was checked against, refuse. The transaction ends with the refusal, so the task made above goes with it (#6000).
  const held = await ctx.trx.selectFrom('ludy_meetings.action_item').select('title').where('org_id', '=', ctx.orgId).where('id', '=', itemId).executeTakeFirst();
  if (!held) throw itemNotFound();
  if (held.title !== item.title) throw draftStale();
  return created.taskId;
}

export const actionItemAccept = defineCommand({
  name: 'meetings.action_item.accept',
  input: zActionItemAccept,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    const taskId = await acceptItem(ctx, input.itemId, { title: input.title, due: input.due, positionId: input.positionId, basedOn: input.basedOn });
    ctx.audit({ itemId: input.itemId, taskId });
    return { itemId: input.itemId, taskId };
  },
});

// Non-destructively hides a published unaccepted action item from Open actions (#9022), recorder-only via ludy_meetings.action_item_dismiss.
export const actionItemDismiss = defineCommand({
  name: 'meetings.action_item.dismiss',
  input: zActionItemDismiss,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const item = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'meeting_id', 'stage', 'status', 'task_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item) throw itemNotFound();
    const meeting = await openMeeting(ctx.trx, ctx.orgId, item.meeting_id, clockNow(ctx));
    if (!sameUuid(meeting.recorder_user_id, userId)) throw recorderOnly('dismiss its action items');
    if (item.stage !== 'published') {
      throw new DomainError('ACTION_ITEM_NOT_PUBLISHED', 409, 'Only published action items can be dismissed');
    }
    if (item.status === 'accepted' || item.task_id !== null) {
      throw new DomainError('ACTION_ITEM_ACCEPTED', 409, 'A task was already made from this action item');
    }
    if (item.status === 'dismissed') {
      throw new DomainError('ACTION_ITEM_DISMISSED', 409, 'This action item has already been dismissed');
    }
    try {
      await sql`SELECT ludy_meetings.action_item_dismiss(${ctx.orgId}::uuid, ${input.itemId}::uuid)`.execute(ctx.trx);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('MEETINGS_ITEM_ACCEPTED')) throw new DomainError('ACTION_ITEM_ACCEPTED', 409, 'A task was already made from this action item');
      if (message.includes('MEETINGS_ITEM_DISMISSED')) throw new DomainError('ACTION_ITEM_DISMISSED', 409, 'This action item has already been dismissed');
      if (message.includes('MEETINGS_ITEM_NOT_PUBLISHED')) throw new DomainError('ACTION_ITEM_NOT_PUBLISHED', 409, 'Only published action items can be dismissed');
      if (message.includes('MEETINGS_ITEM_FORBIDDEN')) throw recorderOnly('dismiss its action items');
      if (message.includes('MEETINGS_ITEM_NOT_FOUND')) throw itemNotFound();
      throw error;
    }
    ctx.audit({ meetingId: item.meeting_id, itemId: input.itemId });
    return { itemId: input.itemId, dismissed: true as const };
  },
});

// The people of the org a said name may be matched with when no attendee answers to it (#3921): the members, by the display name the org knows them by (member_profiles answers for members only; a
// member with no display name has no name to match, and an email address is never one). Above 500 members none are offered: a cut list could make a name that two people share look like it is one person's.
export async function memberNames(ctx: QueryContext | CommandContext): Promise<Person[]> {
  const ids = (await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).limit(501).execute()).map((r) => r.user_id);
  if (ids.length === 0 || ids.length > 500) return [];
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${ids}::uuid[])`.execute(ctx.trx);
  return rows.flatMap((r) => {
    const name = cleanName(r.display_name);
    return name === '' ? [] : [{ userId: r.user_id, name }];
  });
}

// The seats an attendee holds now: active positions whose holder they are, keyed by lowercase userId.
export async function seatsOf(trx: Trx, orgId: string, userIds: readonly string[]): Promise<Map<string, Array<{ id: string; title: string }>>> {
  const seats = new Map<string, Array<{ id: string; title: string }>>();
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of userIds) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    uniqueIds.push(normalized);
  }
  if (uniqueIds.length === 0) return seats;
  const rows = await trx
    .selectFrom('ludy_kernel.position')
    .select(['id', 'title', 'holder_user_id'])
    .where('org_id', '=', orgId)
    .where('status', '=', 'active')
    .where('holder_user_id', 'in', uniqueIds)
    .orderBy('id')
    .limit(SEATS_LOOKUP_LIMIT)
    .execute();
  for (const row of rows) {
    if (!row.holder_user_id) continue;
    const key = row.holder_user_id.toLowerCase();
    const list = seats.get(key);
    if (list) list.push({ id: row.id, title: row.title });
    else seats.set(key, [{ id: row.id, title: row.title }]);
  }
  return seats;
}

export const actionItemAcceptClean = defineCommand({
  name: 'meetings.action_item.accept_clean',
  input: zActionItemAcceptClean,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId, clockNow(ctx));
    // The items the caller reads and may still accept (RLS: the recorder reads drafts and published, a reader published only).
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'flags', 'who_parsed', sql<string | null>`when_parsed::text`.as('when_parsed')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('status', '=', 'suggested')
      .orderBy('created_at')
      .orderBy('id')
      .limit(ACTION_ITEMS_READ_LIMIT)
      .execute();
    const seats = await seatsOf(ctx.trx, ctx.orgId, rows.flatMap((r) => (r.who_parsed ? [r.who_parsed] : [])));
    const taskIds: string[] = [];
    for (const row of rows) {
      const held = row.who_parsed ? (seats.get(row.who_parsed.toLowerCase()) ?? []) : [];
      const flags = Array.isArray(row.flags) ? (row.flags as string[]) : [];
      if (!itemIsClean({ flags, whoUserId: row.who_parsed, whenDate: row.when_parsed }, held.length)) continue;
      if (itemFlags(row.title).includes('contact_in_title')) continue;
      const trimmedTitle = row.title.trim();
      if (trimmedTitle === '') continue;
      // Each item is its own nested command run with a savepoint: an item another person accepted since the list was read is left to them (its task, if one
      // was begun, is undone with the savepoint), and any other refusal ends the click.
      const attempt = await ctx.tryRun<{ itemId: string; taskId: string }>(
        'meetings.action_item.accept',
        { itemId: row.id, confirmed: true, title: trimmedTitle, due: row.when_parsed, positionId: (held[0] as { id: string }).id },
        // An item another person accepted or dismissed, or one a redaction changed since the list above was read, is left to them (the redacted one stays open for the person to look at again).
        { recover: (refusal) => refusal.code === 'ACTION_ITEM_ACCEPTED' || refusal.code === 'ACTION_ITEM_DISMISSED' || refusal.code === 'DRAFT_STALE' },
      );
      if (attempt.status === 'ok') taskIds.push(attempt.value.taskId);
    }
    if (taskIds.length === 0) throw new DomainError('NO_CLEAN_ITEMS', 409, 'There is no clean action item to accept');
    ctx.audit({ meetingId: input.meetingId, accepted: taskIds.length });
    return { meetingId: input.meetingId, accepted: taskIds.length, taskIds };
  },
});

// What the caller may read of a meeting's summary and items: the recorder a draft beside the published one, a reader the published one only. A sensitive read
// (each leaves an audit row naming the meeting).
export const meetingResultGet = defineQuery({
  name: 'meetings.result.get',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingResults> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, clockNow(ctx));
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['id', 'feature', 'stage', 'summary', 'decisions', 'tainted', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .limit(MEETING_RESULTS_READ_LIMIT)
      .execute();
    const items = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'stage', 'status', 'title', 'who_drafted', 'who_parsed', 'when_drafted', sql<string | null>`when_parsed::text`.as('when_parsed'), 'transcript_seconds', 'flags', 'tainted', 'source_run_id', 'task_id', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .limit(ACTION_ITEMS_READ_LIMIT)
      .execute();
    // A suggestion for an open item that names nobody yet (#3921): by code, from the said name; read here and never stored.
    const unnamed = items.filter((i) => i.status === 'suggested' && i.who_parsed === null && i.who_drafted.trim() !== '');
    const suggestions = new Map<string, Suggested>();
    if (unnamed.length > 0) {
      const attendees = await attendeeNames(ctx, input.meetingId, meeting.recorder_user_id);
      const members = await memberNames(ctx);
      for (const i of unnamed) {
        const found = suggestAssignee(i.who_drafted, attendees, members);
        if (found) suggestions.set(i.id, found);
      }
    }
    const seats = await seatsOf(ctx.trx, ctx.orgId, [...items.flatMap((i) => (i.who_parsed ? [i.who_parsed] : [])), ...[...suggestions.values()].map((s) => s.userId)]);
    // The draft transcript lines (#4899): how many, how many a machine wrote that the recorder has not read, and a key over those unread ones that the review names. Counts and a key, never a line. Only the recorder has a draft, so nothing is asked for anyone else (row security would test every line of the meeting for it).
    const isRecorder = sameUuid(meeting.recorder_user_id, userId);
    const lines = isRecorder ? await draftLineState(ctx.trx, ctx.orgId, input.meetingId) : { draft: 0, unread: 0, key: '' };
    const view = (stage: 'draft' | 'published') => {
      const r = results.find((x) => x.stage === stage);
      return r ? { id: r.id, updatedAt: stampOf(r.updated_at), feature: r.feature as 'manual' | 'meetings.summary', stage, summary: r.summary, decisions: Array.isArray(r.decisions) ? (r.decisions as string[]) : [], tainted: r.tainted } : null;
    };
    return {
      meetingId: input.meetingId,
      isRecorder,
      draft: view('draft'),
      published: view('published'),
      transcriptDraft: lines.draft,
      transcriptUnread: lines.unread,
      transcriptUnreadKey: lines.key,
      items: items.map((i): ActionItemView => {
        const held = i.who_parsed ? (seats.get(i.who_parsed.toLowerCase()) ?? []) : [];
        const flags = (Array.isArray(i.flags) ? i.flags : []) as ItemFlag[];
        return {
          id: i.id,
          updatedAt: stampOf(i.updated_at),
          stage: i.stage as 'draft' | 'published',
          status: i.status as ActionItemView['status'],
          title: i.title,
          who: i.who_drafted,
          whoUserId: i.who_parsed,
          when: i.when_drafted,
          whenDate: i.when_parsed,
          transcriptSeconds: i.transcript_seconds,
          flags,
          tainted: i.tainted,
          fromAi: i.source_run_id !== null,
          taskId: i.task_id,
          positions: held,
          clean: i.status === 'suggested' && itemIsClean({ flags, whoUserId: i.who_parsed, whenDate: i.when_parsed }, held.length) && !itemFlags(i.title).includes('contact_in_title') && i.title.trim() !== '',
          suggestion: ((): ActionItemView['suggestion'] => {
            const s = suggestions.get(i.id);
            return s ? { userId: s.userId, name: s.name, source: s.source, positions: seats.get(s.userId.toLowerCase()) ?? [] } : null;
          })(),
        };
      }),
    };
  },
});

// For the link on a task made from an item: the meeting when the caller may read it (the recorder for a draft, a reader for a published item); anyone else
// meets the same 404 as for an unknown item, which the task's screen words as "Bản ghi không mở được".
export const actionItemSource = defineQuery({
  name: 'meetings.action_item.source',
  input: zActionItemRef,
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx, input): Promise<{ meetingId: string }> => {
    const item = await ctx.trx.selectFrom('ludy_meetings.action_item').select('meeting_id').where('org_id', '=', ctx.orgId).where('id', '=', input.itemId).limit(1).executeTakeFirst();
    if (!item) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    await openMeeting(ctx.trx, ctx.orgId, item.meeting_id, clockNow(ctx));
    return zActionItemSource.parse({ meetingId: item.meeting_id });
  },
});

export const resultCommands = [meetingTemplateSet, meetingSummarySave, actionItemCreate, actionItemEdit, actionItemDelete, resultPublish, actionItemAccept, actionItemDismiss, actionItemAcceptClean];
export const resultQueries = [meetingResultGet, actionItemSource];
