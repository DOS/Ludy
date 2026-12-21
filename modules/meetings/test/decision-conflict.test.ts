// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for decision-conflict pure helpers and hardened handlers (#10041, #10524):
//   - cleanDecisionLine: control/format stripping, whitespace collapsing, UTF-16 truncation without splitting surrogates
//   - collectCleanDecisionLines: bounded cleaning without scanning/allocating past cap, malformed inputs
//   - assertDecisionConflictVyAllowed: fail-closed Vy reason -> DomainError mapping
//   - clockNow: deterministic ctx.now handling and invalid Date fallback
//   - decisionConflictFacts: single meeting read, Vy gating, jsonb_typeof guard, keyset batching past invisible-only rows
//   - decisionConflictStatus: deterministic ctx.now retention check
//   - decisionConflictStart: advisory lock + lockMeeting order, re-validation under lock, VY_RUN_BUSY live check, 403 vs 404 on transfer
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
import {
  DECISION_CONFLICT_DRAFT_MAX,
  DECISION_CONFLICT_EARLIER_MAX,
  DECISION_CONFLICT_LINE_MAX,
  zDecisionConflictFacts,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  DECISION_CONFLICT_FEATURE,
  EARLIER_MEETINGS_BATCH_SIZE,
  EARLIER_MEETINGS_MAX,
  EARLIER_MEETINGS_MAX_BATCHES,
  assertDecisionConflictVyAllowed,
  cleanDecisionLine,
  clockNow,
  collectCleanDecisionLines,
  decisionConflictFacts,
  decisionConflictStart,
  decisionConflictStatus,
  lockDecisionConflictStart,
} from '../src/decision-conflict.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000AA';
const RECORDER_ID = '00000000-0000-7000-8000-0000000001BB';
const OTHER_USER_ID = '00000000-0000-7000-8000-0000000002CC';
const SERIES_ID = '00000000-0000-7000-8000-000000000300';
const TARGET_MEETING_ID = '00000000-0000-7000-8000-000000000399';
const RUN_ID = '00000000-0000-7000-8000-000000000401';

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  series_id: string | null;
  held_at_raw: string;
  text_day: string | null;
}

interface MockEarlierRow {
  id: string;
  held_at_raw: string;
  held_on: string;
  decisions: unknown;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  meetingAfterLock?: MockMeetingRow | null;
  lockMeetingReturnsRow?: boolean;
  draftDecisions?: unknown;
  earlierBatches?: MockEarlierRow[][];
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
  runLive?: { status: 'ok'; value: { live: boolean } } | { status: 'not_installed'; module: string };
}

function createHarness(
  initial: MockDbState,
  opts: {
    userId?: string;
    now?: Date;
    omitNow?: boolean;
  } = {},
) {
  const state: MockDbState = { ...initial };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const auditCalls: unknown[] = [];
  let lockedMeeting = false;
  let earlierBatchIndex = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        events.push('lock_decision_conflict_start');
        return { rows: [] as R[] };
      }

      if (lower.includes('ctx_vy_use')) {
        events.push('vy_use');
        return { rows: [{ ok: state.vyUse ?? true }] as R[] };
      }

      if (lower.includes('global_kill_switch_on')) {
        events.push('kill_switch');
        return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
      }

      if (lower.includes('ai_budget_exhausted')) {
        events.push('ai_budget');
        return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
      }

      if (lower.includes('for no key update')) {
        events.push('lock_meeting');
        lockedMeeting = true;
        if (state.lockMeetingReturnsRow === false) {
          return { rows: [] as R[] };
        }
        const m = state.meetingAfterLock !== undefined ? state.meetingAfterLock : state.meeting;
        return { rows: m ? ([{ id: m.id }] as R[]) : ([] as R[]) };
      }

      if (lower.includes('inner join "ludy_meetings"."meeting_result"')) {
        events.push(`earlier_batch_${earlierBatchIndex}`);
        const batch = state.earlierBatches?.[earlierBatchIndex] ?? [];
        earlierBatchIndex += 1;
        return { rows: batch as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        events.push('read_draft');
        return {
          rows: state.draftDecisions === undefined ? ([] as R[]) : ([{ decisions: state.draftDecisions }] as R[]),
        };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        const m = lockedMeeting && state.meetingAfterLock !== undefined ? state.meetingAfterLock : state.meeting;
        return { rows: m ? ([m] as R[]) : ([] as R[]) };
      }

      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented in unit test');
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
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });

  const actor = { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const };
  const base = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor,
    query: async <T>(name: string) => {
      events.push(`query:${name}`);
      if (name === 'kernel.member_vy.run.live') {
        const res = state.runLive ?? { status: 'ok' as const, value: { live: false } };
        return res as { status: 'ok'; value: T } | { status: 'not_installed'; module: string };
      }
      throw new Error(`unexpected ctx.query(${name})`);
    },
    run: async <T>(name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      if (name === 'kernel.member_vy.run.start') {
        return { runId: RUN_ID } as T;
      }
      throw new Error(`unexpected ctx.run(${name})`);
    },
    audit: (detail: unknown) => {
      events.push('audit');
      auditCalls.push(detail);
    },
  };

  const ctx = (opts.omitNow ? base : { ...base, now: opts.now ?? new Date('2026-12-08T10:00:00Z') }) as unknown as CommandContext &
    QueryContext;

  return { ctx, queries, events, runCalls, auditCalls, state };
}

describe('cleanDecisionLine', () => {
  it('returns null for non-strings, empty strings, whitespace-only, and invisible control/format strings', () => {
    expect(cleanDecisionLine(null)).toBeNull();
    expect(cleanDecisionLine(undefined)).toBeNull();
    expect(cleanDecisionLine(42)).toBeNull();
    expect(cleanDecisionLine({ text: 'ok' })).toBeNull();
    expect(cleanDecisionLine('')).toBeNull();
    expect(cleanDecisionLine('   \t\r\n  ')).toBeNull();
    expect(cleanDecisionLine('\u200B\u202E\u2066\uFEFF\u0007\u2028\u2029')).toBeNull();
    expect(cleanDecisionLine('\uDFFF\uD800')).toBeNull();
  });

  it('strips control, bidi/format, lone surrogate, and line/paragraph separator characters and collapses whitespace', () => {
    expect(cleanDecisionLine('  Giá\u202Esỉ\n\ttừ\u200B100\u2028cái.\u0007\u2029 ')).toBe('Giá sỉ từ 100 cái.');
    const cleaned = cleanDecisionLine('Chốt\u2066hạn\u2069giao\u001Bngày 20\uD800');
    expect(cleaned).toBe('Chốt hạn giao ngày 20');
    expect(cleaned?.isWellFormed()).toBe(true);
    expect(cleaned).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u);
  });

  it('truncates by UTF-16 code units without splitting surrogate pairs and passes zDecisionConflictFacts', () => {
    const exactBmp = 'a'.repeat(DECISION_CONFLICT_LINE_MAX);
    expect(cleanDecisionLine(exactBmp)).toBe(exactBmp);
    expect(cleanDecisionLine(`${exactBmp}z`)).toBe(exactBmp);

    // 499 BMP chars + 1 emoji = 500 code points, 501 UTF-16 code units: must drop the emoji cleanly instead of crashing Zod.
    const boundaryOverflow = `${'a'.repeat(DECISION_CONFLICT_LINE_MAX - 1)}😀`;
    const cleanedOverflow = cleanDecisionLine(boundaryOverflow);
    expect(cleanedOverflow).toBe('a'.repeat(DECISION_CONFLICT_LINE_MAX - 1));
    expect(cleanedOverflow?.length).toBe(DECISION_CONFLICT_LINE_MAX - 1);
    expect(cleanedOverflow?.isWellFormed()).toBe(true);

    // 498 BMP chars + 1 emoji + trailing char = 501 UTF-16 units: fits 500 UTF-16 units with the emoji intact.
    const boundaryFit = `${'b'.repeat(DECISION_CONFLICT_LINE_MAX - 2)}😀x`;
    const cleanedFit = cleanDecisionLine(boundaryFit);
    expect(cleanedFit).toBe(`${'b'.repeat(DECISION_CONFLICT_LINE_MAX - 2)}😀`);
    expect(cleanedFit?.length).toBe(DECISION_CONFLICT_LINE_MAX);
    expect(cleanedFit?.isWellFormed()).toBe(true);

    // Space right before an overflowing emoji must be trimmed after truncation.
    const trailingSpaceBeforeEmoji = `${'c'.repeat(DECISION_CONFLICT_LINE_MAX - 2)} 😀`;
    const cleanedTrimmed = cleanDecisionLine(trailingSpaceBeforeEmoji);
    expect(cleanedTrimmed).toBe('c'.repeat(DECISION_CONFLICT_LINE_MAX - 2));

    // All-emoji string exceeding 500 UTF-16 units must truncate to 250 intact emojis (500 UTF-16 units).
    const manyEmojis = '🚀'.repeat(300);
    const cleanedEmojis = cleanDecisionLine(manyEmojis);
    expect(cleanedEmojis).toBe('🚀'.repeat(DECISION_CONFLICT_LINE_MAX / 2));
    expect(cleanedEmojis?.length).toBe(DECISION_CONFLICT_LINE_MAX);
    expect(cleanedEmojis?.isWellFormed()).toBe(true);

    // Every cleaned result must satisfy zDecisionConflictFacts without throwing ZodError.
    const meetingId = '00000000-0000-4000-8000-000000000001';
    for (const line of [cleanedOverflow, cleanedFit, cleanedTrimmed, cleanedEmojis]) {
      expect(line).not.toBeNull();
      const parsed = zDecisionConflictFacts.parse({
        draft: [line],
        earlier: [{ meetingId, heldOn: '2026-11-20', text: line }],
      });
      expect(parsed.draft).toEqual([line]);
      expect(parsed.earlier[0]?.text).toBe(line);
    }
  });
});

describe('collectCleanDecisionLines (#10524)', () => {
  it('returns empty array for malformed non-array inputs or non-positive/non-finite limits', () => {
    expect(collectCleanDecisionLines(null, 5)).toEqual([]);
    expect(collectCleanDecisionLines(undefined, 5)).toEqual([]);
    expect(collectCleanDecisionLines({ a: 'Giá sỉ' }, 5)).toEqual([]);
    expect(collectCleanDecisionLines('Giá sỉ', 5)).toEqual([]);
    expect(collectCleanDecisionLines(123, 5)).toEqual([]);
    expect(collectCleanDecisionLines(['Giá sỉ'], 0)).toEqual([]);
    expect(collectCleanDecisionLines(['Giá sỉ'], -3)).toEqual([]);
    expect(collectCleanDecisionLines(['Giá sỉ'], Number.NaN)).toEqual([]);
    expect(collectCleanDecisionLines(['Giá sỉ'], Number.POSITIVE_INFINITY)).toEqual([]);
  });

  it('filters invisible/control/non-string items and stops scanning once max lines are collected', () => {
    const raw = [null, '\u200B\u202E\uFEFF', '  Dòng 1  ', 42, 'Dòng\u200B2', 'Dòng 3', 'Dòng 4'];
    const accessed: number[] = [];
    const tracked = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) accessed.push(Number(prop));
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(collectCleanDecisionLines(tracked, 2.9)).toEqual(['Dòng 1', 'Dòng 2']);
    // Must stop at index 4 without reading index 5 or 6.
    expect(accessed).toEqual([0, 1, 2, 3, 4]);
  });
});

describe('assertDecisionConflictVyAllowed (#10524)', () => {
  it('allows null and maps each Vy refusal fail-closed to its exact DomainError code and HTTP status', () => {
    expect(() => assertDecisionConflictVyAllowed(null)).not.toThrow();

    const cases: Array<{ reason: unknown; code: string; status: number }> = [
      { reason: 'off', code: 'SUMMARY_OFF', status: 422 },
      { reason: 'forbidden', code: 'VY_NOT_ALLOWED', status: 403 },
      { reason: 'paused', code: 'AI_BUDGET_EXHAUSTED', status: 422 },
      { reason: 'budget', code: 'AI_BUDGET_EXHAUSTED', status: 422 },
      { reason: 'unknown_future_reason', code: 'SUMMARY_OFF', status: 422 },
    ];
    for (const tc of cases) {
      let caught: unknown;
      try {
        assertDecisionConflictVyAllowed(tc.reason as Parameters<typeof assertDecisionConflictVyAllowed>[0]);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe(tc.code);
      expect((caught as DomainError).status).toBe(tc.status);
    }
  });
});

describe('clockNow (#10524)', () => {
  it('honors valid ctx.now and falls back to wall clock when absent or invalid', () => {
    const fixed = new Date('2026-12-08T17:30:00Z');
    const h = createHarness({ meeting: null }, { now: fixed });
    expect(clockNow(h.ctx)).toBe(fixed);

    const invalid = createHarness({ meeting: null }, { now: new Date('not-a-date') });
    expect(Number.isNaN(clockNow(invalid.ctx).getTime())).toBe(false);

    const omitted = createHarness({ meeting: null }, { omitNow: true });
    expect(clockNow(omitted.ctx)).toBeInstanceOf(Date);
  });
});

describe('decisionConflictFacts hardened handler (#10524)', () => {
  beforeEach(() => setSummaryEnabled(true));
  afterEach(() => setSummaryEnabled(false));

  const validMeeting: MockMeetingRow = {
    id: TARGET_MEETING_ID,
    recorder_user_id: RECORDER_ID,
    series_id: SERIES_ID,
    held_at_raw: '2026-12-08 03:00:00+00',
    text_day: '2026-12-09',
  };

  it('enforces Vy gates before reading draft or earlier series rows and uses a single meeting query', async () => {
    // AI off
    setSummaryEnabled(false);
    const offH = createHarness({ meeting: validMeeting, draftDecisions: ['Giá sỉ 100 cái'] });
    await expect(decisionConflictFacts.handler(offH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    expect(offH.events).toEqual(['read_meeting']);

    // vy.use denied
    setSummaryEnabled(true);
    const forbidH = createHarness({ meeting: validMeeting, vyUse: false, draftDecisions: ['Giá sỉ 100 cái'] });
    await expect(decisionConflictFacts.handler(forbidH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'VY_NOT_ALLOWED',
      status: 403,
    });
    expect(forbidH.events).toEqual(['read_meeting', 'vy_use']);

    // kill switch paused
    const pausedH = createHarness({ meeting: validMeeting, killSwitch: true, draftDecisions: ['Giá sỉ 100 cái'] });
    await expect(decisionConflictFacts.handler(pausedH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(pausedH.events).toEqual(['read_meeting', 'vy_use', 'kill_switch']);

    // budget exhausted
    const budgetH = createHarness({ meeting: validMeeting, budgetExhausted: true, draftDecisions: ['Giá sỉ 100 cái'] });
    await expect(decisionConflictFacts.handler(budgetH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budgetH.events).toEqual(['read_meeting', 'vy_use', 'kill_switch', 'ai_budget']);

    // non-recorder refused before vyReason
    const otherH = createHarness({ meeting: validMeeting }, { userId: OTHER_USER_ID });
    await expect(decisionConflictFacts.handler(otherH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(otherH.events).toEqual(['read_meeting']);
  });

  it('honors deterministic ctx.now at Vietnam midnight retention boundary for both target and earlier meetings', async () => {
    // 2026-12-08T17:30:00Z = 2026-12-09 00:30 VN time -> text_day '2026-12-09' is expired (<= '2026-12-09').
    const expiredH = createHarness(
      { meeting: validMeeting, draftDecisions: ['Giá sỉ 100 cái'] },
      { now: new Date('2026-12-08T17:30:00Z') },
    );
    await expect(decisionConflictFacts.handler(expiredH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    await expect(decisionConflictStatus.handler(expiredH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });

    // 2026-12-08T16:30:00Z = 2026-12-08 23:30 VN time -> text_day '2026-12-09' is still live (> '2026-12-08').
    const liveH = createHarness(
      {
        meeting: validMeeting,
        draftDecisions: ['Giá sỉ 100 cái'],
        earlierBatches: [
          [
            {
              id: '00000000-0000-7000-8000-000000000310',
              held_at_raw: '2026-12-01 03:00:00+00',
              held_on: '2026-12-01',
              decisions: ['Giá sỉ 50 cái'],
            },
          ],
        ],
      },
      { now: new Date('2026-12-08T16:30:00Z') },
    );
    const facts = await decisionConflictFacts.handler(liveH.ctx, { meetingId: TARGET_MEETING_ID });
    expect(facts.draft).toEqual(['Giá sỉ 100 cái']);
    expect(facts.earlier).toEqual([
      { meetingId: '00000000-0000-7000-8000-000000000310', heldOn: '2026-12-01', text: 'Giá sỉ 50 cái' },
    ]);
    // Exactly one read of ludy_meetings.meeting (no duplicate read).
    expect(liveH.events.filter((e) => e === 'read_meeting')).toHaveLength(1);
    const earlierQuery = liveH.queries.find((q) => q.sql.toLowerCase().includes('inner join "ludy_meetings"."meeting_result"'));
    expect(earlierQuery).toBeDefined();
    expect(earlierQuery?.parameters).toContain('2026-12-08');
    // Guards jsonb_typeof inside CASE WHEN before array operations.
    expect(earlierQuery?.sql).toMatch(/CASE[\s\S]*pg_catalog\.jsonb_typeof\(r\.decisions\)\s*=\s*'array'[\s\S]*jsonb_array_length/);
  });

  it('paginates keyset batches past invisible-character-only meetings without starving EARLIER_MEETINGS_MAX and enforces upper scan cap', async () => {
    // Batch 0: 16 meetings with only zero-width/bidi decisions (pass SQL POSIX space check, clean to empty in JS).
    const batch0: MockEarlierRow[] = Array.from({ length: EARLIER_MEETINGS_BATCH_SIZE }, (_, idx) => ({
      id: `00000000-0000-7000-8000-0000000010${String(idx).padStart(2, '0')}`,
      held_at_raw: `2026-11-${String(25 - idx).padStart(2, '0')} 03:00:00+00`,
      held_on: `2026-11-${String(25 - idx).padStart(2, '0')}`,
      decisions: ['\u200B\u202E\uFEFF', '\u2066\u2069'],
    }));
    // Batch 1: 9 valid older meetings (only 8 should be kept per EARLIER_MEETINGS_MAX).
    const batch1: MockEarlierRow[] = Array.from({ length: EARLIER_MEETINGS_MAX + 1 }, (_, idx) => ({
      id: `00000000-0000-7000-8000-0000000020${String(idx).padStart(2, '0')}`,
      held_at_raw: `2026-10-${String(20 - idx).padStart(2, '0')} 03:00:00+00`,
      held_on: `2026-10-${String(20 - idx).padStart(2, '0')}`,
      decisions: [`Quyết định hợp lệ ${idx + 1}`],
    }));

    const h = createHarness({
      meeting: validMeeting,
      draftDecisions: Array.from({ length: DECISION_CONFLICT_DRAFT_MAX + 5 }, (_, i) => `Nháp ${i + 1}`),
      earlierBatches: [batch0, batch1],
    });
    const res = await decisionConflictFacts.handler(h.ctx, { meetingId: TARGET_MEETING_ID });
    expect(res.draft).toHaveLength(DECISION_CONFLICT_DRAFT_MAX);
    expect(res.earlier).toHaveLength(EARLIER_MEETINGS_MAX);
    expect(res.earlier[0]?.text).toBe('Quyết định hợp lệ 1');
    expect(res.earlier[EARLIER_MEETINGS_MAX - 1]?.text).toBe(`Quyết định hợp lệ ${EARLIER_MEETINGS_MAX}`);

    // Verify batch 1 advanced keyset cursor to the last row of batch 0.
    const earlierQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('inner join "ludy_meetings"."meeting_result"'));
    expect(earlierQueries).toHaveLength(2);
    const lastBatch0 = batch0[batch0.length - 1];
    expect(lastBatch0).toBeDefined();
    expect(earlierQueries[1]?.parameters).toContain(lastBatch0?.held_at_raw);
    expect(earlierQueries[1]?.parameters).toContain(lastBatch0?.id);

    // Upper scan cap: even if every batch is full of invisible-only rows, scanning stops at EARLIER_MEETINGS_MAX_BATCHES.
    const fullInvisibleBatches = Array.from({ length: EARLIER_MEETINGS_MAX_BATCHES + 3 }, (_, b) =>
      Array.from({ length: EARLIER_MEETINGS_BATCH_SIZE }, (_, idx) => ({
        id: `00000000-0000-7000-8000-000000${String(b).padStart(2, '0')}00${String(idx).padStart(2, '0')}`,
        held_at_raw: '2026-11-01 03:00:00+00',
        held_on: '2026-11-01',
        decisions: ['\u200B'],
      })),
    );
    const cappedH = createHarness({
      meeting: validMeeting,
      draftDecisions: ['Nháp 1'],
      earlierBatches: fullInvisibleBatches,
    });
    const cappedRes = await decisionConflictFacts.handler(cappedH.ctx, { meetingId: TARGET_MEETING_ID });
    expect(cappedRes.earlier).toEqual([]);
    const cappedEarlierQueries = cappedH.queries.filter((q) =>
      q.sql.toLowerCase().includes('inner join "ludy_meetings"."meeting_result"'),
    );
    expect(cappedEarlierQueries).toHaveLength(EARLIER_MEETINGS_MAX_BATCHES);

    // Line cap: stops once DECISION_CONFLICT_EARLIER_MAX lines are collected without scanning further batches.
    const denseRow: MockEarlierRow = {
      id: '00000000-0000-7000-8000-000000003001',
      held_at_raw: '2026-11-01 03:00:00+00',
      held_on: '2026-11-01',
      decisions: Array.from({ length: DECISION_CONFLICT_EARLIER_MAX + 10 }, (_, i) => `Dòng cũ ${i + 1}`),
    };
    const denseH = createHarness({
      meeting: validMeeting,
      draftDecisions: ['Nháp 1'],
      earlierBatches: [[denseRow], batch1],
    });
    const denseRes = await decisionConflictFacts.handler(denseH.ctx, { meetingId: TARGET_MEETING_ID });
    expect(denseRes.earlier).toHaveLength(DECISION_CONFLICT_EARLIER_MAX);
    expect(denseH.events.filter((e) => e.startsWith('earlier_batch_'))).toHaveLength(1);
  });
});

describe('decisionConflictStart serialized handler (#10524)', () => {
  beforeEach(() => setSummaryEnabled(true));
  afterEach(() => setSummaryEnabled(false));

  const validMeeting: MockMeetingRow = {
    id: TARGET_MEETING_ID,
    recorder_user_id: RECORDER_ID,
    series_id: SERIES_ID,
    held_at_raw: '2026-12-08 03:00:00+00',
    text_day: '2026-12-20',
  };

  it('acquires per-(org, user) advisory lock before lockMeeting, re-validates under lock, checks run.live, and starts run', async () => {
    const h = createHarness({ meeting: validMeeting });
    const res = await decisionConflictStart.handler(h.ctx, { meetingId: TARGET_MEETING_ID });
    expect(res).toEqual({ meetingId: TARGET_MEETING_ID, runId: RUN_ID });
    expect(h.events).toEqual([
      'read_meeting',
      'lock_decision_conflict_start',
      'lock_meeting',
      'read_meeting',
      'vy_use',
      'kill_switch',
      'ai_budget',
      'query:kernel.member_vy.run.live',
      'run:kernel.member_vy.run.start',
      'audit',
    ]);
    expect(h.runCalls).toHaveLength(1);
    expect(h.auditCalls).toEqual([{ meetingId: TARGET_MEETING_ID, runId: RUN_ID }]);

    // Verify lowercased org+user key on lockDecisionConflictStart.
    const lockQuery = h.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
    expect(lockQuery?.parameters).toContain(`${DECISION_CONFLICT_FEATURE}:${ORG_ID.toLowerCase()}:${RECORDER_ID.toLowerCase()}`);

    // Direct helper test.
    const h2 = createHarness({ meeting: null });
    await lockDecisionConflictStart(h2.ctx.trx, ORG_ID, RECORDER_ID);
    expect(h2.queries[0]?.parameters).toContain(`${DECISION_CONFLICT_FEATURE}:${ORG_ID.toLowerCase()}:${RECORDER_ID.toLowerCase()}`);
  });

  it('rejects non-recorder before taking any lock', async () => {
    const h = createHarness({ meeting: validMeeting }, { userId: OTHER_USER_ID });
    await expect(decisionConflictStart.handler(h.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(h.events).toEqual(['read_meeting']);
    expect(h.runCalls).toHaveLength(0);
  });

  it('rejects with 409 VY_RUN_BUSY when a live run exists or run.live is unavailable without calling run.start', async () => {
    const busyH = createHarness({ meeting: validMeeting, runLive: { status: 'ok', value: { live: true } } });
    await expect(decisionConflictStart.handler(busyH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(busyH.runCalls).toHaveLength(0);

    const notInstalledH = createHarness({
      meeting: validMeeting,
      runLive: { status: 'not_installed', module: 'kernel' },
    });
    await expect(decisionConflictStart.handler(notInstalledH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'VY_RUN_BUSY',
      status: 409,
    });
    expect(notInstalledH.runCalls).toHaveLength(0);
  });

  it('distinguishes concurrent recorder transfer (403) from concurrent deletion or retention expiry (404) under lock', async () => {
    // Concurrent recorder transfer: lockMeeting returns 0 rows due to meeting_update RLS, but meeting is still readable with new recorder.
    const transferH = createHarness({
      meeting: validMeeting,
      lockMeetingReturnsRow: false,
      meetingAfterLock: { ...validMeeting, recorder_user_id: OTHER_USER_ID },
    });
    await expect(decisionConflictStart.handler(transferH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(transferH.runCalls).toHaveLength(0);

    // Concurrent deletion: lockMeeting returns 0 rows and post-lock read returns null -> 404.
    const deletedH = createHarness({
      meeting: validMeeting,
      lockMeetingReturnsRow: false,
      meetingAfterLock: null,
    });
    await expect(decisionConflictStart.handler(deletedH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(deletedH.runCalls).toHaveLength(0);

    // Concurrent retention expiry under lock -> 404.
    const expiredUnderLockH = createHarness(
      {
        meeting: validMeeting,
        meetingAfterLock: { ...validMeeting, text_day: '2026-12-08' },
      },
      { now: new Date('2026-12-08T10:00:00Z') },
    );
    await expect(decisionConflictStart.handler(expiredUnderLockH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'MEETING_NOT_FOUND',
      status: 404,
    });
    expect(expiredUnderLockH.runCalls).toHaveLength(0);
  });

  it('enforces Vy gates under lock before calling run.live or run.start', async () => {
    setSummaryEnabled(false);
    const offH = createHarness({ meeting: validMeeting });
    await expect(decisionConflictStart.handler(offH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'SUMMARY_OFF',
      status: 422,
    });
    expect(offH.runCalls).toHaveLength(0);

    setSummaryEnabled(true);
    const budgetH = createHarness({ meeting: validMeeting, budgetExhausted: true });
    await expect(decisionConflictStart.handler(budgetH.ctx, { meetingId: TARGET_MEETING_ID })).rejects.toMatchObject({
      code: 'AI_BUDGET_EXHAUSTED',
      status: 422,
    });
    expect(budgetH.runCalls).toHaveLength(0);
  });
});
