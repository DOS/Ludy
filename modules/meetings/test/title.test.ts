// SPDX-License-Identifier: AGPL-3.0-only
// Hardened unit tests for meeting title suggestion and manual rename (#3947, #10662):
//   - clockNow deterministic ctx.now bounds and Vietnam midnight retention boundary
//   - assertTitleVyReason fail-closed mapping
//   - hasLoneSurrogate and normalizeMeetingTitle (control/bidi/invisible scrubbing, Vietnamese NFD -> NFC, code-point bounds)
//   - titleStatus unlocked single read (never FOR SHARE) with ctx.now retention
//   - titleStart pre-lock vyReason gate, FOR SHARE TOCTOU 403 vs 404 disambiguation, live transcribe/title Vy guards,
//     and stage-filtered non-blank transcript check (never FOR SHARE on transcript_segment)
//   - meetingRename FOR NO KEY UPDATE lock, RETURNING id 0-row fail-closed (no false audit), deterministic ctx.now updated_at,
//     and full AI-off operation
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
import { setSummaryEnabled } from '../src/summary-run.ts';
import {
  TITLE_FEATURE,
  assertTitleVyReason,
  clockNow,
  hasLoneSurrogate,
  meetingRename,
  normalizeMeetingTitle,
  readTitleMeeting,
  titleCommands,
  titleQueries,
  titleStart,
  titleStatus,
} from '../src/title.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000A';
const MEETING_ID = '00000000-0000-7000-8000-00000000010B';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000301';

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
  lockUpdateRow?: MockMeetingRow | null;
  renameReturnedRow?: { id: string } | null;
  segments?: MockSegmentRow[];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  transcribeLive?: { status: 'ok' | 'error'; value: { live: boolean } };
  titleLive?: { status: 'ok' | 'error'; value: { live: boolean } };
}

function createHarness(initial: MockDbState, opts: { userId?: string; now?: Date; actorType?: 'user' | 'system' } = {}) {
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

      if (lower.includes('update "ludy_meetings"."meeting"')) {
        events.push('update_meeting');
        const returned = state.renameReturnedRow !== undefined ? state.renameReturnedRow : { id: MEETING_ID };
        return { rows: (returned ? [returned] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for share')) {
        events.push('lock_meeting_share');
        const row = state.lockShareRow !== undefined ? state.lockShareRow : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && (lower.includes('for no key update') || lower.includes('for update'))) {
        events.push('lock_meeting_update');
        const row = state.lockUpdateRow !== undefined ? state.lockUpdateRow : state.meeting;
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
            (s) => s.stage === stageParam && s.text.replace(/[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/g, '') !== '',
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
      if (payload?.feature === TITLE_FEATURE) {
        return state.titleLive ?? { status: 'ok', value: { live: false } };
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

const defaultSegments = (): MockSegmentRow[] => [{ id: 'seg-1', text: 'Nội dung cuộc họp chính thức.', stage: 'draft' }];

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('title pure helpers (#10662)', () => {
  it('preserves exported command/query definitions and feature constant', () => {
    expect(TITLE_FEATURE).toBe('meetings.title');
    expect(titleCommands.map((c) => c.name)).toEqual(['meetings.title.start', 'meetings.meeting.rename']);
    expect(titleQueries.map((q) => q.name)).toEqual(['meetings.title.status']);
  });

  it('clockNow honors valid ctx.now for CommandContext and QueryContext and falls back on invalid/out-of-range dates', () => {
    const stubTrx = {} as Transaction<Database>;
    const fixed = new Date('2026-12-20T08:30:00.000Z');
    expect(clockNow({ trx: stubTrx, orgId: ORG_ID, now: fixed })).toBe(fixed);
    expect(clockNow({ trx: stubTrx, orgId: ORG_ID })).toBeInstanceOf(Date);
    expect(Number.isNaN(clockNow({ trx: stubTrx, orgId: ORG_ID, now: new Date('invalid') }).getTime())).toBe(false);
    expect(clockNow({ trx: stubTrx, orgId: ORG_ID, now: new Date('9999-12-31T23:59:59.000Z') }).getTime()).toBeLessThan(
      Date.parse('9999-12-31T16:59:59.999Z'),
    );
  });

  it('assertTitleVyReason maps every refusal fail-closed to registered DomainError codes', () => {
    expect(() => assertTitleVyReason(null)).not.toThrow();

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
        assertTitleVyReason(reason);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code, status });
    }
  });

  it('hasLoneSurrogate and normalizeMeetingTitle scrub invisible chars, normalize Vietnamese NFD to NFC, reject lone surrogates/blank, and enforce code-point bounds', () => {
    expect(hasLoneSurrogate('Họp tuần 🎉 𠀀')).toBe(false);
    expect(hasLoneSurrogate('Bad \ud800 high')).toBe(true);
    expect(hasLoneSurrogate('Trailing \ud83d')).toBe(true);
    expect(hasLoneSurrogate('Bad \udc00 low')).toBe(true);
    expect(hasLoneSurrogate('Reversed \udc00\ud800')).toBe(true);

    // Scrubs bidi, zero-width, control, and collapses spaces.
    expect(normalizeMeetingTitle('  Chốt\u202E báo\u200B giá\n tháng  12 ')).toBe('Chốt báo giá tháng 12');

    // Vietnamese NFD -> NFC normalization.
    const nfdTitle = 'Ho\u0323p Tie\u0302\u0301ng Vie\u0323\u0302t tha\u0301ng 12';
    expect(normalizeMeetingTitle(nfdTitle)).toBe('Họp Tiếng Việt tháng 12');
    expect(normalizeMeetingTitle(nfdTitle)).toBe('Họp Tiếng Việt tháng 12'.normalize('NFC'));

    // NFD string over 200 UTF-16 units that composes to <= 200 NFC code points passes.
    const longNfd = 'e\u0302\u0301'.repeat(100);
    expect(longNfd.length).toBe(300);
    const normalizedLong = normalizeMeetingTitle(longNfd);
    expect(normalizedLong).toBe('ế'.repeat(100));
    expect(Array.from(normalizedLong).length).toBe(100);

    // Exact 200 NFC Vietnamese code points passes; 201 fails.
    expect(Array.from(normalizeMeetingTitle('ế'.repeat(200))).length).toBe(200);
    expect(() => normalizeMeetingTitle('ế'.repeat(201))).toThrowError(DomainError);
    try {
      normalizeMeetingTitle('ế'.repeat(201));
    } catch (error) {
      expect(error).toMatchObject({ code: 'MEETING_TITLE_TOO_LONG', status: 422 });
    }

    // Valid astral pairs within both code-point and output contract bounds pass; >200 code points or NFC expansion fails.
    expect(normalizeMeetingTitle('🎉'.repeat(100))).toBe('🎉'.repeat(100));
    for (const tooLong of ['🎉'.repeat(201), '\u0344'.repeat(101), `${'🎉'.repeat(50)}${'\u0344'.repeat(50)}${'a'.repeat(49)}`]) {
      let caught: unknown;
      try {
        normalizeMeetingTitle(tooLong);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'MEETING_TITLE_TOO_LONG', status: 422 });
    }

    // Blank / invisible-only titles fail with MEETING_TITLE_EMPTY.
    for (const empty of ['', '   \t\n\r ', '\u200B \u202E\u0000\u034f\ufeff\u{e0041}']) {
      let caught: unknown;
      try {
        normalizeMeetingTitle(empty);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'MEETING_TITLE_EMPTY', status: 422 });
    }

    // Lone surrogates fail closed with INVALID.
    for (const bad of ['\ud800', '\udc00', 'Họp \ud800 tuần', 'Họp \udc00\ud800']) {
      let caught: unknown;
      try {
        normalizeMeetingTitle(bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: 'INVALID', status: 422 });
    }
  });
});

describe('titleStatus and titleStart hardening (#10662)', () => {
  beforeEach(() => {
    setSummaryEnabled(true);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('evaluates text_retention_date against vnDay(ctx.now) rather than wall-clock new Date() and never locks meeting in titleStatus', async () => {
    const beforeMidnightVn = new Date('2026-12-19T16:59:59.000Z'); // 2026-12-19 23:59:59+07:00
    const atMidnightVn = new Date('2026-12-19T17:00:00.000Z'); // 2026-12-20 00:00:00+07:00

    const validH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }) }, { now: beforeMidnightVn });
    const row = await readTitleMeeting(validH.commandCtx.trx, ORG_ID, MEETING_ID, beforeMidnightVn);
    expect(row).toEqual({ id: MEETING_ID, recorder_user_id: RECORDER_ID });

    const statusOk = await titleStatus.handler(validH.queryCtx, { meetingId: MEETING_ID });
    expect(statusOk).toEqual({ meetingId: MEETING_ID, enabled: true, reason: null });
    // titleStatus MUST NOT use FOR SHARE / FOR UPDATE so non-recorders can call it safely.
    expect(
      validH.queries.some((q) => q.sql.toLowerCase().includes('for share') || q.sql.toLowerCase().includes('for update') || q.sql.toLowerCase().includes('for no key update')),
    ).toBe(false);

    // Non-recorder gets not_recorder without probing vyReason or acquiring row locks.
    const readerH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }) }, { userId: OTHER_USER_ID, now: beforeMidnightVn });
    expect(await titleStatus.handler(readerH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: false,
      reason: 'not_recorder',
    });
    expect(readerH.events).toEqual(['read_meeting']);

    // At Vietnam midnight on retention day -> 404 MEETING_NOT_FOUND.
    const expiredH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }) }, { now: atMidnightVn });
    expect(await catchDomainError(() => titleStatus.handler(expiredH.queryCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(await catchDomainError(() => titleStart.handler(expiredH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expiredH.events).toEqual(['read_meeting', 'read_meeting']);

    // Null retention date never expires.
    const foreverH = createHarness({ meeting: defaultMeeting({ text_day: null }) }, { now: new Date('2099-01-01T00:00:00.000Z') });
    expect(await titleStatus.handler(foreverH.queryCtx, { meetingId: MEETING_ID })).toEqual({
      meetingId: MEETING_ID,
      enabled: true,
      reason: null,
    });
  });

  it('titleStart gates vyReason pre-lock, disambiguates FOR SHARE TOCTOU (403 vs 404), guards live transcribe/title runs, and checks stage-filtered non-blank transcripts', async () => {
    // 1. Happy path on published-only transcript (never FOR SHARE on transcript_segment).
    const okH = createHarness({
      meeting: defaultMeeting(),
      segments: [{ id: 'pub-1', text: 'Báo giá cho khách hàng A.', stage: 'published' }],
    });
    const started = await titleStart.handler(okH.commandCtx, { meetingId: MEETING_ID });
    expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID });
    expect(okH.events).toEqual([
      'read_meeting',
      'vy_use',
      'vy_kill_switch',
      'vy_budget',
      'lock_media',
      'lock_meeting_share',
      'query:kernel.member_vy.run.live:meetings.transcribe',
      'query:kernel.member_vy.run.live:meetings.title',
      'reading_stage',
      'check_transcript',
      'run:kernel.member_vy.run.start',
      'mark_audio_used',
      'audit',
    ]);
    expect(
      okH.queries.some((q) => q.sql.toLowerCase().includes('transcript_segment') && q.sql.toLowerCase().includes('for share')),
    ).toBe(false);
    const transcriptCheck = okH.queries.find((q) => q.sql.toLowerCase().includes('pg_catalog.btrim'));
    expect(transcriptCheck).toBeDefined();
    expect(transcriptCheck?.parameters).toContain('published');

    // 2. SUMMARY_OFF fails before any DB read or lock.
    setSummaryEnabled(false);
    const offH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() });
    expect(await catchDomainError(() => titleStart.handler(offH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    expect(offH.events).toEqual([]);
    setSummaryEnabled(true);

    // 3. Non-recorder fails before vyReason and before any lock.
    const nonRecH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments() }, { userId: OTHER_USER_ID });
    expect(await catchDomainError(() => titleStart.handler(nonRecH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(nonRecH.events).toEqual(['read_meeting']);

    // 4. Pre-lock vyReason refusals fail BEFORE lockMeetingMedia and FOR SHARE.
    const forbH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), vyUse: false });
    expect(await catchDomainError(() => titleStart.handler(forbH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(forbH.events).toEqual(['read_meeting', 'vy_use']);
    expect(forbH.run).not.toHaveBeenCalled();

    const pausedH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), killSwitch: true });
    expect(await catchDomainError(() => titleStart.handler(pausedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(pausedH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch']);
    expect(pausedH.run).not.toHaveBeenCalled();

    const budgetH = createHarness({ meeting: defaultMeeting(), segments: defaultSegments(), budgetExhausted: true });
    expect(await catchDomainError(() => titleStart.handler(budgetH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budgetH.events).toEqual(['read_meeting', 'vy_use', 'vy_kill_switch', 'vy_budget']);
    expect(budgetH.run).not.toHaveBeenCalled();

    // 5. Concurrent deletion between pre-lock read and FOR SHARE -> 404 MEETING_NOT_FOUND.
    const deletedH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), null],
      lockShareRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => titleStart.handler(deletedH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deletedH.run).not.toHaveBeenCalled();
    expect(deletedH.events).not.toContain('mark_audio_used');

    // 6. Concurrent recorder transfer causing FOR SHARE 0-row RLS miss on still-readable unexpired meeting -> 403 FORBIDDEN.
    const transferH = createHarness({
      meeting: defaultMeeting(),
      meetingReads: [defaultMeeting(), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
      lockShareRow: null,
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => titleStart.handler(transferH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferH.run).not.toHaveBeenCalled();
    expect(transferH.events).not.toContain('mark_audio_used');

    // 7. Concurrent recorder transfer on EXPIRED meeting causing FOR SHARE 0-row RLS miss -> 404 MEETING_NOT_FOUND.
    const transferExpH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        meetingReads: [defaultMeeting({ text_day: '2026-12-31' }), defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-20' })],
        lockShareRow: null,
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-20T08:00:00.000Z') },
    );
    expect(await catchDomainError(() => titleStart.handler(transferExpH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(transferExpH.run).not.toHaveBeenCalled();

    // 8. Post-lock retention expiry or recorder change returned on FOR SHARE row -> 404 / 403.
    const postExpH = createHarness(
      {
        meeting: defaultMeeting({ text_day: '2026-12-31' }),
        lockShareRow: defaultMeeting({ text_day: '2026-12-20' }),
        segments: defaultSegments(),
      },
      { now: new Date('2026-12-20T08:00:00.000Z') },
    );
    expect(await catchDomainError(() => titleStart.handler(postExpH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(postExpH.run).not.toHaveBeenCalled();

    const postRecH = createHarness({
      meeting: defaultMeeting(),
      lockShareRow: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      segments: defaultSegments(),
    });
    expect(await catchDomainError(() => titleStart.handler(postRecH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(postRecH.run).not.toHaveBeenCalled();

    // 9. Live transcription or failed live-check -> 409 TRANSCRIBE_RUNNING.
    const liveTransH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'ok', value: { live: true } },
    });
    expect(await catchDomainError(() => titleStart.handler(liveTransH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIBE_RUNNING',
      status: 409,
    });
    expect(liveTransH.run).not.toHaveBeenCalled();

    const errTransH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      transcribeLive: { status: 'error', value: { live: false } },
    });
    expect(await catchDomainError(() => titleStart.handler(errTransH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIBE_RUNNING',
      status: 409,
    });
    expect(errTransH.run).not.toHaveBeenCalled();

    // 10. Live meetings.title run for same meeting (or failed live-check) -> 409 VY_RUN_BUSY inside lock.
    const liveTitleH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      titleLive: { status: 'ok', value: { live: true } },
    });
    expect(await catchDomainError(() => titleStart.handler(liveTitleH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(liveTitleH.run).not.toHaveBeenCalled();
    expect(liveTitleH.events).not.toContain('mark_audio_used');

    const errTitleH = createHarness({
      meeting: defaultMeeting(),
      segments: defaultSegments(),
      titleLive: { status: 'error', value: { live: false } },
    });
    expect(await catchDomainError(() => titleStart.handler(errTitleH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(errTitleH.run).not.toHaveBeenCalled();

    // 11. Blank-only draft masks non-blank published transcript -> 422 TRANSCRIPT_EMPTY without burning Vy run.
    const blankDraftH = createHarness({
      meeting: defaultMeeting(),
      segments: [
        { id: 'draft-blank', text: '  \t\u00a0\uFEFF\n ', stage: 'draft' },
        { id: 'pub-1', text: 'Nội dung đã xuất bản cũ.', stage: 'published' },
      ],
    });
    expect(await catchDomainError(() => titleStart.handler(blankDraftH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(blankDraftH.run).not.toHaveBeenCalled();
    expect(blankDraftH.events).not.toContain('mark_audio_used');

    // 12. Blank-only published transcript -> 422 TRANSCRIPT_EMPTY.
    const blankPubH = createHarness({
      meeting: defaultMeeting(),
      segments: [{ id: 'pub-blank', text: ' \u3000\u0085 ', stage: 'published' }],
    });
    expect(await catchDomainError(() => titleStart.handler(blankPubH.commandCtx, { meetingId: MEETING_ID }))).toMatchObject({
      code: 'TRANSCRIPT_EMPTY',
      status: 422,
    });
    expect(blankPubH.run).not.toHaveBeenCalled();
  });
});

describe('meetingRename hardening (#10662)', () => {
  beforeEach(() => {
    setSummaryEnabled(false);
  });

  afterEach(() => {
    setSummaryEnabled(true);
  });

  it('locks row FOR NO KEY UPDATE, normalizes Vietnamese NFD to NFC, writes deterministic ctx.now updated_at, checks RETURNING id, audits id only, and works 100% with AI off', async () => {
    const fixedNow = new Date('2026-12-20T09:15:00.000Z');
    const h = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: fixedNow });

    const out = await meetingRename.handler(h.commandCtx, {
      meetingId: MEETING_ID,
      title: '  Ho\u0323p\u202E Tie\u0302\u0301ng\u200B Vie\u0323\u0302t\n  Q4  ',
    });

    expect(out).toEqual({ meetingId: MEETING_ID, title: 'Họp Tiếng Việt Q4' });
    expect(h.events).toEqual(['lock_meeting_update', 'update_meeting', 'audit']);

    // Verify deterministic updated_at from ctx.now (not pg_catalog.now()) and RETURNING "id".
    const updateQuery = h.queries.find((q) => q.sql.toLowerCase().includes('update "ludy_meetings"."meeting"'));
    expect(updateQuery).toBeDefined();
    expect(updateQuery?.sql.toLowerCase()).not.toContain('pg_catalog.now()');
    expect(updateQuery?.sql.toLowerCase()).toContain('returning "id"');
    expect(updateQuery?.parameters).toContain(fixedNow);
    expect(updateQuery?.parameters).toContain('Họp Tiếng Việt Q4');

    // Audit holds meetingId only, never the title text.
    expect(h.audit).toHaveBeenCalledTimes(1);
    expect(h.audit).toHaveBeenCalledWith({ meetingId: MEETING_ID });
  });

  it('fails closed with 403/404 when row lock returns 0 rows or meeting is expired/transferred, with no UPDATE and no audit', async () => {
    const fixedNow = new Date('2026-12-20T09:15:00.000Z');

    // Non-recorder (meeting_update RLS returns 0 rows on lock, unlocked fallback sees still-readable unexpired meeting) -> 403 FORBIDDEN.
    const readerH = createHarness(
      {
        meeting: defaultMeeting({ recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }),
        lockUpdateRow: null,
      },
      { userId: OTHER_USER_ID, now: fixedNow },
    );
    expect(await catchDomainError(() => meetingRename.handler(readerH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(readerH.events).toEqual(['lock_meeting_update', 'read_meeting']);
    expect(readerH.audit).not.toHaveBeenCalled();

    // Unreadable / concurrently deleted -> 404 MEETING_NOT_FOUND.
    const deletedH = createHarness({ meeting: null, lockUpdateRow: null }, { now: fixedNow });
    expect(await catchDomainError(() => meetingRename.handler(deletedH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deletedH.events).toEqual(['lock_meeting_update', 'read_meeting']);
    expect(deletedH.audit).not.toHaveBeenCalled();

    // Expired on ctx.now -> 404 MEETING_NOT_FOUND before UPDATE.
    const expiredH = createHarness({ meeting: defaultMeeting({ text_day: '2026-12-20' }) }, { now: fixedNow });
    expect(await catchDomainError(() => meetingRename.handler(expiredH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expiredH.events).toEqual(['lock_meeting_update']);
    expect(expiredH.audit).not.toHaveBeenCalled();

    // Locked row returned with different recorder -> 403 FORBIDDEN before UPDATE.
    const wrongRecH = createHarness({ meeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID }) }, { now: fixedNow });
    expect(await catchDomainError(() => meetingRename.handler(wrongRecH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(wrongRecH.events).toEqual(['lock_meeting_update']);
    expect(wrongRecH.audit).not.toHaveBeenCalled();
  });

  it('fails closed with 403/404 and emits NO audit when UPDATE RETURNING id returns 0 rows', async () => {
    const fixedNow = new Date('2026-12-20T09:15:00.000Z');

    // Concurrent recorder transfer on readable unexpired meeting -> 403 FORBIDDEN, no audit.
    const transferH = createHarness(
      {
        meeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID, text_day: '2026-12-25' }),
        lockUpdateRow: defaultMeeting({ recorder_user_id: RECORDER_ID, text_day: '2026-12-25' }),
        renameReturnedRow: null,
      },
      { userId: RECORDER_ID, now: fixedNow },
    );
    expect(await catchDomainError(() => meetingRename.handler(transferH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferH.events).toEqual(['lock_meeting_update', 'update_meeting', 'read_meeting']);
    expect(transferH.audit).not.toHaveBeenCalled();

    // Concurrent delete/expiry -> 404 MEETING_NOT_FOUND, no audit.
    const goneH = createHarness(
      {
        meeting: null,
        lockUpdateRow: defaultMeeting({ recorder_user_id: RECORDER_ID, text_day: '2026-12-25' }),
        renameReturnedRow: null,
      },
      { userId: RECORDER_ID, now: fixedNow },
    );
    expect(await catchDomainError(() => meetingRename.handler(goneH.commandCtx, { meetingId: MEETING_ID, title: 'Tên mới' }))).toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(goneH.events).toEqual(['lock_meeting_update', 'update_meeting', 'read_meeting']);
    expect(goneH.audit).not.toHaveBeenCalled();
  });

  it('rejects lone surrogates, invisible-only blank titles, and over-200 titles before UPDATE and audit', async () => {
    const cases: Array<[string, string]> = [
      ['Họp \ud800 tuần', 'INVALID'],
      ['\u200B \u202E', 'MEETING_TITLE_EMPTY'],
      ['ế'.repeat(201), 'MEETING_TITLE_TOO_LONG'],
    ];
    for (const [title, code] of cases) {
      const h = createHarness({ meeting: defaultMeeting() });
      expect(await catchDomainError(() => meetingRename.handler(h.commandCtx, { meetingId: MEETING_ID, title }))).toMatchObject({
        code,
        status: 422,
      });
      expect(h.events).toEqual(['lock_meeting_update']);
      expect(h.audit).not.toHaveBeenCalled();
    }
  });
});
