// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's session and capture grant (ADR-0052 L4b-2, issue #6080, plan docs/plan/meetings.md). A recorder who wants the bot in a Zoom call of a meeting of their own confirms with a click, and
// meetings.bot.start does the three things that must hold before any bot exists, with no call to Zoom and no model:
//   1. It refuses unless the deployment's bot switch is on (MEETINGS_BOT, off by default: with it off this command refuses with BOT_OFF and nothing else of Meetings changes), and unless the caller is
//      the recorder of the meeting (an owner, an admin or a reader who is not the recorder is refused), the meeting has its consent record (CONSENT_MISSING: no record, no bot), the recording has not ended,
//      and the call is a Zoom call (BOT_PLATFORM_UNSUPPORTED; one platform, no calendar auto-join: the recorder names the call).
//   2. It takes the meeting's capture as kind 'bot' through capture_open, the one rule of ADR-0055: a second capture of the same call, or of this meeting, is refused with CAPTURE_ALREADY_RUNNING.
//   3. It issues the capture grant: 32 random bytes shown once in the answer, of which only the SHA-256 is kept (ludy_meetings.bot_session), good for BOT_GRANT_TTL_SECONDS, bound to this one meeting, and
//      spent by its first claim (bot_grant_claim, for the worker login alone). A later slice presents it; this one never reads it back.
// The grant is a one-time credential: the command takes no idempotency key (a replay would store it), and neither the audit row, the events nor any log holds it.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { BOT_GRANT_TTL_SECONDS, captureCallOf, zBotStart, zBotStarted, zMeetingLiveChunk, type BotStarted, type CaptureRunning, type MeetingLiveChunkRecorded } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { openCapture } from './capture.ts';
import { recordLivePiece } from './live.ts';
import { lockMeetingMedia } from './media-record.ts';
import { vnDay } from './retention.ts';
import { ROLES, lockMeeting, userOf } from './transcript.ts';

// Off unless the deployment's MEETINGS_BOT is on (the kernel sets it at boot, as it does for the summary switch).
let botEnabled = false;
export function setBotEnabled(enabled: boolean): void {
  botEnabled = enabled;
}

export const meetingBotStart = defineCommand({
  name: 'meetings.bot.start',
  input: zBotStart,
  // A bot joins a call other people are in: the recorder's confirmed click (R2). Nothing leaves the database in this slice (the join is a later one), so the side effect is internal.
  risk: 'R2',
  sideEffect: 'internal',
  access: ROLES,
  // The grant is a one-time credential in the answer: it must never be stored for a replay.
  noIdempotency: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<BotStarted> => {
    const userId = userOf(ctx.actor);
    if (!botEnabled) throw new DomainError('BOT_OFF', 422, 'The meeting bot is not turned on here');
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select([
        'id',
        'recorder_user_id',
        'ended_at',
        'consent_confirmed_by',
        'consent_notice_version',
        sql<string>`audio_retention_date::text`.as('audio_day'),
        sql<string | null>`text_retention_date::text`.as('text_day'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meeting || (meeting.text_day !== null && meeting.text_day <= vnDay(ctx.now))) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may start the bot');
    // No bot without the record of who told the participants (ADR-0047 point 6): confirmed by the recorder, with a notice version.
    if (meeting.consent_confirmed_by !== meeting.recorder_user_id || meeting.consent_notice_version.trim() === '') {
      throw new DomainError('CONSENT_MISSING', 409, 'The meeting has no consent record');
    }
    if (meeting.audio_day <= vnDay(ctx.now)) throw new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
    if (meeting.ended_at !== null) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
    const call = captureCallOf(input.joinUrl);
    if (call === null || call.platform !== 'zoom') throw new DomainError('BOT_PLATFORM_UNSUPPORTED', 422, 'The bot joins Zoom calls only');
    // Lock order matches meetings.bot.chunk, meetingRecordingStopped, and recordSealedMedia: live media advisory lock first, then meeting row, then capture/session.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const { rows: lockedMeeting } = await sql<{ ended: boolean }>`
      SELECT (ended_at IS NOT NULL) AS ended FROM ludy_meetings.meeting WHERE org_id = ${ctx.orgId}::uuid AND id = ${input.meetingId}::uuid`.execute(ctx.trx);
    if (lockedMeeting[0]?.ended === true) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
    // A meeting has one capture row for its whole life (capture_session_meeting_uq): when it has one, the meeting is either being recorded by something (the call is held) or its recording is over.
    const { rows: existing } = await sql<{ kind: CaptureRunning['kind']; since: Date | string; live: boolean }>`
      SELECT kind, started_at AS since, (ended_at IS NULL AND last_seen_at >= pg_catalog.now() - interval '90 seconds') AS live
        FROM ludy_meetings.capture_session WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid`.execute(ctx.trx);
    let held = existing[0];
    if (held && !held.live && held.kind === 'bot') {
      // The restart rule (#6081): a bot capture that went silent, or was stopped, before ANY piece of this meeting was stored was never a recording, so the recorder may start a bot again. The definer removes that
      // capture and ends its sessions; a capture with a stored piece stays as it is (LIVE_CLOSED below).
      const { rows: restarted } = await sql<{ done: boolean }>`SELECT ludy_meetings.bot_capture_restart(${input.meetingId}::uuid) AS done`.execute(ctx.trx);
      if (restarted[0]?.done === true) held = undefined;
    }
    if (held) {
      if (!held.live) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
      // The recorder is the attendee of their own meeting, so they are told who holds it and since when (the details of ADR-0055 section 3.5).
      const details: CaptureRunning = { kind: held.kind, since: new Date(held.since).toISOString() };
      throw new DomainError('CAPTURE_ALREADY_RUNNING', 409, 'This meeting is already being recorded', details);
    }
    // The call's key and the one-call-at-a-time rule of the recorder: refused with CAPTURE_ALREADY_RUNNING when the call, or the recorder, is already held. The join address is read into a key and never stored.
    await openCapture(ctx, input.meetingId, { joinUrl: input.joinUrl }, 'bot');
    const grant = randomBytes(32).toString('base64url');
    const grantHash = createHash('sha256').update(grant).digest('hex');
    const { rows } = await sql<{ id: string; expires_at: Date | string }>`
      SELECT id, expires_at FROM ludy_meetings.bot_session_open(${input.meetingId}::uuid, ${grantHash}::text, ${BOT_GRANT_TTL_SECONDS}::integer)`.execute(ctx.trx);
    const session = rows[0];
    if (!session) throw new DomainError('INTERNAL', 500, 'The bot session was not recorded');
    // The audit row names the session and the meeting; it never holds the grant, its hash or the call's address.
    ctx.audit({ meetingId: input.meetingId, sessionId: session.id, platform: 'zoom' });
    return zBotStarted.parse({ sessionId: session.id, meetingId: input.meetingId, expiresAt: new Date(session.expires_at).toISOString(), grant });
  },
});

// A piece of audio from the bot of one meeting (L4b-3, #6081, ADR-0052). The actor is the recorder's own user actor carrying the `bot` facet the HTTP edge made from the session token: the runtime has already refused it
// every other command and query, and a meeting that is not its own. Here the session is read again, in the transaction of the piece and under the row lock of the session (bot_session_use): claimed, its token
// unexpired, the capture open, the recorder still a member. A refusal of any of that is one 401 for every reason. The same sealing and rows as meetings.live.chunk follow (a key per piece `live:<seq>`,
// a live_chunk row, the caps, a duplicate by seq answered once, the window), and the capture's heartbeat is renewed in the same transaction, so a bot that streams keeps its capture. Until the bot has told the
// participants in the call (notice_confirmed_at, #6083) a piece is refused with BOT_NOTICE_PENDING and nothing is stored. The audit row names the session (the runtime adds actorVia 'bot'), never audio or a key.
export const meetingBotChunk = defineCommand({
  name: 'meetings.bot.chunk',
  input: zMeetingLiveChunk,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  bot: { meetingField: 'meetingId' },
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<MeetingLiveChunkRecorded> => {
    const actor = ctx.actor;
    // The runtime refused anything else before the input was read; this is the second lock of the same door.
    if (actor.type !== 'user' || !actor.bot || actor.bot.meetingId !== input.meetingId) throw new DomainError('FORBIDDEN', 403, 'Phiên bot không được thực hiện việc này', { rule: 'bot_facet' });
    const bot = actor.bot;
    if (!botEnabled) throw new DomainError('BOT_OFF', 422, 'The meeting bot is not turned on here');
    // The lock order of every command that touches a meeting's media (the live advisory lock first, as media.record, live.assemble and import take it), then the meeting row as meetings.bot.start does, then the session
    // row: no two of them wait on each other in a circle. recordLivePiece takes the advisory lock again, which the same transaction holds already.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const { rows } = await sql<{ notice_confirmed: boolean }>`
      SELECT notice_confirmed FROM ludy_meetings.bot_session_use(${bot.sessionId}::uuid, ${input.meetingId}::uuid)`.execute(ctx.trx);
    const used = rows[0];
    if (!used) throw new DomainError('UNAUTHENTICATED', 401, 'Phiên bot không còn hiệu lực');
    if (!used.notice_confirmed) throw new DomainError('BOT_NOTICE_PENDING', 409, 'The bot has not told the participants it is recording yet');
    return recordLivePiece(ctx, input, actor.userId, {});
  },
});

export const botCommands = [meetingBotStart, meetingBotChunk];
