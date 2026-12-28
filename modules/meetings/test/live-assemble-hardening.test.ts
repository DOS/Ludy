// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/live-assemble.ts and modules/meetings/src/live-header.ts (#11692):
//   1. Deterministic clocks (clockNow(ctx)), retention day normalization (dayText), and fail-closed non-finite reference timestamps.
//   2. Duplicate and seq-0 leftOut rejections, extension-token guard in liveAssemblePlan, case-insensitive UUID matching, and lowercase SHA-256 storage key check.
//   3. Bounded live_chunk query (.limit(LIVE_CHUNK_MAX_COUNT)), corrupt seq filtering, capped missing-seq loop, and strictly sequential ctx.trx usage.
//   4. EBML/MP4 header hardening: 8-byte VINT 56-bit overflow/length bounds, MAX_HEADER_ELEMENTS = 4096 walk cap, truncated box/element fail-closed checks, detached ArrayBuffer guards, and invalid seq guards in livePieceFile.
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
import { LIVE_CHUNK_MAX_COUNT, LIVE_CHUNK_WINDOW_SECONDS, type MeetingLiveAssemble } from '@ludy/kernel-contract';
import { DomainError, fileKey, type CommandContext, type QueryContext, type UserActor } from '@ludy/kernel-runtime';
import { assembleFacts, liveAssemblePlan, liveAssembleRecord } from '../src/live-assemble.ts';
import { MAX_HEADER_ELEMENTS, liveContainerHeader, livePieceFile } from '../src/live-header.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_UPPER = '00000000-0000-7000-8000-0000000001AA';
const RECORDER_LOWER = RECORDER_UPPER.toLowerCase();
const OTHER_USER_ID = '00000000-0000-7000-8000-0000000001bb';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const FILE_ID_0_UPPER = '00000000-0000-7000-8000-0000000003A0';
const FILE_ID_0_LOWER = FILE_ID_0_UPPER.toLowerCase();
const FILE_ID_1_LOWER = '00000000-0000-7000-8000-0000000003a1';
const FILE_ID_2_LOWER = '00000000-0000-7000-8000-0000000003a2';

const STARTED_AT = new Date('2026-12-20T09:00:00.000Z');
const AFTER_WINDOW_NOW = new Date(STARTED_AT.getTime() + LIVE_CHUNK_WINDOW_SECONDS * 1000 + 60_000);
const WITHIN_WINDOW_NOW = new Date(STARTED_AT.getTime() + 60_000);

interface MockMeetingRow {
  recorder_user_id: string;
  extension_token_id?: string | null;
  started_at: Date | string | null;
  ended_at?: Date | string | null;
  recording_stop_reason?: string | null;
  audio_day: Date | string;
  text_day: Date | string | null;
}

interface MockLiveChunkRow {
  seq: unknown;
  length_seconds: number;
  file_id: string;
  size_bytes: number | string;
  created_at: Date | string | null;
}

interface MockFileRow {
  id: string;
  storage_key: string;
  generation: string | null;
  sha256: string;
  content_type: string;
}

interface MockKeyRow {
  seq: number;
  key_id: string;
  wrapped_key: Buffer;
}

interface MockState {
  meetingRow?: MockMeetingRow | null;
  liveChunks?: MockLiveChunkRow[];
  recordingEnded?: boolean;
  fileRows?: MockFileRow[];
  keyRows?: MockKeyRow[];
  imported?: boolean;
  claimed?: boolean;
  existingAudioSegments?: Array<{ joined: boolean }>;
  liveChunksDiscarded?: number;
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    recorder_user_id: RECORDER_LOWER,
    extension_token_id: null,
    started_at: STARTED_AT,
    ended_at: null,
    recording_stop_reason: null,
    audio_day: '2026-12-30',
    text_day: '2027-12-20',
    ...overrides,
  };
}

function defaultChunks(): MockLiveChunkRow[] {
  return [
    { seq: 0, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 1024, created_at: '2026-12-20T09:00:15.000Z' },
    { seq: 1, length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 1024, created_at: '2026-12-20T09:00:30.000Z' },
    { seq: 2, length_seconds: 15, file_id: FILE_ID_2_LOWER, size_bytes: 1024, created_at: '2026-12-20T09:00:45.000Z' },
  ];
}

function createHarness(
  state: MockState = {},
  opts: {
    orgId?: string;
    actor?: CommandContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const insertedFiles: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').trim();

        if (normalized.includes('pg_advisory_xact_lock')) {
          events.push('lock_media');
          return { rows: [] as R[] };
        }
        if (normalized.includes('meeting_platform_recording_imported')) {
          events.push('mark_platform_imported');
          return { rows: [] as R[] };
        }
        if (normalized.includes('as imported') && normalized.includes('as claimed')) {
          events.push('check_import_state');
          return { rows: [{ imported: state.imported ?? false, claimed: state.claimed ?? false }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.audio_segment') && normalized.includes('ludy_meetings.meeting_video')) {
          events.push('check_recording_ended');
          return { rows: [{ done: state.recordingEnded ?? false }] as R[] };
        }
        if (normalized.includes('joined_from_pieces as joined')) {
          events.push('check_audio_segment');
          return { rows: (state.existingAudioSegments ?? []) as R[] };
        }
        if (normalized.includes('live_chunk_discard')) {
          events.push('discard_live_chunks');
          return { rows: [{ n: state.liveChunksDiscarded ?? (state.liveChunks ?? defaultChunks()).length }] as R[] };
        }
        if (normalized.includes('media_key_seal')) {
          events.push('seal_media_key');
          return { rows: [] as R[] };
        }
        if (normalized.includes('media_key_read')) {
          events.push('read_media_keys');
          return { rows: (state.keyRows ?? []) as R[] };
        }
        if (normalized.startsWith('insert into ludy_kernel.file')) {
          events.push('insert_file');
          insertedFiles.push({ sql: compiled.sql, parameters: [...compiled.parameters] });
          return { rows: [] as R[] };
        }
        if (normalized.startsWith('insert into ludy_meetings.audio_segment')) {
          events.push('insert_audio_segment');
          return { rows: [] as R[] };
        }
        if (normalized.startsWith('update ludy_meetings.meeting')) {
          events.push('update_meeting_ended');
          return { rows: [] as R[] };
        }
        if (normalized.includes('from ludy_meetings.live_chunk')) {
          events.push('select_live_chunks');
          const rows = state.liveChunks ?? defaultChunks();
          const limitMatch = /\blimit\s+\$(\d+)\b/.exec(normalized);
          if (limitMatch) {
            const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
            if (typeof limitParam === 'number' && Number.isFinite(limitParam) && limitParam >= 0) {
              return { rows: rows.slice(0, limitParam) as R[] };
            }
          }
          return { rows: rows as R[] };
        }
        if (normalized.includes('from ludy_kernel.file')) {
          events.push('select_files');
          return { rows: (state.fileRows ?? []) as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting')) {
          events.push('select_meeting');
          const row = state.meetingRow !== undefined ? state.meetingRow : defaultMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }
        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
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
  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_LOWER, aal: 'aal1', mfaAt: null, sessionId: 'sess-1' };
  const orgId = opts.orgId ?? ORG_ID;

  const cmdCtx: Record<string, unknown> = {
    orgId,
    actor,
    role: 'owner',
    trx,
    audit: (facts: Record<string, unknown>) => {
      audits.push(facts);
    },
    emit: async () => undefined,
    query: async () => ({ status: 'ok', value: null }),
    run: async () => ({}),
  };
  const queryCtx: Record<string, unknown> = {
    orgId,
    actor,
    role: 'owner',
    trx,
    query: async () => ({ status: 'ok', value: null }),
  };
  if (!opts.omitNow) {
    const resolvedNow = opts.now ?? AFTER_WINDOW_NOW;
    cmdCtx.now = resolvedNow;
    queryCtx.now = resolvedNow;
  }

  return {
    trx,
    cmdCtx: cmdCtx as unknown as CommandContext,
    queryCtx: queryCtx as unknown as QueryContext,
    queries,
    events,
    audits,
    insertedFiles,
    getMaxInFlight: () => maxInFlight,
  };
}

function recordInput(over: Partial<MeetingLiveAssemble> = {}): MeetingLiveAssemble {
  const sha = 'a'.repeat(64);
  return {
    meetingId: MEETING_ID,
    keyId: 'k1-test',
    wrappedKeyHex: '00'.repeat(60),
    storageKey: fileKey(ORG_ID, sha),
    sizeBytes: 2048,
    sha256: sha,
    contentType: 'audio/webm',
    lengthSeconds: 45,
    pieces: 3,
    lastSeq: 2,
    leftOut: [],
    ...over,
  };
}

async function expectDomainError(fn: () => Promise<unknown> | unknown, code: string, status: number): Promise<DomainError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(code);
    expect(domainError.status).toBe(status);
    return domainError;
  }
  throw new Error(`Expected DomainError(${code}, ${status}) but succeeded`);
}

describe('live-assemble hardening (#11692)', () => {
  it('validates now, normalizes retention dates via dayText, and expires at Vietnam midnight', async () => {
    // 2026-12-29T17:00:00.000Z is 2026-12-30 00:00:00+07:00 in Vietnam.
    const hExpiredAudio = createHarness({
      meetingRow: defaultMeeting({ audio_day: '2026-12-30T00:00:00.000Z', text_day: new Date('2027-12-20T00:00:00.000Z') }),
    });
    const expired = await assembleFacts(hExpiredAudio.queryCtx, MEETING_ID, new Date('2026-12-29T17:00:00.000Z'));
    expect(expired.reason).toBe('expired');
    expect(expired.audioDay).toBe('2026-12-30');
    expect(hExpiredAudio.getMaxInFlight()).toBe(1);

    // 1 second before Vietnam midnight is still active.
    const hActive = createHarness({
      meetingRow: defaultMeeting({ audio_day: new Date('2026-12-30T00:00:00.000Z'), text_day: '2027-12-20 00:00:00' }),
    });
    const active = await assembleFacts(hActive.queryCtx, MEETING_ID, new Date('2026-12-29T16:59:59.000Z'));
    expect(active.reason).toBeNull();
    expect(active.audioDay).toBe('2026-12-30');

    // Invalid or out-of-range now falls back to current time cleanly instead of throwing RangeError/INVALID.
    const hInvalidNow = createHarness({
      meetingRow: defaultMeeting({ audio_day: '2099-12-31', text_day: null }),
    });
    const fallbackNan = await assembleFacts(hInvalidNow.queryCtx, MEETING_ID, new Date(Number.NaN));
    expect(fallbackNan.reason).toBeNull();
    const fallbackMax = await assembleFacts(hInvalidNow.queryCtx, MEETING_ID, new Date('9999-12-31T20:00:00.000Z'));
    expect(fallbackMax.reason).toBeNull();
  });

  it('fails closed as still_recording when started_at or piece created_at yields NaN', async () => {
    for (const badStartedAt of ['not-a-date', '', new Date(Number.NaN)]) {
      const h = createHarness({
        meetingRow: defaultMeeting({ started_at: badStartedAt }),
      });
      const facts = await assembleFacts(h.queryCtx, MEETING_ID, AFTER_WINDOW_NOW);
      expect(facts.reason).toBe('still_recording');
    }

    // No started_at, one piece has corrupt/null created_at -> must fail closed as still_recording.
    for (const badCreatedAt of ['corrupt-timestamp', null, new Date(Number.NaN)]) {
      const h = createHarness({
        meetingRow: defaultMeeting({ started_at: null }),
        liveChunks: [
          { seq: 0, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 1024, created_at: '2026-12-20T09:00:15.000Z' },
          { seq: 1, length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 1024, created_at: badCreatedAt },
        ],
      });
      const facts = await assembleFacts(h.queryCtx, MEETING_ID, AFTER_WINDOW_NOW);
      expect(facts.reason).toBe('still_recording');
    }

    // No started_at, all pieces have finite created_at past the window -> ready to assemble.
    const hOk = createHarness({
      meetingRow: defaultMeeting({ started_at: null }),
    });
    const okFacts = await assembleFacts(hOk.queryCtx, MEETING_ID, AFTER_WINDOW_NOW);
    expect(okFacts.reason).toBeNull();
  });

  it('bounds live_chunk query with LIVE_CHUNK_MAX_COUNT and filters corrupt seq rows', async () => {
    const h = createHarness({
      liveChunks: [
        { seq: -5, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:01.000Z' },
        { seq: 0, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:15.000Z' },
        { seq: 1.5, length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:20.000Z' },
        { seq: '', length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:25.000Z' },
        { seq: null, length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:26.000Z' },
        { seq: 2, length_seconds: 15, file_id: FILE_ID_2_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:30.000Z' },
        { seq: LIVE_CHUNK_MAX_COUNT, length_seconds: 15, file_id: FILE_ID_2_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:45.000Z' },
        { seq: 1_000_000_000, length_seconds: 15, file_id: FILE_ID_2_LOWER, size_bytes: 100, created_at: '2026-12-20T09:00:50.000Z' },
      ],
    });
    const facts = await assembleFacts(h.queryCtx, MEETING_ID, AFTER_WINDOW_NOW);
    expect(facts.pieces.map((p) => p.seq)).toEqual([0, 2]);
    expect(facts.missing).toEqual([1]);
    expect(facts.reason).toBeNull();

    const chunkQuery = h.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.live_chunk'));
    expect(chunkQuery).toBeDefined();
    expect(chunkQuery!.sql.toLowerCase()).toContain('limit');
    expect(chunkQuery!.parameters).toContain(LIVE_CHUNK_MAX_COUNT);
    expect(h.getMaxInFlight()).toBe(1);
  });

  it('enforces extension_token_id isolation and rejects non-user actors in liveAssemblePlan (#13450)', async () => {
    const ownedTokenId = '00000000-0000-7000-8000-000000000888';
    const foreignTokenId = '00000000-0000-7000-8000-000000000999';
    const foreignExtActor = {
      type: 'user',
      userId: RECORDER_LOWER,
      aal: 'aal1',
      mfaAt: null,
      sessionId: 'ext-1',
      extension: { tokenId: foreignTokenId, scopes: ['meetings'] },
    } as unknown as UserActor;
    const hForeign = createHarness(
      { meetingRow: defaultMeeting({ extension_token_id: ownedTokenId }) },
      { actor: foreignExtActor },
    );
    await expectDomainError(() => liveAssemblePlan.handler(hForeign.queryCtx, { meetingId: MEETING_ID, finalize: true }), 'MEETING_NOT_FOUND', 404);

    const hNoToken = createHarness(
      { meetingRow: defaultMeeting({ extension_token_id: null }) },
      { actor: foreignExtActor },
    );
    await expectDomainError(() => liveAssemblePlan.handler(hNoToken.queryCtx, { meetingId: MEETING_ID, finalize: true }), 'MEETING_NOT_FOUND', 404);

    const ownedExtActor = {
      type: 'user',
      userId: RECORDER_LOWER,
      aal: 'aal1',
      mfaAt: null,
      sessionId: 'ext-2',
      extension: { tokenId: ownedTokenId, scopes: ['meetings'] },
    } as unknown as UserActor;
    const hOwned = createHarness(
      {
        meetingRow: defaultMeeting({ extension_token_id: ownedTokenId }),
        liveChunks: [{ seq: 0, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 512, created_at: '2026-12-20T09:00:15.000Z' }],
        fileRows: [
          {
            id: FILE_ID_0_LOWER,
            storage_key: fileKey(ORG_ID, 'b'.repeat(64)),
            generation: 'g1',
            sha256: 'b'.repeat(64),
            content_type: 'audio/webm',
          },
        ],
        keyRows: [{ seq: 0, key_id: 'k1', wrapped_key: Buffer.alloc(60, 1) }],
      },
      { actor: ownedExtActor, now: WITHIN_WINDOW_NOW },
    );
    const plan = await liveAssemblePlan.handler(hOwned.queryCtx, { meetingId: MEETING_ID, finalize: true });
    expect(plan.pieces).toHaveLength(1);
    expect(plan.missing).toEqual([]);

    const hSys = createHarness({}, { actor: { type: 'system', component: 'meetings.worker' } });
    await expectDomainError(() => liveAssemblePlan.handler(hSys.queryCtx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
    expect(hSys.queries).toHaveLength(0);
  });

  it('uses clockNow(ctx) and normalizes UUIDs case-insensitively in liveAssemblePlan', async () => {
    // Deterministic clock inside window refuses with LIVE_STILL_OPEN even when wall clock is far later.
    const hEarly = createHarness({}, { now: WITHIN_WINDOW_NOW });
    await expectDomainError(() => liveAssemblePlan.handler(hEarly.queryCtx, { meetingId: MEETING_ID }), 'LIVE_STILL_OPEN', 409);

    // Uppercase recorder UUID matches lowercase meeting.recorder_user_id; uppercase file.id matches lowercase chunk.file_id.
    const hCase = createHarness(
      {
        meetingRow: defaultMeeting({ recorder_user_id: RECORDER_LOWER }),
        liveChunks: [{ seq: 0, length_seconds: 15, file_id: FILE_ID_0_LOWER, size_bytes: 512, created_at: '2026-12-20T09:00:15.000Z' }],
        fileRows: [
          {
            id: FILE_ID_0_UPPER,
            storage_key: fileKey(ORG_ID, 'b'.repeat(64)),
            generation: 'g1',
            sha256: 'b'.repeat(64),
            content_type: 'audio/webm',
          },
        ],
        keyRows: [{ seq: 0, key_id: 'k1', wrapped_key: Buffer.alloc(60, 1) }],
      },
      {
        actor: { type: 'user', userId: RECORDER_UPPER, aal: 'aal1', mfaAt: null, sessionId: 'sess-1' },
        now: AFTER_WINDOW_NOW,
      },
    );
    const plan = await liveAssemblePlan.handler(hCase.queryCtx, { meetingId: MEETING_ID });
    expect(plan.pieces).toHaveLength(1);
    expect(plan.pieces[0]?.seq).toBe(0);
    expect(plan.pieces[0]?.fileId).toBe(FILE_ID_0_LOWER);
    expect(plan.leftOut).toEqual([]);
    expect(plan.missing).toEqual([]);
    expect(hCase.getMaxInFlight()).toBe(1);

    // Non-recorder still gets 403 FORBIDDEN.
    const hOther = createHarness(
      {},
      {
        actor: { type: 'user', userId: OTHER_USER_ID, aal: 'aal1', mfaAt: null, sessionId: 'sess-2' },
        now: AFTER_WINDOW_NOW,
      },
    );
    await expectDomainError(() => liveAssemblePlan.handler(hOther.queryCtx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
  });

  it('rejects duplicate leftOut and seq-0 leftOut in liveAssembleRecord before any writes', async () => {
    // Duplicate leftOut: [1, 1] would previously inflate leftOut.length to 2 and pass pieces(1) + 2 === 3.
    const hDup = createHarness();
    await expectDomainError(
      () => liveAssembleRecord.handler(hDup.cmdCtx, recordInput({ pieces: 1, lastSeq: 2, leftOut: [1, 1] })),
      'LIVE_PIECES_CHANGED',
      409,
    );
    expect(hDup.events).not.toContain('insert_file');
    expect(hDup.audits).toHaveLength(0);

    // Omitting piece 0 (container header) is always refused with LIVE_FIRST_PIECE_MISSING.
    const hSeq0 = createHarness();
    await expectDomainError(
      () => liveAssembleRecord.handler(hSeq0.cmdCtx, recordInput({ pieces: 2, lastSeq: 2, leftOut: [0] })),
      'LIVE_FIRST_PIECE_MISSING',
      409,
    );
    expect(hSeq0.events).not.toContain('insert_file');
    expect(hSeq0.audits).toHaveLength(0);
  });

  it('normalizes uppercase SHA-256 against canonical storageKey and handles valid leftOut sequentially in liveAssembleRecord', async () => {
    const upperSha = 'A'.repeat(64);
    const lowerSha = 'a'.repeat(64);

    // Uppercase storageKey fails closed with INVALID_STORAGE_KEY even when sha256 is uppercase.
    const hBadKey = createHarness();
    await expectDomainError(
      () => liveAssembleRecord.handler(hBadKey.cmdCtx, recordInput({ sha256: upperSha, storageKey: fileKey(ORG_ID, upperSha) })),
      'INVALID_STORAGE_KEY',
      400,
    );
    expect(hBadKey.events).not.toContain('insert_file');

    // Uppercase sha256 with canonical lowercase storageKey and case-differing recorder UUID succeeds.
    const hOk = createHarness(
      { meetingRow: defaultMeeting({ recorder_user_id: RECORDER_LOWER }) },
      {
        actor: { type: 'user', userId: RECORDER_UPPER, aal: 'aal1', mfaAt: null, sessionId: 'sess-1' },
        now: AFTER_WINDOW_NOW,
      },
    );
    const result = await liveAssembleRecord.handler(
      hOk.cmdCtx,
      recordInput({ sha256: upperSha, storageKey: fileKey(ORG_ID, lowerSha), pieces: 2, lastSeq: 2, leftOut: [1] }),
    );
    expect(result).toMatchObject({ meetingId: MEETING_ID, pieces: 2, missing: [1], lengthSeconds: 45 });
    expect(hOk.insertedFiles).toHaveLength(1);
    expect(hOk.insertedFiles[0]?.parameters).toContain(lowerSha);
    expect(hOk.insertedFiles[0]?.parameters).not.toContain(upperSha);
    expect(hOk.audits).toHaveLength(1);
    expect(hOk.audits[0]).toMatchObject({ meetingId: MEETING_ID, pieces: 2, missing: 1, missingSeqs: [1] });
    expect(hOk.getMaxInFlight()).toBe(1);
  });
});

// Container builders for live-header.ts tests.
const concatBytes = (...parts: Array<number[] | Uint8Array>) => Uint8Array.from(parts.flatMap((p) => [...p]));
const ebmlElement = (id: number[], data: number[]) => [...id, 0x80 | data.length, ...data];
const EBML_HEADER = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]);
const SEGMENT_UNKNOWN = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const INFO = ebmlElement([0x15, 0x49, 0xa9, 0x66], [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40]);
const CLUSTER_HEAD = [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 1, 2, 3, 4];

function mp4Box(type: string, size: number, payloadLength = size - 8): number[] {
  return [
    (size >>> 24) & 0xff,
    (size >>> 16) & 0xff,
    (size >>> 8) & 0xff,
    size & 0xff,
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
    ...Array.from({ length: Math.max(0, payloadLength) }, () => 0),
  ];
}

function makeDetached(bytes: Uint8Array): Uint8Array {
  const ab = new ArrayBuffer(bytes.byteLength);
  const view = new Uint8Array(ab);
  view.set(bytes);
  ab.transfer();
  return view;
}

describe('live-header hardening (#11692)', () => {
  it('rejects 8-byte EBML VINTs exceeding Number.MAX_SAFE_INTEGER or bytes.length while keeping valid 8-byte VINTs', () => {
    // 2^53 = Number.MAX_SAFE_INTEGER + 1 (0x01, 0x20, 0x00, ...): 56-bit precision loss -> null.
    const overflow53 = [0x15, 0x49, 0xa9, 0x66, 0x01, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
    expect(liveContainerHeader(concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, overflow53, CLUSTER_HEAD))).toBeNull();

    // 2^56 - 2 (non-unknown max 8-byte VINT) -> null.
    const overflow56 = [0x15, 0x49, 0xa9, 0x66, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe];
    expect(liveContainerHeader(concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, overflow56, CLUSTER_HEAD))).toBeNull();

    // Non-unknown 8-byte VINT with size > bytes.length -> null.
    const tooBig = [0x15, 0x49, 0xa9, 0x66, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x00];
    expect(liveContainerHeader(concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, tooBig, CLUSTER_HEAD))).toBeNull();

    // Small valid 8-byte VINT (size = 4) inside bounds -> succeeds.
    const valid8Byte = [0x15, 0x49, 0xa9, 0x66, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 1, 2, 3, 4];
    const header = concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, valid8Byte);
    expect([...(liveContainerHeader(concatBytes(header, CLUSTER_HEAD)) ?? [])]).toEqual([...header]);

    // Finite Segment larger than piece 0 still extracts the init header, while a Segment with 56-bit overflow fails closed.
    const finiteSegment = [0x18, 0x53, 0x80, 0x67, 0x01, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00];
    const finiteHeader = concatBytes(EBML_HEADER, finiteSegment, INFO);
    expect([...(liveContainerHeader(concatBytes(finiteHeader, CLUSTER_HEAD)) ?? [])]).toEqual([...finiteHeader]);
    const overflowSegment = [0x18, 0x53, 0x80, 0x67, 0x01, 0x20, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
    expect(liveContainerHeader(concatBytes(EBML_HEADER, overflowSegment, INFO, CLUSTER_HEAD))).toBeNull();
  });

  it('rejects truncated EBML header and truncated Segment children', () => {
    // EBML header declares 30 bytes but only 4 follow.
    const truncatedEbml = concatBytes([0x1a, 0x45, 0xdf, 0xa3, 0x80 | 30, 1, 2, 3, 4], SEGMENT_UNKNOWN, CLUSTER_HEAD);
    expect(liveContainerHeader(truncatedEbml)).toBeNull();

    // Segment child declares 20 bytes but stream ends after 4 bytes.
    const truncatedChild = concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, [0x15, 0x49, 0xa9, 0x66, 0x80 | 20, 1, 2, 3, 4]);
    expect(liveContainerHeader(truncatedChild)).toBeNull();
  });

  it('caps WebM element walk at MAX_HEADER_ELEMENTS (4096)', () => {
    expect(MAX_HEADER_ELEMENTS).toBe(4096);
    // 2-byte zero-size EBML Void element: id 0xec, size 0x80 (0).
    const zeroVoid = [0xec, 0x80];

    const atLimit = new Uint8Array(EBML_HEADER.length + SEGMENT_UNKNOWN.length + (MAX_HEADER_ELEMENTS - 1) * 2 + CLUSTER_HEAD.length);
    let offset = 0;
    atLimit.set(EBML_HEADER, offset);
    offset += EBML_HEADER.length;
    atLimit.set(SEGMENT_UNKNOWN, offset);
    offset += SEGMENT_UNKNOWN.length;
    for (let i = 0; i < MAX_HEADER_ELEMENTS - 1; i += 1) {
      atLimit.set(zeroVoid, offset);
      offset += 2;
    }
    const expectedHeaderLen = offset;
    atLimit.set(CLUSTER_HEAD, offset);
    expect(liveContainerHeader(atLimit)?.length).toBe(expectedHeaderLen);

    const overLimit = new Uint8Array(EBML_HEADER.length + SEGMENT_UNKNOWN.length + MAX_HEADER_ELEMENTS * 2 + CLUSTER_HEAD.length);
    offset = 0;
    overLimit.set(EBML_HEADER, offset);
    offset += EBML_HEADER.length;
    overLimit.set(SEGMENT_UNKNOWN, offset);
    offset += SEGMENT_UNKNOWN.length;
    for (let i = 0; i < MAX_HEADER_ELEMENTS; i += 1) {
      overLimit.set(zeroVoid, offset);
      offset += 2;
    }
    overLimit.set(CLUSTER_HEAD, offset);
    expect(liveContainerHeader(overLimit)).toBeNull();
  });

  it('rejects truncated MP4 boxes, invalid moof sizes, and caps MP4 walk at MAX_HEADER_ELEMENTS', () => {
    // Truncated ftyp box.
    expect(liveContainerHeader(concatBytes(mp4Box('ftyp', 64, 12)))).toBeNull();
    // Truncated moov box (must fail closed before setting sawMoov).
    expect(liveContainerHeader(concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 64, 12)))).toBeNull();
    // Valid ftyp + moov followed by a moof that spans past piece 0 still yields the complete ftyp + moov init segment.
    const initOnly = concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 16));
    expect([...(liveContainerHeader(concatBytes(initOnly, mp4Box('moof', 64, 8))) ?? [])]).toEqual([...initOnly]);
    // moof with size = 0 (unbounded) or size = 1 (64-bit) fails closed.
    expect(liveContainerHeader(concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 16), mp4Box('moof', 0, 8)))).toBeNull();
    expect(liveContainerHeader(concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 16), mp4Box('moof', 1, 8)))).toBeNull();

    // Non-zero byteOffset subarray parses cleanly.
    const mp4 = concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 16), mp4Box('moof', 16));
    const padded = concatBytes([0, 0, 0, 0, 0, 0, 0, 0], mp4);
    expect(liveContainerHeader(padded.subarray(8))?.length).toBe(32);

    // At cap: ftyp (0) + moov (1) + 4093 free boxes (2..4094) + moof (4095) = 4096 boxes -> accepted.
    const freeBox = mp4Box('free', 8);
    const ftypBox = mp4Box('ftyp', 8);
    const moovBox = mp4Box('moov', 8);
    const moofBox = mp4Box('moof', 8);
    const mp4AtCap = new Uint8Array(MAX_HEADER_ELEMENTS * 8);
    mp4AtCap.set(ftypBox, 0);
    mp4AtCap.set(moovBox, 8);
    for (let i = 2; i < MAX_HEADER_ELEMENTS - 1; i += 1) {
      mp4AtCap.set(freeBox, i * 8);
    }
    mp4AtCap.set(moofBox, (MAX_HEADER_ELEMENTS - 1) * 8);
    expect(liveContainerHeader(mp4AtCap)?.length).toBe((MAX_HEADER_ELEMENTS - 1) * 8);

    // Over cap: moof at box index 4096 -> rejected.
    const mp4OverCap = new Uint8Array((MAX_HEADER_ELEMENTS + 1) * 8);
    mp4OverCap.set(ftypBox, 0);
    mp4OverCap.set(moovBox, 8);
    for (let i = 2; i < MAX_HEADER_ELEMENTS; i += 1) {
      mp4OverCap.set(freeBox, i * 8);
    }
    mp4OverCap.set(moofBox, MAX_HEADER_ELEMENTS * 8);
    expect(liveContainerHeader(mp4OverCap)).toBeNull();
  });

  it('guards liveContainerHeader and livePieceFile against detached ArrayBuffers and invalid seq', () => {
    const validWebm = concatBytes(EBML_HEADER, SEGMENT_UNKNOWN, INFO, CLUSTER_HEAD);
    const validMp4 = concatBytes(mp4Box('ftyp', 16), mp4Box('moov', 16), mp4Box('moof', 16));
    expect(liveContainerHeader(makeDetached(validWebm))).toBeNull();
    expect(liveContainerHeader(makeDetached(validMp4))).toBeNull();

    const header = Uint8Array.from([1, 2, 3]);
    const piece = Uint8Array.from([9, 8]);

    // Detached piece returns empty non-detached buffer without throwing.
    const detachedPieceOut = livePieceFile(1, makeDetached(piece), header);
    expect(detachedPieceOut.length).toBe(0);
    expect((detachedPieceOut.buffer as ArrayBuffer).detached).toBe(false);

    // Detached header falls back to bare piece without throwing.
    expect(livePieceFile(1, piece, makeDetached(header))).toBe(piece);

    // Negative, fractional, NaN, and non-finite seq values return piece bare without prepending header.
    for (const badSeq of [-1, -100, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(livePieceFile(badSeq, piece, header)).toBe(piece);
    }
  });
});
