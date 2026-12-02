// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's Vy drafts a written procedure (a title and numbered steps, each citing the transcript lines it rests on) from the meeting's transcript, and the recorder may keep it as
// ONE private note. The start and the status here follow the open points' (#4768): a switch, the recorder, a transcript, not while it is being transcribed; the proposal goes back to the recorder's browser and the
// run's result row holds counts only (apps/kernel member-vy-ports.ts), under a random subject, so a meeting's delete has no row of it to drop beyond the row's own expiry.
// The save is the recorder's explicit second click, with the proposal as it was shown. Nothing sent by the client is trusted: the route has already checked every step against the transcript with the agent's full
// checks, and this command loads the transcript itself, under the meeting's lock, and applies the plain-text, citation and figure rules of the contract again (procedureProblem), so a step the rules refuse is never
// written. The note body is made by code from the checked steps (procedureBody), never the model's markup; the note is the Notes command's (notes.note.from_meeting_procedure: private, tainted, linked to the
// meeting, removed by the meeting's delete). Nothing is shared, published or made a task, and the save needs no model: it works with AI off.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  procedureBody,
  procedureClean,
  procedureProblem,
  zProcedureSave,
  zProcedureSaved,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  type ProcedureLine,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, lockMeeting, openMeeting, userOf } from './transcript.ts';

export const PROCEDURE_FEATURE = 'meetings.procedure';

// Starts the recorder's own Vy run for this meeting's procedure: the recorder only, with the deployment's switch on and a transcript to read, not while this meeting is being transcribed. The kernel's run.start then
// checks vy.use, the kill switches, the global ai switch and the budget, and makes the member's Vy and this run. Nothing is read or sent here.
export const procedureStart = defineCommand({
  name: 'meetings.procedure.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to write a procedure from the meeting');
    // The meeting's media lock and a FOR SHARE hold on the meeting, as the open points', the summary's and the commitments' start take them (#3187).
    await lockMeetingMedia(ctx, input.meetingId);
    await ctx.trx.selectFrom('ludy_meetings.meeting').select('id').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).forShare().execute();
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    const any = await ctx.trx.selectFrom('ludy_meetings.transcript_segment').select('id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).limit(1).executeTakeFirst();
    if (!any) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: PROCEDURE_FEATURE, subjectType: PROCEDURE_FEATURE, subjectId: randomUUID() });
    // The proposal rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether this deployment lets the recorder's Vy write a procedure from the meeting, for the button.
export const procedureStatus = defineQuery({
  name: 'meetings.procedure.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // The save writes a note through the Notes app: with Notes off for the org the recorder would pay for a model run and then fail to save, so the card is not offered.
    const reason = !isSummaryEnabled() || !ctx.installed('notes') ? ('off' as const) : meeting.recorder_user_id !== userId ? ('not_recorder' as const) : null;
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// The recorder's save of the proposal they read: one private note. The recorder's own reads of the meeting's lines (the working draft while one exists, else the published lines), under the meeting's lock so a
// redaction, a re-transcription or a delete cannot land between the check and the write.
export const procedureSave = defineCommand({
  name: 'meetings.procedure.save',
  input: zProcedureSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can save a procedure from the meeting');
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const rows = await ctx.trx
      .selectFrom('ludy_meetings.transcript_segment')
      .select([sql<number>`pg_catalog.floor(start_seconds)::int`.as('second'), 'speaker_label', 'text', 'stage'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .execute();
    if (rows.length === 0) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to check the procedure against');
    // The same lines the recorder reads (meetings.transcript.get): the working draft while one exists, else everything that is there.
    const shown = rows.some((r) => r.stage === 'draft') ? rows.filter((r) => r.stage === 'draft') : rows;
    const lines: ProcedureLine[] = shown.map((r) => ({ second: Number(r.second), speaker: String(r.speaker_label), text: r.text }));
    const title = procedureClean(input.title);
    const steps = input.steps.map((s) => ({ text: procedureClean(s.text), who: s.who, cites: s.cites }));
    const broken = procedureProblem(title, steps, lines);
    if (broken) {
      throw new DomainError('PROCEDURE_STEP_REFUSED', 422, 'The procedure no longer passes the checks against the transcript; ask Vy to write it again', { problem: broken.problem, step: broken.step });
    }
    const body = procedureBody(steps);
    const written = await ctx.run<{ noteId: string; revision: number }>('notes.note.from_meeting_procedure', { meetingId: input.meetingId, title, body });
    // The meeting id and counts only: the title and the steps are the note's, and the note's id is left out so the audit never pairs a private note with the meeting it came from (the note's own audit row has it).
    ctx.audit({ meetingId: input.meetingId, steps: steps.length, titleChars: Array.from(title).length, bodyChars: body.length });
    return zProcedureSaved.parse({ meetingId: input.meetingId, noteId: written.noteId, revision: written.revision });
  },
});

export const procedureCommands = [procedureStart, procedureSave];
export const procedureQueries = [procedureStatus];
