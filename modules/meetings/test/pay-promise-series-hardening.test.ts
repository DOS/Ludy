// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/pay-promise.ts and modules/meetings/src/series.ts (#11469):
//   1. Deterministic server clock (clockNow(ctx) from ./transcript.ts) across UTC+7 midnight boundaries
//   2. Serialized payPromiseStart advisory lock + pre/post-lock meeting/retention/recorder/Vy gates + MCP actor refusal
//   3. Case-insensitive UUID joins, safe non-negative integer openCount, partial-view/NOT_FOUND degradation,
//      sequential customer_collection.get reads, Unicode/BiDi hygiene, and payPromiseCheck short-circuit
//   4. SQL-bounded readOpenItems (ROW_NUMBER() <= SERIES_ITEMS_MAX + 1), seriesSet post-lock recorder/retention checks,
//      finite timestamp validation, and seriesNudge invalid startsAt / lowercase dedupe key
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
import type { Database, MemberRole } from '@ludy/db';
import {
  PAY_PROMISE_LINES_MAX,
  PAY_PROMISE_PAUSE_MAX_DAYS,
  SERIES_ITEMS_MAX,
  SERIES_TASK_STATUSES,
  SIGNAL_PARTIAL_VIEW_CODE,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  PAY_PROMISE_FEATURE,
  PAY_PROMISE_START_LOCK_PREFIX,
  assertPayPromiseVyAllowed,
  payPromiseCheck,
  payPromiseFacts,
  payPromiseStart,
  payPromiseStartLockKey,
  payPromiseStatus,
  requireDirectPayPromiseUser,
} from '../src/pay-promise.ts';
import { dayAfter, vnDay } from '../src/retention.ts';
import {
  SERIES_ITEMS_SQL_BOUND,
  openItemsOfBatch,
  previousMeetingOf,
  seriesCardItemsOf,
  seriesNudge,
  seriesOpenItems,
  seriesSet,
} from '../src/series.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const MEETING_ID = '00000000-0000-4000-8000-000000000301';
const EARLIER_MEETING_ID = '00000000-0000-4000-8000-000000000201';
const SERIES_ID = '00000000-0000-4000-8000-000000000401';
const PARTY_A = '00000000-0000-4000-8000-000000000501';
const PARTY_B = '00000000-0000-4000-8000-000000000502';
const ITEM_A = '00000000-0000-4000-8000-000000000601';
const RUN_ID = '00000000-0000-7000-8000-000000000901';

// 17:30Z on 2026-12-20 is 00:30 on 2026-12-21 in Vietnam (UTC+7).
const VN_AFTER_MIDNIGHT = new Date('2026-12-20T17:30:00.000Z');
// 16:30Z on 2026-12-20 is 23:30 on 2026-12-20 in Vietnam (UTC+7).
const VN_BEFORE_MIDNIGHT = new Date('2026-12-20T16:30:00.000Z');

interface MockPayPromiseState {
  openMeetingRow?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  meetingDetailsRow?: { started_at: Date | string | null; created_at: Date | string | null; language: string } | null;
  publishedDecisions?: unknown;
  publishedItems?: Array<{ id: string; title: string; when_drafted: string | null }>;
  linkedParties?: Array<{ kept_id: string; kept_name: string }>;
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

interface HarnessOpts {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: MemberRole | null;
  now?: Date | undefined;
  onAdvisoryLock?: () => void;
  queryHandler?: (name: string, input: unknown) => Promise<Lookup<unknown>>;
}

function createPayPromiseHarness(state: MockPayPromiseState = {}, opts: HarnessOpts = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      await Promise.resolve();
      return await fn();
    } finally {
      inFlight -= 1;
    }
  };

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> =>
      track(async () => {
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ');

        if (normalized.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          opts.onAdvisoryLock?.();
          return { rows: [] as R[] };
        }
        if (normalized.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyUse ?? true }] as R[] };
        }
        if (normalized.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
        }
        if (normalized.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting_link')) {
          events.push('select_linked_parties');
          return { rows: (state.linkedParties ?? []) as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting_result')) {
          events.push('select_result');
          if (state.publishedDecisions === undefined) return { rows: [] as R[] };
          return { rows: [{ decisions: state.publishedDecisions }] as R[] };
        }
        if (normalized.includes('from ludy_meetings.action_item')) {
          events.push('select_items');
          return { rows: (state.publishedItems ?? []) as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('text_retention_date')) {
          events.push('open_meeting');
          const row =
            state.openMeetingRow === undefined
              ? { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }
              : state.openMeetingRow;
          return { rows: (row ? [row] : []) as R[] };
        }
        if (normalized.includes('from ludy_meetings.meeting') && normalized.includes('started_at')) {
          events.push('select_meeting_details');
          const row =
            state.meetingDetailsRow === undefined
              ? { started_at: '2026-12-20T05:00:00.000Z', created_at: '2026-12-20T05:00:00.000Z', language: 'vi' }
              : state.meetingDetailsRow;
          return { rows: (row ? [row] : []) as R[] };
        }
        return { rows: [] as R[] };
      }),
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: opts.role === undefined ? ('member' as const) : opts.role,
    trx,
    query: async <O = unknown>(name: string, input: unknown): Promise<Lookup<O>> =>
      track(async () => {
        events.push(`query:${name}`);
        queryCalls.push({ name, input });
        if (opts.queryHandler) return (await opts.queryHandler(name, input)) as Lookup<O>;
        return { status: 'not_installed' as const, module: name.split('.')[0] ?? 'unknown' };
      }),
    run: async <O = unknown>(name: string, input: unknown): Promise<O> => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      return { runId: RUN_ID } as O;
    },
    audit: (facts: Record<string, unknown>) => {
      events.push('audit');
      audits.push(facts);
    },
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    trx,
    queries,
    events,
    runCalls,
    queryCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

function createQueuedDbHarness(
  responses: unknown[][],
  opts: {
    orgId?: string;
    actor?: QueryContext['actor'];
    now?: Date | undefined;
    runHandler?: (name: string, input: unknown) => Promise<unknown>;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  const queue = [...responses];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        return { rows: (queue.shift() ?? []) as R[] };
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
  const actor: QueryContext['actor'] = opts.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor,
    role: 'member' as const,
    trx,
    query: async () => ({ status: 'not_installed' as const, module: 'kernel' }),
    run: async <O = unknown>(name: string, input: unknown): Promise<O> => {
      runCalls.push({ name, input });
      if (opts.runHandler) return (await opts.runHandler(name, input)) as O;
      return { sent: 1 } as O;
    },
    audit: (facts: Record<string, unknown>) => {
      audits.push(facts);
    },
    reviserOf: () => null,
    agent: null,
  };
  if (opts.now !== undefined) {
    baseCtx.now = opts.now;
  }

  return {
    trx,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
    queries,
    runCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
  };
}

function rejectedDirectActors(): QueryContext['actor'][] {
  const mcpActor = {
    type: 'user' as const,
    userId: RECORDER_ID,
    aal: 'aal1' as const,
    mcp: {
      grantId: '00000000-0000-7000-8000-000000000777',
      clientId: '00000000-0000-7000-8000-000000000778',
      kind: 'member' as const,
      scopes: ['meetings:read'],
    },
  } as unknown as QueryContext['actor'];

  return [
    mcpActor,
    { type: 'agent', agentId: '00000000-0000-7000-8000-000000000881', runId: '00000000-0000-7000-8000-000000000882' },
    { type: 'system', component: 'worker' },
    { type: 'user', userId: '', aal: 'aal1' },
    { type: 'user', userId: '   \t  ', aal: 'aal1' },
  ];
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('meetings pay-promise and series hardening (#11469)', () => {
  describe('1. pay-promise.ts deterministic clock across UTC+7 midnight', () => {
    it('honors ctx.now for text retention expiry, today, maxDay, and fallback meetingDay on invalid timestamps', async () => {
      // text_retention_date = '2026-12-21': expired at 2026-12-20T17:30Z (2026-12-21 VN), active at 2026-12-20T16:30Z (2026-12-20 VN).
      const expiredHarness = createPayPromiseHarness(
        { openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' } },
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(payPromiseCheck.handler(expiredHarness.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      await expect(payPromiseStatus.handler(expiredHarness.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      const activePromiseDay = dayAfter(VN_BEFORE_MIDNIGHT, PAY_PROMISE_PAUSE_MAX_DAYS);
      const activeHarness = createPayPromiseHarness(
        {
          openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' },
          meetingDetailsRow: { started_at: 'not-a-valid-date', created_at: 'still-invalid', language: 'vi' },
          publishedDecisions: [`Khách hẹn thanh toán vào ${activePromiseDay}`],
          linkedParties: [{ kept_id: PARTY_A, kept_name: 'Công ty Hoa Mai' }],
        },
        {
          now: VN_BEFORE_MIDNIGHT,
          queryHandler: async (name) => {
            if (name === 'finance.party.invoice_summary') {
              return { status: 'ok', value: { items: [{ partyId: PARTY_A, overdueAmount: '1500000', openCount: 2 }] } };
            }
            if (name === 'finance.customer_collection.get') {
              return { status: 'ok', value: { partyId: PARTY_A, pausedUntil: null } };
            }
            return { status: 'not_installed', module: 'finance' };
          },
        },
      );

      const checkOut = await payPromiseCheck.handler(activeHarness.queryCtx, { meetingId: MEETING_ID });
      expect(checkOut.proposal?.promisedOn).toBe(activePromiseDay);

      const factsOut = await payPromiseFacts.handler(activeHarness.queryCtx, { meetingId: MEETING_ID });
      expect(factsOut.today).toBe('2026-12-20');
      expect(factsOut.maxDay).toBe(activePromiseDay);
      expect(factsOut.meetingDay).toBe('2026-12-20');
      expect(factsOut.overdueInvoiceCount).toBe(2);

      // Same meeting checked after UTC+7 midnight sees VN today = 2026-12-21 and maxDay = 2026-12-21 + 730d.
      const afterMidnightHarness = createPayPromiseHarness(
        {
          openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' },
          meetingDetailsRow: { started_at: null, created_at: null, language: 'vi' },
          publishedDecisions: [],
        },
        { now: VN_AFTER_MIDNIGHT },
      );
      const afterFacts = await payPromiseFacts.handler(afterMidnightHarness.queryCtx, { meetingId: MEETING_ID });
      expect(afterFacts.today).toBe('2026-12-21');
      expect(afterFacts.meetingDay).toBe('2026-12-21');
      expect(afterFacts.maxDay).toBe(dayAfter(VN_AFTER_MIDNIGHT, PAY_PROMISE_PAUSE_MAX_DAYS));
    });
  });

  describe('2. payPromiseStatus & payPromiseStart MCP refusal, advisory lock, and pre/post-lock gates', () => {
    it('rejects delegated MCP, agent, system, and blank-userId actors before any DB query or lock', async () => {
      for (const actor of rejectedDirectActors()) {
        expect(() => requireDirectPayPromiseUser(actor)).toThrowError(DomainError);
        const hStatus = createPayPromiseHarness({}, { actor });
        await expect(payPromiseStatus.handler(hStatus.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStatus.queries).toHaveLength(0);

        const hStart = createPayPromiseHarness({}, { actor });
        await expect(payPromiseStart.handler(hStart.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          status: 403,
        });
        expect(hStart.queries).toHaveLength(0);
        expect(hStart.runCalls).toHaveLength(0);
      }
    });

    it('returns enabled:false reason:off in payPromiseStatus when summary is disabled, even for non-recorders', async () => {
      setSummaryEnabled(false);
      const h = createPayPromiseHarness(
        { openMeetingRow: { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: null } },
        { now: VN_BEFORE_MIDNIGHT },
      );
      const status = await payPromiseStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(status).toEqual({ meetingId: MEETING_ID, enabled: false, reason: 'off' });

      setSummaryEnabled(true);
      const statusEnabled = await payPromiseStatus.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(statusEnabled).toEqual({ meetingId: MEETING_ID, enabled: false, reason: 'not_recorder' });
    });

    it('canonicalizes case-folded lock keys and maps every vyReason refusal to registered DomainError codes', () => {
      expect(payPromiseStartLockKey(`  ${ORG_ID.toUpperCase()} `, ` ${MEETING_ID.toUpperCase()}  `)).toBe(
        `${PAY_PROMISE_START_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}`,
      );
      expect(() => assertPayPromiseVyAllowed(null)).not.toThrow();
      expect(() => assertPayPromiseVyAllowed('off')).toThrowError(expect.objectContaining({ code: 'SUMMARY_OFF', status: 422 }));
      expect(() => assertPayPromiseVyAllowed('forbidden')).toThrowError(expect.objectContaining({ code: 'VY_NOT_ALLOWED', status: 403 }));
      expect(() => assertPayPromiseVyAllowed('paused')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
      expect(() => assertPayPromiseVyAllowed('budget')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
    });

    it('pre-gates off/forbidden/paused/budget before taking the advisory lock', async () => {
      // 1. Deployment off -> SUMMARY_OFF before any query or lock.
      setSummaryEnabled(false);
      const hOff = createPayPromiseHarness({}, { now: VN_BEFORE_MIDNIGHT });
      await expect(payPromiseStart.handler(hOff.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'SUMMARY_OFF',
        status: 422,
      });
      expect(hOff.events).not.toContain('advisory_lock');
      expect(hOff.queries).toHaveLength(0);

      // 2. vy.use forbidden -> VY_NOT_ALLOWED before lock.
      setSummaryEnabled(true);
      const hForbidden = createPayPromiseHarness({ vyUse: false }, { now: VN_BEFORE_MIDNIGHT });
      await expect(payPromiseStart.handler(hForbidden.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'VY_NOT_ALLOWED',
        status: 403,
      });
      expect(hForbidden.events).not.toContain('advisory_lock');

      // 3. Kill switch paused -> AI_BUDGET_EXHAUSTED before lock.
      const hPaused = createPayPromiseHarness({ killSwitch: true }, { now: VN_BEFORE_MIDNIGHT });
      await expect(payPromiseStart.handler(hPaused.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
      expect(hPaused.events).not.toContain('advisory_lock');

      // 4. Budget exhausted -> AI_BUDGET_EXHAUSTED before lock.
      const hBudget = createPayPromiseHarness({ budgetExhausted: true }, { now: VN_BEFORE_MIDNIGHT });
      await expect(payPromiseStart.handler(hBudget.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
      expect(hBudget.events).not.toContain('advisory_lock');
    });

    it('re-verifies meeting existence, text retention expiry, recorder ownership, and vyReason under advisory lock', async () => {
      // Case A: meeting deleted while waiting on lock.
      const stateDeleted: MockPayPromiseState = {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      };
      const hDeleted = createPayPromiseHarness(stateDeleted, {
        now: VN_AFTER_MIDNIGHT,
        onAdvisoryLock: () => {
          stateDeleted.openMeetingRow = null;
        },
      });
      await expect(payPromiseStart.handler(hDeleted.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(hDeleted.events).toContain('advisory_lock');
      expect(hDeleted.runCalls).toHaveLength(0);

      // Case B: text_retention_date expires vs vnDay(clockNow(ctx)) under lock.
      const stateExpired: MockPayPromiseState = {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      };
      const hExpired = createPayPromiseHarness(stateExpired, {
        now: VN_AFTER_MIDNIGHT,
        onAdvisoryLock: () => {
          stateExpired.openMeetingRow = { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' };
        },
      });
      await expect(payPromiseStart.handler(hExpired.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(hExpired.runCalls).toHaveLength(0);

      // Case C: recorder transferred while waiting on lock.
      const stateTransferred: MockPayPromiseState = {
        openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null },
      };
      const hTransferred = createPayPromiseHarness(stateTransferred, {
        now: VN_AFTER_MIDNIGHT,
        onAdvisoryLock: () => {
          stateTransferred.openMeetingRow = { id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: null };
        },
      });
      await expect(payPromiseStart.handler(hTransferred.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(hTransferred.runCalls).toHaveLength(0);

      // Case D: budget exhausted while waiting on lock.
      const stateSpent: MockPayPromiseState = { budgetExhausted: false };
      const hSpent = createPayPromiseHarness(stateSpent, {
        now: VN_AFTER_MIDNIGHT,
        onAdvisoryLock: () => {
          stateSpent.budgetExhausted = true;
        },
      });
      await expect(payPromiseStart.handler(hSpent.commandCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'AI_BUDGET_EXHAUSTED',
        status: 422,
      });
      expect(hSpent.runCalls).toHaveLength(0);

      // Case E: happy path uses case-folded lock key, stays strictly sequential, and audits IDs only.
      const hOk = createPayPromiseHarness(
        { openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID.toUpperCase(), text_day: '2026-12-22' } },
        { orgId: ORG_ID.toUpperCase(), now: VN_AFTER_MIDNIGHT },
      );
      const started = await payPromiseStart.handler(hOk.commandCtx, { meetingId: MEETING_ID.toUpperCase() });
      expect(started).toEqual({ meetingId: MEETING_ID.toUpperCase(), runId: RUN_ID });
      const lockQuery = hOk.queries.find((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
      expect(lockQuery?.parameters).toEqual([`${PAY_PROMISE_START_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}`]);
      expect(hOk.runCalls).toEqual([
        {
          name: 'kernel.member_vy.run.start',
          input: expect.objectContaining({ feature: PAY_PROMISE_FEATURE, subjectType: PAY_PROMISE_FEATURE }),
        },
      ]);
      expect(hOk.audits).toEqual([{ meetingId: MEETING_ID.toUpperCase(), runId: RUN_ID }]);
      expect(hOk.getMaxInFlight()).toBe(1);
    });
  });

  describe('3. Safe overdue-party joins, partial-view degradation, Unicode hygiene, and short-circuit', () => {
    it('joins mixed-case UUIDs, validates openCount, degrades NOT_FOUND/SIGNAL_PARTIAL_VIEW sequentially, and cleans Unicode before PAY_PROMISE_LINES_MAX', async () => {
      const promiseDay = dayAfter(VN_BEFORE_MIDNIGHT, 5);
      // 45 invisible-only decisions + 1 dirty NFD Vietnamese decision at index 45.
      const invisibleDecisions = Array.from({ length: PAY_PROMISE_LINES_MAX + 5 }, (_, idx) =>
        idx % 2 === 0 ? '\u200b\u202e\ufeff\u0000' : '\u2066\u034f\ud800\t\n',
      );
      const dirtyDecision = `\u202e\u200bKha\u0301ch he\u0323n thanh toa\u0301n va\u0300o ${promiseDay}\u2069\u0000`;
      const h = createPayPromiseHarness(
        {
          openMeetingRow: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null },
          meetingDetailsRow: { started_at: VN_BEFORE_MIDNIGHT, created_at: VN_BEFORE_MIDNIGHT, language: 'vi' },
          publishedDecisions: [...invisibleDecisions, dirtyDecision],
          publishedItems: [
            { id: '00000000-0000-4000-8000-000000000600', title: '\u200b\u202e\ufeff', when_drafted: '' },
            { id: ITEM_A, title: '\u0000Theo do\u0303i xa\u0301c nha\u0323\u0302n\u200d', when_drafted: `\u200b${promiseDay}\u202e` },
          ],
          linkedParties: [
            { kept_id: '00000000-0000-4000-8000-000000000500', kept_name: '\u200b\u202e\ufeff\u0000' },
            { kept_id: PARTY_A.toUpperCase(), kept_name: '\u202eCo\u0302ng ty Hoa Mai\u200b' },
            { kept_id: PARTY_B, kept_name: 'Công ty An Phát' },
          ],
        },
        {
          now: VN_BEFORE_MIDNIGHT,
          queryHandler: async (name, input) => {
            if (name === 'finance.party.invoice_summary') {
              return {
                status: 'ok',
                value: {
                  items: [
                    // Lowercase partyId matching uppercase kept_id; valid integer openCount = 3.
                    { partyId: PARTY_A.toLowerCase(), overdueAmount: '1200000', openCount: 3 },
                    // Uppercase partyId matching lowercase kept_id; malformed openCount = NaN degrades to 0.
                    { partyId: PARTY_B.toUpperCase(), overdueAmount: '900000', openCount: Number.NaN },
                  ],
                },
              };
            }
            if (name === 'finance.customer_collection.get') {
              const req = input as { partyId: string };
              if (req.partyId.toLowerCase() === PARTY_A) {
                throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'Partial legal entity scope');
              }
              throw new DomainError('NOT_FOUND', 404, 'No collection settings row');
            }
            return { status: 'not_installed', module: 'finance' };
          },
        },
      );

      const facts = await payPromiseFacts.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(facts.overdueInvoiceCount).toBe(3);
      expect(facts.parties).toEqual([
        { partyId: PARTY_A.toUpperCase(), name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: PARTY_B, name: 'Công ty An Phát', pausedUntil: null },
      ]);
      expect(facts.lines).toEqual([
        {
          sourceKind: 'decision',
          sourceIndex: PAY_PROMISE_LINES_MAX + 5,
          itemId: null,
          text: `Khách hẹn thanh toán vào ${promiseDay}`,
        },
        {
          sourceKind: 'action_item',
          sourceIndex: null,
          itemId: ITEM_A,
          text: 'Theo dõi xác nhận',
          whenDrafted: promiseDay,
        },
      ]);
      // Strictly sequential on ctx.trx (never Promise.all over customer_collection.get).
      expect(h.getMaxInFlight()).toBe(1);

      // Re-run payPromiseCheck on the same dirty inputs: cleaned NFC decision produces exact proposal.
      const checkOut = await payPromiseCheck.handler(h.queryCtx, { meetingId: MEETING_ID });
      expect(checkOut.proposal).toEqual({
        promisedOn: promiseDay,
        citedLine: `Khách hẹn thanh toán vào ${promiseDay}`,
        sourceKind: 'decision',
        sourceIndex: PAY_PROMISE_LINES_MAX + 5,
        itemId: null,
      });
    });

    it('rethrows unexpected non-degradable errors from finance.customer_collection.get and short-circuits payPromiseCheck when no overdue parties exist', async () => {
      const promiseDay = dayAfter(VN_BEFORE_MIDNIGHT, 5);
      const hErr = createPayPromiseHarness(
        {
          publishedDecisions: [`Khách hẹn thanh toán vào ${promiseDay}`],
          linkedParties: [{ kept_id: PARTY_A, kept_name: 'Công ty Hoa Mai' }],
        },
        {
          now: VN_BEFORE_MIDNIGHT,
          queryHandler: async (name) => {
            if (name === 'finance.party.invoice_summary') {
              return { status: 'ok', value: { items: [{ partyId: PARTY_A, overdueAmount: '1000', openCount: 1 }] } };
            }
            throw new DomainError('INVALID', 500, 'Unexpected backend failure');
          },
        },
      );
      await expect(payPromiseCheck.handler(hErr.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'INVALID',
        status: 500,
      });

      // Empty linked parties -> short-circuits cleanly to EMPTY before detectPayPromise.
      const hEmpty = createPayPromiseHarness(
        {
          publishedDecisions: [`Khách hẹn thanh toán vào ${promiseDay}`],
          linkedParties: [],
        },
        { now: VN_BEFORE_MIDNIGHT },
      );
      expect(await payPromiseCheck.handler(hEmpty.queryCtx, { meetingId: MEETING_ID })).toEqual({
        meetingId: MEETING_ID,
        parties: [],
        proposal: null,
      });
    });
  });

  describe('4. series.ts clock, SQL-bounded readOpenItems, seriesSet post-lock gates, and seriesNudge', () => {
    it('previousMeetingOf honors explicit now across UTC+7 midnight and rejects invalid before timestamps with 400 INVALID', async () => {
      const h = createQueuedDbHarness([[]]);
      await previousMeetingOf(h.trx, ORG_ID, SERIES_ID, new Date('2026-12-20T10:00:00Z'), MEETING_ID, VN_AFTER_MIDNIGHT);
      expect(h.queries).toHaveLength(1);
      expect(h.queries[0]!.parameters).toContain(vnDay(VN_AFTER_MIDNIGHT));

      await expect(
        previousMeetingOf(h.trx, ORG_ID, SERIES_ID, new Date('invalid'), MEETING_ID, VN_AFTER_MIDNIGHT),
      ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
    });

    it('seriesOpenItems passes clockNow(ctx) and rejects invalid current.at / previous.at with 400 INVALID', async () => {
      // Invalid current.at -> 400 INVALID.
      const hBadCurrent = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' }],
          [{ series_id: SERIES_ID, at: 'not-a-timestamp' }],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(seriesOpenItems.handler(hBadCurrent.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'INVALID',
        status: 400,
      });

      // Invalid previous.at -> 400 INVALID.
      const hBadPrev = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' }],
          [{ series_id: SERIES_ID, at: '2026-12-20T10:00:00Z' }],
          [{ id: EARLIER_MEETING_ID, title: 'Buổi trước', at: 'broken-ts' }],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(seriesOpenItems.handler(hBadPrev.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'INVALID',
        status: 400,
      });
      // Confirm previousMeetingOf SQL used vnDay(VN_AFTER_MIDNIGHT) = '2026-12-21'.
      expect(hBadPrev.queries[2]!.parameters).toContain('2026-12-21');
    });

    it('readOpenItems bounds rows per meeting in SQL via ROW_NUMBER() <= SERIES_ITEMS_MAX + 1, handles mixed-case IDs and invalid task_due', async () => {
      const rows = Array.from({ length: SERIES_ITEMS_MAX + 1 }, (_, idx) => ({
        meeting_id: EARLIER_MEETING_ID,
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        title: `Mục ${idx + 1}`,
        who_drafted: 'Lan',
        who_parsed: RECORDER_ID,
        when_drafted: 'thứ sáu',
        when_parsed: null,
        status: 'accepted',
        task_id: idx === 0 ? '00000000-0000-4000-8000-000000009999' : null,
        task_status: idx === 0 ? null : 'todo',
        task_due: idx === 1 ? 'invalid-due' : null,
        seat_title: null,
        seat_holder: null,
      }));
      const h = createQueuedDbHarness([rows]);
      const card = await seriesCardItemsOf(h.trx, ORG_ID, EARLIER_MEETING_ID.toUpperCase());
      expect(card.cut).toBe(true);
      expect(card.items).toHaveLength(SERIES_ITEMS_MAX);
      expect(card.items[0]?.taskHidden).toBe(true);
      expect(card.items[1]?.due).toBeNull();

      const compiled = h.queries[0]!;
      const sqlText = compiled.sql.toLowerCase().replace(/\s+/g, ' ');
      expect(sqlText).toContain('from "ludy_meetings"."action_item" as "i"');
      expect(sqlText).toContain('left join "ludy_kernel"."task" as "t"');
      expect(sqlText).toContain('pg_catalog.row_number() over ( partition by i.meeting_id order by i.transcript_seconds, i.created_at, i.id )');
      expect(sqlText).toContain('where rn <= $4');
      expect(compiled.parameters).toContainEqual([EARLIER_MEETING_ID]);
      expect(compiled.parameters).toContainEqual([...SERIES_TASK_STATUSES]);
      expect(compiled.parameters).toContain(SERIES_ITEMS_SQL_BOUND);

      // Batch dedupe folds mixed-case duplicates to a single UUID in the SQL array parameter.
      const hBatch = createQueuedDbHarness([[]]);
      await openItemsOfBatch(hBatch.trx, ORG_ID, [EARLIER_MEETING_ID.toUpperCase(), EARLIER_MEETING_ID]);
      expect(hBatch.queries[0]!.parameters[1]).toEqual([EARLIER_MEETING_ID]);
    });

    it('seriesSet re-verifies recorder ownership and text retention under FOR UPDATE on both leave and link paths', async () => {
      // Leave path: expired text_retention_date under FOR UPDATE -> 404 MEETING_NOT_FOUND, zero updates.
      const hLeaveExpired = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' }],
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-21' }],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(
        seriesSet.handler(hLeaveExpired.commandCtx, { meetingId: MEETING_ID, previousMeetingId: null }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hLeaveExpired.queries.some((q) => q.sql.toLowerCase().startsWith('update'))).toBe(false);

      // Leave path: recorder changed under FOR UPDATE -> 403 FORBIDDEN, zero updates.
      const hLeaveTransferred = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }],
          [{ id: MEETING_ID, recorder_user_id: OTHER_USER_ID, text_day: null }],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(
        seriesSet.handler(hLeaveTransferred.commandCtx, { meetingId: MEETING_ID, previousMeetingId: null }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hLeaveTransferred.queries.some((q) => q.sql.toLowerCase().startsWith('update'))).toBe(false);

      // Link path: earlier meeting retention expired under FOR UPDATE -> 404 MEETING_NOT_FOUND.
      const hLinkExpired = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' }],
          [{ id: EARLIER_MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-22' }],
          [
            { id: EARLIER_MEETING_ID, series_id: null, recorder_user_id: RECORDER_ID, text_day: '2026-12-21', at: '2026-12-10T08:00:00Z' },
            { id: MEETING_ID, series_id: null, recorder_user_id: RECORDER_ID, text_day: '2026-12-22', at: '2026-12-20T08:00:00Z' },
          ],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(
        seriesSet.handler(hLinkExpired.commandCtx, { meetingId: MEETING_ID, previousMeetingId: EARLIER_MEETING_ID }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      expect(hLinkExpired.queries.some((q) => q.sql.toLowerCase().startsWith('update'))).toBe(false);

      // Link path: recorder transferred on earlier meeting under FOR UPDATE -> 403 FORBIDDEN.
      const hLinkTransferred = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }],
          [{ id: EARLIER_MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }],
          [
            { id: EARLIER_MEETING_ID, series_id: null, recorder_user_id: OTHER_USER_ID, text_day: null, at: '2026-12-10T08:00:00Z' },
            { id: MEETING_ID, series_id: null, recorder_user_id: RECORDER_ID, text_day: null, at: '2026-12-20T08:00:00Z' },
          ],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(
        seriesSet.handler(hLinkTransferred.commandCtx, { meetingId: MEETING_ID, previousMeetingId: EARLIER_MEETING_ID }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      expect(hLinkTransferred.queries.some((q) => q.sql.toLowerCase().startsWith('update'))).toBe(false);

      // Link path: invalid timestamp under FOR UPDATE -> 400 INVALID.
      const hLinkBadAt = createQueuedDbHarness(
        [
          [{ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }],
          [{ id: EARLIER_MEETING_ID, recorder_user_id: RECORDER_ID, text_day: null }],
          [
            { id: EARLIER_MEETING_ID, series_id: null, recorder_user_id: RECORDER_ID, text_day: null, at: 'invalid-date' },
            { id: MEETING_ID, series_id: null, recorder_user_id: RECORDER_ID, text_day: null, at: '2026-12-20T08:00:00Z' },
          ],
        ],
        { now: VN_AFTER_MIDNIGHT },
      );
      await expect(
        seriesSet.handler(hLinkBadAt.commandCtx, { meetingId: MEETING_ID, previousMeetingId: EARLIER_MEETING_ID }),
      ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
    });

    it('seriesNudge rejects non-system actors, rejects invalid startsAt with 400 INVALID, and lowercases seriesId in the notification dedupe key', async () => {
      const systemActor: QueryContext['actor'] = { type: 'system', component: 'worker.series-nudge' };

      const hUser = createQueuedDbHarness([], { actor: { type: 'user', userId: RECORDER_ID, aal: 'aal1' } });
      await expect(
        seriesNudge.handler(hUser.commandCtx, {
          userId: RECORDER_ID,
          seriesId: SERIES_ID,
          startsAt: '2026-12-20T17:30:00.000Z',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const hBad = createQueuedDbHarness([], { actor: systemActor, now: VN_AFTER_MIDNIGHT });
      await expect(
        seriesNudge.handler(hBad.commandCtx, { userId: RECORDER_ID, seriesId: SERIES_ID, startsAt: 'not-a-date' }),
      ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
      await expect(
        seriesNudge.handler(hBad.commandCtx, { userId: RECORDER_ID, seriesId: SERIES_ID, startsAt: '9999-12-31T20:00:00.000Z' }),
      ).rejects.toMatchObject({ code: 'INVALID', status: 400 });
      expect(hBad.queries).toHaveLength(0);

      // Valid startsAt at 17:30Z -> VN day 2026-12-21; uppercase seriesId must be lowercased in notification dedupe_key.
      // SQL sequence: (1) series_nudges_due, (2) uploaderEntity, (3) notifyMembers tenant_member check, (4) INSERT notification, (5) DELETE old notifications.
      const hOk = createQueuedDbHarness(
        [
          [{ previous_meeting_id: EARLIER_MEETING_ID, open_count: 2 }],
          [{ entity: null }],
          [{ user_id: RECORDER_ID }],
          [{ id: '00000000-0000-4000-8000-000000000999' }],
          [],
        ],
        { actor: systemActor, now: VN_AFTER_MIDNIGHT },
      );
      const res = await seriesNudge.handler(hOk.commandCtx, {
        userId: RECORDER_ID,
        seriesId: SERIES_ID.toUpperCase(),
        startsAt: '2026-12-20T17:30:00.000Z',
      });
      expect(res).toEqual({ sent: 1 });
      const insertQuery = hOk.queries.find((q) => q.sql.toLowerCase().startsWith('insert into "ludy_kernel"."notification"'));
      expect(insertQuery).toBeDefined();
      expect(insertQuery?.parameters).toContain(`series:${SERIES_ID.toLowerCase()}:2026-12-21`);
      expect(hOk.audits).toEqual([
        { seriesId: SERIES_ID.toUpperCase(), startsAt: '2026-12-20T17:30:00.000Z', count: 2, sent: 1 },
      ]);
      expect(hOk.getMaxInFlight()).toBe(1);
    });
  });
});
