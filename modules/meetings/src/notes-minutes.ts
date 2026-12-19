// SPDX-License-Identifier: AGPL-3.0-only
// Drafting structured minutes from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
// Recorder-only; requires zero transcript segments and non-empty, unredacted typed notes; returns only numbered note lines, language, and attendee display names (names only).
// Never touches Vy output sinks; counts/IDs only in audit. The run stores its checked proposal in its own private result and the apply (summary.ts) copies it (#5884).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  ITEM_TEXT_MAX,
  NOTES_MINUTES_LINES_MAX,
  zMeetingRef,
  zNotesMinutesFacts,
  zNotesMinutesStarted,
  zNotesMinutesStatus,
  type NotesMinutesFacts,
  type NotesMinutesStarted,
  type NotesMinutesStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { hasRedactedMinutes } from './catch-up.ts';
import { attendeeNames } from './speaker.ts';
import { ROLES, lockMeeting, openMeeting, userOf } from './transcript.ts';

export const NOTES_MINUTES_FEATURE = 'meetings.notes_minutes';

const ERASED_NOTE_MARK = '[đã xóa]';
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;

export function splitNoteLines(body: string): string[] {
  const lines: string[] = [];
  for (const raw of body.split(/\r\n|\r|\n|\u2028|\u2029/)) {
    const trimmed = raw.trim();
    if (trimmed.replace(INVISIBLE, '').trim() === '') continue;
    if (trimmed === '') continue;
    lines.push(trimmed);
    if (lines.length >= NOTES_MINUTES_LINES_MAX) break;
  }
  return lines;
}

export function hasRedactedNotes(body: string): boolean {
  return hasRedactedMinutes([body]) || body.normalize('NFC').toLowerCase().includes(ERASED_NOTE_MARK);
}

interface NotesMinutesLoaded {
  isRecorder: boolean;
  hasTranscript: boolean;
  // The minutes are already published (a published result or item): a proposal drafted from the notes has nothing to land in.
  published: boolean;
  noteBody: string;
  noteLines: string[];
  redacted: boolean;
  language: 'vi' | 'en';
  attendees: string[];
}

// A fingerprint of the numbered lines the model is shown: the run stores it with its proposal, and the apply refuses a proposal written from other notes.
export function notesFingerprint(noteLines: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(noteLines)).digest('hex');
}

export async function loadNotesMinutesState(
  ctx: QueryContext | CommandContext,
  meetingId: string,
  withAttendees: boolean,
): Promise<NotesMinutesLoaded> {
  const userId = userOf(ctx.actor);
  const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId);
  if (meeting.recorder_user_id !== userId) {
    return {
      isRecorder: false,
      hasTranscript: false,
      published: false,
      noteBody: '',
      noteLines: [],
      redacted: false,
      language: 'vi',
      attendees: [],
    };
  }

  const seg = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .limit(1)
    .executeTakeFirst();
  const hasTranscript = seg !== undefined;

  const noteRow = await ctx.trx
    .selectFrom('ludy_meetings.meeting_note')
    .select('body')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .executeTakeFirst();
  const noteBody = noteRow?.body ?? '';
  const noteLines = splitNoteLines(noteBody);
  const redacted = hasRedactedNotes(noteBody);
  const publishedResult = await ctx.trx.selectFrom('ludy_meetings.meeting_result').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('stage', '=', 'published').executeTakeFirst();
  const publishedItem = publishedResult ? undefined : await ctx.trx.selectFrom('ludy_meetings.action_item').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', meetingId).where('stage', '=', 'published').executeTakeFirst();
  const published = publishedResult !== undefined || publishedItem !== undefined;

  let language: 'vi' | 'en' = 'vi';
  let attendees: string[] = [];
  if (withAttendees && !hasTranscript && noteLines.length > 0 && !redacted && !published) {
    const meta = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('language')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    if (meta?.language === 'en') language = 'en';
    const seen = new Set<string>();
    for (const a of await attendeeNames(ctx, meetingId, meeting.recorder_user_id)) {
      const clean = a.name.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
      const name = Array.from(clean).slice(0, ITEM_TEXT_MAX).join('').trim();
      const key = name.normalize('NFC').toLowerCase();
      if (name === '' || seen.has(key)) continue;
      seen.add(key);
      attendees.push(name);
      if (attendees.length >= 100) break;
    }
  }

  return {
    isRecorder: true,
    hasTranscript,
    published,
    noteBody,
    noteLines,
    redacted,
    language,
    attendees,
  };
}

// Fails closed: any reason Vy is not available refuses, including one added later.
function assertVyAllowed(reason: Awaited<ReturnType<typeof vyReason>>): void {
  if (reason === null) return;
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  throw new DomainError('NOTES_MINUTES_OFF', 422, 'Vy notes minutes is turned off for this workspace');
}

function assertReadyState(state: NotesMinutesLoaded): void {
  if (!state.isRecorder) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can draft minutes from notes');
  }
  if (state.hasTranscript) {
    throw new DomainError('NOTES_MINUTES_HAS_TRANSCRIPT', 422, 'Meeting already has a transcript');
  }
  if (state.noteLines.length === 0) {
    throw new DomainError('NOTES_MINUTES_NO_NOTES', 422, 'Add typed notes before drafting minutes');
  }
  if (state.redacted) {
    throw new DomainError('NOTES_MINUTES_REDACTED', 422, 'Meeting notes contain redacted details');
  }
  // Asked before any model call, so no AI budget is spent on a proposal the apply would refuse (#5884).
  if (state.published) {
    throw new DomainError('NOTES_MINUTES_PUBLISHED', 409, 'The minutes of this meeting are already published');
  }
}

export const notesMinutesStatus = defineQuery({
  name: 'meetings.notes_minutes.status',
  access: ROLES,
  input: zMeetingRef,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesMinutesStatus> => {
    const state = await loadNotesMinutesState(ctx, input.meetingId, false);
    let reason: NotesMinutesStatus['reason'] = null;
    if (!state.isRecorder) {
      reason = 'not_recorder';
    } else if (state.hasTranscript) {
      reason = 'has_transcript';
    } else if (state.noteLines.length === 0) {
      reason = 'no_notes';
    } else if (state.redacted) {
      reason = 'redacted';
    } else if (state.published) {
      reason = 'published';
    } else {
      reason = await vyReason(ctx);
    }
    return zNotesMinutesStatus.parse({
      meetingId: input.meetingId,
      available: reason === null,
      reason,
      estimate: null,
    });
  },
});

export const notesMinutesFacts = defineQuery({
  name: 'meetings.notes_minutes.facts',
  sensitive: true,
  access: ROLES,
  input: zMeetingRef,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesMinutesFacts> => {
    const state = await loadNotesMinutesState(ctx, input.meetingId, true);
    assertReadyState(state);
    assertVyAllowed(await vyReason(ctx));
    return zNotesMinutesFacts.parse({
      meetingId: input.meetingId,
      language: state.language,
      noteLines: state.noteLines,
      attendees: state.attendees,
      glossary: [],
      notesHash: notesFingerprint(state.noteLines),
    });
  },
});

export const notesMinutesStart = defineCommand({
  name: 'meetings.notes_minutes.start',
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  input: zMeetingRef,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesMinutesStarted> => {
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const state = await loadNotesMinutesState(ctx, input.meetingId, false);
    assertReadyState(state);
    assertVyAllowed(await vyReason(ctx));
    let run: { runId: string };
    try {
      run = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
        feature: NOTES_MINUTES_FEATURE,
        // The meeting, as the summary and chapters runs: the result is then dropped with the meeting's other private results when it is redacted or erased, and the apply
        // finds the proposal as the run of this meeting (#5884).
        subjectType: 'meeting',
        subjectId: input.meetingId,
      });
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'VY_RUN_BUSY') {
        throw new DomainError('NOTES_MINUTES_BUSY', 409, 'Vy is already drafting minutes from notes; try again in a moment');
      }
      throw error;
    }
    ctx.audit({ meetingId: input.meetingId, noteLines: state.noteLines.length, runId: run.runId });
    return zNotesMinutesStarted.parse({ meetingId: input.meetingId, runId: run.runId });
  },
});

// meetings.notes_minutes.apply lives in summary.ts, beside the other copies of a finished Vy result (#5884): it reads the run's private result, so it is a sink of MEMBER_VY_SINKS.
export const notesMinutesCommands = [notesMinutesStart];
export const notesMinutesQueries = [notesMinutesStatus, notesMinutesFacts];
