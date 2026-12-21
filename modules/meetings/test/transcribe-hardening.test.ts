// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/transcribe-run.ts and modules/meetings/src/transcribe.ts (#11169):
//   1. Post-lock TOCTOU and 500 NoResultError prevention in transcriptStart (FOR SHARE + unlocked RLS fallback + clockNow + dayText)
//   2. Fail-closed confirmRedo gate in transcriptStart when kernel.member_vy.run.latest returns non-ok
//   3. transcriptCopyResult post-lock verification, RESULT_NOT_FOUND mapping, case-insensitive subjectId, and fail-closed expiresAt
//   4. decodeTranscriptResult enforcing TRANSCRIPT_RESULT_MAX and string type before JSON.parse
//   5. Normalized advisory lock key casing, transcriptCancel post-lock TOCTOU re-verification, and transcriptStatus ready expiry fail-closed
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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  TRANSCRIPT_RESULT_MAX,
  decodeTranscriptResult,
  encodeTranscriptResult,
  transcriptCopyResult,
} from '../src/transcribe.ts';
import {
  setTranscribeBroker,
  setTranscribeEnabled,
  transcriptCancel,
  transcriptStart,
  transcriptStatus,
} from '../src/transcribe-run.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-00000000010a';
const OTHER_USER_ID = '00000000-0000-7000-8000-00000000010b';
const MEETING_ID = '00000000-0000-7000-8000-00000000020a';
const OTHER_MEETING_ID = '00000000-0000-7000-8000-00000000020b';
const RUN_ID = '00000000-0000-7000-8000-000000000301';
const AGENT_ID = '00000000-0000-7000-8000-000000000401';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  audio_day?: string | Date | null;
}

interface MockRunResult {
  status: string;
  feature: string;
  subjectType: string;
  subjectId: string;
  body: string | null;
  expiresAt?: unknown;
}

interface MockLatestRun {
  runId: string;
  state: 'running' | 'ready' | 'failed';
  errorCode: string | null;
  expiresAt?: unknown;
}

interface MockDbState {
  preMeetingRow?: MockMeetingRow | null;
  lockedMeetingRow?: MockMeetingRow | null;
  postLockMeetingRow?: MockMeetingRow | null;
  hasAudio?: boolean;
  alreadyCopied?: boolean;
  liveMeeting?: { status: string; value?: { live: boolean } };
  liveOther?: { status: string; value?: { live: boolean } };
  latestRun?: { status: string; value?: MockLatestRun | null };
  runResultResponse?: { status: string; value?: MockRunResult } | { throwError: unknown };
  cancelResult?: { cancelled: boolean };
}

function defaultMeeting(overrides: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2099-11-10',
    audio_day: '2099-11-10',
    ...overrides,
  };
}

function validTranscriptBody(): string {
  return encodeTranscriptResult([
    { startSeconds: 0, endSeconds: 4, speakerLabel: 'Speaker 1', text: 'Xin chào mọi người' },
    { startSeconds: 4, endSeconds: 9, speakerLabel: 'Speaker 2', text: 'Bắt đầu họp thôi' },
  ]);
}

function createHarness(
  initial: MockDbState = {},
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
  const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const runs: Array<{ name: string; input: unknown }> = [];
  const advisoryLockKeys: string[] = [];
  let unlockedMeetingReadCount = 0;
  let inFlightQueries = 0;
  let maxConcurrentQueries = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlightQueries += 1;
      maxConcurrentQueries = Math.max(maxConcurrentQueries, inFlightQueries);
      try {
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          const key = String(compiled.parameters[0] ?? '');
          advisoryLockKeys.push(key);
          events.push(key.startsWith('meetings.transcribe:') ? 'lock_transcription' : 'lock_meeting_media');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
          events.push('lock_meeting_share');
          const row = initial.lockedMeetingRow !== undefined ? initial.lockedMeetingRow : (initial.preMeetingRow ?? defaultMeeting());
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
          events.push('lock_meeting_no_key_update');
          const row = initial.lockedMeetingRow !== undefined ? initial.lockedMeetingRow : (initial.preMeetingRow ?? defaultMeeting());
          return { rows: (row ? [{ id: row.id }] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"')) {
          unlockedMeetingReadCount += 1;
          events.push('open_meeting');
          const row =
            unlockedMeetingReadCount > 1 && initial.postLockMeetingRow !== undefined
              ? initial.postLockMeetingRow
              : initial.preMeetingRow !== undefined
                ? initial.preMeetingRow
                : defaultMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."audio_segment"')) {
          events.push('check_meeting_audio');
          return { rows: (initial.hasAudio ?? true) ? ([{ id: 'audio-1' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('update ludy_meetings.meeting') && lower.includes('audio_used_at')) {
          events.push('mark_audio_used');
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_kernel"."agent"')) {
          events.push('read_member_vy_agent');
          return { rows: [{ id: AGENT_ID }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."transcript_segment"') && lower.includes('source_run_id')) {
          events.push('check_transcript_already_copied');
          return { rows: initial.alreadyCopied ? ([{ id: 'seg-existing' }] as R[]) : ([] as R[]) };
        }

        if (lower.includes('delete from "ludy_meetings"."transcript_segment"')) {
          events.push('delete_draft_segments');
          return { rows: [] as R[] };
        }

        if (lower.includes('delete from "ludy_meetings"."live_line"')) {
          events.push('delete_live_lines');
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."transcript_segment"')) {
          events.push('insert_draft_segments');
          return { rows: [] as R[] };
        }

        if (lower.includes('update "ludy_meetings"."meeting"') && lower.includes('platform_transcript_cut')) {
          events.push('update_platform_transcript_cut');
          return { rows: [] as R[] };
        }

        throw new Error(`Unexpected SQL in transcribe-hardening mock: ${compiled.sql}`);
      } finally {
        inFlightQueries -= 1;
      }
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented in mock');
    }) as DatabaseConnection['streamQuery'],
  };

  class MockDriver extends DummyDriver implements Driver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new MockDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const actor: CommandContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };

  const query = async <O>(name: string, input: Record<string, unknown>): Promise<O> => {
    if (name === 'kernel.member_vy.run.live') {
      const isMeetingScoped = input.subjectId !== undefined;
      events.push(isMeetingScoped ? 'query_live_meeting' : 'query_live_other');
      if (isMeetingScoped) {
        return (initial.liveMeeting ?? { status: 'ok', value: { live: false } }) as O;
      }
      return (initial.liveOther ?? { status: 'ok', value: { live: false } }) as O;
    }
    if (name === 'kernel.member_vy.run.latest') {
      events.push('query_run_latest');
      return (initial.latestRun ?? { status: 'ok', value: null }) as O;
    }
    if (name === 'kernel.member_vy.result.get') {
      events.push('query_result_get');
      const response = initial.runResultResponse;
      if (response && 'throwError' in response) {
        throw response.throwError;
      }
      if (response) {
        return response as O;
      }
      return {
        status: 'ok',
        value: {
          status: 'ready',
          feature: 'meetings.transcribe',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: validTranscriptBody(),
          expiresAt: '2026-12-10T10:00:00.000Z',
        },
      } as O;
    }
    throw new Error(`Unexpected ctx.query in mock: ${name}`);
  };

  const run = async <O>(name: string, input: unknown): Promise<O> => {
    events.push(`run:${name}`);
    runs.push({ name, input });
    if (name === 'kernel.member_vy.run.start') {
      return { runId: RUN_ID, resultId: '00000000-0000-7000-8000-000000000501' } as O;
    }
    if (name === 'kernel.member_vy.run.cancel') {
      return (initial.cancelResult ?? { cancelled: true }) as O;
    }
    throw new Error(`Unexpected ctx.run in mock: ${name}`);
  };

  const emit = async (type: string, payload: Record<string, unknown>): Promise<void> => {
    events.push(`emit:${type}`);
    emitted.push({ type, payload });
  };

  const baseCtx = {
    trx: db as unknown as Transaction<Database>,
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: 'member' as const,
    audit: (facts: Record<string, unknown>) => {
      audits.push(facts);
    },
    installed: () => true,
    query,
    run,
    emit,
  };

  const ctx = (opts.omitNow ? baseCtx : { ...baseCtx, now: opts.now ?? new Date('2026-11-10T10:00:00.000Z') }) as unknown as CommandContext & QueryContext;

  return {
    ctx,
    queries,
    events,
    audits,
    emitted,
    runs,
    advisoryLockKeys,
    getMaxConcurrentQueries: () => maxConcurrentQueries,
  };
}

async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<DomainError> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(code);
    expect(domainError.status).toBe(status);
    return domainError;
  }
  throw new Error(`Expected DomainError ${code} (${status}) but promise resolved`);
}

beforeEach(() => {
  setTranscribeEnabled(true);
  setTranscribeBroker(true);
});

afterEach(() => {
  setTranscribeEnabled(false);
  setTranscribeBroker(true);
  vi.restoreAllMocks();
});

describe('decodeTranscriptResult size and type guard before JSON.parse (#11169)', () => {
  it('rejects body exceeding TRANSCRIPT_RESULT_MAX before invoking JSON.parse', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    const oversized = ' '.repeat(TRANSCRIPT_RESULT_MAX + 1);
    expect(() => decodeTranscriptResult(oversized)).toThrowError(DomainError);
    try {
      decodeTranscriptResult(oversized);
    } catch (error: unknown) {
      expect(error).toMatchObject({ code: 'TRANSCRIPT_RESULT_INVALID', status: 422 });
    }
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('rejects non-string body values before invoking JSON.parse', () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    for (const bad of [null, undefined, 42, { v: 1, p: [], s: [] }] as unknown as string[]) {
      let caught: unknown = null;
      try {
        decodeTranscriptResult(bad);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code: 'TRANSCRIPT_RESULT_INVALID', status: 422 });
    }
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('accepts a valid JSON body at exact TRANSCRIPT_RESULT_MAX length', () => {
    const base = validTranscriptBody();
    const padded = base + ' '.repeat(TRANSCRIPT_RESULT_MAX - base.length);
    expect(padded.length).toBe(TRANSCRIPT_RESULT_MAX);
    const decoded = decodeTranscriptResult(padded);
    expect(decoded).toHaveLength(2);
    expect(decoded[0]?.speakerLabel).toBe('Speaker 1');
  });
});

describe('transcriptStart post-lock TOCTOU, retention checks, and clockNow (#11169)', () => {
  it('returns 404 MEETING_NOT_FOUND instead of 500 NoResultError on concurrent deletion after lockMeetingMedia', async () => {
    const h = createHarness({
      preMeetingRow: defaultMeeting(),
      lockedMeetingRow: null,
      postLockMeetingRow: null,
    });
    await expectDomainError(transcriptStart.handler(h.ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
    expect(h.events).toEqual(['open_meeting', 'lock_meeting_media', 'lock_meeting_share', 'open_meeting']);
    expect(h.runs).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
    expect(h.getMaxConcurrentQueries()).toBe(1);
  });

  it('returns 404 MEETING_NOT_FOUND on concurrent text-retention expiry under FOR SHARE using clockNow', async () => {
    // 2026-11-10T17:00:00.000Z is 2026-11-11T00:00:00+07:00 in Vietnam.
    const h = createHarness(
      {
        preMeetingRow: defaultMeeting({ text_day: '2026-11-12' }),
        lockedMeetingRow: defaultMeeting({ text_day: '2026-11-11' }),
      },
      { now: new Date('2026-11-10T17:00:00.000Z') },
    );
    await expectDomainError(transcriptStart.handler(h.ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
    expect(h.runs).toHaveLength(0);
  });

  it('distinguishes concurrent recorder transfer (403 FORBIDDEN) from deletion when FOR SHARE returns 0 rows under RLS', async () => {
    const hRlsZero = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: null,
      postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptStart.handler(hRlsZero.ctx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
    expect(hRlsZero.events).toEqual(['open_meeting', 'lock_meeting_media', 'lock_meeting_share', 'open_meeting']);
    expect(hRlsZero.runs).toHaveLength(0);

    const hLockedChanged = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptStart.handler(hLockedChanged.ctx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
    expect(hLockedChanged.runs).toHaveLength(0);
  });

  it('rejects a non-recorder before taking lockMeetingMedia or FOR SHARE on ludy_meetings.meeting', async () => {
    const h = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptStart.handler(h.ctx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
    expect(h.events).toEqual(['open_meeting']);
  });

  it('enforces audio_retention_date via dayText <= vnDay(clockNow(ctx)) including Vietnam UTC+7 boundary and Date values', async () => {
    // Vietnam midnight 2026-11-10T00:00:00+07:00 = 2026-11-09T17:00:00.000Z -> expired on 2026-11-10.
    const hExpired = createHarness(
      { preMeetingRow: defaultMeeting({ audio_day: '2026-11-10' }) },
      { now: new Date('2026-11-09T17:00:00.000Z') },
    );
    await expectDomainError(transcriptStart.handler(hExpired.ctx, { meetingId: MEETING_ID }), 'MEDIA_KEY_SHREDDED', 404);
    expect(hExpired.runs).toHaveLength(0);

    // Date object returned by driver still compares via dayText (ISO YYYY-MM-DD), never String(Date).
    const hDateExpired = createHarness(
      { preMeetingRow: defaultMeeting({ audio_day: new Date('2026-11-10T00:00:00.000Z') }) },
      { now: new Date('2026-11-09T17:00:00.000Z') },
    );
    await expectDomainError(transcriptStart.handler(hDateExpired.ctx, { meetingId: MEETING_ID }), 'MEDIA_KEY_SHREDDED', 404);

    // Missing audio_day fails closed as MEDIA_KEY_SHREDDED.
    const hNullDay = createHarness({ preMeetingRow: defaultMeeting({ audio_day: null }) });
    await expectDomainError(transcriptStart.handler(hNullDay.ctx, { meetingId: MEETING_ID }), 'MEDIA_KEY_SHREDDED', 404);

    // One second before Vietnam midnight (2026-11-09T23:59:59+07:00) is still valid.
    const hBefore = createHarness(
      { preMeetingRow: defaultMeeting({ audio_day: '2026-11-10' }) },
      { now: new Date('2026-11-09T16:59:59.000Z') },
    );
    const out = await transcriptStart.handler(hBefore.ctx, { meetingId: MEETING_ID });
    expect(out).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hBefore.getMaxConcurrentQueries()).toBe(1);
  });
});

describe('transcriptStart fail-closed confirmRedo gate (#11169)', () => {
  it('fails closed when kernel.member_vy.run.latest returns non-ok instead of treating redo as false', async () => {
    for (const status of ['not_installed', 'denied', 'error']) {
      const hNoConfirm = createHarness({ latestRun: { status } });
      await expectDomainError(transcriptStart.handler(hNoConfirm.ctx, { meetingId: MEETING_ID }), 'TRANSCRIBE_DONE', 409);
      expect(hNoConfirm.runs).toHaveLength(0);
      expect(hNoConfirm.audits).toHaveLength(0);

      const hWithConfirm = createHarness({ latestRun: { status } });
      await expectDomainError(transcriptStart.handler(hWithConfirm.ctx, { meetingId: MEETING_ID, confirmRedo: true }), 'TRANSCRIBE_DONE', 409);
      expect(hWithConfirm.runs).toHaveLength(0);
    }
  });

  it('requires confirmRedo: true for a ready latest run and audits redo accurately', async () => {
    const hRefused = createHarness({
      latestRun: {
        status: 'ok',
        value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: '2026-12-10T10:00:00.000Z' },
      },
    });
    await expectDomainError(transcriptStart.handler(hRefused.ctx, { meetingId: MEETING_ID }), 'TRANSCRIBE_DONE', 409);
    expect(hRefused.runs).toHaveLength(0);

    const hConfirmed = createHarness({
      latestRun: {
        status: 'ok',
        value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: '2026-12-10T10:00:00.000Z' },
      },
    });
    const out = await transcriptStart.handler(hConfirmed.ctx, { meetingId: MEETING_ID, confirmRedo: true });
    expect(out).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hConfirmed.audits).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID, redo: true }]);

    // Ready run with missing/unparseable expiresAt still fails closed (requires confirmRedo).
    for (const badExpiry of [undefined, null, 'not-a-date']) {
      const hBadExpiry = createHarness({
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: badExpiry },
        },
      });
      await expectDomainError(transcriptStart.handler(hBadExpiry.ctx, { meetingId: MEETING_ID }), 'TRANSCRIBE_DONE', 409);
      expect(hBadExpiry.runs).toHaveLength(0);
    }

    // Ready run whose finite expiresAt <= clockNow(ctx) has no copyable result left (transcriptStatus returns 'none'),
    // so starting without confirmRedo succeeds instead of locking the recorder out before the nightly expiry sweep.
    const hExpiredReady = createHarness(
      {
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: '2026-11-10T10:00:00.000Z' },
        },
      },
      { now: new Date('2026-11-10T10:00:00.000Z') },
    );
    const restarted = await transcriptStart.handler(hExpiredReady.ctx, { meetingId: MEETING_ID });
    expect(restarted).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hExpiredReady.audits).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID, redo: false }]);
  });
});

describe('transcriptCopyResult post-lock verification, RESULT_NOT_FOUND, subjectId casing, and expiresAt (#11169)', () => {
  it('re-verifies deletion, text-retention expiry, and recorder transfer after lockMeeting before reading private result', async () => {
    // 1. Concurrent deletion (0-row FOR NO KEY UPDATE + 0-row unlocked re-read) -> 404 MEETING_NOT_FOUND.
    const hDeleted = createHarness({
      preMeetingRow: defaultMeeting(),
      lockedMeetingRow: null,
      postLockMeetingRow: null,
    });
    await expectDomainError(transcriptCopyResult.handler(hDeleted.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'MEETING_NOT_FOUND', 404);
    expect(hDeleted.events).not.toContain('query_result_get');

    // 2. Concurrent text-retention expiry (detected post-lock via openMeeting(..., clockNow(ctx))) -> 404 MEETING_NOT_FOUND.
    const hExpired = createHarness(
      {
        preMeetingRow: defaultMeeting({ text_day: '2026-11-12' }),
        lockedMeetingRow: defaultMeeting({ text_day: '2026-11-11' }),
        postLockMeetingRow: defaultMeeting({ text_day: '2026-11-11' }),
      },
      { now: new Date('2026-11-10T17:00:00.000Z') },
    );
    await expectDomainError(transcriptCopyResult.handler(hExpired.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'MEETING_NOT_FOUND', 404);
    expect(hExpired.events).not.toContain('query_result_get');

    // 3. Concurrent recorder transfer under RLS (0-row FOR NO KEY UPDATE + unlocked re-read showing new recorder) -> 403 FORBIDDEN.
    const hTransferredRls = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: null,
      postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptCopyResult.handler(hTransferredRls.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'FORBIDDEN', 403);
    expect(hTransferredRls.events).not.toContain('query_result_get');

    // 4. Concurrent recorder transfer when lock succeeds and post-lock openMeeting sees new recorder -> 403 FORBIDDEN.
    const hTransferredPost = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      lockedMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptCopyResult.handler(hTransferredPost.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'FORBIDDEN', 403);
    expect(hTransferredPost.events).not.toContain('query_result_get');
  });

  it('maps DomainError(RESULT_NOT_FOUND) to 404 TRANSCRIPT_RESULT_NOT_FOUND while rethrowing other errors', async () => {
    const hNotFound = createHarness({
      runResultResponse: { throwError: new DomainError('RESULT_NOT_FOUND', 404, 'Không tìm thấy kết quả này') },
    });
    await expectDomainError(transcriptCopyResult.handler(hNotFound.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'TRANSCRIPT_RESULT_NOT_FOUND', 404);

    const hOtherErr = createHarness({
      runResultResponse: { throwError: new DomainError('NOT_A_MEMBER', 403, 'Not a member') },
    });
    await expectDomainError(transcriptCopyResult.handler(hOtherErr.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'NOT_A_MEMBER', 403);
  });

  it('matches result.subjectId case-insensitively and rejects mismatched meeting ids', async () => {
    const hMatch = createHarness({
      runResultResponse: {
        status: 'ok',
        value: {
          status: 'ready',
          feature: 'meetings.transcribe',
          subjectType: 'meeting',
          subjectId: MEETING_ID.toUpperCase(),
          body: validTranscriptBody(),
          expiresAt: '2026-12-10T10:00:00.000Z',
        },
      },
    });
    const copied = await transcriptCopyResult.handler(hMatch.ctx, { meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID });
    expect(copied).toEqual({ meetingId: MEETING_ID.toLowerCase(), stored: 2 });
    expect(hMatch.audits).toEqual([{ meetingId: MEETING_ID.toLowerCase(), runId: RUN_ID, stored: 2 }]);
    expect(hMatch.getMaxConcurrentQueries()).toBe(1);

    const hMismatch = createHarness({
      runResultResponse: {
        status: 'ok',
        value: {
          status: 'ready',
          feature: 'meetings.transcribe',
          subjectType: 'meeting',
          subjectId: OTHER_MEETING_ID,
          body: validTranscriptBody(),
          expiresAt: '2026-12-10T10:00:00.000Z',
        },
      },
    });
    await expectDomainError(transcriptCopyResult.handler(hMismatch.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'TRANSCRIPT_RESULT_NOT_FOUND', 404);
  });

  it('fails closed with 404 TRANSCRIPT_RESULT_NOT_FOUND when expiresAt is missing, non-string, unparseable, or <= clockNow', async () => {
    const now = new Date('2026-11-10T10:00:00.000Z');
    const badExpiries: unknown[] = [
      undefined,
      null,
      1_794_391_200_000,
      '',
      'not-a-date',
      '2026-11-10T09:59:59.999Z',
      '2026-11-10T10:00:00.000Z',
    ];
    for (const badExpiry of badExpiries) {
      const h = createHarness(
        {
          runResultResponse: {
            status: 'ok',
            value: {
              status: 'ready',
              feature: 'meetings.transcribe',
              subjectType: 'meeting',
              subjectId: MEETING_ID,
              body: validTranscriptBody(),
              expiresAt: badExpiry,
            },
          },
        },
        { now },
      );
      await expectDomainError(transcriptCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'TRANSCRIPT_RESULT_NOT_FOUND', 404);
      expect(h.events).not.toContain('insert_draft_segments');
    }

    // 1 ms after clockNow succeeds.
    const hValid = createHarness(
      {
        runResultResponse: {
          status: 'ok',
          value: {
            status: 'ready',
            feature: 'meetings.transcribe',
            subjectType: 'meeting',
            subjectId: MEETING_ID,
            body: validTranscriptBody(),
            expiresAt: '2026-11-10T10:00:00.001Z',
          },
        },
      },
      { now },
    );
    const out = await transcriptCopyResult.handler(hValid.ctx, { meetingId: MEETING_ID, runId: RUN_ID });
    expect(out.stored).toBe(2);
  });

  it('rejects oversized result.body before JSON.parse inside transcriptCopyResult', async () => {
    const parseSpy = vi.spyOn(JSON, 'parse');
    const h = createHarness({
      runResultResponse: {
        status: 'ok',
        value: {
          status: 'ready',
          feature: 'meetings.transcribe',
          subjectType: 'meeting',
          subjectId: MEETING_ID,
          body: 'x'.repeat(TRANSCRIPT_RESULT_MAX + 1),
          expiresAt: '2026-12-10T10:00:00.000Z',
        },
      },
    });
    await expectDomainError(transcriptCopyResult.handler(h.ctx, { meetingId: MEETING_ID, runId: RUN_ID }), 'TRANSCRIPT_RESULT_INVALID', 422);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(h.events).not.toContain('insert_draft_segments');
  });
});

describe('lockTranscription casing, transcriptCancel TOCTOU, and transcriptStatus expiry (#11169)', () => {
  it('normalizes orgId and userId casing and whitespace in lockTranscription for both start and cancel', async () => {
    const paddedOrg = `  ${ORG_ID.toUpperCase()}  `;
    const paddedUser = `  ${RECORDER_ID.toUpperCase()}  `;
    const expectedKey = `meetings.transcribe:${ORG_ID.toLowerCase()}:${RECORDER_ID.toLowerCase()}`;

    const hStart = createHarness(
      {
        preMeetingRow: defaultMeeting({ recorder_user_id: paddedUser }),
        lockedMeetingRow: defaultMeeting({ recorder_user_id: paddedUser }),
      },
      {
        orgId: paddedOrg,
        actor: { type: 'user', userId: paddedUser, aal: 'aal1' },
      },
    );
    await transcriptStart.handler(hStart.ctx, { meetingId: MEETING_ID });
    expect(hStart.advisoryLockKeys).toContain(expectedKey);

    const hCancel = createHarness(
      {
        preMeetingRow: defaultMeeting({ recorder_user_id: paddedUser }),
        postLockMeetingRow: defaultMeeting({ recorder_user_id: paddedUser }),
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'running', errorCode: null, expiresAt: '2026-12-10T10:00:00.000Z' },
        },
      },
      {
        orgId: paddedOrg,
        actor: { type: 'user', userId: paddedUser, aal: 'aal1' },
      },
    );
    const cancelled = await transcriptCancel.handler(hCancel.ctx, { meetingId: MEETING_ID });
    expect(cancelled).toEqual({ meetingId: MEETING_ID, cancelled: true });
    expect(hCancel.advisoryLockKeys).toContain(expectedKey);
  });

  it('transcriptCancel re-verifies meeting existence, text retention, and recorder ownership after lockTranscription without row-locking', async () => {
    // 1. Deleted while waiting on lockTranscription -> 404 MEETING_NOT_FOUND.
    const hDeleted = createHarness({
      preMeetingRow: defaultMeeting(),
      postLockMeetingRow: null,
      latestRun: {
        status: 'ok',
        value: { runId: RUN_ID, state: 'running', errorCode: null },
      },
    });
    await expectDomainError(transcriptCancel.handler(hDeleted.ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
    expect(hDeleted.events).toEqual(['open_meeting', 'lock_transcription', 'open_meeting']);
    expect(hDeleted.runs).toHaveLength(0);

    // 2. Text retention expired relative to clockNow(ctx) while waiting -> 404 MEETING_NOT_FOUND.
    const hExpired = createHarness(
      {
        preMeetingRow: defaultMeeting({ text_day: '2026-11-12' }),
        postLockMeetingRow: defaultMeeting({ text_day: '2026-11-11' }),
      },
      { now: new Date('2026-11-10T17:00:00.000Z') },
    );
    await expectDomainError(transcriptCancel.handler(hExpired.ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
    expect(hExpired.runs).toHaveLength(0);

    // 3. Recorder transferred while waiting -> 403 FORBIDDEN.
    const hTransferred = createHarness({
      preMeetingRow: defaultMeeting({ recorder_user_id: RECORDER_ID }),
      postLockMeetingRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
    });
    await expectDomainError(transcriptCancel.handler(hTransferred.ctx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);
    expect(hTransferred.runs).toHaveLength(0);
  });

  it('transcriptStatus uses clockNow(ctx) and fails closed to none when a ready run has missing, invalid, or expired expiresAt', async () => {
    const now = new Date('2026-11-10T10:00:00.000Z');

    // Text retention expired relative to clockNow -> 404 MEETING_NOT_FOUND.
    const hRetention = createHarness(
      { preMeetingRow: defaultMeeting({ text_day: '2026-11-11' }) },
      { now: new Date('2026-11-10T17:00:00.000Z') },
    );
    await expectDomainError(transcriptStatus.handler(hRetention.ctx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);

    // Ready run with bad/expired expiresAt fails closed to 'none'.
    for (const badExpiry of [undefined, null, 12345, '', 'not-a-date', '2026-11-10T09:59:59.999Z', '2026-11-10T10:00:00.000Z']) {
      const h = createHarness(
        {
          latestRun: {
            status: 'ok',
            value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: badExpiry },
          },
        },
        { now },
      );
      const status = await transcriptStatus.handler(h.ctx, { meetingId: MEETING_ID });
      expect(status).toEqual({
        meetingId: MEETING_ID,
        enabled: true,
        state: 'none',
        runId: null,
        errorCode: null,
      });
    }

    // Ready run with valid future expiresAt returns 'ready'.
    const hReady = createHarness(
      {
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: '2026-11-10T10:00:00.001Z' },
        },
      },
      { now },
    );
    expect(await transcriptStatus.handler(hReady.ctx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: true,
      state: 'ready',
      runId: RUN_ID,
      errorCode: null,
    });

    // Failed and running states remain visible regardless of expiresAt.
    const hFailed = createHarness(
      {
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'failed', errorCode: 'RUN_CANCELLED', expiresAt: '2020-01-01T00:00:00.000Z' },
        },
      },
      { now },
    );
    expect(await transcriptStatus.handler(hFailed.ctx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: true,
      state: 'failed',
      runId: RUN_ID,
      errorCode: 'RUN_CANCELLED',
    });

    // Works cleanly when QueryContext omits ctx.now (falls back to wall clock).
    const hNoNow = createHarness(
      {
        latestRun: {
          status: 'ok',
          value: { runId: RUN_ID, state: 'ready', errorCode: null, expiresAt: '2099-01-01T00:00:00.000Z' },
        },
      },
      { omitNow: true },
    );
    expect((await transcriptStatus.handler(hNoNow.ctx, { meetingId: MEETING_ID })).state).toBe('ready');
  });
});
