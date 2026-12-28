// SPDX-License-Identifier: AGPL-3.0-only
// Live notes capture (issue #3109, ADR-0052 L4a). While a meeting the recorder opted into live notes is recorded, the recorder's extension or app sends pieces of
// about 15 seconds. The upload route seals each piece under its own data key and stores the ciphertext (the same sealing as the final recording, ADR-0047 point 4);
// this command records it: the key as a media_key row of kind live:<seq>, the ciphertext as a meeting_audio file row, and a live_chunk row that names it.
//
// What this slice keeps and what it leaves: the pieces are consecutive slices of one MediaRecorder stream, so in order they make the recording (the first carries the
// container header). They are kept until the final recording is recorded (meetings.media.record deletes them, so the audio is kept once), or until the meeting's audio
// date shreds them with the audio. Nothing reads them yet: the live transcript (#3110) reads them through the recorder's own Vy run. The final upload is not touched,
// so a lost piece never loses the recording.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  LIVE_CHUNK_MAX_TOTAL_BYTES,
  LIVE_CHUNK_WINDOW_SECONDS,
  zMeetingLiveChunk,
  type MeetingLiveChunk,
  zMeetingLiveChunkRecorded,
  type MeetingLiveChunkRecorded,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, fileKey, type CommandContext } from '@ludy/kernel-runtime';
import type { MemberRole } from '@ludy/db';
import { lockMeetingMedia, normalizeUuid } from './media-record.ts';
import { vnDay } from './retention.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

// The facts of a meeting a sender's own check may refuse a piece for.
export interface LivePieceMeeting {
  recorder_user_id: string;
  extension_token_id: string | null;
}

type LivePieceGate = { check?: (meeting: LivePieceMeeting) => void; allowWithoutLiveNotes?: boolean; allowAudioWithoutLiveNotes?: boolean };

// The meeting a piece is for, with every check a piece must pass that the meeting row decides (the recorder, the sender's own gate, the opt-in, the consent record, the
// retention dates).
async function readLivePieceMeeting(ctx: CommandContext, meetingId: string, userId: string, gate: LivePieceGate) {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'live_notes',
      'keep_video',
      'extension_token_id',
      'started_at',
      'consent_confirmed_by',
      'consent_notice_version',
      sql<string>`audio_retention_date::text`.as('audio_day'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && meeting.text_day <= vnDay(ctx.now))) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  if (normalizeUuid(meeting.recorder_user_id) !== normalizeUuid(userId)) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder may send live notes audio');
  gate.check?.(meeting);
  // Off unless the recorder ticked it at the consent step, the meeting bot is recording audio without live notes,
  // or the extension is streaming audio-only chunks for default-on chunked upload & fast finalize (#13450).
  const audioStreamAllowed = gate.allowAudioWithoutLiveNotes === true && !meeting.keep_video;
  if (!gate.allowWithoutLiveNotes && !audioStreamAllowed && !meeting.live_notes) {
    throw new DomainError('LIVE_NOTES_NOT_ENABLED', 409, 'Live notes were not turned on for this meeting');
  }
  // No audio without the record of who told the participants (ADR-0047 point 6). The columns cannot be null, so the check reads what a record is: confirmed by the
  // recorder, with a notice version.
  if (normalizeUuid(meeting.consent_confirmed_by) !== normalizeUuid(meeting.recorder_user_id) || meeting.consent_notice_version.trim() === '') {
    throw new DomainError('CONSENT_MISSING', 409, 'The meeting has no consent record');
  }
  if (meeting.audio_day <= vnDay(ctx.now)) throw new DomainError('MEDIA_RETENTION_PASSED', 409, 'The retention period of this meeting has ended');
  return meeting;
}

// A piece of a live-notes recording: what every sender shares (the recorder, the opt-in, the consent record, the retention date, the window and the caps), the sealing rows and the audit.
// `check` is the sender's own gate (an extension token reaches the meetings it created; a bot reaches its own), run once the meeting is read and its recorder is the user. `before` runs right after the
// per-meeting lock and before anything is stored (the bot renews its capture's heartbeat there, in the same transaction as the piece). `beforeStore` runs once the piece is known not to be kept already, and
// before it is stored.
export async function recordLivePiece(
  ctx: CommandContext,
  input: MeetingLiveChunk,
  userId: string,
  gate: { check?: (meeting: LivePieceMeeting) => void; before?: () => Promise<void>; beforeStore?: () => Promise<void>; allowWithoutLiveNotes?: boolean; allowAudioWithoutLiveNotes?: boolean },
): Promise<MeetingLiveChunkRecorded> {
  // Read and checked once before the lock (so a caller the meeting refuses never waits on, or holds, its media lock) and again under it, so a final upload, a
  // deletion or a retention shred that committed meanwhile is seen (#11048).
  await readLivePieceMeeting(ctx, input.meetingId, userId, gate);
  // One lock per meeting, shared with meetings.media.record: a piece and the final recording of the same meeting never run side by side, so a piece cannot
  // commit after the recording discarded the pieces and stay beside it.
  await lockMeetingMedia(ctx, input.meetingId);
  const meeting = await readLivePieceMeeting(ctx, input.meetingId, userId, gate);
  const startedAt = meeting.started_at === null ? null : new Date(meeting.started_at).getTime();
  // A start time that is not a real instant would make the window check below always false: fail closed (#11048).
  if (startedAt !== null && !Number.isFinite(startedAt)) throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
  await gate.before?.();
  const ended = await sql<{ done: boolean }>`
    SELECT (EXISTS (SELECT 1 FROM ludy_meetings.audio_segment WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid)
         OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_video WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid)) AS done`.execute(ctx.trx);
  // The recording has ended once its final audio or video is recorded, and a meeting takes pieces only for the longest run the kernel allows.
  if (ended.rows[0]?.done === true || (startedAt !== null && ctx.now.getTime() > startedAt + LIVE_CHUNK_WINDOW_SECONDS * 1000)) {
    throw new DomainError('LIVE_CLOSED', 409, 'The recording of this meeting has ended');
  }
  if (input.storageKey !== fileKey(ctx.orgId, input.sha256)) throw new DomainError('INVALID_STORAGE_KEY', 400, 'Storage key must match org and sha256');

  // A piece of this number is already kept: a retry after a lost answer. The first one stands and the caller drops the object it just stored.
  const existing = await ctx.trx
    .selectFrom('ludy_meetings.live_chunk')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', input.meetingId)
    .where('seq', '=', input.seq)
    .executeTakeFirst();
  if (existing) return zMeetingLiveChunkRecorded.parse({ meetingId: input.meetingId, seq: input.seq, duplicate: true });
  // The sender's last gate, after a piece already kept has been answered as kept (the bot's notice gate: a retry never turns a kept piece into a refused one).
  await gate.beforeStore?.();

  // The first piece carries the container header: without it the later ones cannot be read, so they are not kept.
  if (input.seq > 0) {
    const first = await ctx.trx
      .selectFrom('ludy_meetings.live_chunk')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('seq', '=', 0)
      .executeTakeFirst();
    if (!first) throw new DomainError('LIVE_FIRST_PIECE_MISSING', 409, 'The first piece of the live notes audio has not arrived');
  }

  const { rows: total } = await sql<{ bytes: string }>`
    SELECT COALESCE(SUM(size_bytes), 0)::text AS bytes FROM ludy_meetings.live_chunk WHERE org_id = ${ctx.orgId}::uuid AND meeting_id = ${input.meetingId}::uuid`.execute(ctx.trx);
  // A sum that is not a finite non-negative number is refused as over the limit, never compared as NaN (#11048).
  const keptBytes = Number(total[0]?.bytes ?? '0');
  if (!Number.isFinite(keptBytes) || keptBytes < 0 || !Number.isFinite(input.sizeBytes) || input.sizeBytes < 0 || keptBytes + input.sizeBytes > LIVE_CHUNK_MAX_TOTAL_BYTES) {
    throw new DomainError('FILE_TOO_LARGE', 413, 'The live notes audio of this meeting is at its size limit');
  }

  await sql`SELECT ludy_meetings.media_key_seal(
    ${ctx.orgId}::uuid,
    ${input.meetingId}::uuid,
    ${input.keyId}::text,
    ${`live:${input.seq}`}::text,
    ${Buffer.from(input.wrappedKeyHex, 'hex')}::bytea
  )`.execute(ctx.trx);

  const fileId = randomUUID();
  await ctx.trx
    .insertInto('ludy_kernel.file')
    .values({
      org_id: ctx.orgId,
      id: fileId,
      filename: `meeting-${normalizeUuid(input.meetingId)}-live-${input.seq}.bin`,
      content_type: input.contentType,
      size_bytes: String(input.sizeBytes),
      sha256: input.sha256,
      storage_key: input.storageKey,
      generation: input.generation ?? null,
      source: 'meeting_audio',
      created_by: userId,
    })
    .execute();
  await ctx.trx
    .insertInto('ludy_meetings.live_chunk')
    .values({
      org_id: ctx.orgId,
      id: randomUUID(),
      meeting_id: input.meetingId,
      seq: input.seq,
      file_id: fileId,
      size_bytes: String(input.sizeBytes),
      length_seconds: input.lengthSeconds,
    })
    .execute();

  // Ids and numbers only: no key, no storage address, no audio.
  ctx.audit({ meetingId: input.meetingId, seq: input.seq, sizeBytes: input.sizeBytes });
  return zMeetingLiveChunkRecorded.parse({ meetingId: input.meetingId, seq: input.seq, duplicate: false });
}

export const meetingLiveChunk = defineCommand({
  name: 'meetings.live.chunk',
  input: zMeetingLiveChunk,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // The one command the extension's meetings scope gains in this slice (ADR-0052, plan section 5.7): a piece of the recording of a meeting its own token created.
  extension: { scope: 'meetings' },
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<MeetingLiveChunkRecorded> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Only authenticated members can perform this action');
    const actor = ctx.actor;
    return recordLivePiece(ctx, input, actor.userId, {
      // An extension token reaches only the meetings it created: any other is answered as one that does not exist.
      check: (meeting) => {
        if (actor.extension && (meeting.extension_token_id === null || normalizeUuid(meeting.extension_token_id) !== normalizeUuid(actor.extension.tokenId))) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
      },
      // Extension audio-only captures stream chunks by default without requiring the live-notes AI consent toggle (#13450).
      allowAudioWithoutLiveNotes: Boolean(actor.extension),
    });
  },
});

export const liveCommands = [meetingLiveChunk];
