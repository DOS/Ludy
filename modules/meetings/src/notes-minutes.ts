// SPDX-License-Identifier: AGPL-3.0-only
// Drafting structured minutes from the recorder's typed notes when a meeting has no audio recording (#5129, L32).
// Recorder-only; requires zero transcript segments and non-empty, unredacted typed notes; returns only numbered note lines, language, and attendee display names (names only).
// Never touches Vy output sinks; counts/IDs only in audit.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  ITEM_TEXT_MAX,
  ITEMS_PER_MEETING_MAX,
  NOTES_MINUTES_LINES_MAX,
  parseStoredSections,
  sectionsToText,
  templateSections,
  zMeetingRef,
  zNotesMinutesApplied,
  zNotesMinutesApply,
  zNotesMinutesFacts,
  zNotesMinutesStarted,
  zNotesMinutesStatus,
  type NotesMinutesApplied,
  type NotesMinutesFacts,
  type NotesMinutesStarted,
  type NotesMinutesStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { hasRedactedMinutes } from './catch-up.ts';
import { itemFlags, recorderMeeting } from './results.ts';
import { attendeeNames } from './speaker.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

export const NOTES_MINUTES_FEATURE = 'meetings.notes_minutes';

const ERASED_NOTE_MARK = '[đã xóa]';

export function splitNoteLines(body: string): string[] {
  const lines: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    lines.push(trimmed);
    if (lines.length >= NOTES_MINUTES_LINES_MAX) break;
  }
  return lines;
}

export function hasRedactedNotes(body: string): boolean {
  return hasRedactedMinutes([body]) || body.includes(ERASED_NOTE_MARK);
}

interface NotesMinutesLoaded {
  isRecorder: boolean;
  hasTranscript: boolean;
  noteBody: string;
  noteLines: string[];
  redacted: boolean;
  language: 'vi' | 'en';
  attendees: string[];
}

async function loadNotesMinutesState(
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
      noteBody: '',
      noteLines: [],
      redacted: false,
      language: 'vi',
      attendees: [],
    };
  }

  const seg = await ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select(sql<string>`count(*)::text`.as('n'))
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .executeTakeFirstOrThrow();
  const hasTranscript = Number(seg.n) > 0;

  const noteRow = await ctx.trx
    .selectFrom('ludy_meetings.meeting_note')
    .select('body')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .executeTakeFirst();
  const noteBody = noteRow?.body ?? '';
  const noteLines = splitNoteLines(noteBody);
  const redacted = hasRedactedNotes(noteBody);

  let language: 'vi' | 'en' = 'vi';
  let attendees: string[] = [];
  if (withAttendees && !hasTranscript && noteLines.length > 0 && !redacted) {
    const meta = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('language')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    if (meta?.language === 'en') language = 'en';
    attendees = (await attendeeNames(ctx, meetingId, meeting.recorder_user_id))
      .map((a) => a.name.trim().slice(0, ITEM_TEXT_MAX))
      .filter((n) => n !== '')
      .slice(0, 100);
  }

  return {
    isRecorder: true,
    hasTranscript,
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
    return zNotesMinutesFacts.parse({
      meetingId: input.meetingId,
      language: state.language,
      noteLines: state.noteLines,
      attendees: state.attendees,
      glossary: [],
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
    const state = await loadNotesMinutesState(ctx, input.meetingId, false);
    assertReadyState(state);
    const vy = await vyReason(ctx);
    if (vy === 'off') throw new DomainError('NOTES_MINUTES_OFF', 422, 'Vy notes minutes is turned off for this workspace');
    if (vy === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    if (vy === 'paused' || vy === 'budget') throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    let run: { runId: string };
    try {
      run = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
        feature: NOTES_MINUTES_FEATURE,
        subjectType: NOTES_MINUTES_FEATURE,
        subjectId: randomUUID(),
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

// The recorder's click that puts a proposal they read into the draft (#5787, #5789). The text is the model's, so every row is born tainted: the recorder reads it
// (meetings.draft.review) or rewrites it before anything is published, the "from Vy" badge shows, and the database refuses a tainted row at publish. It is one
// transaction (the summary and every item, or nothing), and a draft of the recorder's own is replaced only when they confirmed it (`replace`). A retry of the same
// proposal finds it already in the draft and writes nothing again. The proposal comes from the recorder's screen, not from a private result row (the run keeps counts only),
// so this command is no sink of MEMBER_VY_SINKS; a forged text gains nothing, it is tainted like the real one. The rows name no run: the database only requires a run on a
// row that is not tainted.
export const notesMinutesApply = defineCommand({
  name: 'meetings.notes_minutes.apply',
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  input: zNotesMinutesApply,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<NotesMinutesApplied> => {
    await recorderMeeting(ctx, input.meetingId, 'apply minutes drafted from notes');
    // The meeting row first (the order a save, a copy and a publish take), so they serialize with this apply. action_item.create and action_item.edit do not take it,
    // and draft_review (which clears a taint) does not either, so the draft rows are locked one by one below, where they are read.
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['summary_template', 'minutes_template_sections'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    // A meeting deleted since the check above is gone, not a server error.
    if (!row) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    // A proposal drafted from notes is for minutes still being written: once they are published it is refused (#5802 review).
    const publishedResult = await ctx.trx.selectFrom('ludy_meetings.meeting_result').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'published').executeTakeFirst();
    const publishedItem = publishedResult ? undefined : await ctx.trx.selectFrom('ludy_meetings.action_item').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'published').executeTakeFirst();
    if (publishedResult || publishedItem) throw new DomainError('NOTES_MINUTES_PUBLISHED', 409, 'The minutes of this meeting are already published');
    // On a template the text goes under the first heading, as the recorder's own save does it; the headings are code's.
    const copy = row.minutes_template_sections === null ? null : parseStoredSections(row.minutes_template_sections);
    const defs = templateSections(row.summary_template, copy);
    const lead = input.summary !== '' ? input.summary : (input.decisions[0] ?? '');
    if (lead === '' && input.items.length === 0) throw new DomainError('NOTES_MINUTES_EMPTY', 422, 'There is nothing to apply');
    const summary = lead === '' ? '' : defs.length === 0 ? lead : sectionsToText(row.summary_template, defs.map((d, i) => ({ key: d.key, text: i === 0 ? lead : '' })), copy);
    if (lead !== '' && summary === '') throw new DomainError('SUMMARY_REQUIRED', 422, 'Write at least one section');
    // An item the recorder drafted from a cue spoken to Vy (#4807) is not part of this and stays.
    const items = input.items.map((i) => ({ title: i.title, who: itemFlags(i.who).length > 0 ? '' : i.who, when: itemFlags(i.when).length > 0 ? '' : i.when }));
    // Read WITH A ROW LOCK: a concurrent edit (it renames, and clears the taint through draft_review) or a delete waits for this transaction, so what is read is what is
    // replaced below, and the deletes name these ids. A row created after the read has another id and is left alone.
    const draft = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['id', 'summary', 'decisions', 'tainted', sql<string>`updated_at::text`.as('updated')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .forNoKeyUpdate()
      .executeTakeFirst();
    const drafted = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'who_drafted', 'when_drafted', 'tainted', sql<string>`updated_at::text`.as('updated')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'draft')
      .where('status', '=', 'suggested')
      .where(sql<boolean>`NOT (flags @> '["asked_aloud"]'::jsonb)`)
      .orderBy('id')
      .forNoKeyUpdate()
      .execute();
    // What this apply leaves in the draft. The part a proposal brings (a summary, or items) replaces the draft's, a recorder's own one only when they confirmed it; a part it does
    // not bring leaves the recorder's own text alone, but the model's earlier unread text of that part goes, so an old suggestion never sits beside a new one.
    // The same proposal already in the draft, untouched since (still the model's text): a retry. Nothing is written again.
    const key = (t: string, w: string, d: string) => JSON.stringify([t, w, d]);
    const sameDecisions = draft !== undefined && Array.isArray(draft.decisions) && draft.decisions.length === input.decisions.length && draft.decisions.every((d, i) => d === input.decisions[i]);
    const resultDone = summary !== '' ? draft !== undefined && draft.tainted && draft.summary === summary && sameDecisions : !(draft?.tainted ?? false);
    const wanted = items.map((i) => key(i.title, i.who, i.when)).sort();
    const present = drafted.filter((i) => i.tainted).map((i) => key(i.title, i.who_drafted, i.when_drafted)).sort();
    const itemsDone = items.length > 0 ? drafted.every((i) => i.tainted) && present.length === wanted.length && present.every((k, i) => k === wanted[i]) : present.length === 0;
    if (resultDone && itemsDone) {
      return zNotesMinutesApplied.parse({ meetingId: input.meetingId, decisions: summary === '' ? 0 : input.decisions.length, items: items.length, replaced: false, alreadyApplied: true });
    }
    // What would be lost: a summary draft or a draft item the recorder wrote or read and kept, in a part this proposal brings.
    const ownResult = summary !== '' && draft !== undefined && !draft.tainted;
    const ownItems = items.length > 0 && drafted.some((i) => !i.tainted);
    if (ownResult || ownItems) {
      // The version of the draft the recorder would lose: which rows, and when each last changed. DRAFT_EXISTS hands it out and a replace must send it back, so a draft
      // that changed after the recorder was asked (a line edited, one added, a summary saved) is refused, not overwritten (#5802 review).
      const draftVersion = createHash('sha256')
        .update(JSON.stringify([ownResult && draft ? [draft.id, draft.updated] : null, ownItems ? drafted.filter((i) => !i.tainted).map((i) => [i.id, i.updated]) : []]))
        .digest('hex')
        .slice(0, 32);
      if (!input.replace) throw new DomainError('DRAFT_EXISTS', 409, 'You already have a draft; confirm to replace it', { draftVersion });
      if (input.draftVersion !== draftVersion) throw new DomainError('DRAFT_CHANGED', 409, 'Your draft changed since you were asked; review it and confirm again', { draftVersion });
    }
    // Only the rows that were read, and the model's text only while it is still the model's: the unread text always, the recorder's own only for a part the proposal
    // brings (the replace they confirmed, for the version above). A row that was created or cleared of its taint after the read is not named here, so it stays.
    if (draft !== undefined && summary !== '') {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('id', '=', draft.id).execute();
    } else if (draft !== undefined && draft.tainted) {
      await ctx.trx.deleteFrom('ludy_meetings.meeting_result').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft').where('id', '=', draft.id).where('tainted', '=', true).execute();
    }
    const unread = drafted.filter((i) => i.tainted).map((i) => i.id);
    const own = items.length > 0 ? drafted.filter((i) => !i.tainted).map((i) => i.id) : [];
    const draftItems = () => ctx.trx.deleteFrom('ludy_meetings.action_item').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).where('stage', '=', 'draft');
    if (unread.length > 0) await draftItems().where('id', 'in', unread).where('tainted', '=', true).execute();
    if (own.length > 0) await draftItems().where('id', 'in', own).execute();
    if (items.length > 0) {
      const kept = await ctx.trx.selectFrom('ludy_meetings.action_item').select(sql<number>`count(*)::int`.as('n')).where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).executeTakeFirstOrThrow();
      if (kept.n + items.length > ITEMS_PER_MEETING_MAX) throw new DomainError('TOO_MANY_ITEMS', 422, 'A meeting holds at most 100 action items');
    }
    if (summary !== '') {
      // The result's feature column only takes 'manual', 'meetings.summary' and 'meetings.live_notes'; the taint, not the feature, is what the gate and the badge read.
      await ctx.trx
        .insertInto('ludy_meetings.meeting_result')
        .values({ org_id: ctx.orgId, meeting_id: input.meetingId, summary, decisions: sql`${JSON.stringify(input.decisions)}::jsonb`, feature: 'meetings.summary', stage: 'draft', tainted: true })
        .execute();
    }
    for (const item of items) {
      await ctx.trx
        .insertInto('ludy_meetings.action_item')
        .values({
          org_id: ctx.orgId,
          meeting_id: input.meetingId,
          title: item.title,
          who_drafted: item.who,
          who_parsed: null,
          when_drafted: item.when,
          when_parsed: null,
          transcript_seconds: null,
          flags: sql`${JSON.stringify(itemFlags(item.title))}::jsonb`,
          stage: 'draft',
          status: 'suggested',
          tainted: true,
        })
        .execute();
    }
    const replaced = ownResult || ownItems;
    // Computed before the call: a fact that reads a classified column by name (the summary's text) is refused by the audit-facts scan, and the audit holds counts only.
    const decisionCount = lead === '' ? 0 : input.decisions.length;
    ctx.audit({ meetingId: input.meetingId, decisionCount, itemCount: items.length, replaced });
    return zNotesMinutesApplied.parse({ meetingId: input.meetingId, decisions: decisionCount, items: items.length, replaced, alreadyApplied: false });
  },
});

export const notesMinutesCommands = [notesMinutesStart, notesMinutesApply];
export const notesMinutesQueries = [notesMinutesStatus, notesMinutesFacts];
