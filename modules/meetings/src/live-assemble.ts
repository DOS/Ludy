// SPDX-License-Identifier: AGPL-3.0-only
// Assemble the live pieces into the recording when the final upload never arrives (issue #3126, ADR-0052 L4a). The pieces of #3109 are consecutive slices of one MediaRecorder
// stream, so in order they ARE the recording (piece 0 carries the container header). When the window of the pieces (LIVE_CHUNK_WINDOW_SECONDS) has passed with pieces and no final
// audio, the recorder's own click joins them:
//
//   meetings.live.assemble_plan    (query, the recorder only) the pieces in order with their files and wrapped keys, and the numbers missing between 0 and the last one. It
//                                  refuses with a fixed code when there is nothing to join or it is too early. The route of apps/kernel reads it in the recorder's own context,
//                                  as playback does, decrypts one piece at a time into a fresh audio key, and has crove-media measure the result.
//   meetings.live.assemble_record  (command, the recorder only) takes the meeting's media lock, checks again under it that no final audio exists and that the pieces are the set
//                                  the route joined, then records the sealed result through the same body as an upload (recordSealedMedia), which deletes the pieces in the same
//                                  transaction.
//
// Nothing here is read by the system or by Vy: the recorder reads their own pieces, as they read their own recording. Nothing is AI: no run, no meter, no budget.
import { sql } from 'kysely';
import {
  LIVE_CHUNK_MAX_COUNT,
  LIVE_CHUNK_WINDOW_SECONDS,
  zLiveAssemblePlanInput,
  zMeetingLiveAssemble,
  zMeetingLiveAssembled,
  type LiveAssembleReason,
  type LiveAssemblePlan,
  type LiveAssemblePlanPiece,
  type LiveAssembleState,
  type MeetingLiveAssembled,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, fileKey, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockMeetingMedia, normalizeUuid, recordSealedMedia } from './media-record.ts';
import { dayText, vnDay } from './retention.ts';
import { clockNow, userOf } from './transcript.ts';

const ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string' && value.trim() !== '') return new Date(value);
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value);
  return new Date(Number.NaN);
}

export interface AssemblePiece {
  seq: number;
  lengthSeconds: number;
  fileId: string;
  sizeBytes: number;
  createdAt: Date;
}

export interface AssembleFacts {
  recorderUserId: string;
  audioDay: string;
  hasStartedAt: boolean;
  hadEndedAt: boolean;
  hadStopReason: boolean;
  pieces: AssemblePiece[];
  missing: number[];
  reason: LiveAssembleReason | null;
}

// What the meeting holds and whether its pieces may be joined now. The caller has opened the meeting; the reads are the recorder's (the pieces' policies admit nobody else, so for
// anyone else the list is empty and the reason is `no_pieces`). With `recorderOnly`, anyone but the recorder is refused right after the meeting row is read, before any
// piece, segment or video is (#11048). With `finalize`, the recorder explicitly ended capture (extension stop or tab close, #13450), so joining skips the post-call window wait.
export async function assembleFacts(
  ctx: CommandContext | QueryContext,
  meetingId: string,
  now: Date,
  opts: { recorderOnly?: boolean; finalize?: boolean } = {},
): Promise<AssembleFacts> {
  const clock = clockNow({ trx: ctx.trx, orgId: ctx.orgId, now });
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'recorder_user_id',
      'extension_token_id',
      'started_at',
      'ended_at',
      'recording_stop_reason',
      sql<string>`audio_retention_date::text`.as('audio_day'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  // An extension token reaches only the meetings its own token created: any other is answered as not found (#13450).
  if (
    ctx.actor.type === 'user' &&
    ctx.actor.extension &&
    (meeting.extension_token_id === null || normalizeUuid(meeting.extension_token_id) !== normalizeUuid(ctx.actor.extension.tokenId))
  ) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  if (opts.recorderOnly === true && normalizeUuid(meeting.recorder_user_id) !== normalizeUuid(userOf(ctx.actor))) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can join its live pieces');
  }
  // A meeting holds at most LIVE_CHUNK_MAX_COUNT pieces (seq is 0..LIVE_CHUNK_MAX_COUNT - 1 and unique), so the read and the gap loop below are bounded by it.
  const rows = await ctx.trx
    .selectFrom('ludy_meetings.live_chunk')
    .select(['seq', 'length_seconds', 'file_id', 'size_bytes', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .orderBy('seq')
    .limit(LIVE_CHUNK_MAX_COUNT)
    .execute();
  const pieces: AssemblePiece[] = [];
  for (const row of rows) {
    const rawSeq: unknown = row.seq;
    const seq = typeof rawSeq === 'number' ? rawSeq : typeof rawSeq === 'string' && rawSeq.trim() !== '' ? Number(rawSeq) : Number.NaN;
    if (!Number.isSafeInteger(seq) || seq < 0 || seq >= LIVE_CHUNK_MAX_COUNT) continue;
    pieces.push({
      seq,
      lengthSeconds: row.length_seconds,
      fileId: row.file_id,
      sizeBytes: Number(row.size_bytes),
      createdAt: toDate(row.created_at),
    });
  }
  // The numbers between 0 and the last piece that no piece holds: a lost piece, reported and never fatal (except piece 0).
  const have = new Set(pieces.map((p) => p.seq));
  const last = pieces.at(-1)?.seq ?? -1;
  const cappedLast = Math.min(last, LIVE_CHUNK_MAX_COUNT - 1);
  const missing: number[] = [];
  for (let seq = 0; seq <= cappedLast; seq += 1) if (!have.has(seq)) missing.push(seq);
  const { rows: ended } = await sql<{ done: boolean }>`
    SELECT (EXISTS (SELECT 1 FROM ludy_meetings.audio_segment WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid)
         OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_video WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${meetingId}::uuid)) AS done`.execute(ctx.trx);
  // The window counts from the start; a meeting with no start time counts from its last piece, so the final recording is never raced.
  // Any non-finite timestamp fails closed as still_recording so corrupt dates can never open the assembly gate early.
  let lastPieceAt = Number.NaN;
  for (const piece of pieces) {
    const ts = piece.createdAt.getTime();
    if (!Number.isFinite(ts)) {
      lastPieceAt = Number.NaN;
      break;
    }
    lastPieceAt = Number.isNaN(lastPieceAt) ? ts : Math.max(lastPieceAt, ts);
  }
  const reference = meeting.started_at !== null && meeting.started_at !== undefined ? toDate(meeting.started_at).getTime() : lastPieceAt;
  const today = vnDay(clock);
  const audioDay = dayText(meeting.audio_day);
  const textDay = meeting.text_day !== null && meeting.text_day !== undefined ? dayText(meeting.text_day) : null;
  let reason: LiveAssembleReason | null = null;
  if (audioDay <= today || (textDay !== null && textDay <= today)) reason = 'expired';
  else if (ended[0]?.done === true) reason = 'audio_recorded';
  else if (pieces.length === 0) reason = 'no_pieces';
  else if (opts.finalize !== true && (!Number.isFinite(reference) || clock.getTime() <= reference + LIVE_CHUNK_WINDOW_SECONDS * 1000)) reason = 'still_recording';
  else if (!have.has(0)) reason = 'first_piece_missing';
  return {
    recorderUserId: meeting.recorder_user_id,
    audioDay,
    hasStartedAt: meeting.started_at !== null && meeting.started_at !== undefined,
    hadEndedAt: meeting.ended_at !== null && meeting.ended_at !== undefined,
    hadStopReason: meeting.recording_stop_reason !== null && meeting.recording_stop_reason !== undefined,
    pieces,
    missing,
    reason,
  };
}

export function assembleState(facts: AssembleFacts): LiveAssembleState {
  return { available: facts.reason === null, reason: facts.reason, pieces: facts.pieces.length, missing: facts.missing };
}

// The refusal for a reason the pieces cannot be joined, with a fixed code the pane words.
export function refuseAssemble(reason: LiveAssembleReason): DomainError {
  switch (reason) {
    case 'no_pieces':
      return new DomainError('LIVE_NO_PIECES', 404, 'This meeting kept no live pieces to join');
    case 'still_recording':
      return new DomainError('LIVE_STILL_OPEN', 409, 'The recording of this meeting may still arrive: the pieces can be joined after its window has passed');
    case 'audio_recorded':
      return new DomainError('MEDIA_ALREADY_RECORDED', 409, 'This meeting already has its recording');
    case 'first_piece_missing':
      return new DomainError('LIVE_FIRST_PIECE_MISSING', 409, 'The first piece holds the container header; without it the others cannot be joined');
    case 'expired':
      return new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
  }
}

// Piece 0 holds the container header: it is never a gap the route may leave out (the plan refuses it too), and a piece is left out at most once (#11048).
export function assertLeftOutIntegrity(leftOut: readonly number[]): ReadonlySet<number> {
  const unique = new Set(leftOut);
  if (unique.size !== leftOut.length) {
    throw new DomainError('LIVE_PIECES_CHANGED', 409, 'The live pieces changed while they were joined; try again');
  }
  if (unique.has(0)) {
    throw refuseAssemble('first_piece_missing');
  }
  return unique;
}

function recorderOnly(ctx: CommandContext | QueryContext, facts: AssembleFacts): void {
  if (normalizeUuid(facts.recorderUserId) !== normalizeUuid(userOf(ctx.actor))) {
    throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can join its live pieces');
  }
}

export const liveAssemblePlan = defineQuery({
  name: 'meetings.live.assemble_plan',
  input: zLiveAssemblePlanInput,
  access: ROLES,
  // The extension's meetings scope finalizes live pieces of a meeting its own token created (#13450); wrapped keys never leave the server route.
  extension: { scope: 'meetings' },
  // The wrapped keys of the pieces: read in the recorder's own context only, like the audio key of a playback.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<LiveAssemblePlan> => {
    userOf(ctx.actor);
    const facts = await assembleFacts(ctx, input.meetingId, clockNow(ctx), { recorderOnly: true, finalize: input.finalize === true });
    recorderOnly(ctx, facts);
    if (facts.reason) throw refuseAssemble(facts.reason);
    const files = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'storage_key', 'generation', 'sha256', 'content_type'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', facts.pieces.map((p) => p.fileId))
      .execute();
    const byFile = new Map(files.map((f) => [normalizeUuid(f.id), f]));
    const seqs = facts.pieces.map((p) => p.seq);
    const keyRows =
      seqs.length === 0
        ? []
        : (
            await sql<{ seq: number; key_id: string; wrapped_key: Buffer }>`
              SELECT p.seq, k.key_id, k.wrapped_key
              FROM pg_catalog.unnest(${sql.val(seqs)}::int[]) AS p(seq)
              CROSS JOIN LATERAL ludy_meetings.media_key_read(${ctx.orgId}::uuid, ${input.meetingId}::uuid, 'live:' || p.seq::text) AS k
              ORDER BY p.seq`.execute(ctx.trx)
          ).rows;
    const byKey = new Map(keyRows.map((k) => [Number(k.seq), k]));
    const pieces: LiveAssemblePlanPiece[] = [];
    const missing = [...facts.missing];
    const leftOut: number[] = [];
    for (const piece of facts.pieces) {
      const file = byFile.get(normalizeUuid(piece.fileId));
      const key = byKey.get(piece.seq);
      // A piece with no file row or no key is lost as far as the recording goes: it is a gap, and piece 0 cannot be one.
      if (!file || !key) {
        if (piece.seq === 0) throw refuseAssemble('first_piece_missing');
        missing.push(piece.seq);
        leftOut.push(piece.seq);
        continue;
      }
      pieces.push({
        seq: piece.seq,
        lengthSeconds: piece.lengthSeconds,
        fileId: piece.fileId,
        storageKey: file.storage_key,
        generation: file.generation,
        sizeBytes: piece.sizeBytes,
        sha256: file.sha256,
        contentType: file.content_type,
        keyId: key.key_id,
        wrappedKey: key.wrapped_key,
      });
    }
    missing.sort((a, b) => a - b);
    // Extension fast-finalize (#13450) refuses any gapped piece sequence before assembling so the client falls back to uploading the complete local recording.
    if (input.finalize === true && missing.length > 0) {
      throw new DomainError('LIVE_ASSEMBLE_INCOMPLETE', 409, 'Some live pieces are missing; upload the full recording instead');
    }
    return { meetingId: input.meetingId, pieces, missing, leftOut, lastSeq: facts.pieces.at(-1)?.seq ?? 0 };
  },
});

export const liveAssembleRecord = defineCommand({
  name: 'meetings.live.assemble_record',
  input: zMeetingLiveAssemble,
  // Emits meetings.media.recorded for the joined audio, feeding the post-call private transcription queue (#13450).
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  // The extension's meetings scope finalizes live pieces of a meeting its own token created (#13450).
  extension: { scope: 'meetings' },
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingLiveAssembled> => {
    const userId = userOf(ctx.actor);
    // The lock first, so a final upload or a piece in flight is either committed before the check below or waits for this transaction.
    await lockMeetingMedia(ctx, input.meetingId);
    const facts = await assembleFacts(ctx, input.meetingId, clockNow(ctx), { recorderOnly: true, finalize: input.finalize === true });
    recorderOnly(ctx, facts);
    if (facts.reason) throw refuseAssemble(facts.reason);
    // Reject duplicate leftOut entries (prevents inflating leftOut.length to bypass piece accounting) and piece 0 (container header).
    const uniqueLeftOut = assertLeftOutIntegrity(input.leftOut);
    // The set the route joined is the set that is here now (no piece can arrive after the window, so a difference is a retry of another click or a delete).
    const held = new Set(facts.pieces.map((p) => p.seq));
    if (
      facts.pieces.length !== input.pieces + uniqueLeftOut.size ||
      (facts.pieces.at(-1)?.seq ?? -1) !== input.lastSeq ||
      [...uniqueLeftOut].some((seq) => !held.has(seq))
    ) {
      throw new DomainError('LIVE_PIECES_CHANGED', 409, 'The live pieces changed while they were joined; try again');
    }
    // The numbers no piece holds and the ones the route left out (their key or file is gone): the recording has a gap at each.
    const missing = [...new Set([...facts.missing, ...uniqueLeftOut])].sort((a, b) => a - b);
    if (input.finalize === true && missing.length > 0) {
      throw new DomainError('LIVE_ASSEMBLE_INCOMPLETE', 409, 'Some live pieces are missing; upload the full recording instead');
    }
    // Reject truncated live assembly BEFORE committing sealed media or emitting meetings.media.recorded so the fallback full upload can succeed (#13450).
    if (input.finalize === true && input.expectedLengthSeconds !== undefined) {
      const allowedShortfall = Math.max(5, Math.ceil(input.expectedLengthSeconds * 0.02));
      if (input.lengthSeconds < Math.max(0, input.expectedLengthSeconds - allowedShortfall)) {
        throw new DomainError('LIVE_ASSEMBLE_INCOMPLETE', 409, 'The joined live pieces are shorter than the recording; upload the full recording instead');
      }
    }
    const normalizedSha256 = input.sha256.toLowerCase();
    if (input.storageKey !== fileKey(ctx.orgId, normalizedSha256)) throw new DomainError('INVALID_STORAGE_KEY', 400, 'Storage key must match org and sha256');
    const complete = input.finalize === true && input.expectedLengthSeconds !== undefined && missing.length === 0;
    const { fileId, liveChunksDiscarded } = await recordSealedMedia(ctx, {
      userId,
      meetingId: input.meetingId,
      audioRetentionDay: facts.audioDay,
      joinedFromPieces: true,
      complete,
      input: { kind: 'audio', ...input, sha256: normalizedSha256 },
    });
    // Record stop reason once when capture ended unexpectedly (tab_closed, track_ended, etc.) via fast chunk finalize (#13450).
    if (!facts.hadEndedAt && facts.hasStartedAt && input.stopReason !== undefined && !facts.hadStopReason) {
      await ctx.trx
        .updateTable('ludy_meetings.meeting')
        .set({ recording_stop_reason: input.stopReason, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .where('recording_stop_reason', 'is', null)
        .execute();
    }
    // Ids and numbers only: no key, no storage address, no audio. The numbers of the pieces that were missing say where the recording has a gap.
    ctx.audit({
      meetingId: input.meetingId,
      fileId,
      pieces: input.pieces,
      discarded: liveChunksDiscarded,
      missing: missing.length,
      ...(input.stopReason !== undefined ? { stopReason: input.stopReason } : {}),
      ...(missing.length > 0 ? { missingSeqs: missing.slice(0, 50) } : {}),
    });
    return zMeetingLiveAssembled.parse({ meetingId: input.meetingId, fileId, pieces: input.pieces, missing, lengthSeconds: input.lengthSeconds });
  },
});

export const liveAssembleCommands = [liveAssembleRecord];
export const liveAssembleQueries = [liveAssemblePlan];
