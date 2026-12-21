// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for recorder Vy-run command modules (#11190):
//   - modules/meetings/src/commitments.ts
//   - modules/meetings/src/chapters-run.ts
//   - modules/meetings/src/open-points.ts
// Covers deterministic Vietnam-midnight clock across all 6 handlers, pre-lock vyReason mapping,
// FOR SHARE post-lock TOCTOU checks (deletion, retention expiry, recorder transfer, 403 vs 404 disambiguation),
// TRANSCRIBE_RUNNING and same-feature VY_RUN_BUSY guards (subjectId for commitments/chapters, no subjectId for open_points),
// active-stage non-blank transcript checks (never FOR SHARE on transcript_segment), audit payload hygiene,
// markAudioUsed ordering under lockMeetingMedia, and AI-off behavior.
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
  CHAPTERS_FEATURE,
  assertChaptersVyReason,
  chaptersRunCommands,
  chaptersRunQueries,
  chaptersStart,
  chaptersStatus,
} from '../src/chapters-run.ts';
import {
  COMMITMENTS_FEATURE,
  assertCommitmentsVyReason,
  commitmentsCommands,
  commitmentsQueries,
  commitmentsStart,
  commitmentsStatus,
} from '../src/commitments.ts';
import {
  OPEN_POINTS_FEATURE,
  assertOpenPointsVyReason,
  openPointsCommands,
  openPointsQueries,
  openPointsStart,
  openPointsStatus,
} from '../src/open-points.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockSegmentRow {
  id: string;
  text: string;
  stage: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingReads?: Array<MockMeetingRow | null>;
  lockShareRow?: MockMeetingRow | null;
  segments?: MockSegmentRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  transcribeLive?: { status: 'ok' | 'error'; value: { live: boolean } };
  featureLive?: { status: 'ok' | 'error'; value: { live: boolean } };
}

interface ModuleSpec {
  label: string;
  feature: string;
  usesMeetingSubject: boolean;
  startCmd: typeof commitmentsStart;
  statusQry: typeof commitmentsStatus;
  assertVyReason: (vy: string | null) => void;
}

const MODULES: readonly ModuleSpec[] = [
  {
    label: 'commitments',
    feature: COMMITMENTS_FEATURE,
    usesMeetingSubject: true,
    startCmd: commitmentsStart,
    statusQry: commitmentsStatus,
    assertVyReason: assertCommitmentsVyReason,
  },
  {
    label: 'chapters-run',
    feature: CHAPTERS_FEATURE,
    usesMeetingSubject: true,
    startCmd: chaptersStart,
    statusQry: chaptersStatus,
    assertVyReason: assertChaptersVyReason,
  },
  {
    label: 'open-points',
    feature: OPEN_POINTS_FEATURE,
    usesMeetingSubject: false,
    startCmd: openPointsStart,
    statusQry: openPointsStatus,
    assertVyReason: assertOpenPointsVyReason,
  },
];

function createHarness(
  feature: string,
  initial: MockDbState,
  opts: { userId?: string; now?: Date; actorType?: 'user' | 'system' } = {},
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
        const row = state.lockShareRow !== undefined ? state.lockShareRow : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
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
        const segments = state.segments ?? [];
        if (lower.includes('pg_catalog.btrim')) {
          events.push('check_transcript');
          const stageParam = compiled.parameters.find((p): p is string => p === 'draft' || p === 'published');
          const hit = segments.find(
            (s) =>
              s.stage === stageParam &&
              s.text.replace(/[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '') !== '',
          );
          return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
        }
        events.push('reading_stage');
        const stageParam = compiled.parameters.find((p): p is string => p === 'draft' || p === 'published');
        const hit = segments.find((s) => s.stage === stageParam);
        return { rows: (hit ? [{ id: hit.id }] : []) as R[] };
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

  const query = vi.fn(async (name: string, payload?: { feature?: string; subjectId?: string }) => {
    events.push(`query:${name}:${payload?.feature ?? ''}`);
    if (name === 'kernel.member_vy.run.live') {
      if (payload?.feature === 'meetings.transcribe') {
        return state.transcribeLive ?? { status: 'ok', value: { live: false } };
      }
      if (payload?.feature === feature) {
        return state.featureLive ?? { status: 'ok', value: { live: false } };
      }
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

  const actor =
    opts.actorType === 'system'
      ? { type: 'system' as const }
      : { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const };

  const baseCtx = {
    orgId: ORG_ID,
    actor,
    trx: db as unknown as Transaction<Database>,
    now: opts.now ?? new Date('2026-12-20T08:00:00.000Z'),
    query,
    run,
    audit,
  };

  return {
    state,
    queries,
    events,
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
  text_day: '2026-12-31',
  ...over,
});

const defaultSegments = (): MockSegmentRow[] => [
  { id: 'seg-1', text: 'Nội dung cuộc họp chính thức.', stage: 'draft' },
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

describe('vy recorder runs command and query registrations (#11190)', () => {
  it('preserves exported command/query definitions and feature constants', () => {
    expect(COMMITMENTS_FEATURE).toBe('meetings.commitments');
    expect(commitmentsCommands.map((c) => c.name)).toEqual(['meetings.commitments.start']);
    expect(commitmentsQueries.map((q) => q.name)).toEqual(['meetings.commitments.status']);

    expect(CHAPTERS_FEATURE).toBe('meetings.chapters');
    expect(chaptersRunCommands.map((c) => c.name)).toEqual(['meetings.chapters.start']);
    expect(chaptersRunQueries.map((q) => q.name)).toEqual(['meetings.chapters.status']);

    expect(OPEN_POINTS_FEATURE).toBe('meetings.open_points');
    expect(openPointsCommands.map((c) => c.name)).toEqual(['meetings.open_points.start']);
    expect(openPointsQueries.map((q) => q.name)).toEqual(['meetings.open_points.status']);
  });
});

describe.each(MODULES)('$label recorder Vy-run hardening (#11190)', (spec) => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('maps vyReason refusals fail-closed to registered DomainError codes', () => {
    expect(() => spec.assertVyReason(null)).not.toThrow();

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
        spec.assertVyReason(reason);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('respects deterministic ctx.now across Vietnam UTC+7 midnight boundaries in both status and start without locking in status', async () => {
    const beforeMidnightVn = new Date('2026-12-19T16:59:59.000Z'); // 2026-12-19 23:59:59+07:00
    const atMidnightVn = new Date('2026-12-19T17:00:00.000Z'); // 2026-12-20 00:00:00+07:00

    // Just before Vietnam midnight on retention day -> readable and enabled.
    const validH = createHarness(
      spec.feature,
      { meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: defaultSegments() },
      { now: beforeMidnightVn },
    );
    expect(await spec.statusQry.handler(validH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: true,
      reason: null,
    });
    expect(
      validH.queries.some(
        (q) =>
          q.sql.toLowerCase().includes('for share') ||
          q.sql.toLowerCase().includes('for update') ||
          q.sql.toLowerCase().includes('for no key update'),
      ),
    ).toBe(false);

    // Start succeeds just before Vietnam midnight too.
    expect(await spec.startCmd.handler(validH.commandCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      runId: RUN_ID,
    });

    // Non-recorder gets not_recorder without probing vyReason or taking locks.
    const readerH = createHarness(
      spec.feature,
      { meeting: defaultMeeting({ text_day: '2026-12-20' }) },
      { userId: OTHER_USER_ID, now: beforeMidnightVn },
    );
    expect(await spec.statusQry.handler(readerH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: false,
      reason: 'not_recorder',
    });
    expect(readerH.events).toEqual(['read_meeting']);

    // At Vietnam midnight on retention day -> 404 MEETING_NOT_FOUND in both status and start.
    const expiredH = createHarness(
      spec.feature,
      { meeting: defaultMeeting({ text_day: '2026-12-20' }), segments: defaultSegments() },
      { now: atMidnightVn },
    );
    expect(await catchDomainError(() => spec.statusQry.handler(expiredH.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(await catchDomainError(() => spec.startCmd.handler(expiredH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expiredH.events).toEqual(['read_meeting', 'read_meeting']);
    expect(expiredH.run).not.toHaveBeenCalled();

    // Null retention date never expires.
    const foreverH = createHarness(
      spec.feature,
      { meeting: defaultMeeting({ text_day: null }) },
      { now: new Date('2099-01-01T00:00:00.000Z') },
    );
    expect(await spec.statusQry.handler(foreverH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: true,
      reason: null,
    });

    // AI-off returns enabled: false, reason: 'off' on status and SUMMARY_OFF on start before any DB query or lock.
    setSummaryEnabled(false);
    const offH = createHarness(
      spec.feature,
      { meeting: defaultMeeting({ text_day: '2026-12-31' }), segments: defaultSegments() },
      { now: beforeMidnightVn },
    );
    expect(await spec.statusQry.handler(offH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: false,
      reason: 'off',
    });
    expect(await catchDomainError(() => spec.startCmd.handler(offH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    expect(offH.events).toEqual(['read_meeting']);
    expect(offH.run).not.toHaveBeenCalled();
  });

  it('executes happy path in exact order, preserves audit IDs only, marks audio used under lock, and never locks transcript_segment FOR SHARE', async () => {
    const h = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: [{ id: 'pub-1', text: 'Báo giá khách hàng A và kế hoạch giao hàng.', stage: 'published' }],
    });

    const started = await spec.startCmd.handler(h.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(h.events).toEqual([
      'read_meeting',
      'vy_use',
      'vy_kill_switch',
      'vy_budget',
      'lock_media',
      'lock_meeting_share',
      'query:kernel.member_vy.run.live:meetings.transcribe',
      `query:kernel.member_vy.run.live:${spec.feature}`,
      'reading_stage',
      'check_transcript',
      'run:kernel.member_vy.run.start',
      'mark_audio_used',
      'audit',
    ]);

    // Verify exact kernel.member_vy.run.live payloads.
    expect(h.query).toHaveBeenNthCalledWith(1, 'kernel.member_vy.run.live', {
      feature: 'meetings.transcribe',
      subjectId: MEETING_ID,
    });
    if (spec.usesMeetingSubject) {
      expect(h.query).toHaveBeenNthCalledWith(2, 'kernel.member_vy.run.live', {
        feature: spec.feature,
        subjectId: MEETING_ID,
      });
      expect(h.run).toHaveBeenCalledWith('kernel.member_vy.run.start', {
        feature: spec.feature,
        subjectType: 'meeting',
        subjectId: MEETING_ID,
      });
    } else {
      expect(h.query).toHaveBeenNthCalledWith(2, 'kernel.member_vy.run.live', {
        feature: spec.feature,
      });
      expect(h.run).toHaveBeenCalledTimes(1);
      const [cmdName, payload] = h.run.mock.calls[0] as [string, { feature: string; subjectType: string; subjectId: string }];
      expect(cmdName).toBe('kernel.member_vy.run.start');
      expect(payload.feature).toBe(spec.feature);
      expect(payload.subjectType).toBe(spec.feature);
      expect(payload.subjectId).toMatch(UUID_RE);
      expect(payload.subjectId).not.toBe(MEETING_ID);
    }

    // Never FOR SHARE on transcript_segment; active reading stage ('published') is filtered with pg_catalog.btrim.
    expect(
      h.queries.some((q) => q.sql.toLowerCase().includes('transcript_segment') && q.sql.toLowerCase().includes('for share')),
    ).toBe(false);
    const transcriptCheck = h.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.btrim'));
    expect(transcriptCheck).toBeDefined();
    expect(transcriptCheck?.parameters).toContain('published');

    // Audit metadata contains only meetingId and runId (no transcript text).
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID, runId: RUN_ID });
  });

  it('rejects non-recorders and blocked vyReason callers (forbidden, paused, budget) before acquiring lockMeetingMedia or FOR SHARE', async () => {
    const nonRecH = createHarness(
      spec.feature,
      { meeting: defaultMeeting(), segments: defaultSegments() },
      { userId: OTHER_USER_ID },
    );
    expect(await catchDomainError(() => spec.startCmd.handler(nonRecH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(nonRecH.events).toEqual(['read_meeting']);
    expect(nonRecH.run).not.toHaveBeenCalled();

    const forbH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      vyUse: false,
    });
    expect(await catchDomainError(() => spec.startCmd.handler(forbH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(forbH.events).toEqual(['read_meeting', 'vy_use']);
    expect(forbH.run).not.toHaveBeenCalled();

    const pausedH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      killSwitch: true,
    });
    expect(await catchDomainError(() => spec.startCmd.handler(pausedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(pausedH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch']);
    expect(pausedH.run).not.toHaveBeenCalled();

    const budgetH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      budgetExhausted: true,
    });
    expect(await catchDomainError(() => spec.startCmd.handler(budgetH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budgetH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch', 'vy_budget']);
    expect(budgetH.run).not.toHaveBeenCalled();
  });

  it('fails closed on post-lock TOCTOU deletion, retention expiry, and recorder transfer (403 vs 404) without starting a Vy run or calling markAudioUsed', async () => {
    // 1. Concurrent deletion causing 0-row FOR SHARE and 0-row unlocked re-read -> 404 MEETING_NOT_FOUND.
    const deletedH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), null],
      lockShareRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => spec.startCmd.handler(deletedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deletedH.run).not.toHaveBeenCalled();
    expect(deletedH.events).not.toContain('mark_audio_used');
    expect(deletedH.audit).not.toHaveBeenCalled();

    // 2. Concurrent recorder transfer causing 0-row FOR SHARE (meeting_update RLS) while still readable & unexpired -> 403 FORBIDDEN.
    const transferRlsH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      lockShareRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => spec.startCmd.handler(transferRlsH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferRlsH.run).not.toHaveBeenCalled();
    expect(transferRlsH.events).not.toContain('mark_audio_used');

    // 3. Concurrent recorder transfer on EXPIRED meeting causing 0-row FOR SHARE -> 404 MEETING_NOT_FOUND.
    const transferExpH = createHarness(
      spec.feature,
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        meetingReads: [
          defaultMeeting({ text_day: '2026-12-31' }),
          defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-20' }),
        ],
        lockShareRow: null,
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-20T08:00:00.000Z') },
    );
    expect(await catchDomainError(() => spec.startCmd.handler(transferExpH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(transferExpH.run).not.toHaveBeenCalled();
    expect(transferExpH.events).not.toContain('mark_audio_used');

    // 4. Post-lock retention expiry returned on FOR SHARE row -> 404 MEETING_NOT_FOUND.
    const postExpH = createHarness(
      spec.feature,
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        lockShareRow: defaultMeeting({ text_day: '2026-12-20' }),
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-20T08:00:00.000Z') },
    );
    expect(await catchDomainError(() => spec.startCmd.handler(postExpH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(postExpH.run).not.toHaveBeenCalled();
    expect(postExpH.events).not.toContain('mark_audio_used');

    // 5. Post-lock recorder change returned on FOR SHARE row -> 403 FORBIDDEN.
    const postRecH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      lockShareRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => spec.startCmd.handler(postRecH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(postRecH.run).not.toHaveBeenCalled();
    expect(postRecH.events).not.toContain('mark_audio_used');

    // 6. Defensive fallback: 0-row FOR SHARE while unlocked re-read still returns same recorder -> 404 MEETING_NOT_FOUND.
    const defensiveH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting()],
      lockShareRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => spec.startCmd.handler(defensiveH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(defensiveH.run).not.toHaveBeenCalled();
    expect(defensiveH.events).not.toContain('mark_audio_used');

    // 7. System actor rejected before any DB query or lock -> 403 FORBIDDEN.
    const sysH = createHarness(
      spec.feature,
      { meeting: defaultMeeting(), segments: defaultSegments() },
      { actorType: 'system' },
    );
    expect(await catchDomainError(() => spec.startCmd.handler(sysH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(await catchDomainError(() => spec.statusQry.handler(sysH.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(sysH.events).toEqual([]);
  });

  it('guards TRANSCRIBE_RUNNING first and same-feature VY_RUN_BUSY second (both live and query error fail closed)', async () => {
    // 1. Live transcription blocks even if same-feature run is also live.
    const liveTransH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'ok', value: { live: true } },
      featureLive: { status: 'ok', value: { live: true } },
    });
    expect(await catchDomainError(() => spec.startCmd.handler(liveTransH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIBE_RUNNING',
      status: 409,
    });
    expect(liveTransH.query).toHaveBeenCalledTimes(1);
    expect(liveTransH.run).not.toHaveBeenCalled();
    expect(liveTransH.events).not.toContain('mark_audio_used');

    // 2. Failed transcribe live-check fails closed as TRANSCRIBE_RUNNING.
    const errTransH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'error', value: { live: false } },
    });
    expect(await catchDomainError(() => spec.startCmd.handler(errTransH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIBE_RUNNING',
      status: 409,
    });
    expect(errTransH.run).not.toHaveBeenCalled();

    // 3. Live same-feature run -> 409 VY_RUN_BUSY without starting duplicate run or marking audio used.
    const liveFeatureH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      featureLive: { status: 'ok', value: { live: true } },
    });
    expect(await catchDomainError(() => spec.startCmd.handler(liveFeatureH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(liveFeatureH.run).not.toHaveBeenCalled();
    expect(liveFeatureH.events).not.toContain('mark_audio_used');
    expect(liveFeatureH.audit).not.toHaveBeenCalled();

    // 4. Failed same-feature live-check fails closed as VY_RUN_BUSY.
    const errFeatureH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      featureLive: { status: 'error', value: { live: false } },
    });
    expect(await catchDomainError(() => spec.startCmd.handler(errFeatureH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(errFeatureH.run).not.toHaveBeenCalled();
    expect(errFeatureH.events).not.toContain('mark_audio_used');
  });

  it('rejects whitespace-only segments in the active reading stage with 422 TRANSCRIPT_EMPTY without starting a run or calling markAudioUsed', async () => {
    // 1. Blank-only draft stage masks non-blank published transcript -> 422 TRANSCRIPT_EMPTY.
    const blankDraftH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: [
        { id: 'draft-blank', text: '  \t\u00a0\uFEFF\n ', stage: 'draft' },
        { id: 'pub-1', text: 'Nội dung đã xuất bản cũ.', stage: 'published' },
      ],
    });
    expect(await catchDomainError(() => spec.startCmd.handler(blankDraftH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(blankDraftH.run).not.toHaveBeenCalled();
    expect(blankDraftH.events).not.toContain('mark_audio_used');
    expect(blankDraftH.audit).not.toHaveBeenCalled();

    // 2. Blank-only published stage -> 422 TRANSCRIPT_EMPTY.
    const blankPubH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: [{ id: 'pub-blank', text: ' \u3000\u0085 ', stage: 'published' }],
    });
    expect(await catchDomainError(() => spec.startCmd.handler(blankPubH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(blankPubH.run).not.toHaveBeenCalled();
    expect(blankPubH.events).not.toContain('mark_audio_used');

    // 3. No segments at all -> 422 TRANSCRIPT_EMPTY.
    const emptyH = createHarness(spec.feature, {
      meeting: defaultMeeting(),
      segments: [],
    });
    expect(await catchDomainError(() => spec.startCmd.handler(emptyH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(emptyH.run).not.toHaveBeenCalled();
    expect(emptyH.events).not.toContain('mark_audio_used');
  });
});
