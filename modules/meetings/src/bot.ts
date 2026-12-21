// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's session and capture grant (ADR-0052 L4b-2, issue #6080, plan docs/plan/meetings.md). A recorder who wants the bot in a Zoom call of a meeting of their own confirms with a click, and
// meetings.bot.start does the three things that must hold before any bot exists, with no call to Zoom and no model:
//   1. It refuses unless the deployment's bot switch is on (MEETINGS_BOT, off by default: with it off this command refuses with BOT_OFF and nothing else of Meetings changes), and unless the caller is
//      the recorder of the meeting (an owner, an admin or a reader who is not the recorder is refused), the meeting has its consent record (CONSENT_MISSING: no record, no bot), the recording has not ended,
//      and the call is a Zoom call (BOT_PLATFORM_UNSUPPORTED; one platform, no calendar auto-join: the recorder names the call).
//   2. It takes the meeting's capture as kind 'bot' through capture_open, the one rule of ADR-0055: a second capture of the same call, or of this meeting, is refused with CAPTURE_ALREADY_RUNNING.
//   3. It issues the capture grant: 32 random bytes shown once in the answer, of which only the SHA-256 is kept (ludy_meetings.bot_session), good for BOT_GRANT_TTL_SECONDS, bound to this one meeting, and
//      spent by its first exchange (bot_grant_exchange, for the API login alone, #6081). A later slice presents it; this one never reads it back.
// The grant is a one-time credential: the command takes no idempotency key (a replay would store it), and neither the audit row, the events nor any log holds it.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  BOT_GRANT_TTL_SECONDS,
  captureCallOf,
  zBotConfirmNotice,
  zBotNoticeConfirmed,
  zBotStart,
  zBotStarted,
  zBotStartedNoGrant,
  zBotStatus,
  zBotStop,
  zBotStopped,
  zBotStreamEnded,
  zBotStreamEndedDone,
  zMeetingBotChunk,
  zMeetingRef,
  type BotNoticeConfirmed,
  type BotSessionStatus,
  type BotStarted,
  type BotStartedNoGrant,
  type BotStatus,
  type BotStopped,
  type BotStreamEndedDone,
  type CaptureRunning,
  type MeetingLiveChunkRecorded,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { endCapture, openCapture } from './capture.ts';
import { recordLivePiece } from './live.ts';
import { lockMeetingMedia } from './media-record.ts';
import { vnDay } from './retention.ts';
import { ROLES, lockMeeting, openMeeting, userOf } from './transcript.ts';

// Off unless the deployment's MEETINGS_BOT is on (the kernel sets it at boot, as it does for the summary switch).
let botEnabled = false;
export function setBotEnabled(enabled: boolean): void {
  botEnabled = enabled;
}

// On when the stream is started through Zoom's own RTMS (MEETINGS_BOT_ZOOM_RTMS, #7112): the start answer then carries no grant, because the kernel makes the grant itself when an agent launches the stream.
let botRtmsEnabled = false;
export function setBotRtmsEnabled(enabled: boolean): void {
  botRtmsEnabled = enabled;
}

// The meeting a recorder's bot command acts on, with what every gate below reads. Read once before the locks (so a non-recorder is refused before it can wait on, or hold, the meeting row) and again after
// them (#10387): a meeting deleted, ended, or whose consent record or retention changed between the first read and the lock is judged as it is now, never as it was.
async function readBotMeeting(ctx: CommandContext, meetingId: string) {
  return ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'ended_at',
      'live_notes',
      'consent_confirmed_by',
      'consent_notice_version',
      sql<string>`audio_retention_date::text`.as('audio_day'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
}

type BotMeeting = NonNullable<Awaited<ReturnType<typeof readBotMeeting>>>;

// 404 for a meeting gone or past its text period, 403 for anyone but its recorder.
function requireRecorder(ctx: CommandContext, meeting: BotMeeting | undefined, userId: string, forbidden: string): BotMeeting {
  if (!meeting || (meeting.text_day !== null && meeting.text_day <= vnDay(ctx.now))) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, forbidden);
  return meeting;
}

// The gates of a bot that may still record: the consent record (ADR-0047 point 6), the audio period, and a recording not yet ended.
function requireRecordable(ctx: CommandContext, meeting: BotMeeting): void {
  if (meeting.consent_confirmed_by !== meeting.recorder_user_id || meeting.consent_notice_version.trim() === '') {
    throw new DomainError('CONSENT_MISSING', 409, 'The meeting has no consent record');
  }
  if (meeting.audio_day <= vnDay(ctx.now)) throw new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
  if (meeting.ended_at !== null) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
}

// The longest a piece may claim its audio began, counting the time the kernel held it: a bound only so the interval arithmetic stays sane. It is far above LIVE_CHUNK_WINDOW_SECONDS, so it never pushes a
// piece's start later than the bot said (which would loosen the notice gate); a claim beyond it is refused whole.
const MAX_PIECE_AGO_MS = 24 * 3600 * 1000;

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
  handler: async (ctx: CommandContext, input): Promise<BotStarted | BotStartedNoGrant> => {
    const userId = userOf(ctx.actor);
    if (!botEnabled) throw new DomainError('BOT_OFF', 422, 'The meeting bot is not turned on here');
    const meeting = requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may start the bot');
    requireRecordable(ctx, meeting);
    const call = captureCallOf(input.joinUrl);
    if (call === null || call.platform !== 'zoom') throw new DomainError('BOT_PLATFORM_UNSUPPORTED', 422, 'The bot joins Zoom calls only');
    // Lock order matches meetings.bot.chunk, meetingRecordingStopped, and recordSealedMedia: live media advisory lock first, then meeting row, then capture/session.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // Judged again as the locked row now stands (#10387): deleted, ended, consent withdrawn or retention passed while this waited.
    requireRecordable(ctx, requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may start the bot'));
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
    // With RTMS on the session still needs a hash (the column is required), but of a value nobody is shown: the kernel replaces it with a fresh grant at launch (bot_rtms_launch_claim). Until then no grant opens it.
    const grant = randomBytes(32).toString('base64url');
    const grantHash = createHash('sha256').update(grant).digest('hex');
    const { rows } = await sql<{ id: string; expires_at: Date | string }>`
      SELECT id, expires_at FROM ludy_meetings.bot_session_open(${input.meetingId}::uuid, ${grantHash}::text, ${BOT_GRANT_TTL_SECONDS}::integer)`.execute(ctx.trx);
    const session = rows[0];
    if (!session) throw new DomainError('INTERNAL', 500, 'The bot session was not recorded');
    // The audit row names the session and the meeting; it never holds the grant, its hash or the call's address.
    ctx.audit({ meetingId: input.meetingId, sessionId: session.id, platform: 'zoom' });
    const answer = { sessionId: session.id, meetingId: input.meetingId, expiresAt: new Date(session.expires_at).toISOString() };
    if (botRtmsEnabled) return zBotStartedNoGrant.parse(answer);
    return zBotStarted.parse({ ...answer, grant });
  },
});

// A piece of audio from the bot of one meeting (L4b-3, #6081, ADR-0052). The actor is the recorder's own user actor carrying the `bot` facet the HTTP edge made from the session token: the runtime has already refused it
// every other command and query, and a meeting that is not its own. Here the session is read again, in the transaction of the piece and under the row lock of the session (bot_session_use): claimed, its token
// unexpired, the capture open, the recorder still a member. A refusal of any of that is one 401 for every reason. The same sealing and rows as meetings.live.chunk follow (a key per piece `live:<seq>`,
// a live_chunk row, the caps, a duplicate by seq answered once, the window), and the capture's heartbeat is renewed in the same transaction, so a bot that streams keeps its capture. Until the bot has told the
// participants in the call (notice_confirmed_at, #6083) a piece is refused with BOT_NOTICE_PENDING and nothing is stored. The audit row names the session (the runtime adds actorVia 'bot'), never audio or a key.
export const meetingBotChunk = defineCommand({
  name: 'meetings.bot.chunk',
  input: zMeetingBotChunk,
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
    return recordLivePiece(ctx, input, actor.userId, {
      allowWithoutLiveNotes: true,
      // The notice was confirmed, but a piece whose audio began before that moment holds audio from before the participants were told (#7098, ADR-0052): it is refused whole, and the bot drops it. It runs after a
      // piece already kept has been answered as kept (a retry of a kept piece is never refused). The start is the database's own clock now, less what the bot said (startedAgoMs, which the bot counts from its own
      // clock and pads by a second) and less the time this kernel has had the request since it came in (receivedAtMs: the body, the sealing, the store, the locks), so no clock of the bot's is compared with ours
      // and a slow kernel makes the gate stricter, never looser. The same session row is held (FOR UPDATE) by bot_session_use above, so the moment read is the one that gated the piece. No row, or no moment, refuses.
      beforeStore: async () => {
        const held = input.receivedAtMs === undefined ? 0 : Math.max(0, Math.round(performance.now() - input.receivedAtMs));
        // Never clamped down to the window (#10387): a lower `ago` would move the piece's start later and loosen the gate on a slow kernel. Only an absurd claim is bounded, and it is refused.
        const ago = input.startedAgoMs + held;
        if (!Number.isSafeInteger(ago) || ago > MAX_PIECE_AGO_MS) throw new DomainError('BOT_PIECE_BEFORE_NOTICE', 409, 'The piece holds audio from before the participants were told');
        // The moment is read from this bot's own session, not whichever session of the meeting is latest.
        const gate = await sql<{ before_notice: boolean | null }>`
          SELECT (pg_catalog.clock_timestamp() - (${ago}::bigint * interval '1 millisecond')) < notice_confirmed_at AS before_notice
            FROM ludy_meetings.bot_session_status(${input.meetingId}::uuid)
           WHERE session_id = ${bot.sessionId}::uuid`.execute(ctx.trx);
        if (gate.rows[0]?.before_notice !== false) throw new DomainError('BOT_PIECE_BEFORE_NOTICE', 409, 'The piece holds audio from before the participants were told');
      },
    });
  },
});

const BOT_STATUS_CODES: Record<number, BotSessionStatus> = { 1: 'waiting', 2: 'claimed', 3: 'ended' };

// What the recorder's bot card shows (L4b-5, #6083): whether the bot switch is on and the latest bot session's non-secret state,
// capture liveness, and piece count. Only the meeting's recorder sees the session; any other reader gets session: null.
export const meetingBotStatus = defineQuery({
  name: 'meetings.bot.status',
  input: zMeetingRef,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: QueryContext, input): Promise<BotStatus> => {
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    if (!botEnabled) return zBotStatus.parse({ enabled: false, session: null });
    if (meeting.recorder_user_id !== userId) return zBotStatus.parse({ enabled: true, session: null });
    const { rows } = await sql<{
      session_id: string;
      status_code: number;
      created_at: Date | string;
      expires_at: Date | string;
      claimed_at: Date | string | null;
      notice_confirmed_at: Date | string | null;
      ended_at: Date | string | null;
      capture_open: boolean;
      capture_lost: boolean;
      chunk_count: number;
    }>`
      SELECT session_id, status_code, created_at, expires_at, claimed_at, notice_confirmed_at, ended_at, capture_open, capture_lost, chunk_count
        FROM ludy_meetings.bot_session_status(${input.meetingId}::uuid)`.execute(ctx.trx);
    const row = rows[0];
    if (!row) return zBotStatus.parse({ enabled: true, session: null });
    // An unknown code is a broken definer, not an ended session: fail closed rather than show a state that may be false (#10387).
    const status = BOT_STATUS_CODES[Number(row.status_code)];
    if (status === undefined) throw new DomainError('INTERNAL', 500, 'The bot session has an unknown status');
    return zBotStatus.parse({
      enabled: true,
      session: {
        sessionId: row.session_id,
        status,
        createdAt: new Date(row.created_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(),
        claimedAt: row.claimed_at ? new Date(row.claimed_at).toISOString() : null,
        noticeConfirmedAt: row.notice_confirmed_at ? new Date(row.notice_confirmed_at).toISOString() : null,
        endedAt: row.ended_at ? new Date(row.ended_at).toISOString() : null,
        captureOpen: row.capture_open,
        captureLost: row.capture_lost,
        chunkCount: Number(row.chunk_count),
      },
    });
  },
});

// Confirms that the participants in the call have been told the bot is recording (#6083, ADR-0052): stamps notice_confirmed_at once
// on the active bot session, unblocking meetings.bot.chunk. Recorder only, behind MEETINGS_BOT.
export const meetingBotConfirmNotice = defineCommand({
  name: 'meetings.bot.confirm_notice',
  input: zBotConfirmNotice,
  risk: 'R2',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<BotNoticeConfirmed> => {
    const userId = userOf(ctx.actor);
    if (!botEnabled) throw new DomainError('BOT_OFF', 422, 'The meeting bot is not turned on here');
    const meeting = requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may confirm the bot notice');
    requireRecordable(ctx, meeting);
    // Same lock order as meetings.bot.start and meetings.bot.chunk: media advisory lock first, then meeting row.
    await lockMeetingMedia(ctx, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // Judged again under the lock (#10387): no notice is confirmed for a meeting ended, emptied of consent or past retention while this waited.
    requireRecordable(ctx, requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may confirm the bot notice'));
    const { rows } = await sql<{ session_id: string; notice_confirmed_at: Date | string }>`
      SELECT session_id, notice_confirmed_at FROM ludy_meetings.bot_session_confirm_notice(${input.meetingId}::uuid)`.execute(ctx.trx);
    const confirmed = rows[0];
    if (!confirmed) throw new DomainError('BOT_SESSION_NOT_FOUND', 409, 'No active bot session was found for this meeting');
    const noticeConfirmedAt = new Date(confirmed.notice_confirmed_at).toISOString();
    ctx.audit({ meetingId: input.meetingId, sessionId: confirmed.session_id });
    return zBotNoticeConfirmed.parse({ sessionId: confirmed.session_id, meetingId: input.meetingId, noticeConfirmedAt });
  },
});

// One-click stop and delete (#6083, ADR-0052): ends the bot session and its token immediately, closes the bot capture, and if no
// final recording exists, discards unfinalized live pieces (crypto-shredding live:* keys first), deletes live preview lines, stops any
// running live-notes Vy window, and stamps meeting.ended_at. Idempotent when repeated or after a dropped stream.
export const meetingBotStop = defineCommand({
  name: 'meetings.bot.stop',
  input: zBotStop,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<BotStopped> => {
    const userId = userOf(ctx.actor);
    if (!botEnabled) throw new DomainError('BOT_OFF', 422, 'The meeting bot is not turned on here');
    requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may stop the bot');
    await lockMeetingMedia(ctx, input.meetingId);
    await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    // Read again under the lock (#10387), so live_notes and ended_at are the row's as it stands now.
    const meeting = requireRecorder(ctx, await readBotMeeting(ctx, input.meetingId), userId, 'Only the meeting recorder may stop the bot');
    const { rows: endedRows } = await sql<{ session_id: string; ended_at: Date | string }>`
      SELECT session_id, ended_at FROM ludy_meetings.bot_session_end(${input.meetingId}::uuid)`.execute(ctx.trx);
    const endedSession = endedRows[0] ?? null;
    const { rows: capRows } = await sql<{ kind: string; ended: boolean; lost: boolean }>`
      SELECT kind, (ended_at IS NOT NULL) AS ended, (ended_reason = 'lost') AS lost FROM ludy_meetings.capture_session
       WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid`.execute(ctx.trx);
    const capture = capRows[0];
    const isBotCapture = capture?.kind === 'bot';
    // A repeat stop (#10387): no session was ended now, the bot capture is already closed as stopped and the meeting already ended. Nothing is closed, stopped or stamped again; the discard below still runs
    // (it finds nothing on a true repeat) so no live piece can outlive a stop.
    const alreadyStopped = endedSession === null && capture?.kind === 'bot' && capture.ended && !capture.lost && meeting.ended_at !== null;
    const stopped = endedSession !== null || isBotCapture;
    let chunksDiscarded = 0;
    let liveLinesDeleted = 0;
    if (stopped) {
      if (isBotCapture && !alreadyStopped) await endCapture(ctx, input.meetingId, 'stopped');
      const { rows: recRows } = await sql<{ recorded: boolean }>`
        SELECT (EXISTS (SELECT 1 FROM ludy_meetings.audio_segment WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid)
             OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_video WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid)) AS recorded`.execute(ctx.trx);
      if (recRows[0]?.recorded !== true) {
        const { rows: discarded } = await sql<{ n: number }>`
          SELECT ludy_meetings.live_chunk_discard(${ctx.orgId}::uuid, ${input.meetingId}::uuid) AS n`.execute(ctx.trx);
        chunksDiscarded = Number(discarded[0]?.n ?? 0);
        const deletedLines = await ctx.trx
          .deleteFrom('ludy_meetings.live_line')
          .where('org_id', '=', ctx.orgId)
          .where('meeting_id', '=', input.meetingId)
          .executeTakeFirst();
        liveLinesDeleted = Number(deletedLines.numDeletedRows ?? 0);
        if (meeting.live_notes && !alreadyStopped) {
          await ctx.tryRun(
            'meetings.live.stop',
            { meetingId: input.meetingId },
            { recover: (refusal) => refusal.code === 'MEDIA_RETENTION_PASSED' || refusal.code === 'LIVE_NOTES_NOT_ENABLED' },
          );
        }
        if (!alreadyStopped) {
          await ctx.trx
            .updateTable('ludy_meetings.meeting')
            .set({ ended_at: sql`COALESCE(ended_at, ${ctx.now}::timestamptz)`, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.meetingId)
            .execute();
        }
      }
    }
    ctx.audit({
      meetingId: input.meetingId,
      ...(endedSession ? { sessionId: endedSession.session_id } : {}),
      stopped,
      chunksDiscarded,
      liveLinesDeleted,
    });
    return zBotStopped.parse({
      meetingId: input.meetingId,
      sessionId: endedSession?.session_id ?? null,
      stopped,
      chunksDiscarded,
      liveLinesDeleted,
    });
  },
});

// System-only stream-end cleanup (#6083): called by the worker when the bot stream drops ('lost') or ends ('stopped').
export const meetingBotStreamEnded = defineCommand({
  name: 'meetings.bot.stream_ended',
  input: zBotStreamEnded,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<BotStreamEndedDone> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'System only');
    const streamLost = input.reason === 'lost';
    const endedReason = streamLost ? 'lost' : 'stopped';
    // System actors cannot read ludy_meetings.meeting or capture_session under RLS, so take the per-meeting media advisory lock and
    // delegate both the bot_session and capture_session updates to the worker-only SECURITY DEFINER function.
    await lockMeetingMedia(ctx, input.meetingId);
    const { rows } = await sql<{ ended: boolean }>`
      SELECT ludy_meetings.bot_session_end_system(${ctx.orgId}::uuid, ${input.sessionId}::uuid, ${input.meetingId}::uuid, ${endedReason}::text) AS ended`.execute(ctx.trx);
    const ended = rows[0]?.ended === true;
    ctx.audit({ meetingId: input.meetingId, sessionId: input.sessionId, endedReason, ended });
    return zBotStreamEndedDone.parse({ sessionId: input.sessionId, meetingId: input.meetingId, ended });
  },
});

export const botQueries = [meetingBotStatus];
export const botCommands = [meetingBotStart, meetingBotChunk, meetingBotConfirmNotice, meetingBotStop, meetingBotStreamEnded];
