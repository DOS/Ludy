// SPDX-License-Identifier: AGPL-3.0-only
// Drafting structured minutes from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
// Recorder-only; requires zero transcript segments and non-empty, unredacted typed notes; returns only numbered note lines, language, and attendee display names (names only).
// Never touches Vy output sinks; counts/IDs only in audit. The run stores its checked proposal in its own private result and the apply (summary.ts) copies it (#5884).
import { createHash } from 'node:crypto';
import {
  ITEM_TEXT_MAX,
  NOTES_MINUTES_LINES_MAX,
  REDACTION_MARK_BY_KIND,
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
const ATTENDEES_MAX = 100;
const NOTE_LINE_BREAK_RE = /\r\n|\r|\n|\u2028|\u2029/;
const INLINE_CONTROL_WS_RE = /[\t\v\f\u0085]+/g;
const CONTROL_AND_FORMAT_RE = /[\p{Cc}\p{Cf}]+/gu;
const WHITESPACE_RE = /[\s\u0085\u2028\u2029]+/gu;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const NORMALIZED_REDACTION_MARKS: readonly string[] = [
  ...Object.values(REDACTION_MARK_BY_KIND).map((mark) => mark.normalize('NFC').toLowerCase()),
  ERASED_NOTE_MARK.normalize('NFC').toLowerCase(),
];

export function splitNoteLines(body: string): string[] {
  const lines: string[] = [];
  for (const raw of body.split(NOTE_LINE_BREAK_RE)) {
    const trimmed = raw
      .replace(INLINE_CONTROL_WS_RE, ' ')
      .replace(CONTROL_AND_FORMAT_RE, '')
      .trim();
    if (trimmed === '') continue;
    lines.push(trimmed);
    if (lines.length >= NOTES_MINUTES_LINES_MAX) break;
  }
  return lines;
}

export function hasRedactedNotes(body: string): boolean {
  // Normalize whitespace and strip control/format characters BEFORE NFC composition so format chars
  // placed between a base letter and combining mark or tabs/NBSP inside markers cannot bypass detection.
  const normalized = body
    .replace(WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_FORMAT_RE, '')
    .replace(/\s+/gu, ' ')
    .normalize('NFC')
    .toLowerCase();
  return hasRedactedMinutes([body]) || NORMALIZED_REDACTION_MARKS.some((mark) => normalized.includes(mark));
}

function truncateCodePointSafe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out.trimEnd();
}

export function sanitizeAttendeeNames(
  names: readonly string[],
  maxUnits = ITEM_TEXT_MAX,
  maxCount = ATTENDEES_MAX,
): string[] {
  if (maxCount <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const cleaned = raw
      .replace(LONE_SURROGATE_RE, '')
      .replace(WHITESPACE_RE, ' ')
      .replace(CONTROL_AND_FORMAT_RE, '')
      .replace(/\s+/gu, ' ')
      .trim()
      .normalize('NFC');
    const bounded = truncateCodePointSafe(cleaned, maxUnits);
    if (bounded === '') continue;
    const key = bounded.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(bounded);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function assertVyReasonAllowed(vy: string | null): void {
  if (vy === null) return;
  switch (vy) {
    case 'off':
      throw new DomainError('NOTES_MINUTES_OFF', 422, 'Vy notes minutes is turned off for this workspace');
    case 'forbidden':
      throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    case 'paused':
    case 'budget':
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    default:
      throw new DomainError('NOTES_MINUTES_OFF', 422, 'Vy notes minutes is not available right now');
  }
}

async function assertVyAllowed(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<void> {
  assertVyReasonAllowed(await vyReason(ctx));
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
  const publishedResult = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'published')
    .limit(1)
    .executeTakeFirst();
  const publishedItem = publishedResult
    ? undefined
    : await ctx.trx
        .selectFrom('ludy_meetings.action_item')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', meetingId)
        .where('stage', '=', 'published')
        .limit(1)
        .executeTakeFirst();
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
    attendees = sanitizeAttendeeNames((await attendeeNames(ctx, meetingId, meeting.recorder_user_id)).map((a) => a.name));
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
    await assertVyAllowed(ctx);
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
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can draft minutes from notes');
    }
    // Serialize start checks and run creation against concurrent publish, redaction, note edits, or transcript ingest.
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const state = await loadNotesMinutesState(ctx, input.meetingId, false);
    assertReadyState(state);
    await assertVyAllowed(ctx);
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
