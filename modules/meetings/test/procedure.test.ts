// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hardened meetings procedure handlers and helpers (#10485):
//   - procedureStart and procedureFacts enforce ctx.installed('notes') fail-closed with SUMMARY_OFF (422)
//   - procedureFacts enforces vyReason(ctx) fail-closed before reading transcript segments
//   - procedureStart acquires lockMeetingMedia -> scoped advisory lock -> meeting FOR SHARE and revalidates
//     existence, retention against ctx.now, recorder ownership (distinguishing RLS recorder transfer 403 vs delete/expiry 404),
//     Vy gates, live transcription, and non-blank draft/published segments before run.start and markAudioUsed
//   - loadProcedureLines uses readingStage() to read one stage only (never mixing live with published),
//     bounds reads at PROCEDURE_LINES_MAX + 1 with PROCEDURE_TOO_LONG (422), preserves FOR SHARE, and clamps seconds
//   - procedureFacts reads meeting metadata (including language and retention) in one single query without NoResultError 500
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
  PROCEDURE_FEATURE,
  PROCEDURE_LINES_MAX,
  PROCEDURE_START_LOCK_PREFIX,
  assertProcedureVyReason,
  clockNow,
  loadProcedureLines,
  normalizeProcedureSecond,
  procedureCommands,
  procedureFacts,
  procedureQueries,
  procedureStart,
  procedureStatus,
  procedureTranscriptHash,
  readProcedureMeeting,
} from '../src/procedure.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  second: unknown;
  speaker_label: string | null;
  text: string;
  stage: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingReads?: Array<MockMeetingRow | null>;
  lockRow?: MockMeetingRow | null;
  onLock?: () => void;
  segments: MockSegmentRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  transcribeLive?: { status: 'ok' | 'error'; value: { live: boolean } };
}

function createHarness(
  initial: MockDbState,
  opts: { userId?: string; now?: Date; notesInstalled?: boolean } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  let meetingReadIndex = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        const keyParam = compiled.parameters.find((p) => typeof p === 'string');
        if (typeof keyParam === 'string' && keyParam.startsWith('meetings.live:')) {
          events.push('lock_media');
        } else if (typeof keyParam === 'string' && keyParam.startsWith(`${PROCEDURE_START_LOCK_PREFIX}:`)) {
          events.push('lock_procedure_start');
        } else {
          events.push('lock_advisory');
        }
        return { rows: [] as R[] };
      }

      if (lower.includes('update ludy_meetings.meeting set audio_used_at')) {
        events.push('mark_audio_used');
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        state.onLock?.();
        const lockRow = state.lockRow !== undefined ? state.lockRow : state.meeting;
        return { rows: (lockRow ? [lockRow] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        const row =
          state.meetingReads && meetingReadIndex < state.meetingReads.length
            ? (state.meetingReads[meetingReadIndex++] ?? null)
            : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."transcript_segment"')) {
        // 1. procedureStart non-blank active-stage existence check
        if (lower.includes('pg_catalog.btrim')) {
          events.push('check_transcript');
          const allowedStages = new Set(
            compiled.parameters.filter((p): p is string => p === 'draft' || p === 'published'),
          );
          const hit = state.segments.find((s) => allowedStages.has(s.stage) && s.text.trim() !== '');
          return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
        }
        // 2. readingStage() draft probe (select "id" ... where "stage" = 'draft' limit 1)
        if (!lower.includes('speaker_label') && lower.includes('"stage" =')) {
          events.push('reading_stage');
          const stageParam = compiled.parameters.find((p) => p === 'draft' || p === 'published');
          const hit = state.segments.find((s) => s.stage === stageParam);
          return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
        }
        // 3. loadProcedureLines bounded stage-filtered read
        events.push(lower.includes('for share') ? 'read_lines_share' : 'read_lines');
        const stageParam = compiled.parameters.find((p) => p === 'draft' || p === 'published');
        let rows = stageParam ? state.segments.filter((s) => s.stage === stageParam) : state.segments;
        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return {
          rows: rows.map((r) => ({ second: r.second, speaker_label: r.speaker_label, text: r.text })) as R[],
        };
      }

      if (lower.includes('ludy_kernel.ctx_vy_use()')) {
        events.push('vy_use');
        return { rows: [{ ok: state.vyUse ?? true }] as R[] };
      }

      if (lower.includes('ludy_kernel.global_kill_switch_on')) {
        events.push('vy_kill_switch');
        return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
      }

      if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
        events.push('vy_budget');
        return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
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

  const installed = vi.fn((mod: string) => (mod === 'notes' ? (opts.notesInstalled ?? true) : true));
  const query = vi.fn(async (name: string) => {
    events.push(`query:${name}`);
    if (name === 'kernel.member_vy.run.live') {
      return state.transcribeLive ?? { status: 'ok', value: { live: false } };
    }
    return { status: 'ok', value: {} };
  });
  const run = vi.fn(async (name: string, payload: unknown) => {
    events.push(`run:${name}`);
    return { runId: RUN_ID, name, payload };
  });
  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const baseCtx = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    now: opts.now ?? new Date('2026-12-19T10:00:00.000Z'),
    installed,
    query,
    run,
    audit,
  };

  return {
    state,
    queries,
    events,
    installed,
    query,
    run,
    audit,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

const defaultMeeting = (over: Partial<MockMeetingRow> = {}): MockMeetingRow => ({
  id: MEETING_ID,
  recorder_user_id: RECORDER_ID,
  language: 'vi',
  text_day: '2026-12-31',
  ...over,
});

const defaultSegments = (): MockSegmentRow[] => [
  { id: 'seg-1', second: 0, speaker_label: 'Ha', text: 'Buoc mot la gui bang gia cho khach.', stage: 'draft' },
  { id: 'seg-2', second: 15, speaker_label: 'Nam', text: 'Buoc hai la cho khach xac nhan.', stage: 'draft' },
];

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('meetings procedure hardening (#10485)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('preserves exported command/query definitions, names, sensitive flags, and constants', () => {
    expect(PROCEDURE_FEATURE).toBe('meetings.procedure');
    expect(PROCEDURE_LINES_MAX).toBe(100_000);
    expect(PROCEDURE_START_LOCK_PREFIX).toBe('meetings.procedure.start');
    expect(procedureCommands.map((c) => c.name)).toEqual(['meetings.procedure.start']);
    expect(procedureQueries.map((q) => q.name)).toEqual(['meetings.procedure.status', 'meetings.procedure.facts']);
    expect(procedureFacts.sensitive).toBe(true);
  });

  it('assertProcedureVyReason maps every vyReason refusal fail-closed to exact DomainError code and status', () => {
    expect(() => assertProcedureVyReason(null)).not.toThrow();

    const cases: Array<[string, string, number]> = [
      ['forbidden', 'VY_NOT_ALLOWED', 403],
      ['paused', 'AI_BUDGET_EXHAUSTED', 422],
      ['budget', 'AI_BUDGET_EXHAUSTED', 422],
      ['off', 'SUMMARY_OFF', 422],
      ['unexpected_future_reason', 'SUMMARY_OFF', 422],
    ];
    for (const [reason, code, status] of cases) {
      let caught: unknown;
      try {
        assertProcedureVyReason(reason);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('normalizeProcedureSecond clamps negative, fractional, non-finite, and non-numeric values to safe non-negative integers', () => {
    expect(Object.is(normalizeProcedureSecond(0), 0)).toBe(true);
    expect(Object.is(normalizeProcedureSecond(-0), 0)).toBe(true);
    expect(Object.is(normalizeProcedureSecond(-0.5), 0)).toBe(true);
    expect(normalizeProcedureSecond(42)).toBe(42);
    expect(normalizeProcedureSecond(42.9)).toBe(42);
    expect(normalizeProcedureSecond(-12)).toBe(0);
    expect(normalizeProcedureSecond(Number.NaN)).toBe(0);
    expect(normalizeProcedureSecond(Number.POSITIVE_INFINITY)).toBe(0);
    expect(normalizeProcedureSecond(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(normalizeProcedureSecond('17')).toBe(17);
    expect(normalizeProcedureSecond('17.8')).toBe(17);
    expect(normalizeProcedureSecond('-5')).toBe(0);
    expect(normalizeProcedureSecond('not-a-number')).toBe(0);
    expect(normalizeProcedureSecond('')).toBe(0);
    expect(normalizeProcedureSecond(null)).toBe(0);
    expect(normalizeProcedureSecond(undefined)).toBe(0);
    expect(normalizeProcedureSecond(true)).toBe(0);
    expect(normalizeProcedureSecond({})).toBe(0);
    expect(normalizeProcedureSecond(1e25)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('enforces ctx.installed("notes") fail-closed with SUMMARY_OFF (422) in procedureStart and procedureFacts', async () => {
    const startH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { notesInstalled: false });
    const startErr = await catchDomainError(() => procedureStart.handler(startH.commandCtx, { meetingId: MEETING_ID }));
    expect(startErr).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    expect(startH.events).toEqual([]);
    expect(startH.run).not.toHaveBeenCalled();

    const factsH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { notesInstalled: false });
    const factsErr = await catchDomainError(() => procedureFacts.handler(factsH.queryCtx, { meetingId: MEETING_ID }));
    expect(factsErr).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    expect(factsH.events).toEqual([]);

    const statusH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { notesInstalled: false });
    const status = await procedureStatus.handler(statusH.queryCtx, { meetingId: MEETING_ID });
    expect(status).toEqual({ meetingId: MEETING_ID, enabled: false, reason: 'off' });
  });

  it('procedureFacts enforces vyReason(ctx) fail-closed before reading transcript segments', async () => {
    // 1. off -> SUMMARY_OFF (422)
    setSummaryEnabled(false);
    const offH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() });
    const offErr = await catchDomainError(() => procedureFacts.handler(offH.queryCtx, { meetingId: MEETING_ID }));
    expect(offErr).toMatchObject({ code: 'SUMMARY_OFF', status: 422 });
    expect(offH.events).toEqual(['read_meeting']);

    // 2. forbidden -> VY_NOT_ALLOWED (403)
    setSummaryEnabled(true);
    const forbH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), vyUse: false });
    const forbErr = await catchDomainError(() => procedureFacts.handler(forbH.queryCtx, { meetingId: MEETING_ID }));
    expect(forbErr).toMatchObject({ code: 'VY_NOT_ALLOWED', status: 403 });
    expect(forbH.events).not.toContain('reading_stage');
    expect(forbH.events).not.toContain('read_lines');

    // 3. paused -> AI_BUDGET_EXHAUSTED (422)
    const pausedH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), killSwitch: true });
    const pausedErr = await catchDomainError(() => procedureFacts.handler(pausedH.queryCtx, { meetingId: MEETING_ID }));
    expect(pausedErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(pausedH.events).not.toContain('read_lines');

    // 4. budget -> AI_BUDGET_EXHAUSTED (422)
    const budgetH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), budgetExhausted: true });
    const budgetErr = await catchDomainError(() => procedureFacts.handler(budgetH.queryCtx, { meetingId: MEETING_ID }));
    expect(budgetErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(budgetH.events).not.toContain('read_lines');
  });

  it('procedureFacts reads meeting metadata in one single query without 500 NoResultError', async () => {
    const okH = createHarness({
      meeting: defaultMeeting({ language: 'en' }),
      segments: defaultSegments(),
    });
    const facts = await procedureFacts.handler(okH.queryCtx, { meetingId: MEETING_ID });
    expect(facts.meetingId).toBe(MEETING_ID);
    expect(facts.language).toBe('en');
    expect(facts.lines).toEqual([
      { second: 0, speaker: 'Ha', text: 'Buoc mot la gui bang gia cho khach.' },
      { second: 15, speaker: 'Nam', text: 'Buoc hai la cho khach xac nhan.' },
    ]);
    expect(facts.transcriptHash).toBe(procedureTranscriptHash(facts.lines));

    const meetingQueries = okH.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'));
    expect(meetingQueries).toHaveLength(1);
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('"language"');
    expect(meetingQueries[0]?.sql.toLowerCase()).toContain('text_retention_date::text');

    // Missing meeting -> 404 MEETING_NOT_FOUND
    const missingH = createHarness({ meeting: null, segments: defaultSegments() });
    const missingErr = await catchDomainError(() => procedureFacts.handler(missingH.queryCtx, { meetingId: MEETING_ID }));
    expect(missingErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    // Non-recorder -> 403 FORBIDDEN without calling vyReason or reading lines
    const nonRecH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { userId: OTHER_USER_ID });
    const nonRecErr = await catchDomainError(() => procedureFacts.handler(nonRecH.queryCtx, { meetingId: MEETING_ID }));
    expect(nonRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(nonRecH.events).toEqual(['read_meeting']);

    // Blank-only active stage -> 422 TRANSCRIPT_EMPTY
    const blankFactsH = createHarness({
      meeting: defaultMeeting(),
      segments: [{ id: 'seg-blank', second: 0, speaker_label: 'Ha', text: '  \t\u00a0\n ', stage: 'draft' }],
    });
    const blankFactsErr = await catchDomainError(() => procedureFacts.handler(blankFactsH.queryCtx, { meetingId: MEETING_ID }));
    expect(blankFactsErr).toMatchObject({ code: 'TRANSCRIPT_EMPTY', status: 422 });
  });

  it('procedureStart serializes starts in deadlock-free lock order and revalidates all gates post-lock', async () => {
    // Happy path: media lock -> scoped start advisory lock -> meeting FOR SHARE -> Vy gates -> live check -> transcript check -> run.start -> markAudioUsed -> audit
    const okH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() });
    const started = await procedureStart.handler(okH.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(okH.events).toEqual([
      'read_meeting',
      'lock_media',
      'lock_procedure_start',
      'lock_meeting_share',
      'vy_use',
      'vy_kill_switch',
      'vy_budget',
      'query:kernel.member_vy.run.live',
      'reading_stage',
      'check_transcript',
      'run:kernel.member_vy.run.start',
      'mark_audio_used',
      'audit',
    ]);
    expect(okH.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID, runId: RUN_ID });

    // Verify scoped advisory lock key uses lowercased orgId and meetingId with seed 0
    const startLockQuery = okH.queries.find((q) =>
      q.parameters.some((p) => typeof p === 'string' && p.startsWith(`${PROCEDURE_START_LOCK_PREFIX}:`)),
    );
    expect(startLockQuery).toBeDefined();
    expect(startLockQuery?.sql.toLowerCase()).toContain('pg_catalog.pg_advisory_xact_lock');
    expect(startLockQuery?.sql.toLowerCase()).toContain('pg_catalog.hashtextextended');
    expect(startLockQuery?.parameters).toContain(
      `${PROCEDURE_START_LOCK_PREFIX}:${ORG_ID.toLowerCase()}:${MEETING_ID.toLowerCase()}`,
    );

    // Verify transcript existence check filters active stage ('draft') and non-blank text
    const segCheckQuery = okH.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.btrim'));
    expect(segCheckQuery).toBeDefined();
    expect(segCheckQuery?.parameters).toContain('draft');
    expect(segCheckQuery?.sql.toLowerCase()).toContain('limit $');

    // Non-recorder is refused pre-lock without acquiring any locks
    const nonRecH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { userId: OTHER_USER_ID });
    const nonRecErr = await catchDomainError(() => procedureStart.handler(nonRecH.commandCtx, { meetingId: MEETING_ID }));
    expect(nonRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(nonRecH.events).toEqual(['read_meeting']);
    expect(nonRecH.run).not.toHaveBeenCalled();

    // Concurrent deletion between pre-lock read and FOR SHARE -> 404 MEETING_NOT_FOUND, 0 runs, audio not locked
    const deletedH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), null],
      lockRow: null,
      segments: defaultSegments(),
    });
    const deletedErr = await catchDomainError(() => procedureStart.handler(deletedH.commandCtx, { meetingId: MEETING_ID }));
    expect(deletedErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(deletedH.run).not.toHaveBeenCalled();
    expect(deletedH.events).not.toContain('mark_audio_used');

    // Concurrent recorder transfer causing FOR SHARE RLS miss on still-readable unexpired meeting -> 403 FORBIDDEN
    const transferRlsH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      lockRow: null,
      segments: defaultSegments(),
    });
    const transferRlsErr = await catchDomainError(() => procedureStart.handler(transferRlsH.commandCtx, { meetingId: MEETING_ID }));
    expect(transferRlsErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(transferRlsH.run).not.toHaveBeenCalled();
    expect(transferRlsH.events).not.toContain('mark_audio_used');

    // Concurrent recorder transfer on EXPIRED meeting causing FOR SHARE RLS miss -> 404 MEETING_NOT_FOUND
    const transferExpiredH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        meetingReads: [defaultMeeting({ text_day: '2026-12-31' }), defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-19' })],
        lockRow: null,
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    const transferExpiredErr = await catchDomainError(() => procedureStart.handler(transferExpiredH.commandCtx, { meetingId: MEETING_ID }));
    expect(transferExpiredErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(transferExpiredH.run).not.toHaveBeenCalled();

    // Post-lock retention expiry (using ctx.now) -> 404 MEETING_NOT_FOUND
    const postExpH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        lockRow: defaultMeeting({ text_day: '2026-12-19' }),
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    const postExpErr = await catchDomainError(() => procedureStart.handler(postExpH.commandCtx, { meetingId: MEETING_ID }));
    expect(postExpErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(postExpH.run).not.toHaveBeenCalled();
    expect(postExpH.events).not.toContain('mark_audio_used');

    // Post-lock recorder change returned from locked row -> 403 FORBIDDEN
    const postRecH = createHarness({
      meeting: defaultMeeting(),
      lockRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      segments: defaultSegments(),
    });
    const postRecErr = await catchDomainError(() => procedureStart.handler(postRecH.commandCtx, { meetingId: MEETING_ID }));
    expect(postRecErr).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(postRecH.run).not.toHaveBeenCalled();

    // Post-lock Vy budget exhaustion -> 422 AI_BUDGET_EXHAUSTED, 0 runs, audio not locked
    const postBudgetH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      onLock: () => {
        postBudgetH.state.budgetExhausted = true;
      },
    });
    const postBudgetErr = await catchDomainError(() => procedureStart.handler(postBudgetH.commandCtx, { meetingId: MEETING_ID }));
    expect(postBudgetErr).toMatchObject({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(postBudgetH.run).not.toHaveBeenCalled();
    expect(postBudgetH.events).not.toContain('mark_audio_used');

    // Live transcription running -> 409 TRANSCRIBE_RUNNING
    const liveH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'ok', value: { live: true } },
    });
    const liveErr = await catchDomainError(() => procedureStart.handler(liveH.commandCtx, { meetingId: MEETING_ID }));
    expect(liveErr).toMatchObject({ code: 'TRANSCRIBE_RUNNING', status: 409 });
    expect(liveH.run).not.toHaveBeenCalled();
    expect(liveH.events).not.toContain('mark_audio_used');

    // Live-only or blank-only draft (even if published exists) -> 422 TRANSCRIPT_EMPTY, 0 runs, audio not locked
    const liveOnlyH = createHarness({
      meeting: defaultMeeting(),
      segments: [
        { id: 'live-1', second: 0, speaker_label: 'Ha', text: 'Scratch live text', stage: 'live' },
        { id: 'draft-blank', second: 5, speaker_label: 'Ha', text: '   \t\n ', stage: 'draft' },
        { id: 'pub-1', second: 10, speaker_label: 'Ha', text: 'Published text masked by blank draft', stage: 'published' },
      ],
    });
    const liveOnlyErr = await catchDomainError(() => procedureStart.handler(liveOnlyH.commandCtx, { meetingId: MEETING_ID }));
    expect(liveOnlyErr).toMatchObject({ code: 'TRANSCRIPT_EMPTY', status: 422 });
    expect(liveOnlyH.run).not.toHaveBeenCalled();
    expect(liveOnlyH.events).not.toContain('mark_audio_used');
  });

  it('loadProcedureLines reads one stage via readingStage (never mixing live with published), honors FOR SHARE only on draft rows, and enforces PROCEDURE_LINES_MAX', async () => {
    // 1. When no draft exists, reads ONLY published (ignores live scratch segments), omits FOR SHARE even when share=true (published rows fail transcript_segment_update RLS on FOR SHARE), and normalizes seconds/speaker
    const pubH = createHarness({
      meeting: defaultMeeting(),
      segments: [
        { id: 'live-1', second: 1, speaker_label: 'Live', text: 'Live scratch line', stage: 'live' },
        { id: 'pub-1', second: -5, speaker_label: null, text: 'Published line one', stage: 'published' },
        { id: 'pub-2', second: '25.9', speaker_label: 'Nam', text: 'Published line two', stage: 'published' },
      ],
    });
    const pubLines = await loadProcedureLines(pubH.queryCtx, MEETING_ID, true);
    expect(pubLines).toEqual([
      { second: 0, speaker: '', text: 'Published line one' },
      { second: 25, speaker: 'Nam', text: 'Published line two' },
    ]);
    expect(pubH.events).toEqual(['reading_stage', 'read_lines']);
    const linesQuery = pubH.queries.find((q) => q.sql.toLowerCase().includes('speaker_label'));
    expect(linesQuery).toBeDefined();
    expect(linesQuery?.sql.toLowerCase()).toContain('"stage" =');
    expect(linesQuery?.sql.toLowerCase()).toContain('limit $');
    expect(linesQuery?.sql.toLowerCase()).not.toContain('for share');
    expect(linesQuery?.parameters).toContain('published');
    expect(linesQuery?.parameters).toContain(PROCEDURE_LINES_MAX + 1);

    // 2. When draft exists, reads ONLY draft and applies FOR SHARE when share=true
    const draftH = createHarness({
      meeting: defaultMeeting(),
      segments: [
        { id: 'pub-1', second: 0, speaker_label: 'Ha', text: 'Old published', stage: 'published' },
        { id: 'draft-1', second: 10, speaker_label: 'Ha', text: 'New draft', stage: 'draft' },
        { id: 'live-1', second: 20, speaker_label: 'Live', text: 'Live scratch', stage: 'live' },
      ],
    });
    const draftLines = await loadProcedureLines(draftH.queryCtx, MEETING_ID, true);
    expect(draftLines).toEqual([{ second: 10, speaker: 'Ha', text: 'New draft' }]);
    expect(draftH.events).toEqual(['reading_stage', 'read_lines_share']);
    const shareQuery = draftH.queries.find((q) => q.sql.toLowerCase().includes('speaker_label'));
    expect(shareQuery?.sql.toLowerCase()).toContain('for share');
    expect(shareQuery?.parameters).toContain('draft');

    // 3. Exceeding PROCEDURE_LINES_MAX throws 422 PROCEDURE_TOO_LONG instead of Zod 500
    const tooLongH = createHarness({
      meeting: defaultMeeting(),
      segments: Array.from({ length: PROCEDURE_LINES_MAX + 1 }, (_, i) => ({
        id: `seg-${i}`,
        second: i,
        speaker_label: 'Ha',
        text: `Line ${i}`,
        stage: 'published',
      })),
    });
    const tooLongErr = await catchDomainError(() => loadProcedureLines(tooLongH.queryCtx, MEETING_ID, false));
    expect(tooLongErr).toMatchObject({ code: 'PROCEDURE_TOO_LONG', status: 422 });
  });

  it('compares text_retention_date against vnDay(ctx.now) rather than wall-clock new Date()', async () => {
    const beforeMidnightVn = new Date('2026-12-19T16:59:59.000Z'); // 2026-12-19 23:59:59+07:00
    const atMidnightVn = new Date('2026-12-19T17:00:00.000Z'); // 2026-12-20 00:00:00+07:00

    expect(clockNow({ now: beforeMidnightVn })).toBe(beforeMidnightVn);
    expect(clockNow({})).toBeInstanceOf(Date);
    expect(Number.isNaN(clockNow({ now: new Date('invalid') }).getTime())).toBe(false);

    const validH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: [] }, { now: beforeMidnightVn });
    const validMeeting = await readProcedureMeeting(validH.commandCtx, MEETING_ID);
    expect(validMeeting).toEqual({ id: MEETING_ID, recorder_user_id: RECORDER_ID, language: 'vi' });

    const expiredH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: [] }, { now: atMidnightVn });
    const expiredErr = await catchDomainError(() => readProcedureMeeting(expiredH.commandCtx, MEETING_ID));
    expect(expiredErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    const foreverH = createHarness({ meeting: defaultMeeting({ text_day: null }), segments: [] }, { now: new Date('2099-01-01T00:00:00.000Z') });
    const foreverMeeting = await readProcedureMeeting(foreverH.commandCtx, MEETING_ID);
    expect(foreverMeeting.id).toBe(MEETING_ID);
  });
});
