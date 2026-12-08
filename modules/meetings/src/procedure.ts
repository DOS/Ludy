// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" (#5888): the recorder's Vy drafts a written procedure (a title and numbered steps, each citing the transcript lines it rests on) from the meeting's transcript, and the recorder may keep it as
// ONE private note. The start, the status and the facts are here; the recorder's save (meetings.procedure.save) is a copy of a finished Vy result and lives with the other copies in summary.ts.
// The run's subject is the meeting, and its private result (sealed to the recorder) holds the checked proposal and a fingerprint of the transcript lines it was written from (procedureTranscriptHash, over ALL the
// lines the proposal was written from, read by loadProcedureLines): a meeting's delete drops the result and cancels a run in flight, a redaction drops it through kernel.member_vy.subject_results.drop, and the save
// refuses a proposal whose lines changed since. The audit rows hold ids and counts, never text. Nothing here publishes anything or makes a task.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  zProcedureFacts,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  type ProcedureFacts,
  type ProcedureLine,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';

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
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: PROCEDURE_FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // The proposal rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether the recorder's Vy may write a procedure from the meeting now (Notes installed, the recorder, the deployment's switch, vy.use, kill switches and budget), for the button.
export const procedureStatus = defineQuery({
  name: 'meetings.procedure.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // The save writes a note through the Notes app: with Notes off for the org the recorder would pay for a model run and then fail to save, so the card is not offered.
    const reason = !ctx.installed('notes') ? ('off' as const) : meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// The lines a proposal is written from and checked against: the recorder's own read of the meeting's transcript, the working draft lines while any draft line exists, else all lines, in the order the transcript page
// shows them. `share` holds the rows FOR SHARE (the save, which must not see lines the draft purge deletes meanwhile). An unattributed line has an empty speaker label.
export async function loadProcedureLines(ctx: { trx: QueryContext['trx']; orgId: string }, meetingId: string, share = false): Promise<ProcedureLine[]> {
  const query = ctx.trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select([sql<number>`pg_catalog.floor(start_seconds)::int`.as('second'), 'speaker_label', 'text', 'stage'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .orderBy('start_seconds')
    .orderBy('id');
  const rows = await (share ? query.forShare() : query).execute();
  const shown = rows.some((r) => r.stage === 'draft') ? rows.filter((r) => r.stage === 'draft') : rows;
  return shown.map((r) => ({ second: Number(r.second), speaker: r.speaker_label ?? '', text: r.text }));
}

// The fingerprint of the lines a proposal was written from: the first 32 hex characters of the sha256 of `[[second, speaker, text], ...]` in order. The run stores it and the save compares it with the lines now.
export function procedureTranscriptHash(lines: readonly ProcedureLine[]): string {
  return createHash('sha256')
    .update(JSON.stringify(lines.map((l) => [l.second, l.speaker, l.text])))
    .digest('hex')
    .slice(0, 32);
}

// The lines of one run, for the route that asks the model (never an RPC route of its own): the recorder only, with the fingerprint of exactly these lines. The transcript is the meeting's text, so a read leaves an audit row naming the meeting.
export const procedureFacts = defineQuery({
  name: 'meetings.procedure.facts',
  input: zSummaryRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<ProcedureFacts> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to write a procedure from the meeting');
    const lines = await loadProcedureLines(ctx, input.meetingId);
    if (lines.length === 0) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    const row = await ctx.trx.selectFrom('ludy_meetings.meeting').select('language').where('org_id', '=', ctx.orgId).where('id', '=', input.meetingId).executeTakeFirstOrThrow();
    return zProcedureFacts.parse({ meetingId: input.meetingId, language: row.language === 'en' ? 'en' : 'vi', lines, transcriptHash: procedureTranscriptHash(lines) });
  },
});

export const procedureCommands = [procedureStart];
export const procedureQueries = [procedureStatus, procedureFacts];
