// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/import.ts (#10978):
//   1. Bounded O(N) loop duration clamping to Postgres int4 and non-inverted ended_at under platform clock skew
//   2. Lock-before-check (lockMeetingMedia -> FOR NO KEY UPDATE), ctx.now retention across UTC+7 midnight, and 403 vs 404 disambiguation
//   3. Vietnamese NFC + lone-surrogate/invisible/variation-selector stripping and <= 200 code-point clipping in cleanImportTitle
//   4. Canonical lexicographic meetingIds lock order in meetingImportDiscardEmpty and finite created_at/updated_at validation in isEmptyOwnMeeting
//   5. Single user-scoped readOwnRecording pick check (no second un-scoped query) and finite started_at fallback to ctx.now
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
import { afterEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import {
  IMPORT_CONSENT_NOTICE_VERSION,
  type MeetingImportDiscardEmpty,
  type MeetingImportStart,
  type MeetingLanguage,
  type MeetingTranscriptImport,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  IMPORT_DURATION_MAX_SECONDS,
  IMPORT_TITLE_MAX_CODE_POINTS,
  boundedImportDurationSeconds,
  cleanImportTitle,
  clipTitleCodePoints,
  clockNow,
  meetingImportDiscardEmpty,
  meetingImportStart,
  meetingImportTakeTranscript,
  resolveRecordingStartedAt,
  setMeetingVideoImport,
} from '../src/import.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const RECORDING_ID = '00000000-0000-7000-8000-000000000301';
const CONNECTION_ID = '00000000-0000-7000-8000-000000000401';
const MEETING_A = '00000000-0000-7000-8000-000000000201';
const MEETING_B = '00000000-0000-7000-8000-000000000202';
const MEETING_C = '00000000-0000-7000-8000-000000000203';

interface MockRecordingRow {
  status: string;
  title: string;
  started_at: unknown;
  meeting_id: string | null;
  has_audio: boolean;
  has_video: boolean;
  has_transcript: boolean;
  picked_file_id: string | null;
  error_code: string | null;
  provider: string;
}

interface MockMeetingLockRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockEmptyMeetingRow {
  recorder_user_id: string;
  created_at: unknown;
  updated_at: unknown;
  isEmpty?: boolean;
}

interface MockClaimedRow {
  id: string;
  length_seconds: number | null;
  provider: string;
}

interface MockDbState {
  ownRecording?: MockRecordingRow | null;
  discardRows?: Array<{ id: string; meeting_id: string | null }>;
  emptyMeetings?: Record<string, MockEmptyMeetingRow | null>;
  lockedMeeting?: MockMeetingLockRow | null;
  unlockedMeeting?: MockMeetingLockRow | null;
  claimedRecording?: MockClaimedRow | null;
  doneStatus?: string | null;
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: CommandContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const deletedMeetingIds: string[] = [];
  const forUpdateMeetingIds: string[] = [];
  let insertedMeetingCols: string[] = [];
  let insertedMeetingParams: readonly unknown[] = [];
  let updatedEndedAtQuery: CompiledQuery | null = null;
  let recordingTableQueries: CompiledQuery[] = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock_meeting_media');
        return { rows: [] as R[] };
      }

      if (lower.includes('meeting_platform_recording_begin')) {
        events.push('recording_begin');
        return { rows: [] as R[] };
      }

      if (lower.includes('meeting_platform_recording_imported')) {
        events.push('recording_imported');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_kernel"."tenant"')) {
        if (lower.includes('meeting_consent_policy')) {
          return { rows: [{ meeting_consent_policy: 'standard' }] as R[] };
        }
        return {
          rows: [
            {
              meeting_audio_retention_days: 30,
              meeting_video_retention_days: 7,
              meeting_text_retention_days: 365,
            },
          ] as R[],
        };
      }

      if (lower.includes('meeting_platform_recording')) {
        recordingTableQueries.push(compiled);

        if (lower.includes('inner join "ludy_kernel"."meeting_platform_connection"') && lower.includes('"r"."length_seconds"')) {
          events.push('read_claimed_recording');
          return { rows: (state.claimedRecording ? [state.claimedRecording] : []) as R[] };
        }

        if (lower.includes('inner join "ludy_kernel"."meeting_platform_connection"')) {
          events.push('read_own_recording');
          return { rows: (state.ownRecording ? [state.ownRecording] : []) as R[] };
        }

        if (lower.includes('select "status" from "ludy_kernel"."meeting_platform_recording"')) {
          events.push('read_recording_done_status');
          const status = state.doneStatus !== undefined ? state.doneStatus : 'imported';
          return { rows: (status !== null ? [{ status }] : []) as R[] };
        }

        if (lower.includes('select "r"."id", "r"."meeting_id"')) {
          events.push('list_discard_recordings');
          return { rows: (state.discardRows ?? []) as R[] };
        }

        events.push('other_recording_query');
        return { rows: [] as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting"')) {
        events.push('insert_meeting');
        const colMatch = /\(([^)]+)\)\s+values/i.exec(compiled.sql);
        insertedMeetingCols = (colMatch?.[1] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
        insertedMeetingParams = compiled.parameters;
        return { rows: [] as R[] };
      }

      if (lower.includes('update ludy_meetings.meeting') && lower.includes('set ended_at =')) {
        events.push('update_ended_at');
        updatedEndedAtQuery = compiled;
        return { rows: [] as R[] };
      }

      if (lower.includes('update "ludy_meetings"."meeting"')) {
        events.push('update_meeting_cut');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_for_share');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for update')) {
        const meetingId = String(compiled.parameters[1] ?? '');
        forUpdateMeetingIds.push(meetingId);
        events.push(`lock_empty_meeting:${meetingId}`);
        const row = state.emptyMeetings?.[meetingId] ?? null;
        return {
          rows: (row
            ? [
                {
                  recorder_user_id: row.recorder_user_id,
                  created_at: row.created_at,
                  updated_at: row.updated_at,
                },
              ]
            : []) as R[],
        };
      }

      if (lower.includes('select exists') && lower.includes('as empty')) {
        const meetingId = String(compiled.parameters[1] ?? '');
        events.push(`check_empty_children:${meetingId}`);
        const row = state.emptyMeetings?.[meetingId];
        return { rows: [{ empty: row?.isEmpty !== false }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for no key update')) {
        if (lower.includes('text_retention_date')) {
          events.push('lock_import_meeting');
          return { rows: (state.lockedMeeting ? [state.lockedMeeting] : []) as R[] };
        }
        events.push('lock_meeting_replace_draft');
        const id = state.lockedMeeting?.id ?? MEETING_A;
        return { rows: [{ id }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('reread_meeting_unlocked');
        return { rows: (state.unlockedMeeting ? [state.unlockedMeeting] : []) as R[] };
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
        events.push('insert_segments');
        return { rows: [] as R[] };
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

  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    run: async (commandName: string, commandInput: unknown) => {
      if (commandName === 'meetings.meeting.delete') {
        const meetingId = String((commandInput as { meetingId?: string }).meetingId ?? '');
        deletedMeetingIds.push(meetingId);
        events.push(`delete_meeting:${meetingId}`);
        return { meetingId, shredded: true };
      }
      throw new Error(`unexpected ctx.run(${commandName})`);
    },
    query: async () => ({ status: 'ok', value: {} }),
  };

  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-21T06:00:00.000Z');
  }

  return {
    ctx: baseCtx as unknown as CommandContext,
    queries,
    events,
    audits,
    deletedMeetingIds,
    forUpdateMeetingIds,
    getInsertedMeetingField: (col: string) => {
      const idx = insertedMeetingCols.indexOf(col);
      return idx >= 0 ? insertedMeetingParams[idx] : undefined;
    },
    getUpdatedEndedAtQuery: () => updatedEndedAtQuery,
    getRecordingTableQueries: () => recordingTableQueries,
  };
}

async function expectDomainError(fn: () => Promise<unknown>, code: string, status: number): Promise<DomainError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    const domain = err as DomainError;
    expect(domain.code).toBe(code);
    expect(domain.status).toBe(status);
    return domain;
  }
  throw new Error(`Expected DomainError(${code}, ${status}) but call resolved`);
}

afterEach(() => {
  setMeetingVideoImport(false);
});

describe('clockNow helper (#10978)', () => {
  it('honors valid ctx.now for both CommandContext and QueryContext shapes and falls back on invalid/out-of-range dates', () => {
    const fixed = new Date('2026-12-21T16:59:59.000Z');
    const h = createHarness({}, { now: fixed });
    expect(clockNow(h.ctx)).toBe(fixed);

    const queryLike: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined } = {
      trx: h.ctx.trx,
      orgId: ORG_ID,
      now: fixed,
    };
    expect(clockNow(queryLike)).toBe(fixed);

    const missingNow = createHarness({}, { omitNow: true });
    const before = Date.now();
    const resolvedMissing = clockNow(missingNow.ctx);
    const after = Date.now();
    expect(resolvedMissing.getTime()).toBeGreaterThanOrEqual(before);
    expect(resolvedMissing.getTime()).toBeLessThanOrEqual(after);

    const invalidNow = createHarness({}, { now: new Date('not-a-date') });
    expect(Number.isFinite(clockNow(invalidNow.ctx).getTime())).toBe(true);

    const overflowNow = createHarness({}, { now: new Date('9999-12-31T17:00:00.000Z') });
    expect(clockNow(overflowNow.ctx).getUTCFullYear()).toBeLessThan(9999);
  });
});

describe('Req 1: boundedImportDurationSeconds and non-inverted ended_at (#10978)', () => {
  it('handles empty arrays, huge segment arrays without stack overflow, invalid/negative values, and int4 clamping', () => {
    expect(boundedImportDurationSeconds(null, [])).toBe(0);
    expect(boundedImportDurationSeconds(undefined, [])).toBe(0);
    expect(boundedImportDurationSeconds(0, [{ endSeconds: 120 }])).toBe(0);
    expect(boundedImportDurationSeconds(600, [{ endSeconds: 9 }])).toBe(600);
    expect(boundedImportDurationSeconds(600.2, [{ endSeconds: 9 }])).toBe(601);
    expect(boundedImportDurationSeconds(Number.MAX_SAFE_INTEGER, [])).toBe(IMPORT_DURATION_MAX_SECONDS);
    expect(boundedImportDurationSeconds(-10, [{ endSeconds: 15.1 }])).toBe(16);
    expect(boundedImportDurationSeconds(Number.NaN, [{ endSeconds: 12.01 }])).toBe(13);

    expect(
      boundedImportDurationSeconds(null, [
        { endSeconds: Number.NaN },
        { endSeconds: Number.POSITIVE_INFINITY },
        { endSeconds: Number.NEGATIVE_INFINITY },
        { endSeconds: -42 },
      ]),
    ).toBe(0);

    expect(
      boundedImportDurationSeconds(null, [
        { endSeconds: -5 },
        { endSeconds: Number.NaN },
        { endSeconds: 42.3 },
        { endSeconds: Number.POSITIVE_INFINITY },
      ]),
    ).toBe(43);

    expect(boundedImportDurationSeconds(null, [{ endSeconds: IMPORT_DURATION_MAX_SECONDS + 5000 }])).toBe(
      IMPORT_DURATION_MAX_SECONDS,
    );

    // 200,000 segments would throw RangeError with Math.max(...segments.map(...)); O(N) loop stays safe.
    const huge = Array.from({ length: 200_000 }, (_, i) => ({ endSeconds: i * 0.25 }));
    expect(boundedImportDurationSeconds(null, huge)).toBe(50_000);
  });

  it('writes GREATEST(started_at, LEAST(started_at + (seconds::int * interval 1s), ctx.now)) to guard clock skew', async () => {
    const fixedNow = new Date('2026-12-21T06:00:00.000Z');
    const h = createHarness(
      {
        lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-30' },
        claimedRecording: { id: RECORDING_ID, length_seconds: null, provider: 'google_meet' },
        doneStatus: 'imported',
      },
      { now: fixedNow },
    );
    const input: MeetingTranscriptImport = {
      meetingId: MEETING_A,
      segments: [
        { startSeconds: 0, endSeconds: 4.1, speakerLabel: 'Lan', text: 'Bắt đầu họp.' },
        { startSeconds: 5, endSeconds: 18.2, speakerLabel: 'Minh', text: 'Chốt báo giá 50 triệu.' },
      ],
      platformCut: false,
    };

    const res = await meetingImportTakeTranscript.handler(h.ctx, input);
    expect(res).toEqual({ meetingId: MEETING_A, stored: 2 });

    const update = h.getUpdatedEndedAtQuery();
    expect(update).not.toBeNull();
    expect(update!.sql.toLowerCase()).toContain('greatest(started_at, least(started_at +');
    expect(update!.parameters[0]).toBe(19);
    expect(update!.parameters[1]).toBe(fixedNow);
    expect(update!.parameters[2]).toBe(fixedNow);

    // Audit facts must hold IDs, counts, source, and cut only (never transcript text or speaker labels).
    expect(h.audits).toEqual([
      { meetingId: MEETING_A, recordingId: RECORDING_ID, stored: 2, source: 'google_meet', cut: false },
    ]);
    expect(JSON.stringify(h.audits)).not.toContain('50 triệu');
    expect(JSON.stringify(h.audits)).not.toContain('Lan');
  });

  it('clamps overflow length_seconds to Postgres int4 max in meetingImportTakeTranscript', async () => {
    const fixedNow = new Date('2026-12-21T06:00:00.000Z');
    const h = createHarness(
      {
        lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-30' },
        claimedRecording: { id: RECORDING_ID, length_seconds: 9_999_999_999, provider: 'zoom' },
        doneStatus: 'imported',
      },
      { now: fixedNow },
    );

    await meetingImportTakeTranscript.handler(h.ctx, {
      meetingId: MEETING_A,
      segments: [{ startSeconds: 0, endSeconds: 2, speakerLabel: 'An', text: 'Xin chào' }],
      platformCut: true,
    });

    const update = h.getUpdatedEndedAtQuery();
    expect(update).not.toBeNull();
    expect(update!.parameters[0]).toBe(IMPORT_DURATION_MAX_SECONDS);
  });
});

describe('Req 2: lock-before-check, ctx.now retention, and 403/404 disambiguation in meetingImportTakeTranscript (#10978)', () => {
  const sampleInput: MeetingTranscriptImport = {
    meetingId: MEETING_A,
    segments: [{ startSeconds: 1, endSeconds: 5, speakerLabel: 'An', text: 'Nội dung họp' }],
    platformCut: false,
  };

  it('acquires lockMeetingMedia BEFORE meeting lock, retention check, claimed recording read, and replaceDraft without ever using FOR SHARE', async () => {
    const h = createHarness(
      {
        lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' },
        claimedRecording: { id: RECORDING_ID, length_seconds: 300, provider: 'microsoft_teams' },
        doneStatus: 'imported',
      },
      { now: new Date('2026-12-21T16:59:59.999Z') }, // 2026-12-21 23:59:59.999 VN -> still active before 2026-12-22
    );

    await meetingImportTakeTranscript.handler(h.ctx, sampleInput);

    expect(h.events.indexOf('lock_meeting_media')).toBe(0);
    expect(h.events.indexOf('lock_import_meeting')).toBe(1);
    expect(h.events.indexOf('read_claimed_recording')).toBe(2);
    expect(h.events.indexOf('delete_draft_segments')).toBeGreaterThan(2);
    expect(h.events.indexOf('recording_imported')).toBeGreaterThan(h.events.indexOf('insert_segments'));
    expect(h.events.indexOf('read_recording_done_status')).toBeGreaterThan(h.events.indexOf('recording_imported'));
    expect(h.events.indexOf('update_ended_at')).toBeGreaterThan(h.events.indexOf('read_recording_done_status'));
    expect(h.events).not.toContain('lock_meeting_for_share');

    // Verify done-status verification query is also scoped by org_id, id, and user_id.
    const doneQuery = h.getRecordingTableQueries().find((q) => q.sql.toLowerCase().includes('select "status"'));
    expect(doneQuery).toBeDefined();
    expect(doneQuery!.sql.toLowerCase()).toContain('"user_id" =');
    expect(doneQuery!.parameters).toContain(RECORDER_ID);
  });

  it('enforces text retention deterministically against ctx.now across the Vietnam UTC+7 midnight boundary', async () => {
    // 2026-12-21T16:59:59.999Z is 2026-12-21 in UTC+7 -> text_retention_date = '2026-12-22' is ACTIVE.
    const beforeMidnight = createHarness(
      {
        lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' },
        claimedRecording: { id: RECORDING_ID, length_seconds: 120, provider: 'google_meet' },
        doneStatus: 'imported',
      },
      { now: new Date('2026-12-21T16:59:59.999Z') },
    );
    await expect(meetingImportTakeTranscript.handler(beforeMidnight.ctx, sampleInput)).resolves.toEqual({
      meetingId: MEETING_A,
      stored: 1,
    });

    // 2026-12-21T17:00:00.000Z is 2026-12-22 in UTC+7 -> text_retention_date = '2026-12-22' is EXPIRED (<= today).
    const atMidnight = createHarness(
      {
        lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' },
        claimedRecording: { id: RECORDING_ID, length_seconds: 120, provider: 'google_meet' },
        doneStatus: 'imported',
      },
      { now: new Date('2026-12-21T17:00:00.000Z') },
    );
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(atMidnight.ctx, sampleInput),
      'MEETING_NOT_FOUND',
      404,
    );
    expect(atMidnight.events).toEqual(['lock_meeting_media', 'lock_import_meeting']);
  });

  it('re-reads unlocked on 0-row FOR NO KEY UPDATE under meeting_update RLS to distinguish 403 FORBIDDEN vs 404 MEETING_NOT_FOUND', async () => {
    // Non-recorder on an active readable meeting: FOR NO KEY UPDATE returns 0 rows under RLS -> unlocked read sees recorder != userId -> 403.
    const nonRecorder = createHarness(
      {
        lockedMeeting: null,
        unlockedMeeting: { id: MEETING_A, recorder_user_id: OTHER_USER_ID, text_day: '2026-12-30' },
      },
      { now: new Date('2026-12-21T06:00:00.000Z') },
    );
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(nonRecorder.ctx, sampleInput),
      'FORBIDDEN',
      403,
    );
    expect(nonRecorder.events).toEqual(['lock_meeting_media', 'lock_import_meeting', 'reread_meeting_unlocked']);
    expect(nonRecorder.events).not.toContain('lock_meeting_for_share');

    // Non-recorder on an EXPIRED meeting -> 404 (never leaks existence after text retention).
    const nonRecorderExpired = createHarness(
      {
        lockedMeeting: null,
        unlockedMeeting: { id: MEETING_A, recorder_user_id: OTHER_USER_ID, text_day: '2026-12-21' },
      },
      { now: new Date('2026-12-21T06:00:00.000Z') },
    );
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(nonRecorderExpired.ctx, sampleInput),
      'MEETING_NOT_FOUND',
      404,
    );

    // Missing or unreadable meeting -> 404.
    const missing = createHarness({ lockedMeeting: null, unlockedMeeting: null });
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(missing.ctx, sampleInput),
      'MEETING_NOT_FOUND',
      404,
    );
  });

  it('refuses MCP user and non-user actors with 403 FORBIDDEN before acquiring locks, and refuses stale claim on 409', async () => {
    const mcpHarness = createHarness(
      {},
      { actor: { type: 'user', userId: RECORDER_ID, aal: 'aal1', mcp: { grantId: 'g1', scope: 'read' } } as unknown as CommandContext['actor'] },
    );
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(mcpHarness.ctx, sampleInput),
      'FORBIDDEN',
      403,
    );
    expect(mcpHarness.events).toEqual([]);

    const staleClaim = createHarness({
      lockedMeeting: { id: MEETING_A, recorder_user_id: RECORDER_ID, text_day: '2026-12-30' },
      claimedRecording: { id: RECORDING_ID, length_seconds: 120, provider: 'google_meet' },
      doneStatus: 'failed',
    });
    await expectDomainError(
      () => meetingImportTakeTranscript.handler(staleClaim.ctx, sampleInput),
      'IMPORT_NOT_CLAIMED',
      409,
    );
    expect(staleClaim.events).not.toContain('update_ended_at');
  });
});

describe('Req 3: NFC and surrogate-safe cleanImportTitle (#10978)', () => {
  it('normalizes Vietnamese NFD to NFC, strips invisible/bidi/tag/variation-selector/lone surrogates, and prevents phantom surrogate fusion', () => {
    const nfdTitle = 'Ho\u0323p\u200B\u202E\u{E0041}\u{E0101}\uFE0F\u034F\nVie\u0302\u0323t\tNam';
    expect(cleanImportTitle(nfdTitle, 'vi')).toBe('Họp Việt Nam');
    expect(cleanImportTitle(nfdTitle, 'vi')).toBe('Họp Việt Nam'.normalize('NFC'));

    // Lone surrogates removed; lone high + ZWSP + lone low must NOT fuse into a surrogate pair.
    expect(cleanImportTitle('\ud83dHọp\udc00', 'vi')).toBe('Họp');
    expect(cleanImportTitle('\ud800\u200b\udc00', 'vi')).toBe('Cuộc họp đã nhập');
    expect(cleanImportTitle('\u200B\u202E\u{E0041}\u{E0101}', 'en')).toBe('Imported meeting');
  });

  it('bounds to <= 200 Unicode code points without splitting surrogate pairs or combining diacritics, and preserves 200 NFC Vietnamese chars', () => {
    // 200 NFD 'ệ' (e + \u0302 + \u0323 = 600 code units) normalize to 200 NFC code points and stay intact.
    const nfd200 = 'e\u0302\u0323'.repeat(IMPORT_TITLE_MAX_CODE_POINTS);
    const cleanedNfd200 = cleanImportTitle(nfd200, 'vi');
    expect(Array.from(cleanedNfd200)).toHaveLength(IMPORT_TITLE_MAX_CODE_POINTS);
    expect(cleanedNfd200).toBe('ệ'.repeat(IMPORT_TITLE_MAX_CODE_POINTS));

    // 199 ASCII + 1 astral emoji (200 code points, 201 UTF-16 code units) + trailing 'b': keeps emoji intact with zero lone surrogates.
    const astralBoundary = `${'a'.repeat(199)}🚀b`;
    const cleanedAstral = cleanImportTitle(astralBoundary, 'vi');
    expect(cleanedAstral).toBe(`${'a'.repeat(199)}🚀`);
    expect(Array.from(cleanedAstral)).toHaveLength(IMPORT_TITLE_MAX_CODE_POINTS);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cleanedAstral)).toBe(false);

    // Uncomposable combining sequence right at boundary 200: 199 'a' + 'x' + '\u0301' (201 code points) drops 'x' rather than detaching '\u0301'.
    const uncomposable = `${'a'.repeat(199)}x\u0301`;
    const cleanedUncomposable = cleanImportTitle(uncomposable, 'vi');
    expect(cleanedUncomposable).toBe('a'.repeat(199));

    // Only a base + 250 combining marks collapses to fallback safely.
    expect(cleanImportTitle(`x${'\u0301'.repeat(250)}`, 'en')).toBe('Imported meeting');
    expect(clipTitleCodePoints('abc', 0)).toBe('');
  });

  it('guards UNTITLED[language] with safe vi fallback for unexpected or prototype-key language values', () => {
    expect(cleanImportTitle('   ', 'xx' as unknown as MeetingLanguage)).toBe('Cuộc họp đã nhập');
    expect(cleanImportTitle('   ', 'constructor' as unknown as MeetingLanguage)).toBe('Cuộc họp đã nhập');
    expect(cleanImportTitle('   ', 'toString' as unknown as MeetingLanguage)).toBe('Cuộc họp đã nhập');
    expect(cleanImportTitle(undefined as unknown as string, 'en')).toBe('Imported meeting');
    expect(cleanImportTitle(undefined as unknown as string, 'xx' as unknown as MeetingLanguage)).toBe('Cuộc họp đã nhập');
  });
});

describe('Req 4: sorted lock order in meetingImportDiscardEmpty and finite timestamp check in isEmptyOwnMeeting (#10978)', () => {
  it('deduplicates and sorts meetingIds lexicographically before acquiring FOR UPDATE locks and deleting', async () => {
    const ts = new Date('2026-12-21T05:00:00.000Z');
    const h = createHarness({
      discardRows: [
        { id: '00000000-0000-7000-8000-000000000901', meeting_id: MEETING_C },
        { id: '00000000-0000-7000-8000-000000000902', meeting_id: MEETING_A },
        { id: '00000000-0000-7000-8000-000000000903', meeting_id: MEETING_B },
        { id: '00000000-0000-7000-8000-000000000904', meeting_id: MEETING_A },
      ],
      emptyMeetings: {
        [MEETING_A]: { recorder_user_id: RECORDER_ID, created_at: ts, updated_at: ts, isEmpty: true },
        [MEETING_B]: { recorder_user_id: RECORDER_ID, created_at: ts, updated_at: ts, isEmpty: true },
        [MEETING_C]: { recorder_user_id: RECORDER_ID, created_at: ts, updated_at: ts, isEmpty: true },
      },
    });

    const input: MeetingImportDiscardEmpty = { connectionId: CONNECTION_ID };
    const result = await meetingImportDiscardEmpty.handler(h.ctx, input);
    expect(result).toEqual({ removed: 3 });
    expect(h.forUpdateMeetingIds).toEqual([MEETING_A, MEETING_B, MEETING_C]);
    expect(h.deletedMeetingIds).toEqual([MEETING_A, MEETING_B, MEETING_C]);
    // The media, follow-up and bundle locks (the harness records every advisory lock under one name) come before the row.
    expect(h.events.slice(h.events.indexOf('lock_meeting_media')).slice(0, 4)).toEqual(['lock_meeting_media', 'lock_meeting_media', 'lock_meeting_media', `lock_empty_meeting:${MEETING_A}`]);
    expect(h.audits).toEqual([{ recordingId: null, connectionId: CONNECTION_ID, removed: 3 }]);
  });

  it('fails closed in isEmptyOwnMeeting when created_at or updated_at is non-finite, null, or edited', async () => {
    const ts = new Date('2026-12-21T05:00:00.000Z');
    const h = createHarness({
      discardRows: [
        { id: '00000000-0000-7000-8000-000000000901', meeting_id: MEETING_A },
        { id: '00000000-0000-7000-8000-000000000902', meeting_id: MEETING_B },
        { id: '00000000-0000-7000-8000-000000000903', meeting_id: MEETING_C },
      ],
      emptyMeetings: {
        [MEETING_A]: { recorder_user_id: RECORDER_ID, created_at: new Date('invalid'), updated_at: new Date('invalid'), isEmpty: true },
        [MEETING_B]: { recorder_user_id: RECORDER_ID, created_at: null, updated_at: null, isEmpty: true },
        [MEETING_C]: { recorder_user_id: RECORDER_ID, created_at: ts, updated_at: new Date(ts.getTime() + 1000), isEmpty: true },
      },
    });

    const result = await meetingImportDiscardEmpty.handler(h.ctx, { connectionId: CONNECTION_ID });
    expect(result).toEqual({ removed: 0 });
    expect(h.forUpdateMeetingIds).toEqual([MEETING_A, MEETING_B, MEETING_C]);
    expect(h.deletedMeetingIds).toEqual([]);
  });

  it('pre-filters discard_empty candidates before LIMIT and checks all 16 child tables in both discard_empty and isEmptyOwnMeeting (#10422)', async () => {
    const ts = new Date('2026-12-21T05:00:00.000Z');
    const h = createHarness({
      discardRows: [{ id: '00000000-0000-7000-8000-000000000901', meeting_id: MEETING_A }],
      emptyMeetings: {
        [MEETING_A]: { recorder_user_id: RECORDER_ID, created_at: ts, updated_at: ts, isEmpty: true },
      },
    });

    const result = await meetingImportDiscardEmpty.handler(h.ctx, { connectionId: CONNECTION_ID });
    expect(result).toEqual({ removed: 1 });

    const listQuery = h.queries.find((q) => q.sql.toLowerCase().includes('select "r"."id", "r"."meeting_id"'));
    const emptyQuery = h.queries.find((q) => q.sql.toLowerCase().includes('select exists') && q.sql.toLowerCase().includes('as empty'));
    expect(listQuery).toBeDefined();
    expect(emptyQuery).toBeDefined();

    const listSql = listQuery!.sql.toLowerCase();
    const emptySql = emptyQuery!.sql.toLowerCase();
    expect(listSql).toContain('"m"."recorder_user_id" =');
    expect(listSql).toContain('"m"."updated_at" = "m"."created_at"');
    expect(listSql).toContain('order by "r"."meeting_id"');
    expect(listSql).toContain('limit');

    for (const childTable of [
      'ludy_meetings.audio_segment',
      'ludy_meetings.meeting_video',
      'ludy_meetings.transcript_segment',
      'ludy_meetings.meeting_result',
      'ludy_meetings.action_item',
      'ludy_meetings.meeting_note',
      'ludy_meetings.meeting_link',
      'ludy_meetings.calendar_agenda',
      'ludy_meetings.live_line',
      'ludy_meetings.live_chunk',
      'ludy_meetings.meeting_label',
      'ludy_meetings.meeting_highlight',
      'ludy_meetings.meeting_chapter',
      'ludy_meetings.capture_session',
      'ludy_meetings.chat_post',
      'ludy_meetings.next_meeting_block',
    ]) {
      expect(listSql, `discard_empty batch query checks ${childTable}`).toContain(childTable);
      expect(emptySql, `isEmptyOwnMeeting checks ${childTable}`).toContain(childTable);
    }
  });
});

describe('Req 5: single user-scoped pick check and finite started_at validation in meetingImportStart (#10978)', () => {
  const baseStartInput: MeetingImportStart = {
    recordingId: RECORDING_ID,
    language: 'vi',
    visibility: 'attendees',
    summaryTemplate: 'general',
    consentMethod: 'platform_notice',
    consentNoticeVersion: IMPORT_CONSENT_NOTICE_VERSION,
    consentConfirmed: true,
  };

  it('resolveRecordingStartedAt accepts finite Date/ISO strings and falls back to ctx.now on invalid or out-of-range values', () => {
    const now = new Date('2026-12-21T06:00:00.000Z');
    const valid = new Date('2026-12-20T09:00:00.000Z');

    expect(resolveRecordingStartedAt(valid, now)).toBe(valid);
    expect(resolveRecordingStartedAt('2026-12-20T09:00:00.000Z', now).toISOString()).toBe('2026-12-20T09:00:00.000Z');
    expect(resolveRecordingStartedAt(new Date(Number.NaN), now)).toBe(now);
    expect(resolveRecordingStartedAt('not-a-timestamp', now)).toBe(now);
    expect(resolveRecordingStartedAt(null, now)).toBe(now);
    expect(resolveRecordingStartedAt(undefined, now)).toBe(now);
    expect(resolveRecordingStartedAt(new Date('9999-12-31T17:00:00.000Z'), now)).toBe(now);
  });

  it('checks Google Meet picked_file_id and error_code from the single user-scoped readOwnRecording query without a second query', async () => {
    setMeetingVideoImport(true);
    const started = new Date('2026-12-20T10:00:00.000Z');
    const now = new Date('2026-12-21T06:00:00.000Z');

    const okHarness = createHarness(
      {
        ownRecording: {
          status: 'suggested',
          title: 'Ho\u0323p Meet',
          started_at: started,
          meeting_id: null,
          has_audio: false,
          has_video: true,
          has_transcript: false,
          picked_file_id: 'drive_file_1234567890',
          error_code: null,
          provider: 'google_meet',
        },
      },
      { now },
    );

    const out = await meetingImportStart.handler(okHarness.ctx, baseStartInput);
    expect(out.meetingId).toBeTruthy();

    // Only ONE query hits ludy_kernel.meeting_platform_recording, and it is scoped to org_id, id, AND user_id.
    const recQueries = okHarness.getRecordingTableQueries();
    expect(recQueries).toHaveLength(1);
    const readSql = recQueries[0]!.sql.toLowerCase();
    expect(readSql).toContain('"r"."picked_file_id"');
    expect(readSql).toContain('"r"."error_code"');
    expect(readSql).toContain('"r"."user_id" =');
    expect(recQueries[0]!.parameters).toContain(RECORDER_ID);
    expect(okHarness.getInsertedMeetingField('title')).toBe('Họp Meet');
    expect(okHarness.getInsertedMeetingField('started_at')).toBe(started);

    // Audit facts hold IDs and metadata only, never meeting title or drive file ID.
    expect(okHarness.audits).toHaveLength(1);
    expect(JSON.stringify(okHarness.audits)).not.toContain('Họp Meet');
    expect(JSON.stringify(okHarness.audits)).not.toContain('drive_file_1234567890');
  });

  it('refuses Google Meet video-only import when picked_file_id is null or error_code is pick_missing/pick_mismatch with zero extra recording queries', async () => {
    setMeetingVideoImport(true);
    for (const variant of [
      { picked_file_id: null, error_code: null },
      { picked_file_id: '', error_code: null },
      { picked_file_id: 'drive_file_1234567890', error_code: 'pick_missing' },
      { picked_file_id: 'drive_file_1234567890', error_code: 'pick_mismatch' },
    ]) {
      const h = createHarness({
        ownRecording: {
          status: 'failed',
          title: 'Meet Video',
          started_at: new Date('2026-12-20T10:00:00.000Z'),
          meeting_id: null,
          has_audio: false,
          has_video: true,
          has_transcript: false,
          picked_file_id: variant.picked_file_id,
          error_code: variant.error_code,
          provider: 'google_meet',
        },
      });
      await expectDomainError(
        () => meetingImportStart.handler(h.ctx, baseStartInput),
        'MEETING_PLATFORM_PICK_REQUIRED',
        409,
      );
      expect(h.getRecordingTableQueries()).toHaveLength(1);
      expect(h.events).toEqual(['read_own_recording']);
    }
  });

  it('falls back to ctx.now for started_at when recording.started_at is non-finite', async () => {
    const fixedNow = new Date('2026-12-21T06:00:00.000Z');
    const h = createHarness(
      {
        ownRecording: {
          status: 'suggested',
          title: 'Zoom Call',
          started_at: new Date('invalid-date'),
          meeting_id: null,
          has_audio: true,
          has_video: false,
          has_transcript: false,
          picked_file_id: null,
          error_code: null,
          provider: 'zoom',
        },
      },
      { now: fixedNow },
    );

    await meetingImportStart.handler(h.ctx, baseStartInput);
    expect(h.getInsertedMeetingField('started_at')).toBe(fixedNow);
  });
});
