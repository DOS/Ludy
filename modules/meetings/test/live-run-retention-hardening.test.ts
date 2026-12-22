// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/live-run.ts and modules/meetings/src/retention.ts (#11377):
//   1. live-run.ts: lowercased/trimmed advisory lock key in lockLive, lock-before-check ordering in
//      liveStart/liveStop/liveNotesStart, server-clock resolution (finite ctx.now else pg_catalog.now()),
//      bounded liveStatus/notesInput queries with contiguous nextAfterSeq, safe JSON.parse and finite Date
//      guards, EXISTS in startWindow + DomainError on missing member_vy agent, and fail-closed liveStop on
//      non-ok kernel.member_vy.run.latest.
//   2. retention.ts: strict finite Date / integer / Gregorian YYYY-MM-DD validation in vnDay, vnDayStart,
//      dayAfter, and dayText; tenant FOR UPDATE locking in meetingConsentPolicySet and meetingSettingsSet
//      (unlocked reads for getters); and empty-input short-circuit + UUID deduplication in meetingMediaOrphanKeys.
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  LIVE_NOTES_DRAFTS_MAX,
  LIVE_NOTES_FEATURE,
  LIVE_NOTES_ITEMS_MAX,
  LIVE_STATUS_LINES_MAX,
  liveNotesInput,
  liveNotesStart,
  liveStart,
  liveStatus,
  liveStop,
  lockLive,
  parseDraftDecisions,
  resolveServerNow,
  setLiveNotesBroker,
  setLiveNotesEnabled,
  startWindow,
} from '../src/live-run.ts';
import {
  dayAfter,
  dayText,
  meetingConsentPolicyGet,
  meetingConsentPolicySet,
  meetingMediaOrphanKeys,
  meetingSettingsGet,
  meetingSettingsSet,
  vnDay,
  vnDayStart,
} from '../src/retention.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID_UPPER = '00000000-0000-7000-8000-0000000000AA';
const ORG_ID_LOWER = ORG_ID_UPPER.toLowerCase();
const RECORDER_UPPER = '00000000-0000-7000-8000-0000000001AA';
const RECORDER_LOWER = RECORDER_UPPER.toLowerCase();
const OTHER_USER_ID = '00000000-0000-7000-8000-0000000001BB';
const MEETING_ID = '00000000-0000-7000-8000-000000000201';
const RUN_ID = '00000000-0000-7000-8000-000000000301';
const AGENT_ID = '00000000-0000-7000-8000-000000000401';
const LINE_ID_0 = '00000000-0000-7000-8000-000000000500';
const LINE_ID_1 = '00000000-0000-7000-8000-000000000501';
const LINE_ID_2 = '00000000-0000-7000-8000-000000000502';
const FILE_ID_1_UPPER = '00000000-0000-7000-8000-0000000006AA';
const FILE_ID_1_LOWER = FILE_ID_1_UPPER.toLowerCase();
const FILE_ID_2_LOWER = '00000000-0000-7000-8000-0000000006bb';

interface MockLiveLineRow {
  id: string;
  seq: number;
  start_seconds: number;
  end_seconds: number;
  text: string;
}

interface MockDraftRow {
  summary: string;
  decisions: unknown;
  updated_at: Date | string;
  feature: string;
  source_run_id: string | null;
}

interface MockState {
  serverNow?: Date | string | null;
  meetingRow?: {
    id: string;
    recorder_user_id: string;
    live_notes: boolean;
    language: 'vi' | 'en';
    started_at: Date | string | null;
    audio_day: string;
    text_day: string | null;
  } | null;
  secondMeetingRow?: {
    id: string;
    recorder_user_id: string;
    live_notes: boolean;
    language: 'vi' | 'en';
    started_at: Date | string | null;
    audio_day: string;
    text_day: string | null;
  } | null;
  recordingEnded?: boolean;
  hasChunks?: boolean;
  lastLineSeq?: number | null;
  liveLines?: MockLiveLineRow[];
  liveChunks?: Array<{ seq: number; length_seconds: number; file_id: string; size_bytes: number; created_at: Date | string }>;
  draftRows?: MockDraftRow[];
  notesUpdatedAt?: Date | string | null;
  aiRunStartedAt?: Date | string | null;
  actionItems?: Array<{ title: string }>;
  agentRow?: { id: string } | null;
  tenantPolicy?: 'standard' | 'strict';
  tenantSettings?: {
    meeting_audio_retention_days: number;
    meeting_video_retention_days: number;
    meeting_text_retention_days: number;
  };
  orphanFileRows?: Array<{ id: string; storage_key: string; shared: boolean }>;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
  runHandler?: (name: string, input: unknown) => Promise<unknown>;
}

function defaultMeeting(overrides: Partial<NonNullable<MockState['meetingRow']>> = {}): NonNullable<MockState['meetingRow']> {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_LOWER,
    live_notes: true,
    language: 'vi',
    started_at: new Date('2026-12-20T09:00:00.000Z'),
    audio_day: '2026-12-30',
    text_day: '2027-12-20',
    ...overrides,
  };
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
  const advisoryLockKeys: string[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const emitted: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const runs: Array<{ name: string; input: unknown }> = [];
  let meetingReadCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '');

        if (normalized.includes('pg_advisory_xact_lock')) {
          advisoryLockKeys.push(String(compiled.parameters[0] ?? ''));
          events.push('lock_live');
          return { rows: [] as R[] };
        }
        if (normalized.includes('pg_catalog.now() as now')) {
          events.push('server_now');
          if (state.serverNow === null) return { rows: [] as R[] };
          return { rows: [{ now: state.serverNow ?? new Date('2026-12-21T10:00:00.000Z') }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.audio_segment') && normalized.includes('ludy_meetings.meeting_video')) {
          events.push('recording_ended');
          return { rows: [{ done: state.recordingEnded ?? false }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.live_chunk') && normalized.includes('exists')) {
          events.push('has_chunks');
          return { rows: [{ has_chunks: state.hasChunks ?? true }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.live_chunk')) {
          events.push('select_live_chunks');
          return { rows: (state.liveChunks ?? []) as R[] };
        }
        if (normalized.includes('max(seq)') && normalized.includes('ludy_meetings.live_line')) {
          events.push('last_line_seq');
          return { rows: [{ seq: state.lastLineSeq ?? -1 }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.live_line')) {
          events.push('select_live_lines');
          const rows = state.liveLines ?? [];
          const limitMatch = /\blimit\s+\$(\d+)\b/.exec(normalized);
          if (limitMatch) {
            const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
            if (typeof limitParam === 'number' && Number.isFinite(limitParam) && limitParam >= 0) {
              return { rows: rows.slice(0, limitParam) as R[] };
            }
          }
          return { rows: rows as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting_result')) {
          events.push('select_meeting_result');
          if (state.notesUpdatedAt !== undefined && !normalized.includes('decisions')) {
            return { rows: (state.notesUpdatedAt === null ? [] : [{ updated_at: state.notesUpdatedAt }]) as R[] };
          }
          return { rows: (state.draftRows ?? []) as R[] };
        }
        if (normalized.includes('from ludy_kernel.ai_run')) {
          events.push('select_ai_run');
          if (state.aiRunStartedAt === undefined) return { rows: [] as R[] };
          return { rows: [{ started_at: state.aiRunStartedAt }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('select_action_items');
          return { rows: (state.actionItems ?? []) as R[] };
        }
        if (normalized.includes('from ludy_kernel.agent')) {
          events.push('select_agent');
          if (state.agentRow === null) return { rows: [] as R[] };
          return { rows: [state.agentRow ?? { id: AGENT_ID }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting')) {
          meetingReadCount += 1;
          events.push('select_meeting');
          const row =
            meetingReadCount >= 2 && state.secondMeetingRow !== undefined
              ? state.secondMeetingRow
              : state.meetingRow !== undefined
                ? state.meetingRow
                : defaultMeeting();
          return { rows: (row ? [row] : []) as R[] };
        }
        if (normalized.startsWith('update ludy_kernel.tenant')) {
          events.push('update_tenant');
          return { rows: [] as R[] };
        }
        if (normalized.includes('from ludy_kernel.tenant')) {
          const locked = normalized.includes('for update');
          events.push(locked ? 'select_tenant_for_update' : 'select_tenant_unlocked');
          if (normalized.includes('meeting_consent_policy')) {
            return { rows: [{ meeting_consent_policy: state.tenantPolicy ?? 'standard' }] as R[] };
          }
          return {
            rows: [
              state.tenantSettings ?? {
                meeting_audio_retention_days: 30,
                meeting_video_retention_days: 7,
                meeting_text_retention_days: 365,
              },
            ] as R[],
          };
        }
        if (normalized.includes('from ludy_kernel.file')) {
          events.push('select_orphan_files');
          return { rows: (state.orphanFileRows ?? []) as R[] };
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
  const queryFn = async <O>(name: string, input: unknown): Promise<Lookup<O>> => {
    events.push(`query:${name}`);
    if (state.queryHandler) return (await state.queryHandler(name, input)) as Lookup<O>;
    if (name === 'kernel.member_vy.run.live') return { status: 'ok', value: { live: false } as O };
    if (name === 'kernel.member_vy.run.latest') return { status: 'ok', value: null as O };
    return { status: 'ok', value: null as O };
  };
  const runFn = async <O>(name: string, input: unknown): Promise<O> => {
    events.push(`run:${name}`);
    runs.push({ name, input });
    if (state.runHandler) return (await state.runHandler(name, input)) as O;
    if (name === 'kernel.member_vy.run.start') return { runId: RUN_ID, resultId: '00000000-0000-7000-8000-000000000399' } as O;
    if (name === 'kernel.member_vy.run.cancel') return { cancelled: true } as O;
    return {} as O;
  };

  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID_LOWER,
    actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_LOWER, aal: 'aal1' as const },
    role: 'owner',
    trx,
    audit: (facts: Record<string, unknown>) => {
      audits.push(facts);
    },
    emit: async (type: string, payload: Record<string, unknown>) => {
      events.push(`emit:${type}`);
      emitted.push({ type, payload });
    },
    query: queryFn,
    run: runFn,
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? new Date('2026-12-21T10:00:00.000Z');
  }

  return {
    trx,
    cmdCtx: baseCtx as unknown as CommandContext,
    queryCtx: {
      orgId: opts.orgId ?? ORG_ID_LOWER,
      actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_LOWER, aal: 'aal1' as const },
      role: 'owner',
      trx,
      query: queryFn,
    } as unknown as QueryContext,
    queries,
    events,
    advisoryLockKeys,
    audits,
    emitted,
    runs,
    getMaxInFlight: () => maxInFlight,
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

describe('meetings live-run hardening (#11377)', () => {
  beforeEach(() => {
    setLiveNotesEnabled(true);
    setLiveNotesBroker(true);
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setLiveNotesEnabled(false);
    setLiveNotesBroker(true);
    setSummaryEnabled(false);
  });

  it('normalizes orgId and userId with trim().toLowerCase() inside lockLive', async () => {
    const h = createHarness();
    await lockLive(h.trx, `  ${ORG_ID_UPPER}  `, `  ${RECORDER_UPPER}  `);
    expect(h.advisoryLockKeys).toEqual([`meetings.live_notes:${ORG_ID_LOWER}:${RECORDER_LOWER}`]);
  });

  it('acquires lockLive before openLiveMeeting and recordingEnded in liveStart, liveStop, and liveNotesStart', async () => {
    const hStart = createHarness(
      { hasChunks: true },
      { orgId: ORG_ID_UPPER, actor: { type: 'user', userId: RECORDER_UPPER, aal: 'aal1' } },
    );
    const started = await liveStart.handler(hStart.cmdCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hStart.events[0]).toBe('lock_live');
    expect(hStart.events.indexOf('lock_live')).toBeLessThan(hStart.events.indexOf('select_meeting'));
    expect(hStart.events.indexOf('lock_live')).toBeLessThan(hStart.events.indexOf('recording_ended'));
    expect(hStart.advisoryLockKeys).toEqual([`meetings.live_notes:${ORG_ID_LOWER}:${RECORDER_LOWER}`]);
    expect(hStart.getMaxInFlight()).toBe(1);

    const hStop = createHarness({
      queryHandler: async (name) =>
        name === 'kernel.member_vy.run.latest'
          ? { status: 'ok', value: { runId: RUN_ID, state: 'running', errorCode: null } }
          : { status: 'ok', value: null },
    });
    const stopped = await liveStop.handler(hStop.cmdCtx, { meetingId: MEETING_ID });
    expect(stopped).toEqual({ meetingId: MEETING_ID, stopped: true });
    expect(hStop.events[0]).toBe('lock_live');
    expect(hStop.events.indexOf('lock_live')).toBeLessThan(hStop.events.indexOf('select_meeting'));
    expect(hStop.getMaxInFlight()).toBe(1);

    const hNotes = createHarness({
      liveLines: [{ id: LINE_ID_0, seq: 0, start_seconds: 0, end_seconds: 15, text: 'Xin chào mọi người' }],
    });
    const notesRes = await liveNotesStart.handler(hNotes.cmdCtx, { meetingId: MEETING_ID });
    expect(notesRes).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(hNotes.events[0]).toBe('lock_live');
    expect(hNotes.events.indexOf('lock_live')).toBeLessThan(hNotes.events.indexOf('select_meeting'));
    expect(hNotes.getMaxInFlight()).toBe(1);
  });

  it('converts missing meeting rows during openLiveMeeting into 404 MEETING_NOT_FOUND rather than raw NoResultError', async () => {
    const h = createHarness({
      meetingRow: defaultMeeting(),
      secondMeetingRow: null,
    });
    await expectDomainError(() => liveStart.handler(h.cmdCtx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
  });

  it('resolves server clock from finite ctx.now on CommandContext and falls back to pg_catalog.now() when absent or invalid', async () => {
    // Finite ctx.now on CommandContext: no extra pg_catalog.now() query needed.
    const fixedNow = new Date('2026-12-21T16:59:59.000Z');
    const hCmd = createHarness({}, { now: fixedNow });
    expect((await resolveServerNow(hCmd.cmdCtx)).toISOString()).toBe(fixedNow.toISOString());
    expect(hCmd.events).not.toContain('server_now');

    // Invalid ctx.now on CommandContext: falls back to Postgres pg_catalog.now().
    const pgNow = new Date('2026-12-29T17:00:00.000Z'); // 2026-12-30 00:00:00+07:00 (Vietnam)
    const hBadNow = createHarness({ serverNow: pgNow }, { now: new Date(Number.NaN) });
    expect((await resolveServerNow(hBadNow.cmdCtx)).toISOString()).toBe(pgNow.toISOString());
    expect(hBadNow.events).toContain('server_now');

    // Audio retention date 2026-12-30 expires at 2026-12-29T17:00:00Z (Vietnam midnight 2026-12-30).
    const hExpired = createHarness({ serverNow: pgNow, meetingRow: defaultMeeting({ audio_day: '2026-12-30' }) }, { omitNow: true });
    await expectDomainError(() => liveNotesInput.handler(hExpired.queryCtx, { meetingId: MEETING_ID }), 'MEDIA_RETENTION_PASSED', 409);
    expect(hExpired.events).toContain('server_now');

    // liveStatus passes the Postgres server clock into assembleFacts (audio_day 2026-12-30 -> expired at 2026-12-29T17:00:00Z).
    const hStatus = createHarness(
      {
        serverNow: pgNow,
        meetingRow: defaultMeeting({ audio_day: '2026-12-30', text_day: '2027-12-20' }),
        liveChunks: [{ seq: 0, length_seconds: 15, file_id: FILE_ID_1_LOWER, size_bytes: 120, created_at: '2026-12-20T09:00:00Z' }],
      },
      { omitNow: true },
    );
    const status = await liveStatus.handler(hStatus.queryCtx, { meetingId: MEETING_ID });
    expect(hStatus.events).toContain('server_now');
    expect(status.assemble).toMatchObject({ available: false, reason: 'expired' });
  });

  it('bounds liveStatus live_line reads, preserves contiguous nextAfterSeq, and guards corrupt notesUpdatedAt', async () => {
    const h = createHarness({
      liveLines: [
        { id: LINE_ID_0, seq: 0, start_seconds: 0, end_seconds: 15, text: 'Dòng đầu' },
        { id: LINE_ID_1, seq: 1, start_seconds: 15, end_seconds: 30, text: '' },
        { id: LINE_ID_2, seq: 2, start_seconds: 30, end_seconds: 45, text: 'Dòng hai' },
      ],
      notesUpdatedAt: 'not-a-valid-date',
    });
    const out = await liveStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(out.lines.map((l) => [l.seq, l.text])).toEqual([
      [0, 'Dòng đầu'],
      [2, 'Dòng hai'],
    ]);
    expect(out.nextAfterSeq).toBe(0);
    expect(out.notesUpdatedAt).toBeNull();

    const lineQuery = h.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.live_line'));
    expect(lineQuery).toBeDefined();
    expect(lineQuery!.sql.toLowerCase()).toContain('limit');
    expect(lineQuery!.parameters).toContain(LIVE_STATUS_LINES_MAX);
    expect(LIVE_STATUS_LINES_MAX).toBe(1000);

    // Long meetings (> 500 lines) with an early silent line keep nextAfterSeq pinned at 0 without truncating later lines.
    const longLines: MockLiveLineRow[] = Array.from({ length: 600 }, (_, seq) => ({
      id: `00000000-0000-7000-8000-${String(seq).padStart(12, '0')}`,
      seq,
      start_seconds: seq * 15,
      end_seconds: (seq + 1) * 15,
      text: seq === 1 ? '' : `Line ${seq}`,
    }));
    const hLong = createHarness({ liveLines: longLines });
    const longOut = await liveStatus.handler(hLong.queryCtx, { meetingId: MEETING_ID });
    expect(longOut.nextAfterSeq).toBe(0);
    expect(longOut.lines).toHaveLength(599);
    expect(longOut.lines.at(-1)).toMatchObject({ seq: 599, text: 'Line 599' });
  });

  it('bounds meeting_result and action_item reads in notesInput, tolerates corrupt decisions JSON, and validates finite since dates', async () => {
    expect(parseDraftDecisions('{corrupt-json')).toEqual([]);
    expect(parseDraftDecisions('{"not":"an-array"}')).toEqual([]);
    expect(parseDraftDecisions('["Giữ giá", 42, null, "Giao thứ sáu"]')).toEqual(['Giữ giá', 'Giao thứ sáu']);

    const hCorrupt = createHarness({
      draftRows: [
        {
          summary: 'Tóm tắt hiện tại',
          decisions: '{corrupt-json',
          updated_at: 'not-a-date',
          feature: LIVE_NOTES_FEATURE,
          source_run_id: RUN_ID,
        },
      ],
      aiRunStartedAt: 'also-invalid',
      actionItems: [{ title: 'Gửi báo giá' }],
      liveLines: [{ id: LINE_ID_0, seq: 0, start_seconds: 0, end_seconds: 15, text: 'Tiếp tục họp' }],
    });
    const out = await liveNotesInput.handler(hCorrupt.queryCtx, { meetingId: MEETING_ID });
    expect(out.previous).toEqual({
      summary: 'Tóm tắt hiện tại',
      decisions: [],
      items: ['Gửi báo giá'],
    });
    expect(out.lines).toHaveLength(1);

    const draftQuery = hCorrupt.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.meeting_result'));
    expect(draftQuery).toBeDefined();
    expect(draftQuery!.sql.toLowerCase()).toContain('limit');
    expect(draftQuery!.parameters).toContain(LIVE_NOTES_DRAFTS_MAX);

    const itemQuery = hCorrupt.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.action_item'));
    expect(itemQuery).toBeDefined();
    expect(itemQuery!.sql.toLowerCase()).toContain('limit');
    expect(itemQuery!.parameters).toContain(LIVE_NOTES_ITEMS_MAX);

    // Neither ai_run.started_at nor draft.updated_at was finite -> created_at > since predicate is skipped safely.
    const lineQuery = hCorrupt.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.live_line'));
    expect(lineQuery).toBeDefined();
    expect(lineQuery!.sql.toLowerCase().replaceAll('"', '')).not.toContain('created_at >');

    // When ai_run.started_at is corrupt but draft.updated_at is valid, falls back to draft.updated_at.
    const validUpdated = new Date('2026-12-21T08:00:00.000Z');
    const hFallback = createHarness({
      draftRows: [
        {
          summary: 'Tóm tắt',
          decisions: '["Chốt kế hoạch"]',
          updated_at: validUpdated,
          feature: LIVE_NOTES_FEATURE,
          source_run_id: RUN_ID,
        },
      ],
      aiRunStartedAt: 'invalid-timestamp',
      liveLines: [],
    });
    const fallbackOut = await liveNotesInput.handler(hFallback.queryCtx, { meetingId: MEETING_ID });
    expect(fallbackOut.previous?.decisions).toEqual(['Chốt kế hoạch']);
    const fallbackLineQuery = hFallback.queries.find((q) => q.sql.toLowerCase().replaceAll('"', '').includes('from ludy_meetings.live_line'));
    expect(fallbackLineQuery!.sql.toLowerCase()).toContain('created_at');
    expect(fallbackLineQuery!.parameters).toContainEqual(validUpdated);
  });

  it('uses EXISTS instead of COUNT(*) in startWindow and fails cleanly with DomainError when member_vy agent is missing', async () => {
    const hEmpty = createHarness({ hasChunks: false });
    expect(await startWindow(hEmpty.cmdCtx, MEETING_ID, -1)).toBeNull();
    const existsQuery = hEmpty.queries.find((q) => q.sql.toLowerCase().includes('live_chunk'));
    expect(existsQuery).toBeDefined();
    expect(existsQuery!.sql.toLowerCase()).toContain('select exists');
    expect(existsQuery!.sql.toLowerCase()).not.toContain('count(');
    expect(hEmpty.runs).toHaveLength(0);

    const hMissingAgent = createHarness({ hasChunks: true, agentRow: null });
    await expectDomainError(() => startWindow(hMissingAgent.cmdCtx, MEETING_ID, -1), 'NOT_FOUND', 404);
    expect(hMissingAgent.emitted).toHaveLength(0);
  });

  it('fails closed in liveStop when kernel.member_vy.run.latest returns non-ok instead of returning stopped: false', async () => {
    const h = createHarness({
      queryHandler: async (name) =>
        name === 'kernel.member_vy.run.latest'
          ? { status: 'not_installed', module: 'kernel' }
          : { status: 'ok', value: null },
    });
    await expectDomainError(() => liveStop.handler(h.cmdCtx, { meetingId: MEETING_ID }), 'SERVICE_UNAVAILABLE', 503);
    expect(h.runs).toHaveLength(0);
    expect(h.audits).toHaveLength(0);
  });

  it('enforces recorder-only gate in liveStatus and accepts case-differing recorder UUIDs', async () => {
    const hOther = createHarness(
      { meetingRow: defaultMeeting({ recorder_user_id: RECORDER_LOWER }) },
      { actor: { type: 'user', userId: OTHER_USER_ID, aal: 'aal1' } },
    );
    const deniedStatus = await liveStatus.handler(hOther.queryCtx, { meetingId: MEETING_ID });
    expect(deniedStatus.lines).toEqual([]);
    expect(deniedStatus.state).toBe('off');
    expect(hOther.events).not.toContain('select_live_lines');

    const hUpperRecorder = createHarness(
      {
        meetingRow: defaultMeeting({ recorder_user_id: RECORDER_LOWER }),
        liveLines: [{ id: LINE_ID_0, seq: 0, start_seconds: 0, end_seconds: 15, text: 'Nội dung họp' }],
      },
      { actor: { type: 'user', userId: RECORDER_UPPER, aal: 'aal1' } },
    );
    const allowedStatus = await liveStatus.handler(hUpperRecorder.queryCtx, { meetingId: MEETING_ID });
    expect(allowedStatus.lines.map((l) => l.text)).toEqual(['Nội dung họp']);
    expect(hUpperRecorder.events).toContain('select_live_lines');
  });
});

describe('meetings retention hardening (#11377)', () => {
  it('validates finite Date bounds in vnDay and rejects non-finite or out-of-range dates', async () => {
    expect(vnDay(new Date('2026-11-07T20:00:00.000Z'))).toBe('2026-11-08');
    expect(vnDay(new Date('0000-12-31T17:00:00.000Z'))).toBe('0001-01-01');
    expect(vnDay(new Date('9999-12-31T16:59:59.999Z'))).toBe('9999-12-31');

    await expectDomainError(() => vnDay(new Date(Number.NaN)), 'INVALID', 422);
    await expectDomainError(() => vnDay(new Date('9999-12-31T17:00:00.000Z')), 'INVALID', 422);
    await expectDomainError(() => vnDay(new Date('0000-12-31T16:59:59.999Z')), 'INVALID', 422);
    await expectDomainError(() => vnDay('2026-11-07' as unknown as Date), 'INVALID', 422);
  });

  it('validates strict Gregorian YYYY-MM-DD in vnDayStart and rejects rollover dates like 2026-02-31', async () => {
    expect(vnDayStart('2026-11-13')).toBe('2026-11-12T17:00:00.000Z');
    expect(vnDayStart('2026-01-01')).toBe('2025-12-31T17:00:00.000Z');
    expect(vnDayStart('2024-02-29')).toBe('2024-02-28T17:00:00.000Z');
    expect(vnDayStart('0050-03-15')).toBe('0050-03-14T17:00:00.000Z');

    for (const bad of ['2026-02-31', '2025-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '0000-01-01', '2026-2-1', '2026-11-13T00:00:00Z', 'not-a-date']) {
      await expectDomainError(() => vnDayStart(bad), 'INVALID', 422);
    }
  });

  it('validates finite Date and finite integer days in dayAfter', async () => {
    const base = new Date('2026-11-07T10:00:00.000Z');
    expect(dayAfter(base, 0)).toBe('2026-11-07');
    expect(dayAfter(base, 30)).toBe('2026-12-07');
    expect(dayAfter(base, -7)).toBe('2026-10-31');

    await expectDomainError(() => dayAfter(new Date(Number.NaN), 7), 'INVALID', 422);
    await expectDomainError(() => dayAfter(base, Number.NaN), 'INVALID', 422);
    await expectDomainError(() => dayAfter(base, Number.POSITIVE_INFINITY), 'INVALID', 422);
    await expectDomainError(() => dayAfter(base, 1.5), 'INVALID', 422);
    await expectDomainError(() => dayAfter(base, Number.MAX_SAFE_INTEGER), 'INVALID', 422);
  });

  it('validates finite Date and strict Gregorian text in dayText', async () => {
    expect(dayText('2026-11-08')).toBe('2026-11-08');
    expect(dayText('2026-11-08T12:30:00.000Z')).toBe('2026-11-08');
    expect(dayText(new Date('2026-11-08T00:00:00.000Z'))).toBe('2026-11-08');

    await expectDomainError(() => dayText('2026-02-31'), 'INVALID', 422);
    await expectDomainError(() => dayText('2026-11-08garbage'), 'INVALID', 422);
    await expectDomainError(() => dayText('not-a-date'), 'INVALID', 422);
    await expectDomainError(() => dayText(new Date(Number.NaN)), 'INVALID', 422);
    await expectDomainError(() => dayText(new Date('+010000-01-01T00:00:00.000Z')), 'INVALID', 422);
  });

  it('locks ludy_kernel.tenant FOR UPDATE before reading previous/before in meetingConsentPolicySet and meetingSettingsSet, while getters stay unlocked', async () => {
    const hPolicyGet = createHarness({ tenantPolicy: 'strict' });
    expect(await meetingConsentPolicyGet.handler(hPolicyGet.queryCtx, {})).toEqual({ policy: 'strict' });
    expect(hPolicyGet.events).toEqual(['select_tenant_unlocked']);

    const hPolicySet = createHarness({ tenantPolicy: 'standard' });
    expect(await meetingConsentPolicySet.handler(hPolicySet.cmdCtx, { policy: 'strict' })).toEqual({ policy: 'strict' });
    expect(hPolicySet.events).toEqual(['select_tenant_for_update', 'update_tenant']);
    expect(hPolicySet.audits).toEqual([{ policy: 'strict', previous: 'standard' }]);
    expect(hPolicySet.getMaxInFlight()).toBe(1);

    const hSettingsGet = createHarness();
    expect(await meetingSettingsGet.handler(hSettingsGet.queryCtx, {})).toEqual({
      audioRetentionDays: 30,
      videoRetentionDays: 7,
      textRetentionDays: 365,
    });
    expect(hSettingsGet.events).toEqual(['select_tenant_unlocked']);

    const hSettingsSet = createHarness({
      tenantSettings: { meeting_audio_retention_days: 30, meeting_video_retention_days: 7, meeting_text_retention_days: 365 },
    });
    expect(
      await meetingSettingsSet.handler(hSettingsSet.cmdCtx, {
        audioRetentionDays: 90,
        videoRetentionDays: 30,
        textRetentionDays: 90,
      }),
    ).toEqual({
      audioRetentionDays: 90,
      videoRetentionDays: 30,
      textRetentionDays: 90,
    });
    expect(hSettingsSet.events).toEqual(['select_tenant_for_update', 'update_tenant']);
    expect(hSettingsSet.audits).toEqual([
      {
        audioRetentionDays: 90,
        videoRetentionDays: 30,
        textRetentionDays: 90,
        previous: { audioRetentionDays: 30, videoRetentionDays: 7, textRetentionDays: 365 },
      },
    ]);
    expect(hSettingsSet.getMaxInFlight()).toBe(1);
  });

  it('short-circuits empty fileIds without querying Postgres and deduplicates IDs case-insensitively in meetingMediaOrphanKeys', async () => {
    // Non-system actor is still refused even on empty fileIds.
    const hNonSystem = createHarness({}, { actor: { type: 'user', userId: RECORDER_LOWER, aal: 'aal1' } });
    await expectDomainError(() => meetingMediaOrphanKeys.handler(hNonSystem.queryCtx, { fileIds: [] }), 'FORBIDDEN', 403);
    expect(hNonSystem.queries).toHaveLength(0);

    // System actor with empty fileIds short-circuits to [] with zero DB queries.
    const systemActor = { type: 'system' as const, component: 'meetings.retention' };
    const hEmpty = createHarness({}, { actor: systemActor });
    expect(await meetingMediaOrphanKeys.handler(hEmpty.queryCtx, { fileIds: [] })).toEqual([]);
    expect(hEmpty.queries).toHaveLength(0);

    // Duplicate and mixed-case UUIDs are deduplicated before hitting Postgres.
    const hDedup = createHarness(
      {
        orphanFileRows: [
          { id: FILE_ID_1_LOWER, storage_key: 'org/a/key1', shared: false },
          { id: FILE_ID_2_LOWER, storage_key: 'org/a/key2', shared: true },
        ],
      },
      { actor: systemActor },
    );
    const keys = await meetingMediaOrphanKeys.handler(hDedup.queryCtx, {
      fileIds: [FILE_ID_1_UPPER, FILE_ID_2_LOWER, FILE_ID_1_LOWER, `  ${FILE_ID_1_UPPER}  `],
    });
    expect(keys).toEqual([
      { fileId: FILE_ID_1_LOWER, storageKey: 'org/a/key1', shared: false },
      { fileId: FILE_ID_2_LOWER, storageKey: 'org/a/key2', shared: true },
    ]);
    expect(hDedup.queries).toHaveLength(1);
    expect(hDedup.queries[0]!.parameters).toContainEqual([FILE_ID_1_LOWER, FILE_ID_2_LOWER]);
  });
});
