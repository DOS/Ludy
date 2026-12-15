// SPDX-License-Identifier: AGPL-3.0-only
// "Ghi chú của tôi" (Meetings A5, #3163, plan docs/plan/meetings-integrations.md section 4.4): the recorder's own rough notes of a meeting. They are theirs alone to read and write (row
// security on ludy_meetings.meeting_note says so for every other member, owner and admin included, and for any agent context), typed by hand and never the model's, so there is no
// taint here and nothing needs AI. Saving an empty text deletes them. The notes go with the meeting (cascade: the recorder's delete, an owner's delete, the retention shred, the org purge).
// Vy's expansion of them is a separate run of the recorder's own Vy (apps/kernel member-vy-ports.ts) and lands in a Vy result the recorder copies into their draft, as the summary does.
// Audit rows carry the meeting id and a length, never the text.
import { NOTES_BODY_MAX, zMeetingRef, zNotes, zNotesAppend, zNotesAppended, zNotesSave, zNotesSaved, type Notes } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { sql } from 'kysely';
import { recorderMeeting } from './results.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, lockMeeting, openMeeting, userOf } from './transcript.ts';

const WRITERS = ROLES;
// Collapse whitespace/newlines/tabs (plus NEL) to single spaces first, then strip remaining Unicode Cc control chars (U+0000..U+001F, U+007F..U+009F).
const WHITESPACE_RUN_RE = /[\s\u0085]+/g;
const CONTROL_CHARS_RE = /\p{Cc}/gu;

/** Formats elapsed recording seconds as `[mm:ss]` (or `[h:mm:ss]` when >= 3600s), matching the web recorder and desktop pill. */
export function formatNoteTimestamp(elapsedSeconds: number): string {
  const total = Math.max(0, Math.floor(elapsedSeconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `[${h}:${two(m)}:${two(s)}]` : `[${two(m)}:${two(s)}]`;
}

/** Sanitizes optional quick-note text and formats one timestamped private-note line (`[mm:ss] <text>` or `[mm:ss] ★`). */
export function formatNoteAppendLine(elapsedSeconds: number, text?: string): string {
  const stamp = formatNoteTimestamp(elapsedSeconds);
  const cleanText = (text ?? '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `${stamp} ${cleanText || '★'}`;
}

export const notesSave = defineCommand({
  name: 'meetings.notes.save',
  input: zNotesSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    await recorderMeeting(ctx, input.meetingId, 'write its notes');
    const body = input.body.trim();
    // The limit is in code points, as the contract's and put_to_notes' (#5785): an astral character is one.
    const points = Array.from(body).length;
    if (points > NOTES_BODY_MAX) throw new DomainError('NOTES_TOO_LONG', 422, 'The notes are too long');
    // The meeting row is held first, as put_to_notes holds it (brief-draft.ts): a save and a put run one after the other, never between the read and the write of the other (#5786).
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // The note the editor loaded must still be the note: a put_to_notes, a redaction (#6056) or another tab wrote since, and a save from older text (or omitting basedOn, #6060) would silently
    // put removed text back. Omitting basedOn is treated as null ("no note yet"), so initial saves succeed while any overwrite or clear of an existing note must carry its current updatedAt stamp.
    const current = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select(sql<string>`updated_at::text`.as('updated_at'))
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    const now = current ? new Date(current.updated_at).toISOString() : null;
    const expected = input.basedOn ?? null;
    if (now !== expected) throw new DomainError('NOTES_STALE', 409, 'The notes changed since you opened them; read them again before saving');
    if (body === '') {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_note').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).execute();
      ctx.audit({ meetingId: input.meetingId, length: 0 });
      return zNotesSaved.parse({ meetingId: input.meetingId, saved: false, updatedAt: null });
    }
    // One row a meeting: a second save at the same moment waits on the first's row and then replaces it.
    const row = await ctx.trx
      .insertInto('ludy_meetings.meeting_note')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, body })
      .onConflict((oc) => oc.columns(['org_id', 'meeting_id']).doUpdateSet({ body, updated_at: ctx.now }))
      .returning(sql<string>`updated_at::text`.as('updated_at'))
      .executeTakeFirstOrThrow();
    ctx.audit({ meetingId: input.meetingId, length: body.length });
    return zNotesSaved.parse({ meetingId: input.meetingId, saved: true, updatedAt: new Date(row.updated_at).toISOString() });
  },
});

// The recorder's own notes of the meeting; any other member is refused (the table shows them none either), and the read leaves an audit row naming the meeting.
export const notesGet = defineQuery({
  name: 'meetings.notes.get',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<Notes> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can read its notes');
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select(['body', sql<string>`updated_at::text`.as('updated_at')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    return zNotes.parse({ meetingId: input.meetingId, body: row?.body ?? '', updatedAt: row ? new Date(row.updated_at).toISOString() : null });
  },
});

// Write-only live quick note or timestamp bookmark append from Ludy Desktop or Chrome Extension (#8827, ADR-0047 point 10).
// Appends one `[mm:ss]` line to the recorder's private notes (`ludy_meetings.meeting_note`) and NEVER reads or returns note content.
export const notesAppend = defineCommand({
  name: 'meetings.notes.append',
  input: zNotesAppend,
  extension: { scope: 'meetings' },
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (ctx.actor.type === 'user' && ctx.actor.extension) {
      // Acquire the meeting row lock BEFORE checking ended_at or reading notes so appends serialize cleanly against
      // meetings.media.record, meetings.meeting.recording_stopped, and concurrent meetings.notes.save calls (zero TOCTOU).
      // RLS UPDATE policy on ludy_meetings.meeting admits only the recorder, so non-recorders receive uniform 404 here.
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
      const meeting = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', 'extension_token_id', 'ended_at', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      if (
        !meeting ||
        meeting.recorder_user_id !== userId ||
        meeting.extension_token_id !== ctx.actor.extension.tokenId ||
        (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(ctx.now))
      ) {
        throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
      }
      if (meeting.ended_at !== null) {
        throw new DomainError('MEETING_CAPTURE_ENDED', 409, 'This recording has already ended');
      }
    } else {
      await recorderMeeting(ctx, input.meetingId, 'write its notes');
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    }

    const line = formatNoteAppendLine(input.elapsedSeconds, input.text);
    const existingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting_note')
      .select('body')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .executeTakeFirst();
    const existing = existingRow?.body ?? '';
    const nextBody = existing ? `${existing}\n${line}` : line;
    const points = Array.from(nextBody).length;
    if (points < 1 || points > NOTES_BODY_MAX) {
      throw new DomainError('NOTES_TOO_LONG', 422, 'The notes are too long');
    }

    const row = await ctx.trx
      .insertInto('ludy_meetings.meeting_note')
      .values({ org_id: ctx.orgId, meeting_id: input.meetingId, body: nextBody })
      .onConflict((oc) => oc.columns(['org_id', 'meeting_id']).doUpdateSet({ body: nextBody, updated_at: ctx.now }))
      .returning(sql<string>`updated_at::text`.as('updated_at'))
      .executeTakeFirstOrThrow();
    ctx.audit({ meetingId: input.meetingId, length: nextBody.length, elapsedSeconds: input.elapsedSeconds });
    return zNotesAppended.parse({
      meetingId: input.meetingId,
      saved: true,
      updatedAt: new Date(row.updated_at).toISOString(),
    });
  },
});

export const notesCommands = [notesSave, notesAppend];
export const notesQueries = [notesGet];
