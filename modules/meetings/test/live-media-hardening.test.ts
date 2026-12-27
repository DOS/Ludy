// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of live pieces, their assembly and the sealed media record (#11048): canonical lower-case lock keys and filenames, prototype-safe extension lookup,
// post-lock meeting re-checks, non-finite started_at and byte-sum guards, case-insensitive extension token checks, early recorderOnly gate in assembleFacts,
// and strict leftOut integrity.
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { MeetingLiveChunk } from '@ludy/kernel-contract';
import { DomainError, fileKey, type CommandContext, type QueryContext, type UserActor } from '@ludy/kernel-runtime';
import { meetingLiveChunk, recordLivePiece } from '../src/live.ts';
import { assertLeftOutIntegrity, assembleFacts, liveAssemblePlan, liveAssembleRecord } from '../src/live-assemble.ts';
import { mediaExtension, meetingMediaLockKey, normalizeUuid, recordSealedMedia } from '../src/media-record.ts';

const ORG_UPPER = '0B6C5E3A-1F2D-4C3B-9A8E-7D6C5B4A3F2E';
const ORG_LOWER = ORG_UPPER.toLowerCase();
const MEETING_UPPER = 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D';
const MEETING_LOWER = MEETING_UPPER.toLowerCase();
const RECORDER_UPPER = '11111111-1111-4111-8111-1111111111AA';
const RECORDER_LOWER = RECORDER_UPPER.toLowerCase();
const OTHER_USER = '33333333-3333-4333-8333-3333333333BB';
const EXT_TOKEN_UPPER = '22222222-2222-4222-8222-2222222222CC';
const EXT_TOKEN_LOWER = EXT_TOKEN_UPPER.toLowerCase();
const NOW = new Date('2026-12-21T03:00:00.000Z');

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  live_notes: boolean;
  extension_token_id: string | null;
  started_at: Date | string | null;
  consent_confirmed_by: string;
  consent_notice_version: string;
  audio_day: string;
  text_day: string | null;
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_LOWER,
    recorder_user_id: RECORDER_LOWER,
    live_notes: true,
    extension_token_id: null,
    started_at: '2026-12-21T02:55:00.000Z',
    consent_confirmed_by: RECORDER_LOWER,
    consent_notice_version: 'v1',
    audio_day: '2026-12-30',
    text_day: '2027-12-20',
    ...overrides,
  };
}

interface HarnessState {
  meetingReads?: Array<MockMeetingRow | null>;
  recordingEnded?: boolean;
  existingChunk?: boolean;
  firstChunkExists?: boolean;
  totalBytes?: string;
}

function createHarness(
  state: HarnessState = {},
  opts: { orgId?: string; actor?: CommandContext['actor']; now?: Date } = {},
) {
  const queries: CompiledQuery[] = [];
  const lockKeys: string[] = [];
  const insertedFiles: CompiledQuery[] = [];
  let meetingReadIdx = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const normalized = compiled.sql.toLowerCase().replaceAll('"', '').trim();

      if (normalized.includes('pg_advisory_xact_lock')) {
        if (typeof compiled.parameters[0] === 'string') lockKeys.push(compiled.parameters[0]);
        return { rows: [] as R[] };
      }
      if (normalized.includes('as imported') && normalized.includes('as claimed')) {
        return { rows: [{ imported: false, claimed: false }] as R[] };
      }
      if (normalized.includes('from ludy_meetings.audio_segment') && normalized.includes('ludy_meetings.meeting_video')) {
        return { rows: [{ done: state.recordingEnded ?? false }] as R[] };
      }
      if (normalized.includes('joined_from_pieces as joined')) {
        return { rows: [] as R[] };
      }
      if (normalized.includes('live_chunk_discard')) {
        return { rows: [{ n: 0 }] as R[] };
      }
      if (normalized.includes('sum(size_bytes)')) {
        return { rows: [{ bytes: state.totalBytes ?? '0' }] as R[] };
      }
      if (normalized.includes('from ludy_meetings.live_chunk')) {
        if (normalized.includes('seq = $')) {
          const seqParam = compiled.parameters.at(-1);
          if (seqParam === 0 && state.firstChunkExists !== undefined) {
            return { rows: (state.firstChunkExists ? [{ id: 'chunk-0' }] : []) as R[] };
          }
          return { rows: (state.existingChunk ? [{ id: 'chunk-existing' }] : []) as R[] };
        }
        return { rows: [] as R[] };
      }
      if (normalized.startsWith('insert into ludy_kernel.file')) {
        insertedFiles.push(compiled);
        return { rows: [] as R[] };
      }
      if (normalized.includes('from ludy_meetings.meeting')) {
        const list = state.meetingReads ?? [defaultMeeting()];
        const row = list[Math.min(meetingReadIdx, list.length - 1)] ?? null;
        meetingReadIdx += 1;
        return { rows: (row ? [row] : []) as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  const trx = db as unknown as Transaction<Database>;
  const orgId = opts.orgId ?? ORG_LOWER;
  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_LOWER, aal: 'aal1', mfaAt: null, sessionId: 'sess-1' };
  const now = opts.now ?? NOW;

  const cmdCtx = {
    orgId,
    actor,
    role: 'owner',
    now,
    trx,
    audit: () => undefined,
    emit: async () => undefined,
    query: async () => ({ status: 'ok', value: null }),
    run: async () => ({}),
  } as unknown as CommandContext;

  const queryCtx = {
    orgId,
    actor,
    role: 'owner',
    now,
    trx,
    query: async () => ({ status: 'ok', value: null }),
  } as unknown as QueryContext;

  return { cmdCtx, queryCtx, queries, lockKeys, insertedFiles };
}

function chunkInput(orgId: string, overrides: Partial<MeetingLiveChunk> = {}): MeetingLiveChunk {
  const sha = 'a'.repeat(64);
  return {
    meetingId: MEETING_UPPER,
    seq: 0,
    keyId: 'k1-test',
    wrappedKeyHex: '00'.repeat(60),
    storageKey: fileKey(orgId, sha),
    sizeBytes: 1024,
    sha256: sha,
    contentType: 'audio/webm',
    lengthSeconds: 15,
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof DomainError) return error.code;
    throw error;
  }
  return undefined;
}

describe('meeting media lock key', () => {
  it('is the same key for mixed-case and lower-case org and meeting ids', () => {
    const lower = meetingMediaLockKey(ORG_LOWER, MEETING_LOWER);
    expect(meetingMediaLockKey(ORG_UPPER, MEETING_UPPER)).toBe(lower);
    expect(meetingMediaLockKey(ORG_LOWER, MEETING_UPPER)).toBe(lower);
    expect(lower).toBe(`meetings.live:${ORG_LOWER}:${MEETING_LOWER}`);
  });

  it('normalizes a uuid to its trimmed lower-case spelling', () => {
    expect(normalizeUuid(` ${MEETING_UPPER} `)).toBe(MEETING_LOWER);
  });
});

describe('mediaExtension', () => {
  it('maps known containers', () => {
    expect(mediaExtension('audio/webm', 'audio')).toBe('webm');
    expect(mediaExtension('video/mp4', 'video')).toBe('mp4');
  });

  it('never reads Object.prototype for a content type such as toString or __proto__', () => {
    expect(mediaExtension('toString', 'audio')).toBe('bin');
    expect(mediaExtension('__proto__', 'audio')).toBe('bin');
    expect(mediaExtension('constructor', 'video')).toBe('mp4');
    expect(mediaExtension('hasOwnProperty', 'video')).toBe('mp4');
  });
});

describe('assertLeftOutIntegrity', () => {
  it('accepts an empty list and distinct non-zero pieces', () => {
    expect(codeOf(() => assertLeftOutIntegrity([]))).toBeUndefined();
    expect(codeOf(() => assertLeftOutIntegrity([3, 7, 12]))).toBeUndefined();
  });

  it('refuses piece 0, which holds the container header', () => {
    expect(codeOf(() => assertLeftOutIntegrity([0]))).toBe('LIVE_FIRST_PIECE_MISSING');
    expect(codeOf(() => assertLeftOutIntegrity([4, 0]))).toBe('LIVE_FIRST_PIECE_MISSING');
  });

  it('refuses a piece listed twice', () => {
    expect(codeOf(() => assertLeftOutIntegrity([5, 5]))).toBe('LIVE_PIECES_CHANGED');
    expect(codeOf(() => assertLeftOutIntegrity([2, 9, 2]))).toBe('LIVE_PIECES_CHANGED');
  });
});

describe('assembleFacts early recorderOnly gate (#11048)', () => {
  it('refuses a non-recorder immediately after reading the meeting row, before reading live_chunk or media tables', async () => {
    const h = createHarness(
      { meetingReads: [defaultMeeting({ recorder_user_id: RECORDER_LOWER })] },
      { actor: { type: 'user', userId: OTHER_USER, aal: 'aal1', mfaAt: null, sessionId: 'sess-2' } },
    );

    await expect(assembleFacts(h.queryCtx, MEETING_LOWER, NOW, { recorderOnly: true })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]?.sql.toLowerCase().replaceAll('"', '')).toContain('ludy_meetings.meeting');

    const hPlan = createHarness(
      { meetingReads: [defaultMeeting({ recorder_user_id: RECORDER_LOWER })] },
      { actor: { type: 'user', userId: OTHER_USER, aal: 'aal1', mfaAt: null, sessionId: 'sess-2' } },
    );
    await expect(liveAssemblePlan.handler(hPlan.queryCtx, { meetingId: MEETING_LOWER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(hPlan.queries).toHaveLength(1);

    const hRecord = createHarness(
      { meetingReads: [defaultMeeting({ recorder_user_id: RECORDER_LOWER })] },
      { actor: { type: 'user', userId: OTHER_USER, aal: 'aal1', mfaAt: null, sessionId: 'sess-2' } },
    );
    const sha = 'b'.repeat(64);
    await expect(
      liveAssembleRecord.handler(hRecord.cmdCtx, {
        meetingId: MEETING_LOWER,
        keyId: 'k1',
        wrappedKeyHex: '00'.repeat(60),
        storageKey: fileKey(ORG_LOWER, sha),
        sizeBytes: 1024,
        sha256: sha,
        contentType: 'audio/webm',
        lengthSeconds: 15,
        pieces: 1,
        lastSeq: 0,
        leftOut: [],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(hRecord.queries.some((q) => q.sql.toLowerCase().replaceAll('"', '').includes('live_chunk'))).toBe(false);
    expect(hRecord.queries.some((q) => q.sql.toLowerCase().replaceAll('"', '').includes('audio_segment'))).toBe(false);
  });
});

describe('recordLivePiece and recordSealedMedia hardening (#11048)', () => {
  it('uses the canonical lower-case lock key and lower-case filename for mixed-case org and meeting ids', async () => {
    const h = createHarness(
      { meetingReads: [defaultMeeting(), defaultMeeting()] },
      { orgId: ORG_UPPER },
    );
    const res = await recordLivePiece(h.cmdCtx, chunkInput(ORG_UPPER), RECORDER_UPPER, {});
    expect(res).toEqual({ meetingId: MEETING_UPPER, seq: 0, duplicate: false });
    expect(h.lockKeys).toEqual([`meetings.live:${ORG_LOWER}:${MEETING_LOWER}`]);
    expect(h.insertedFiles).toHaveLength(1);
    expect(h.insertedFiles[0]?.parameters).toContain(`meeting-${MEETING_LOWER}-live-0.bin`);

    const hSealed = createHarness({}, { orgId: ORG_UPPER });
    const sha = 'c'.repeat(64);
    await recordSealedMedia(hSealed.cmdCtx, {
      userId: RECORDER_LOWER,
      meetingId: MEETING_UPPER,
      audioRetentionDay: '2026-12-30',
      joinedFromPieces: false,
      input: {
        kind: 'audio',
        keyId: 'k1',
        wrappedKeyHex: '00'.repeat(60),
        storageKey: fileKey(ORG_UPPER, sha),
        generation: null,
        sizeBytes: 1024,
        sha256: sha,
        contentType: 'audio/webm',
        lengthSeconds: 15,
      },
    });
    expect(hSealed.lockKeys).toEqual([`meetings.live:${ORG_LOWER}:${MEETING_LOWER}`]);
    expect(hSealed.insertedFiles).toHaveLength(1);
    expect(hSealed.insertedFiles[0]?.parameters).toContain(`meeting-${MEETING_LOWER}.webm`);
  });

  it('re-checks meeting existence and retention after acquiring the media lock', async () => {
    const hDeleted = createHarness({ meetingReads: [defaultMeeting(), null] }, { orgId: ORG_LOWER });
    await expect(recordLivePiece(hDeleted.cmdCtx, chunkInput(ORG_LOWER), RECORDER_LOWER, {})).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hDeleted.lockKeys).toEqual([`meetings.live:${ORG_LOWER}:${MEETING_LOWER}`]);
    expect(hDeleted.insertedFiles).toHaveLength(0);

    const hExpired = createHarness(
      { meetingReads: [defaultMeeting(), defaultMeeting({ audio_day: '2026-12-21' })] },
      { orgId: ORG_LOWER },
    );
    await expect(recordLivePiece(hExpired.cmdCtx, chunkInput(ORG_LOWER), RECORDER_LOWER, {})).rejects.toMatchObject({
      code: 'MEDIA_RETENTION_PASSED',
      status: 409,
    });
    expect(hExpired.insertedFiles).toHaveLength(0);
  });

  it('fails closed with LIVE_CLOSED on non-finite started_at and FILE_TOO_LARGE on non-finite or negative byte sums', async () => {
    const hBadStart = createHarness(
      { meetingReads: [defaultMeeting({ started_at: 'not-a-date' }), defaultMeeting({ started_at: 'not-a-date' })] },
      { orgId: ORG_LOWER },
    );
    await expect(recordLivePiece(hBadStart.cmdCtx, chunkInput(ORG_LOWER), RECORDER_LOWER, {})).rejects.toMatchObject({
      code: 'LIVE_CLOSED',
      status: 409,
    });

    const hNanBytes = createHarness(
      { meetingReads: [defaultMeeting(), defaultMeeting()], totalBytes: 'NaN' },
      { orgId: ORG_LOWER },
    );
    await expect(recordLivePiece(hNanBytes.cmdCtx, chunkInput(ORG_LOWER), RECORDER_LOWER, {})).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
      status: 413,
    });

    const hNegBytes = createHarness(
      { meetingReads: [defaultMeeting(), defaultMeeting()], totalBytes: '-10' },
      { orgId: ORG_LOWER },
    );
    await expect(recordLivePiece(hNegBytes.cmdCtx, chunkInput(ORG_LOWER), RECORDER_LOWER, {})).rejects.toMatchObject({
      code: 'FILE_TOO_LARGE',
      status: 413,
    });
  });

  it('compares extension token ids case-insensitively and null-safely in meetings.live.chunk', async () => {
    const extActor = {
      type: 'user',
      userId: RECORDER_LOWER,
      aal: 'aal1',
      mfaAt: null,
      sessionId: 'ext-1',
      extension: { tokenId: EXT_TOKEN_UPPER, scopes: ['meetings'] },
    } as unknown as UserActor;

    const hMatch = createHarness(
      {
        meetingReads: [
          defaultMeeting({ extension_token_id: EXT_TOKEN_LOWER }),
          defaultMeeting({ extension_token_id: EXT_TOKEN_LOWER }),
        ],
      },
      { orgId: ORG_LOWER, actor: extActor },
    );
    const ok = await meetingLiveChunk.handler(hMatch.cmdCtx, chunkInput(ORG_LOWER));
    expect(ok).toEqual({ meetingId: MEETING_UPPER, seq: 0, duplicate: false });

    const hNull = createHarness(
      { meetingReads: [defaultMeeting({ extension_token_id: null })] },
      { orgId: ORG_LOWER, actor: extActor },
    );
    await expect(meetingLiveChunk.handler(hNull.cmdCtx, chunkInput(ORG_LOWER))).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(hNull.lockKeys).toHaveLength(0);
  });
});
