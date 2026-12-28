// SPDX-License-Identifier: AGPL-3.0-only
// Transcription as the recorder's own Vy, the part that never reads a private result row (issue #2578, M4b; #2941): the start and the status. The copy of a finished
// result, which does, is in transcribe.ts. The shape, as decided on #2578 and #2756:
//
//   meetings.transcript.start        the recorder's own action: starts the recorder's Vy run for this meeting (kernel.member_vy.run.start, which checks
//                                    vy.use, the four kill switches and the budget) and asks the worker for the job through an event that carries ids only.
//   (the worker)                     enters the recorder's member-scoped context for that one run (memberVyRuntime), reads the audio through
//                                    kernel.member_vy.meeting_audio.open, transcribes it metered by audio length, and writes ONLY kernel.member_vy_result.
//   meetings.transcript.copy_result  the recorder's own action again, in their user context: copies a finished result into the draft transcript
//                                    (ludy_meetings.transcript_segment). Only the recorder can run it; no member-scoped context writes a meeting table.
//   meetings.transcript.status       what the recorder's screen shows: switched on or not, and the state of the latest run.
//
// Transcription is off unless the deployment turns it on (MEETINGS_TRANSCRIBE, with a provider): the module works with it off, and `start` refuses
// with TRANSCRIBE_OFF. A kill switch or a spent budget refuses with the kernel's AI_BUDGET_EXHAUSTED, as for every use of Vy. The audit rows and the
// event carry ids and counts, never text.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  zTranscribeCancel,
  zTranscribeRunRef,
  zTranscribeStart,
  type TranscribeStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

// Whether this deployment transcribes (MEETINGS_TRANSCRIBE=on with a provider), set at start-up from the config like the Message-ID domain: false until set.
// False: no run starts and the screen shows no button.
let transcribeEnabled = false;
export function setTranscribeEnabled(enabled: boolean): void {
  transcribeEnabled = enabled;
}

// Whether the deployment has a credential key (CREDENTIAL_KEY or CREDENTIAL_KEY_FILE). Without it the worker cannot open the meeting's media key, so a run
// started here would only fail at its first read (MEDIA_KEY_UNAVAILABLE) after it took a run slot: refused at the start instead, with its own code (#2863 item 2),
// and the screen shows no button. True until set, so a test that does not care is unaffected; the kernel sets it from the config at start-up.
let transcribeBroker = true;
export function setTranscribeBroker(configured: boolean): void {
  transcribeBroker = configured;
}

export const TRANSCRIBE_FEATURE = 'meetings.transcribe';
const FEATURE = TRANSCRIBE_FEATURE;

// One start or cancel of a member's transcription at a time (#3033): a transaction-level advisory lock per (org, member). Without it two starts for two meetings (two tabs) both
// pass the "another meeting is being transcribed" check before either commits, and the second supersedes the first run. With it the second waits for the first, then finds the
// first run live and is refused. The lock is released at commit or rollback.
async function lockTranscription(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const key = `meetings.transcribe:${orgId.trim().toLowerCase()}:${userId.trim().toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

// Acquires FOR SHARE on the meeting row and re-verifies active text retention against vnDay(now)
// and recorder ownership under the lock (#11169). When meeting_update RLS returns 0 rows, re-reads
// unlocked to distinguish a concurrent recorder transfer on a readable unexpired meeting (403)
// from concurrent deletion or text-retention expiry (404).
async function lockMeetingForStart(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
  userId: string,
  now: Date,
): Promise<{ id: string; recorder_user_id: string; audio_day: string | null; text_day: string | null }> {
  const locked = await trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      sql<string | null>`audio_retention_date::text`.as('audio_day'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', orgId)
    .where('id', '=', meetingId)
    .forShare()
    .executeTakeFirst();
  if (!locked) {
    const readable = await openMeeting(trx, orgId, meetingId, now);
    if (readable.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can start its transcription');
    }
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (locked.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can start its transcription');
  }
  return locked;
}

async function meetingHasAudio(trx: QueryContext['trx'], orgId: string, meetingId: string): Promise<boolean> {
  const row = await trx.selectFrom('ludy_meetings.audio_segment').select('id').where('org_id', '=', orgId).where('meeting_id', '=', meetingId).executeTakeFirst();
  return row !== undefined;
}

export const transcriptStart = defineCommand({
  name: 'meetings.transcript.start',
  input: zTranscribeStart,
  // The recorder's click sends the meeting's audio to the transcription provider and spends the AI budget: an external effect (R2, plan section 4.7),
  // the click being the person's approval of that spend.
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can start its transcription');
    }
    // The meeting's media lock, as a recording takes it (#3187): a late complete upload that replaces a joined recording checks, under the lock, that no run was started on
    // the joined audio. A start either commits first and is seen there, or waits for the replacement and then finds the new audio.
    await lockMeetingMedia(ctx, input.meetingId);
    if (!transcribeEnabled) throw new DomainError('TRANSCRIBE_OFF', 422, 'Transcription is not turned on here; the meeting works as it did');
    if (!transcribeBroker) throw new DomainError('TRANSCRIBE_NO_BROKER', 503, 'Transcription needs the deployment credential key (CREDENTIAL_KEY or CREDENTIAL_KEY_FILE); ask the operator');
    // The meeting row is held while the run is made, so a delete that races this start waits for it (and then removes the run through the trigger) instead of
    // leaving an empty failed result row behind.
    const locked = await lockMeetingForStart(ctx.trx, ctx.orgId, input.meetingId, userId, now);
    if (!(await meetingHasAudio(ctx.trx, ctx.orgId, input.meetingId))) throw new DomainError('MEETING_NO_AUDIO', 422, 'This meeting has no audio to transcribe');
    // The audio's period ends on its date, not at the nightly shred (#2579): from that day a run would only fail, so none starts (the door refuses it too, #2863 item 1).
    if (locked.audio_day === null || dayText(locked.audio_day) <= vnDay(now)) {
      throw new DomainError('MEDIA_KEY_SHREDDED', 404, 'Meeting media retention has ended');
    }
    await lockTranscription(ctx.trx, ctx.orgId, userId);
    // A run of this meeting that is still going is not started over: the kernel's start would cancel it after it spent budget. Nor is a transcription of ANOTHER meeting of
    // the recorder that is still going (live and not expired) cut off by this one (#3029): the kernel's rule is that a start supersedes a run of the same feature, which is
    // meant for a crashed or abandoned run, so a transcript is never lost to a second recording. Other uses of Vy (a summary, a note) no longer touch it at all.
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: FEATURE, subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is already being transcribed');
    const other = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: FEATURE });
    if (other.status !== 'ok' || other.value.live) throw new DomainError('TRANSCRIBE_OTHER_RUNNING', 409, 'Another meeting of yours is still being transcribed; wait for it to finish');
    // A meeting whose transcription is finished is not transcribed again by one click (#6032): the provider bills the whole audio again, and the recorder already has the result (in their
    // private result for 30 days, or in the draft they copied it into). A redo names itself (`confirmRedo`, the recorder's own confirmation on the screen). A first transcription, and a retry
    // after a failed or stopped run (the latest run is then failed, which costs nothing it already had), need nothing. The result a redaction dropped is no finished run: the redo it needs is allowed.
    const finished = await ctx.query<{ state: 'running' | 'ready' | 'failed'; expiresAt?: unknown } | null>('kernel.member_vy.run.latest', {
      feature: FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    if (finished.status !== 'ok') {
      throw new DomainError('TRANSCRIBE_DONE', 409, 'Could not verify whether this meeting was already transcribed; try again');
    }
    let redo = false;
    if (finished.value !== null && finished.value.state === 'ready') {
      const expiresMs = typeof finished.value.expiresAt === 'string' ? Date.parse(finished.value.expiresAt) : Number.NaN;
      const nowMs = now.getTime();
      // A ready run whose finite expiresAt is <= clockNow(ctx) has no copyable result left (matching transcriptStatus -> 'none');
      // fail closed (redo = true) when expiresAt is missing, non-string, unparseable, or still in the future.
      redo = !Number.isFinite(expiresMs) || !Number.isFinite(nowMs) || expiresMs > nowMs;
    }
    if (redo && input.confirmRedo !== true) {
      throw new DomainError('TRANSCRIBE_DONE', 409, 'This meeting was already transcribed; start again only to redo it, which uses the AI budget again');
    }
    // The kernel's start checks vy.use, the org, module and agent kill switches, the global ai switch and the budget (AI_BUDGET_EXHAUSTED), and makes the
    // member's Vy and this run (a result row in status running, the subject this meeting).
    const started = await ctx.run<{ runId: string; resultId: string }>('kernel.member_vy.run.start', { feature: FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    // The recording is in use from here on: a late complete upload no longer replaces a joined recording (#3187).
    await markAudioUsed(ctx, input.meetingId);
    const agent = await ctx.trx
      .selectFrom('ludy_kernel.agent')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'member_vy')
      .where('member_user_id', '=', userId)
      .executeTakeFirstOrThrow();
    await ctx.emit('meetings.transcript.requested', { meetingId: input.meetingId, runId: started.runId, agentId: agent.id });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId, redo });
    return { meetingId: input.meetingId, runId: started.runId };
  },
});

export const transcriptCancel = defineCommand({
  name: 'meetings.transcript.cancel',
  input: zTranscribeCancel,
  // Stopping the recorder's own run spends nothing and sends nothing: internal, and the recorder's own click (R1).
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can stop its transcription');
    }
    await lockTranscription(ctx.trx, ctx.orgId, userId);
    // Re-verify meeting existence, text retention, and recorder ownership after waiting on the advisory lock
    // (unlocked read avoids lock-order inversion with transcriptStart and meeting deletion).
    const verified = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (verified.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can stop its transcription');
    }
    // The recorder's own latest run for this meeting; the kernel command stops it only if it is still running, and answers the same for a run that is not (or no longer) theirs.
    const latest = await ctx.query<{ runId: string } | null>('kernel.member_vy.run.latest', { feature: FEATURE, subjectType: 'meeting', subjectId: input.meetingId });
    if (latest.status !== 'ok' || latest.value === null) return { meetingId: input.meetingId, cancelled: false };
    const stopped = await ctx.run<{ cancelled: boolean }>('kernel.member_vy.run.cancel', { runId: latest.value.runId });
    ctx.audit({ meetingId: input.meetingId, runId: latest.value.runId, cancelled: stopped.cancelled });
    return { meetingId: input.meetingId, cancelled: stopped.cancelled };
  },
});

export const transcriptStatus = defineQuery({
  name: 'meetings.transcript.status',
  input: zTranscribeRunRef,
  access: ROLES,
  handler: async (ctx, input): Promise<TranscribeStatus> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const none: TranscribeStatus = { meetingId: input.meetingId, enabled: transcribeEnabled && transcribeBroker, state: 'none', runId: null, errorCode: null };
    if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) return none;
    // The state of the recorder's own latest run for this meeting, from the kernel (no row of the private result is read here).
    const latest = await ctx.query<{ runId: string; state: 'running' | 'ready' | 'failed'; errorCode: string | null; expiresAt?: unknown } | null>('kernel.member_vy.run.latest', {
      feature: FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    if (latest.status !== 'ok' || latest.value === null) return none;
    if (latest.value.state === 'ready') {
      const expiresMs = typeof latest.value.expiresAt === 'string' ? Date.parse(latest.value.expiresAt) : Number.NaN;
      const nowMs = now.getTime();
      if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs) || expiresMs <= nowMs) return none;
    }
    return { meetingId: input.meetingId, enabled: transcribeEnabled && transcribeBroker, state: latest.value.state, runId: latest.value.runId, errorCode: latest.value.errorCode };
  },
});

export interface PostCallMeetingOwner {
  meetingId: string;
  recorderUserId: string;
}

const zPostCallOwnerInput = zTranscribeRunRef.extend({
  requireUnused: z.boolean().optional(),
});

// Worker-only authoritative lookup of the meeting's recorder (#13450): resolves recorder_user_id
// directly from ludy_meetings.meeting via scalar-only SECURITY DEFINER meeting_post_call_owner (never trusting event payloads).
export const postCallOwner = defineQuery({
  name: 'meetings.post_call.owner',
  input: zPostCallOwnerInput,
  access: 'system',
  handler: async (ctx, input): Promise<PostCallMeetingOwner | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may resolve post-call meeting ownership');
    }
    const requireUnused = input.requireUnused ?? true;
    const { rows } = await sql<{ recorder_user_id: string }>`
      SELECT recorder_user_id
      FROM ludy_meetings.meeting_post_call_owner(${ctx.orgId}::uuid, ${input.meetingId}::uuid, ${requireUnused}::boolean)
    `.execute(ctx.trx);
    const row = rows[0];
    if (!row) return null;
    return {
      meetingId: input.meetingId,
      recorderUserId: row.recorder_user_id,
    };
  },
});

// Worker-only stamp of audio_used_at once an automated post-call transcription run starts (#13450):
// serializes with late complete-upload replacement under the meeting's live media advisory lock.
export const postCallMarkUsed = defineCommand({
  name: 'meetings.post_call.mark_used',
  input: zTranscribeRunRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<{ meetingId: string; marked: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may mark post-call audio used');
    }
    const { rows } = await sql<{ marked: boolean }>`
      SELECT ludy_meetings.meeting_post_call_mark_used(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS marked
    `.execute(ctx.trx);
    const marked = rows[0]?.marked === true;
    ctx.audit({ meetingId: input.meetingId, marked });
    return { meetingId: input.meetingId, marked };
  },
});

export const transcribeRunCommands = [transcriptStart, transcriptCancel, postCallMarkUsed];
export const transcribeRunQueries = [transcriptStatus, postCallOwner];
