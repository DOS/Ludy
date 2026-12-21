// SPDX-License-Identifier: AGPL-3.0-only
// Per-member private pre-meeting facts drafts (#4991 PM1):
// - meetings.brief_draft.list: reads the caller's own drafts for an agenda event, booking, or meeting (including any linked agenda draft on a meeting page).
// - meetings.brief_draft.save: stores or updates the caller's private draft for a readable target and contact; nothing is shared or sent.
// - meetings.brief_draft.remove: deletes the caller's private draft for one target and contact.
// - meetings.brief_draft.put_to_notes: copies one private draft into ludy_meetings.meeting_note for the meeting recorder.
import { sql } from 'kysely';
import {
  MEETING_BRIEF_DRAFT_MAX,
  NOTES_BODY_MAX,
  zMeetingBriefDraftListInput,
  zMeetingBriefDraftListOutput,
  zMeetingBriefDraftPutToNotesInput,
  zMeetingBriefDraftPutToNotesOutput,
  zMeetingBriefDraftRemovedOutput,
  zMeetingBriefDraftRemoveInput,
  zMeetingBriefDraftSaveInput,
  zMeetingBriefDraftSaveOutput,
  type MeetingBriefDraft,
  type MeetingBriefDraftListOutput,
  type MeetingBriefDraftPutToNotesOutput,
  type MeetingBriefTargetKind,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';

/** Maximum number of deduplicated drafts returned by meetings.brief_draft.list (matches zMeetingBriefDraftListOutput). */
export const BRIEF_DRAFT_LIST_MAX = 20;
/** Bounded SQL fetch limit when a meeting also reads linked agenda drafts so direct meeting drafts and distinct agenda parties are not starved before deduplication. */
export const BRIEF_DRAFT_LIST_FETCH_LIMIT = 60;

type ClockCtx = Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date };
type TargetReadableCtx = Pick<QueryContext, 'trx' | 'orgId' | 'query'> & { now?: Date };

const meetingNotFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = (what: string) => new DomainError('FORBIDDEN', 403, `Only the meeting recorder can ${what}`);

/**
 * Deterministic clock helper for both CommandContext (which carries ctx.now) and QueryContext (which may omit now).
 * Defined locally on Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date } so QueryContext callers never hit TS2559.
 */
export function clockNow(ctx: ClockCtx): Date {
  return ctx.now instanceof Date && !Number.isNaN(ctx.now.getTime()) ? ctx.now : new Date();
}

/** Returns true when a meeting's text_retention_date has reached or passed the Vietnam calendar day of `at`. */
export function isMeetingTextExpired(textDay: string | null, at: Date): boolean {
  return textDay !== null && dayText(textDay) <= vnDay(at);
}

/** Builds the lowercased advisory-lock key for one member's brief draft slot. */
export function briefDraftAdvisoryKey(
  orgId: string,
  userId: string,
  targetKind: MeetingBriefTargetKind,
  targetId: string,
  partyId: string,
): string {
  return `meetings.brief_draft:${orgId.toLowerCase()}:${userId.toLowerCase()}:${targetKind}:${targetId.toLowerCase()}:${partyId.toLowerCase()}`;
}

async function lockBriefDraft(
  trx: QueryContext['trx'],
  orgId: string,
  userId: string,
  targetKind: MeetingBriefTargetKind,
  targetId: string,
  partyId: string,
): Promise<void> {
  const key = briefDraftAdvisoryKey(orgId, userId, targetKind, targetId, partyId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/**
 * Slices a string to at most `maxChars` Unicode code points after normalizing lone UTF-16 surrogates.
 * Returns '' for non-finite or non-positive limits so negative limits never slice from the end.
 */
export function sliceCodePoints(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars)) return '';
  const limit = Math.floor(maxChars);
  if (limit <= 0) return '';
  const normalized = text.toWellFormed();
  const chars = Array.from(normalized);
  return chars.length <= limit ? normalized : chars.slice(0, limit).join('');
}

const NOTES_PARAGRAPH_SPLIT = /\n\s*\n/;

function splitNoteBlocks(text: string): string[] {
  return text
    .toWellFormed()
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .split(NOTES_PARAGRAPH_SPLIT)
    .map((block) => block.trim())
    .filter((block) => block !== '');
}

/**
 * Checks whether a draft's trimmed paragraph sequence already exists as a contiguous block sequence
 * in the existing meeting notes, so short drafts that are substrings of an existing paragraph still append.
 */
export function draftAlreadyInNotes(existing: string, draftBody: string): boolean {
  const draftBlocks = splitNoteBlocks(draftBody);
  if (draftBlocks.length === 0) return false;
  const existingBlocks = splitNoteBlocks(existing);
  if (existingBlocks.length < draftBlocks.length) return false;
  for (let i = 0; i <= existingBlocks.length - draftBlocks.length; i += 1) {
    if (draftBlocks.every((block, j) => existingBlocks[i + j] === block)) {
      return true;
    }
  }
  return false;
}

export type AppendDraftPlan =
  | { kind: 'ok'; nextBody: string; truncated: boolean; alreadyPresent: boolean }
  | { kind: 'full' }
  | { kind: 'empty' };

/**
 * Computes the next meeting note body when appending a private brief draft under `maxChars`.
 * Returns `{ kind: 'full' }` when existing notes or `maxChars` leave zero capacity for any draft characters,
 * and `{ kind: 'empty' }` when `draftRaw` is blank after trimming, so `{ kind: 'ok', nextBody: '' }` is never produced.
 */
export function planAppendDraftToNotes(
  existingRaw: string,
  draftRaw: string,
  maxChars: number = NOTES_BODY_MAX,
): AppendDraftPlan {
  if (!Number.isFinite(maxChars)) return { kind: 'full' };
  const limit = Math.floor(maxChars);
  if (limit <= 0) return { kind: 'full' };

  const existing = existingRaw.toWellFormed().trim();
  const draftBody = draftRaw.toWellFormed().trim();
  if (draftBody === '') {
    return { kind: 'empty' };
  }
  if (existing === '') {
    const nextBody = sliceCodePoints(draftBody, limit);
    const truncated = Array.from(draftBody).length > limit;
    return { kind: 'ok', nextBody, truncated, alreadyPresent: false };
  }
  if (draftAlreadyInNotes(existing, draftBody)) {
    return { kind: 'ok', nextBody: existing, truncated: false, alreadyPresent: true };
  }
  const existingLen = Array.from(existing).length;
  // Two code points are reserved for the "\n\n" paragraph separator before the appended draft.
  if (existingLen + 2 >= limit) {
    return { kind: 'full' };
  }
  const combined = `${existing}\n\n${draftBody}`;
  const nextBody = sliceCodePoints(combined, limit);
  const truncated = Array.from(combined).length > limit;
  return { kind: 'ok', nextBody, truncated, alreadyPresent: false };
}

async function readOpenMeeting(
  ctx: ClockCtx,
  meetingId: string,
): Promise<{ id: string; recorder_user_id: string; text_day: string | null }> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || isMeetingTextExpired(meeting.text_day, clockNow(ctx))) {
    throw meetingNotFound();
  }
  return meeting;
}

async function readRecorderMeeting(ctx: CommandContext, meetingId: string, what: string) {
  const userId = userOf(ctx.actor);
  const meeting = await readOpenMeeting(ctx, meetingId);
  if (meeting.recorder_user_id !== userId) throw recorderOnly(what);
  return { userId, meeting };
}

async function assertTargetReadable(
  ctx: TargetReadableCtx,
  userId: string,
  targetKind: MeetingBriefTargetKind,
  targetId: string,
): Promise<void> {
  if (targetKind === 'agenda') {
    const agenda = await ctx.trx
      .selectFrom('ludy_meetings.calendar_agenda as a')
      .innerJoin('ludy_kernel.calendar_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'))
      .select('a.id')
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', targetId)
      .where('a.user_id', '=', userId)
      .where('c.status', '=', 'active')
      .where('c.read_events', '=', true)
      .executeTakeFirst();
    if (!agenda) throw new DomainError('AGENDA_NOT_FOUND', 404, 'Không tìm thấy sự kiện lịch');
    return;
  }
  if (targetKind === 'meeting') {
    await readOpenMeeting(ctx, targetId);
    return;
  }
  const res = await ctx.query<{ readable: boolean; calendarEventId: string | null }>('crm.booking.brief_target', { bookingId: targetId });
  if (res.status !== 'ok' || !res.value.readable) {
    throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn');
  }
}

export const briefDraftList = defineQuery({
  name: 'meetings.brief_draft.list',
  input: zMeetingBriefDraftListInput,
  access: ROLES,
  handler: async (ctx, input): Promise<MeetingBriefDraftListOutput> => {
    const userId = userOf(ctx.actor);
    await assertTargetReadable(ctx, userId, input.targetKind, input.targetId);

    const linkedAgendaIds =
      input.targetKind === 'meeting'
        ? (
            await ctx.trx
              .selectFrom('ludy_meetings.calendar_agenda as a')
              .innerJoin('ludy_kernel.calendar_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'))
              .select('a.id')
              .where('a.org_id', '=', ctx.orgId)
              .where('a.user_id', '=', userId)
              .where('a.meeting_id', '=', input.targetId)
              .where('c.status', '=', 'active')
              .where('c.read_events', '=', true)
              .orderBy('a.updated_at', 'desc')
              .orderBy('a.id', 'desc')
              .limit(BRIEF_DRAFT_LIST_MAX)
              .execute()
          ).map((r) => r.id)
        : [];

    const baseQuery = ctx.trx
      .selectFrom('ludy_meetings.meeting_brief_draft as d')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .select([
        'd.id',
        'd.party_id',
        'd.target_kind',
        'd.target_id',
        'd.body',
        sql<string>`d.updated_at::text`.as('updated_at'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.user_id', '=', userId)
      .where('p.erased_at', 'is', null)
      .where((eb) => {
        const direct = eb.and([eb('d.target_kind', '=', input.targetKind), eb('d.target_id', '=', input.targetId)]);
        if (linkedAgendaIds.length === 0) return direct;
        return eb.or([direct, eb.and([eb('d.target_kind', '=', 'agenda'), eb('d.target_id', 'in', linkedAgendaIds)])]);
      });

    const rows = await (linkedAgendaIds.length > 0
      ? baseQuery
          .orderBy(sql`CASE WHEN d.target_kind = ${input.targetKind} THEN 0 ELSE 1 END`, 'asc')
          .orderBy('d.updated_at', 'desc')
          .orderBy('d.id', 'desc')
          .limit(BRIEF_DRAFT_LIST_FETCH_LIMIT)
      : baseQuery.orderBy('d.updated_at', 'desc').orderBy('d.id', 'desc').limit(BRIEF_DRAFT_LIST_MAX)
    ).execute();

    // When both a direct meeting draft and an earlier agenda draft exist for the same party, prefer the meeting draft.
    const seenParties = new Set<string>();
    const drafts: MeetingBriefDraft[] = [];
    const sorted = [...rows].sort((a, b) => {
      if (a.target_kind !== b.target_kind) {
        if (a.target_kind === input.targetKind) return -1;
        if (b.target_kind === input.targetKind) return 1;
      }
      return 0;
    });
    for (const r of sorted) {
      if (seenParties.has(r.party_id)) continue;
      seenParties.add(r.party_id);
      drafts.push({
        id: r.id,
        partyId: r.party_id,
        targetKind: r.target_kind,
        targetId: r.target_id,
        body: r.body,
        updatedAt: new Date(r.updated_at).toISOString(),
      });
      if (drafts.length >= BRIEF_DRAFT_LIST_MAX) break;
    }

    return zMeetingBriefDraftListOutput.parse({ drafts });
  },
});

export const briefDraftSave = defineCommand({
  name: 'meetings.brief_draft.save',
  input: zMeetingBriefDraftSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    await assertTargetReadable(ctx, userId, input.targetKind, input.targetId);

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      // A contact erased on request takes no new draft (#8874): the same rule as a link target (#8858).
      .where('erased_at', 'is', null)
      .executeTakeFirst();
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ');

    const normalizedBody = input.body.toWellFormed().trim();
    if (normalizedBody === '') throw new DomainError('INVALID', 422, 'Nội dung bản nháp không được trống');
    const body = sliceCodePoints(normalizedBody, MEETING_BRIEF_DRAFT_MAX);
    if (body === '') throw new DomainError('INVALID', 422, 'Nội dung bản nháp không được trống');

    // Serialize concurrent saves for the same (orgId, userId, targetKind, targetId, partyId) slot before checking
    // basedOn so two concurrent first-save requests with basedOn: null cannot both read 0 rows and overwrite each other.
    await lockBriefDraft(ctx.trx, ctx.orgId, userId, input.targetKind, input.targetId, input.partyId);

    // The draft the form loaded must still be the draft (#5926): an erase of the contact, a removal or another tab's
    // save since would otherwise be undone by this one.
    if (input.basedOn !== undefined) {
      const current = await ctx.trx
        .selectFrom('ludy_meetings.meeting_brief_draft')
        .select(sql<string>`updated_at::text`.as('updated_at'))
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('target_kind', '=', input.targetKind)
        .where('target_id', '=', input.targetId)
        .where('party_id', '=', input.partyId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if ((current ? new Date(current.updated_at).toISOString() : null) !== input.basedOn) {
        throw new DomainError('DRAFT_STALE', 409, 'This draft changed since you opened it; read it again before saving');
      }
    }

    const saved = await ctx.trx
      .insertInto('ludy_meetings.meeting_brief_draft')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        target_kind: input.targetKind,
        target_id: input.targetId,
        party_id: input.partyId,
        body,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id', 'target_kind', 'target_id', 'party_id']).doUpdateSet({
          body,
          updated_at: ctx.now,
        }),
      )
      .returning(['id', 'party_id', 'target_kind', 'target_id', 'body', sql<string>`updated_at::text`.as('updated_at')])
      .executeTakeFirstOrThrow();

    ctx.audit({ targetKind: input.targetKind, targetId: input.targetId, partyId: input.partyId, length: body.length });
    return zMeetingBriefDraftSaveOutput.parse({
      draft: {
        id: saved.id,
        partyId: saved.party_id,
        targetKind: saved.target_kind,
        targetId: saved.target_id,
        body: saved.body,
        updatedAt: new Date(saved.updated_at).toISOString(),
      },
    });
  },
});

export const briefDraftRemove = defineCommand({
  name: 'meetings.brief_draft.remove',
  input: zMeetingBriefDraftRemoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const result = await ctx.trx
      .deleteFrom('ludy_meetings.meeting_brief_draft')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('target_kind', '=', input.targetKind)
      .where('target_id', '=', input.targetId)
      .where('party_id', '=', input.partyId)
      .executeTakeFirst();
    const removed = Number(result.numDeletedRows ?? 0) > 0;
    ctx.audit({ targetKind: input.targetKind, targetId: input.targetId, partyId: input.partyId, removed });
    return zMeetingBriefDraftRemovedOutput.parse({ removed });
  },
});

export const briefDraftPutToNotes = defineCommand({
  name: 'meetings.brief_draft.put_to_notes',
  input: zMeetingBriefDraftPutToNotesInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingBriefDraftPutToNotesOutput> => {
    const { userId } = await readRecorderMeeting(ctx, input.meetingId, 'write its notes');

    if (input.targetKind === 'meeting' && input.targetId !== input.meetingId) {
      throw new DomainError('BRIEF_DRAFT_TARGET_MISMATCH', 400, 'Bản nháp không thuộc cuộc họp này');
    }
    if (input.targetKind === 'agenda') {
      const agenda = await ctx.trx
        .selectFrom('ludy_meetings.calendar_agenda as a')
        .innerJoin('ludy_kernel.calendar_connection as c', (join) => join.onRef('c.org_id', '=', 'a.org_id').onRef('c.id', '=', 'a.connection_id'))
        .select('a.meeting_id')
        .where('a.org_id', '=', ctx.orgId)
        .where('a.id', '=', input.targetId)
        .where('a.user_id', '=', userId)
        .where('c.status', '=', 'active')
        .where('c.read_events', '=', true)
        .executeTakeFirst();
      if (!agenda || agenda.meeting_id !== input.meetingId) {
        throw new DomainError('BRIEF_DRAFT_TARGET_MISMATCH', 400, 'Sự kiện lịch chưa được gắn vào cuộc họp này');
      }
    }

    if (input.targetKind === 'booking') {
      const bookingRes = await ctx.query<{ readable: boolean; calendarEventId: string | null }>('crm.booking.brief_target', {
        bookingId: input.targetId,
      });
      if (bookingRes.status !== 'ok' || !bookingRes.value.readable) {
        throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn');
      }
      if (!bookingRes.value.calendarEventId) {
        throw new DomainError('BRIEF_DRAFT_TARGET_MISMATCH', 400, 'Lịch hẹn chưa được gắn vào cuộc họp này');
      }
      const linkedMeeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('calendar_event_id', '=', bookingRes.value.calendarEventId)
        .executeTakeFirst();
      if (!linkedMeeting) {
        throw new DomainError('BRIEF_DRAFT_TARGET_MISMATCH', 400, 'Lịch hẹn chưa được gắn vào cuộc họp này');
      }
    }

    // Lock the meeting row strictly after confirming the caller is the recorder so concurrent put_to_notes calls
    // across multiple contacts append sequentially without hitting FOR SHARE RLS pitfalls for non-recorders.
    const lockedMeeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedMeeting || isMeetingTextExpired(lockedMeeting.text_day, clockNow(ctx))) {
      throw meetingNotFound();
    }
    if (lockedMeeting.recorder_user_id !== userId) {
      throw recorderOnly('write its notes');
    }

    const draft = await ctx.trx
      .selectFrom('ludy_meetings.meeting_brief_draft as d')
      .innerJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .select('d.body')
      .where('d.org_id', '=', ctx.orgId)
      .where('d.user_id', '=', userId)
      .where('d.target_kind', '=', input.targetKind)
      .where('d.target_id', '=', input.targetId)
      .where('d.party_id', '=', input.partyId)
      .where('p.erased_at', 'is', null)
      .executeTakeFirst();
    if (!draft) {
      throw new DomainError('BRIEF_DRAFT_NOT_FOUND', 404, 'Không tìm thấy bản nháp tóm tắt');
    }

    const existingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select('body')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();

    const existingBody = existingRow?.body ?? '';
    const plan = planAppendDraftToNotes(existingBody, draft.body, NOTES_BODY_MAX);
    if (plan.kind === 'empty') {
      throw new DomainError('INVALID', 422, 'Nội dung bản nháp không được trống');
    }
    if (plan.kind === 'full') {
      throw new DomainError(
        'BRIEF_DRAFT_NOTES_FULL',
        422,
        'Ghi chú cuộc họp đã đầy nên chưa thêm được bản nháp. Hãy rút gọn ghi chú trước.',
      );
    }
    if (plan.alreadyPresent) {
      const length = existingBody.length;
      ctx.audit({ meetingId: input.meetingId, partyId: input.partyId, length, truncated: false, alreadyPresent: true });
      return zMeetingBriefDraftPutToNotesOutput.parse({
        meetingId: input.meetingId,
        partyId: input.partyId,
        length,
        truncated: false,
      });
    }
    const { nextBody, truncated } = plan;

    await ctx.trx
      .insertInto('ludy_meetings.meeting_note')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, body: nextBody })
      .onConflict((oc) =>
        oc.columns(['org_id', 'meeting_id']).doUpdateSet({
          body: nextBody,
          updated_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({ meetingId: input.meetingId, partyId: input.partyId, length: nextBody.length, truncated, alreadyPresent: false });
    return zMeetingBriefDraftPutToNotesOutput.parse({
      meetingId: input.meetingId,
      partyId: input.partyId,
      length: nextBody.length,
      truncated,
    });
  },
});

export const briefDraftCommands = [briefDraftSave, briefDraftRemove, briefDraftPutToNotes];
export const briefDraftQueries = [briefDraftList];
