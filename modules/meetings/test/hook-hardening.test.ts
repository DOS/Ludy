// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/hook.ts (#10966):
//   1. Deterministic ctx.now & valid 4-digit-year date guards in enqueueMinutesHook and readHook
//   2. Real Gregorian dateOnly() validation degrading malformed/impossible dates to null per item
//   3. Per-org pg_advisory_xact_lock & SAVEPOINT recovery for switch/disable/clear/field-narrowing TOCTOU races
//   4. JSONB-safe clamp() (NUL, lone surrogates, C0/C1 controls, bidi/invisible chars, NFC Vietnamese), lowercase UUIDs, and non-empty title/summary omission
//   5. Filter-before-slice decisions (50) and action_items (100) with early cap, sanitized-empty whoDrafted -> null, and meetingHookSet URL/field hygiene
import {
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
import { meetingHookEvent, type MeetingHookField } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MEETING_HOOK_ORG_LOCK_PREFIX,
  clamp,
  clockNow,
  dateOnly,
  enqueueMinutesHook,
  formatInstant,
  lockMeetingHookOrgIfEnabled,
  meetingHookClear,
  meetingHookDelivery,
  meetingHookGet,
  meetingHookOrgLockKey,
  meetingHookQueued,
  meetingHookRecord,
  meetingHookSet,
  meetingHookTarget,
  meetingHookTest,
  meetingHooksSwitchSet,
  normalizeHookFields,
  normalizeHookUrl,
  normalizeUuid,
  type PublishedMinutes,
} from '../src/hook.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000001a';
const ORG_ID_UPPER = ORG_ID.toUpperCase();
const USER_ID = '00000000-0000-7000-8000-00000000011a';
const MEETING_ID = '00000000-0000-7000-8000-00000000020a';
const MEETING_ID_UPPER = MEETING_ID.toUpperCase();
const RESULT_ID = '00000000-0000-7000-8000-00000000030a';
const RESULT_ID_UPPER = RESULT_ID.toUpperCase();
const HOOK_ID = '00000000-0000-7000-8000-00000000040a';
const HOOK_ID_UPPER = HOOK_ID.toUpperCase();
const EVENT_ID = '00000000-0000-7000-8000-00000000050a';
const EVENT_ID_UPPER = EVENT_ID.toUpperCase();

const FIXED_NOW = new Date('2026-12-21T05:30:00.123Z');
const FIXED_STARTED = new Date('2026-12-21T04:00:00.000Z');
const CREDENTIAL = { keyId: 'k1', envelope: 'AAAAAAAAAAAAAAAAAAAAAAAA', hint: 'whk_0a1b2c3d' };

interface MockHookRow {
  url: string;
  fields: string[];
  enabled: boolean;
  paused_reason: 'failing' | null;
  secret_hint: string;
  previous_until: Date | string | null;
  failing_since: Date | string | null;
  consecutive_failures: number;
  last_delivery_at: Date | string | null;
  last_status: 'sent' | 'failed' | null;
  created_at: Date | string | null;
}

interface MockMeetingRow {
  title: string | null;
  started_at: Date | string | null;
  length_seconds: number | null;
}

interface MockDbState {
  orgId?: string;
  actor?: QueryContext['actor'];
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  now?: Date | undefined;
  includeNow?: boolean;
  tenantSwitch?: boolean;
  hookRow?: MockHookRow | null;
  hookPutCreated?: boolean;
  hookPutError?: Error;
  hookClearResult?: boolean;
  hookTestId?: string | null;
  hookTestError?: Error;
  hooksDropCount?: number;
  hookForPublishResponses?: Array<Array<{ hook_id: string; fields: MeetingHookField[] }>>;
  meetingRow?: MockMeetingRow | null;
  enqueueStored?: boolean;
  enqueueError?: Error;
  systemBool?: boolean;
  deliveryRow?: {
    id: string;
    hook_id: string;
    type: 'meeting.result_published' | 'ping';
    body: Record<string, unknown> | null;
    status: 'queued' | 'sent' | 'failed' | 'dropped';
    attempts: number;
  } | null;
  targetRow?: {
    user_id: string;
    url: string;
    secret_sealed: { keyId: string; envelope: string };
    previous_sealed: { keyId: string; envelope: string } | null;
  } | null;
}

function createHarness(initial: MockDbState = {}) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let hookForPublishCall = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }

      if (lower.includes('savepoint meeting_hook_enqueue')) {
        return { rows: [] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_get()')) {
        return { rows: (initial.hookRow ? [initial.hookRow] : []) as R[] };
      }

      if (lower.includes('ludy_meetings.hook_put(')) {
        if (initial.hookPutError) throw initial.hookPutError;
        return { rows: [{ created: initial.hookPutCreated ?? true }] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_clear()')) {
        return { rows: [{ cleared: initial.hookClearResult ?? true }] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_test()')) {
        if (initial.hookTestError) throw initial.hookTestError;
        const id = initial.hookTestId === undefined ? EVENT_ID : initial.hookTestId;
        return { rows: (id ? [{ id }] : []) as R[] };
      }

      if (lower.includes('ludy_meetings.hooks_drop_all()')) {
        return { rows: [{ n: initial.hooksDropCount ?? 0 }] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_for_publish(')) {
        const responses = initial.hookForPublishResponses ?? [[{ hook_id: HOOK_ID, fields: ['title', 'summary', 'decisions', 'action_items'] }]];
        const idx = Math.min(hookForPublishCall, responses.length - 1);
        hookForPublishCall += 1;
        return { rows: (responses[idx] ?? []) as R[] };
      }

      if (lower.includes('ludy_meetings.hook_enqueue_publish(')) {
        if (initial.enqueueError) throw initial.enqueueError;
        return { rows: [{ stored: initial.enqueueStored ?? true }] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_touch(') || lower.includes('ludy_meetings.hook_record(')) {
        return { rows: [{ done: initial.systemBool ?? true }] as R[] };
      }

      if (lower.includes('ludy_meetings.hook_delivery_get(')) {
        return { rows: (initial.deliveryRow ? [initial.deliveryRow] : []) as R[] };
      }

      if (lower.includes('ludy_meetings.hook_target(')) {
        return { rows: (initial.targetRow ? [initial.targetRow] : []) as R[] };
      }

      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return { rows: [{ meeting_hooks: initial.tenantSwitch ?? false }] as R[] };
      }

      if (lower.includes('update "ludy_kernel"."tenant"')) {
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        const row =
          initial.meetingRow === undefined
            ? { title: 'Họp giao ban', started_at: FIXED_STARTED, length_seconds: 1800 }
            : initial.meetingRow;
        return { rows: (row ? [row] : []) as R[] };
      }

      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const driver: Driver = {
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

  const actor: QueryContext['actor'] = initial.actor ?? { type: 'user', userId: USER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: initial.orgId ?? ORG_ID,
    actor,
    role: initial.role ?? 'owner',
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };
  if (initial.includeNow !== false) {
    baseCtx.now = 'now' in initial ? initial.now : FIXED_NOW;
  }

  return {
    queries,
    audits,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

async function expectDomainError(fn: () => Promise<unknown>, code: string, status: number): Promise<DomainError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(code);
    expect(domainError.status).toBe(status);
    return domainError;
  }
  throw new Error(`Expected DomainError(${code}, ${status}) but resolved`);
}

function defaultPublished(overrides?: Partial<PublishedMinutes>): PublishedMinutes {
  return {
    meetingId: MEETING_ID,
    resultId: RESULT_ID,
    summary: 'Chốt kế hoạch quý 1.',
    decisions: ['Tăng ngân sách 10%'],
    items: [{ title: 'Gửi báo giá', whoDrafted: 'Lan', whenParsed: '2026-12-25' }],
    ...overrides,
  };
}

function lastEnqueuedBody(queries: CompiledQuery[]): Record<string, unknown> {
  const q = queries.find((entry) => entry.sql.toLowerCase().includes('ludy_meetings.hook_enqueue_publish('));
  expect(q, 'hook_enqueue_publish should have been called').toBeDefined();
  const bodyJson = q?.parameters[3];
  expect(typeof bodyJson).toBe('string');
  const parsed = JSON.parse(bodyJson as string) as Record<string, unknown>;
  // Also confirm every persisted payload passes the strict contract validator.
  expect(() => meetingHookEvent(parsed)).not.toThrow();
  return parsed;
}

describe('meetings hook hardening (#10966)', () => {
  describe('1. deterministic ctx.now and valid 4-digit-year date guards', () => {
    it('clockNow returns valid ctx.now for CommandContext and QueryContext callers, falling back on invalid or out-of-range dates', () => {
      const { queryCtx, commandCtx } = createHarness({ now: FIXED_NOW });
      expect(clockNow(commandCtx)).toBe(FIXED_NOW);
      expect(clockNow(queryCtx)).toBe(FIXED_NOW);

      const noClock = createHarness({ includeNow: false });
      const fallback = clockNow(noClock.queryCtx);
      expect(fallback).toBeInstanceOf(Date);
      expect(Number.isFinite(fallback.getTime())).toBe(true);

      const badCases = [
        new Date(Number.NaN),
        new Date('+010000-01-01T00:00:00.000Z'),
        new Date('-000001-01-01T00:00:00.000Z'),
        new Date('0000-06-15T00:00:00.000Z'),
      ];
      for (const bad of badCases) {
        const h = createHarness({ now: bad });
        const result = clockNow(h.commandCtx);
        expect(result).not.toBe(bad);
        expect(formatInstant(result)).not.toBeNull();
      }
    });

    it('formatInstant accepts valid 4-digit-year Date/string values and returns null for invalid or out-of-range inputs', () => {
      expect(formatInstant(FIXED_NOW)).toBe('2026-12-21T05:30:00.123Z');
      expect(formatInstant('2026-12-21T05:30:00Z')).toBe('2026-12-21T05:30:00.000Z');
      expect(formatInstant('  2026-12-21T12:30:00+07:00  ')).toBe('2026-12-21T05:30:00.000Z');
      expect(formatInstant(null)).toBeNull();
      expect(formatInstant(undefined)).toBeNull();
      expect(formatInstant('')).toBeNull();
      expect(formatInstant('not-a-date')).toBeNull();
      expect(formatInstant(new Date(Number.NaN))).toBeNull();
      expect(formatInstant(new Date('+010000-01-01T00:00:00.000Z'))).toBeNull();
      expect(formatInstant(new Date('-000001-01-01T00:00:00.000Z'))).toBeNull();
      expect(formatInstant(new Date('0000-01-01T00:00:00.000Z'))).toBeNull();
    });

    it('enqueueMinutesHook stamps created_at/published_at from ctx.now and guards invalid or non-4-digit started_at without throwing', async () => {
      for (const badStartedAt of [null, new Date(Number.NaN), 'invalid-instant', new Date('+010000-01-01T00:00:00.000Z'), new Date('-000001-01-01T00:00:00.000Z')]) {
        const h = createHarness({
          now: FIXED_NOW,
          meetingRow: { title: 'Họp tuần', started_at: badStartedAt, length_seconds: 900 },
        });
        const stored = await enqueueMinutesHook(h.commandCtx, defaultPublished());
        expect(stored).toBe(true);
        const body = lastEnqueuedBody(h.queries);
        expect(body.created_at).toBe(FIXED_NOW.toISOString());
        expect((body.data as Record<string, unknown>).published_at).toBe(FIXED_NOW.toISOString());
        expect((body.data as Record<string, unknown>).started_at).toBe(FIXED_NOW.toISOString());
      }
    });

    it('meetingHookGet guards invalid Date and non-4-digit years in readHook without throwing RangeError', async () => {
      const h = createHarness({
        now: FIXED_NOW,
        tenantSwitch: true,
        hookRow: {
          url: 'https://hooks.example.com/minutes',
          fields: ['action_items', 'title', 'title'],
          enabled: true,
          paused_reason: null,
          secret_hint: 'whk_0a1b2c3d',
          previous_until: new Date(Number.NaN),
          failing_since: new Date('+010000-01-01T00:00:00.000Z'),
          consecutive_failures: -3,
          last_delivery_at: 'not-a-timestamp',
          last_status: 'sent',
          created_at: new Date(Number.NaN),
        },
      });
      const result = await meetingHookGet.handler(h.queryCtx, {});
      expect(result).toEqual({
        switchOn: true,
        hook: {
          url: 'https://hooks.example.com/minutes',
          fields: ['title', 'action_items'],
          enabled: true,
          pausedReason: null,
          secretHint: 'whk_0a1b2c3d',
          previousUntil: null,
          failingSince: null,
          consecutiveFailures: 0,
          lastDeliveryAt: null,
          lastStatus: 'sent',
          createdAt: FIXED_NOW.toISOString(),
        },
      });
    });
  });

  describe('2. real Gregorian dateOnly() validation', () => {
    it('accepts valid Gregorian YYYY-MM-DD strings, valid ISO timestamps, and valid Date values', () => {
      expect(dateOnly('2026-11-13')).toBe('2026-11-13');
      expect(dateOnly('  2024-02-29  ')).toBe('2024-02-29');
      expect(dateOnly('2000-02-29')).toBe('2000-02-29');
      expect(dateOnly('0050-01-01')).toBe('0050-01-01');
      expect(dateOnly('9999-12-31')).toBe('9999-12-31');
      expect(dateOnly('2026-11-13T03:00:00.000Z')).toBe('2026-11-13');
      expect(dateOnly('2026-11-13T03:00:00.123456Z')).toBe('2026-11-13');
      expect(dateOnly('2026-11-13T10:30:00+07:00')).toBe('2026-11-13');
      expect(dateOnly(new Date('2026-11-13T15:45:00.000Z'))).toBe('2026-11-13');
    });

    it('returns null for malformed strings, impossible Gregorian dates, invalid Date, and non-4-digit years', () => {
      const invalidCases: Array<string | Date | null | undefined> = [
        null,
        undefined,
        '',
        '   ',
        'tomorrow',
        '2026-2-5',
        '2026-11-13garbage',
        '2026-02-31',
        '2026-02-29',
        '2025-02-29',
        '1900-02-29',
        '2100-02-29',
        '2026-04-31',
        '2026-13-01',
        '2026-00-10',
        '2026-01-00',
        '0000-01-01',
        '2026-02-31T00:00:00Z',
        '2026-11-13T25:00:00Z',
        new Date(Number.NaN),
        new Date('+010000-01-01T00:00:00.000Z'),
        new Date('-000001-01-01T00:00:00.000Z'),
        new Date('0000-01-01T00:00:00.000Z'),
      ];
      for (const value of invalidCases) {
        expect(dateOnly(value), `expected null for ${String(value)}`).toBeNull();
      }
    });

    it('degrades malformed or impossible due dates to null per item without dropping the webhook delivery', async () => {
      const h = createHarness();
      const stored = await enqueueMinutesHook(
        h.commandCtx,
        defaultPublished({
          items: [
            { title: 'Task 1', whoDrafted: 'Lan', whenParsed: 'tomorrow' },
            { title: 'Task 2', whoDrafted: 'Minh', whenParsed: '2026-02-31' },
            { title: 'Task 3', whoDrafted: 'An', whenParsed: new Date(Number.NaN) },
            { title: 'Task 4', whoDrafted: 'Huy', whenParsed: '2024-02-29' },
          ],
        }),
      );
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      expect((body.data as Record<string, unknown>).action_items).toEqual([
        { text: 'Task 1', owner: 'Lan', due: null },
        { text: 'Task 2', owner: 'Minh', due: null },
        { text: 'Task 3', owner: 'An', due: null },
        { text: 'Task 4', owner: 'Huy', due: '2024-02-29' },
      ]);
    });
  });

  describe('3. per-org advisory lock and SAVEPOINT race recovery', () => {
    it('meetingHookOrgLockKey folds orgId case and whitespace into one canonical key', () => {
      expect(meetingHookOrgLockKey(ORG_ID)).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);
      expect(meetingHookOrgLockKey(`  ${ORG_ID_UPPER}  `)).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);
    });

    it('acquires the per-org advisory lock before mutating state in meetingHooksSwitchSet, meetingHookSet, meetingHookTest, and meetingHookClear', async () => {
      const switchH = createHarness({ orgId: ORG_ID_UPPER, tenantSwitch: true, hooksDropCount: 3 });
      await meetingHooksSwitchSet.handler(switchH.commandCtx, { on: false });
      const switchLockIdx = switchH.queries.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const switchUpdateIdx = switchH.queries.findIndex((q) => q.sql.toLowerCase().includes('update "ludy_kernel"."tenant"'));
      expect(switchLockIdx).toBeGreaterThanOrEqual(0);
      expect(switchLockIdx).toBeLessThan(switchUpdateIdx);
      expect(switchH.queries[switchLockIdx]?.parameters[0]).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);
      expect(switchH.audits[0]).toEqual({ on: false, previous: true, dropped: 3 });

      const setH = createHarness({ orgId: ORG_ID_UPPER });
      await meetingHookSet.handler(setH.commandCtx, {
        url: 'https://hooks.example.com/minutes',
        fields: ['title'],
        enabled: true,
        credential: CREDENTIAL,
      });
      const setLockIdx = setH.queries.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const setPutIdx = setH.queries.findIndex((q) => q.sql.includes('ludy_meetings.hook_put'));
      expect(setLockIdx).toBeGreaterThanOrEqual(0);
      expect(setLockIdx).toBeLessThan(setPutIdx);
      expect(setH.queries[setLockIdx]?.parameters[0]).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);

      const testH = createHarness({ orgId: ORG_ID_UPPER, hookTestId: EVENT_ID_UPPER });
      const testRes = await meetingHookTest.handler(testH.commandCtx, {});
      expect(testRes).toEqual({ eventId: EVENT_ID, queued: true });
      const testLockIdx = testH.queries.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const testCallIdx = testH.queries.findIndex((q) => q.sql.includes('ludy_meetings.hook_test'));
      expect(testLockIdx).toBeGreaterThanOrEqual(0);
      expect(testLockIdx).toBeLessThan(testCallIdx);
      expect(testH.queries[testLockIdx]?.parameters[0]).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);

      const clearH = createHarness({ orgId: ORG_ID_UPPER });
      await meetingHookClear.handler(clearH.commandCtx, {});
      const clearLockIdx = clearH.queries.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
      const clearCallIdx = clearH.queries.findIndex((q) => q.sql.includes('ludy_meetings.hook_clear'));
      expect(clearLockIdx).toBeGreaterThanOrEqual(0);
      expect(clearLockIdx).toBeLessThan(clearCallIdx);
      expect(clearH.queries[clearLockIdx]?.parameters[0]).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);
    });

    it('lockMeetingHookOrgIfEnabled acquires the org advisory lock only when the org switch is enabled', async () => {
      const offH = createHarness({ orgId: ORG_ID_UPPER, tenantSwitch: false });
      await lockMeetingHookOrgIfEnabled(offH.commandCtx.trx, ORG_ID_UPPER);
      expect(offH.queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(false);

      const onH = createHarness({ orgId: ORG_ID_UPPER, tenantSwitch: true });
      await lockMeetingHookOrgIfEnabled(onH.commandCtx.trx, ORG_ID_UPPER);
      const lockQ = onH.queries.find((q) => q.sql.includes('pg_advisory_xact_lock'));
      expect(lockQ?.parameters[0]).toBe(`${MEETING_HOOK_ORG_LOCK_PREFIX}:${ORG_ID}`);
    });

    it('fast-paths when hook is disabled or absent without acquiring the org lock or querying meeting', async () => {
      const h = createHarness({ hookForPublishResponses: [[]] });
      const stored = await enqueueMinutesHook(h.commandCtx, defaultPublished());
      expect(stored).toBe(false);
      expect(h.queries.length).toBe(1);
      expect(h.queries[0]?.sql).toContain('ludy_meetings.hook_for_publish');
      expect(h.queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(false);
      expect(h.queries.some((q) => q.sql.includes('SAVEPOINT'))).toBe(false);
    });

    it('aborts enqueue cleanly when the switch or hook is disabled before the org lock is acquired', async () => {
      const h = createHarness({
        orgId: ORG_ID_UPPER,
        hookForPublishResponses: [[{ hook_id: HOOK_ID, fields: ['title', 'summary'] }], []],
      });
      const stored = await enqueueMinutesHook(h.commandCtx, defaultPublished());
      expect(stored).toBe(false);
      expect(h.queries.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
      expect(h.queries.some((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"'))).toBe(false);
      expect(h.queries.some((q) => q.sql.includes('hook_enqueue_publish'))).toBe(false);
    });

    it('uses the re-read hook fields under lock when a concurrent meetingHookSet narrowed fields mid-publish', async () => {
      const h = createHarness({
        hookForPublishResponses: [
          [{ hook_id: HOOK_ID, fields: ['title', 'summary', 'decisions'] }],
          [{ hook_id: HOOK_ID, fields: ['title'] }],
        ],
      });
      const stored = await enqueueMinutesHook(h.commandCtx, defaultPublished());
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      const data = body.data as Record<string, unknown>;
      expect(data.title).toBe('Họp giao ban');
      expect('summary' in data).toBe(false);
      expect('decisions' in data).toBe(false);
    });

    it('wraps hook_enqueue_publish in SAVEPOINT and returns false without aborting the outer publish on benign disabled/not-found/FK races', async () => {
      const benignErrors: Error[] = [
        Object.assign(new Error('MEETING_HOOK_NOT_FOUND'), { code: '22023' }),
        Object.assign(new Error('MEETING_HOOKS_OFF'), { code: '22023' }),
        Object.assign(new Error('insert or update on table "hook_delivery" violates foreign key constraint "hook_delivery_hook_fk"'), { code: '23503' }),
        Object.assign(new Error('localized foreign key failure'), { code: '23503', constraint: 'hook_delivery_hook_fk' }),
      ];
      for (const err of benignErrors) {
        const h = createHarness({ enqueueError: err });
        const stored = await enqueueMinutesHook(h.commandCtx, defaultPublished());
        expect(stored).toBe(false);
        const sqls = h.queries.map((q) => q.sql.trim());
        const spIdx = sqls.findIndex((s) => s === 'SAVEPOINT meeting_hook_enqueue');
        const rbIdx = sqls.findIndex((s) => s === 'ROLLBACK TO SAVEPOINT meeting_hook_enqueue');
        const relIdx = sqls.findIndex((s) => s === 'RELEASE SAVEPOINT meeting_hook_enqueue');
        expect(spIdx).toBeGreaterThan(-1);
        expect(rbIdx).toBeGreaterThan(spIdx);
        expect(relIdx).toBeGreaterThan(rbIdx);
      }
    });

    it('rethrows non-benign errors after rolling back the savepoint', async () => {
      const h = createHarness({ enqueueError: Object.assign(new Error('MEETING_HOOK_FORBIDDEN'), { code: '42501' }) });
      await expectDomainError(() => enqueueMinutesHook(h.commandCtx, defaultPublished()), 'FORBIDDEN', 403);
      const sqls = h.queries.map((q) => q.sql.trim());
      expect(sqls).toContain('ROLLBACK TO SAVEPOINT meeting_hook_enqueue');
      expect(sqls).toContain('RELEASE SAVEPOINT meeting_hook_enqueue');
    });
  });

  describe('4. JSONB-safe clamp(), lowercase UUIDs, and non-empty title/summary guards', () => {
    it('clamp strips NUL, C0/C1 controls, lone surrogates, bidi/invisible format chars, NFC-normalizes Vietnamese, and preserves valid emoji without splitting surrogate pairs', () => {
      // NFD Vietnamese "Họp" = "Ho\u0323p"
      const dirty = `  Ho\u0323p\u0000\u0007\u001b\u007f\u0085\u202e\u2066\u200b\ufeff\u034f\ud800\udc00\udc00\ud800\u{e0041} 🎉  `;
      // Note: \ud800\udc00 in JS is a valid astral pair U+10000, whereas isolated \ud800 or reversed \udc00\ud800 are lone surrogates.
      const withLoneSurrogates = `  Ho\u0323p\u0000\u0007\u001b\u007f\u202e\u2066\u200b\ufeff\u034f\udc00\ud800\u{e0041} 🎉  `;
      expect(clamp(withLoneSurrogates, 300)).toBe('Họp 🎉');
      expect(clamp(dirty, 300)).not.toContain('\u0000');
      expect(clamp(dirty, 300)).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);

      // Multiline summary keeps LF newlines, normalizes CRLF/CR and tabs, strips NUL/other controls/bidi.
      const multiline = 'Dòng 1\r\n\tDòng\u0000\u0008\u202e 2\rDòng 3';
      expect(clamp(multiline, 8000, true)).toBe('Dòng 1\n Dòng 2\nDòng 3');

      // Surrogate pair boundary check: 'a'.repeat(5) + '🎉' has UTF-16 length 7; clamping to 6 drops the split high surrogate cleanly.
      const atBoundary = clamp(`${'a'.repeat(5)}🎉`, 6);
      expect(atBoundary).toBe('aaaaa');
      expect(atBoundary).not.toMatch(/\p{Cs}/u);

      // Invisible-only or control-only input clamps to empty string.
      expect(clamp('\u0000\u0007\u200b\u202e\ud800', 300)).toBe('');
      expect(clamp('   \t\r\n  ', 300)).toBe('');
    });

    it('normalizes uppercase meetingId, resultId, orgId, and hook_id to lowercase so strict zId matches', async () => {
      const h = createHarness({
        orgId: ORG_ID_UPPER,
        hookForPublishResponses: [[{ hook_id: HOOK_ID_UPPER, fields: ['title'] }]],
      });
      const stored = await enqueueMinutesHook(
        h.commandCtx,
        defaultPublished({ meetingId: MEETING_ID_UPPER, resultId: RESULT_ID_UPPER }),
      );
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      expect(body.id).toBe(RESULT_ID);
      expect(body.org).toBe(ORG_ID);
      expect((body.data as Record<string, unknown>).meeting_id).toBe(MEETING_ID);

      const enqueueQuery = h.queries.find((q) => q.sql.includes('ludy_meetings.hook_enqueue_publish'));
      expect(enqueueQuery?.parameters.slice(0, 3)).toEqual([RESULT_ID, HOOK_ID, MEETING_ID]);

      // Whitespace-only resultId falls back to a fresh lowercase UUID rather than failing zId.
      const wsH = createHarness({ orgId: ORG_ID_UPPER });
      expect(await enqueueMinutesHook(wsH.commandCtx, defaultPublished({ resultId: '   ' }))).toBe(true);
      const wsBody = lastEnqueuedBody(wsH.queries);
      expect(wsBody.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('omits title and summary when raw values sanitize to empty instead of failing z.string().min(1) and dropping the delivery', async () => {
      const h = createHarness({
        meetingRow: {
          title: '\u0000\u200b\u202e\ud800   ',
          started_at: FIXED_STARTED,
          length_seconds: 600,
        },
      });
      const stored = await enqueueMinutesHook(
        h.commandCtx,
        defaultPublished({
          summary: '\u0000\u0007\u2066\ufeff\udc00\n   ',
          decisions: ['Quyết định giữ lại'],
          items: [],
        }),
      );
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      const data = body.data as Record<string, unknown>;
      expect('title' in data).toBe(false);
      expect('summary' in data).toBe(false);
      expect(data.decisions).toEqual(['Quyết định giữ lại']);
      expect('action_items' in data).toBe(false);
    });
  });

  describe('5. filter-before-slice decisions/action_items and meetingHookSet hygiene', () => {
    it('filters invisible/empty decisions before slicing to 50 and omits decisions when all sanitize to empty', async () => {
      const junk = Array.from({ length: 55 }, () => '\u0000\u200b\u202e   ');
      const valid = Array.from({ length: 55 }, (_, i) => `Ho\u0323p quyết định #${i + 1}\u0000`);
      const h = createHarness();
      const stored = await enqueueMinutesHook(
        h.commandCtx,
        defaultPublished({ decisions: [...junk, ...valid], items: [] }),
      );
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      const decisions = (body.data as Record<string, unknown>).decisions as string[];
      expect(decisions).toHaveLength(50);
      expect(decisions[0]).toBe('Họp quyết định #1');
      expect(decisions[49]).toBe('Họp quyết định #50');

      const allEmptyH = createHarness();
      expect(await enqueueMinutesHook(allEmptyH.commandCtx, defaultPublished({ decisions: junk, items: [] }))).toBe(true);
      const allEmptyBody = lastEnqueuedBody(allEmptyH.queries);
      expect('decisions' in (allEmptyBody.data as Record<string, unknown>)).toBe(false);
    });

    it('sanitizes action_items titles before filtering and capping at 100, and coerces sanitized-empty whoDrafted to null', async () => {
      const junkItems = Array.from({ length: 105 }, () => ({
        title: '\u0000\u200b\ud800   ',
        whoDrafted: 'Lan',
        whenParsed: '2026-12-25',
      }));
      const validItems = Array.from({ length: 105 }, (_, i) => ({
        title: `Vie\u0302\u0323c #${i + 1}\u202e\u0000`,
        whoDrafted: i === 0 ? '\u0000\u200b   ' : i === 1 ? '  La\u0300n\u202e  ' : null,
        whenParsed: i === 0 ? '2026-12-25' : null,
      }));
      const h = createHarness();
      const stored = await enqueueMinutesHook(
        h.commandCtx,
        defaultPublished({ decisions: [], items: [...junkItems, ...validItems] }),
      );
      expect(stored).toBe(true);
      const body = lastEnqueuedBody(h.queries);
      const items = (body.data as Record<string, unknown>).action_items as Array<{ text: string; owner: string | null; due: string | null }>;
      expect(items).toHaveLength(100);
      expect(items[0]).toEqual({ text: 'Việc #1', owner: null, due: '2026-12-25' });
      expect(items[1]).toEqual({ text: 'Việc #2', owner: 'Làn', due: null });
      expect(items[99]).toEqual({ text: 'Việc #100', owner: null, due: null });
    });

    it('meetingHookSet trims/normalizes URL and deduplicates/canonically orders fields in both SQL and audit', async () => {
      const h = createHarness();
      const res = await meetingHookSet.handler(h.commandCtx, {
        url: '  https://HOOKS.EXAMPLE.COM:443/ludy/secret-token  ',
        fields: ['action_items', 'title', 'title', 'summary', 'decisions', 'summary'] as MeetingHookField[],
        enabled: true,
        credential: CREDENTIAL,
      });
      expect(res).toEqual({ created: true });
      const putQuery = h.queries.find((q) => q.sql.includes('ludy_meetings.hook_put'));
      expect(putQuery?.parameters[0]).toBe('https://hooks.example.com/ludy/secret-token');
      expect(putQuery?.parameters[3]).toEqual(['title', 'summary', 'decisions', 'action_items']);
      // Audit logs only host and canonical fields, never URL path or secret envelope.
      expect(h.audits).toEqual([
        {
          host: 'hooks.example.com',
          fields: ['title', 'summary', 'decisions', 'action_items'],
          enabled: true,
          created: true,
        },
      ]);
      expect(JSON.stringify(h.audits)).not.toContain('secret-token');
      expect(JSON.stringify(h.audits)).not.toContain(CREDENTIAL.envelope);
    });

    it('normalizeHookUrl and normalizeHookFields reject embedded control/whitespace chars, non-HTTPS, IP literals, overlong encoded URLs, and unknown fields', () => {
      expect(normalizeHookUrl('  https://HOOKS.Example.COM:443/path  ')).toEqual({
        href: 'https://hooks.example.com/path',
        hostname: 'hooks.example.com',
      });
      expect(normalizeHookFields(['decisions', 'title', 'decisions'])).toEqual(['title', 'decisions']);

      const badUrls = [
        '',
        '   ',
        'http://hooks.example.com/path',
        'https://10.0.0.1/hook',
        'https://localhost/hook',
        'https://hooks.example.com/path#fragment',
        'https://hooks.example.com/path#',
        'https://user:pass@hooks.example.com/path',
        'https://hooks.ex\tample.com/path',
        'https://hooks.example.com/path\u0000',
        'https://hooks.example.com/path\u202e',
        `https://hooks.example.com/${'é'.repeat(800)}`,
      ];
      for (const bad of badUrls) {
        expect(() => normalizeHookUrl(bad), `expected INVALID for ${bad.slice(0, 40)}`).toThrow(DomainError);
      }

      expect(() => normalizeHookFields(['title', 'unknown_field'])).toThrow(DomainError);
    });

    it('preserves user-only, MCP-rejection, step-up MFA, and system-only worker authorization with lowercase UUID normalization', async () => {
      const mcpH = createHarness({ actor: { type: 'user', userId: USER_ID, aal: 'aal1', mcp: { grantId: ORG_ID, scopes: ['ludy.read'] } } as unknown as QueryContext['actor'] });
      await expectDomainError(() => meetingHookGet.handler(mcpH.queryCtx, {}), 'FORBIDDEN', 403);
      await expectDomainError(
        () =>
          meetingHookSet.handler(mcpH.commandCtx, {
            url: 'https://hooks.example.com/path',
            fields: ['title'],
            enabled: true,
            credential: CREDENTIAL,
          }),
        'FORBIDDEN',
        403,
      );

      const nowSec = Math.floor(Date.now() / 1000);
      const staleMfaH = createHarness({
        actor: { type: 'user', userId: USER_ID, aal: 'aal2', mfaAt: nowSec - 600 },
      });
      await expectDomainError(() => meetingHooksSwitchSet.handler(staleMfaH.commandCtx, { on: true }), 'STEP_UP_REQUIRED', 403);

      const freshMfaH = createHarness({
        actor: { type: 'user', userId: USER_ID, aal: 'aal2', mfaAt: nowSec - 30 },
      });
      expect(await meetingHooksSwitchSet.handler(freshMfaH.commandCtx, { on: true })).toEqual({ on: true });

      const userH = createHarness();
      await expectDomainError(() => meetingHookQueued.handler(userH.commandCtx, { id: EVENT_ID }), 'FORBIDDEN', 403);
      await expectDomainError(() => meetingHookRecord.handler(userH.commandCtx, { id: EVENT_ID, outcome: 'sent', code: 200 }), 'FORBIDDEN', 403);
      await expectDomainError(() => meetingHookDelivery.handler(userH.queryCtx, { id: EVENT_ID }), 'FORBIDDEN', 403);
      await expectDomainError(() => meetingHookTarget.handler(userH.queryCtx, { hookId: HOOK_ID }), 'FORBIDDEN', 403);

      const sysH = createHarness({
        orgId: ORG_ID_UPPER,
        actor: { type: 'system', component: 'meetings.hook' },
        deliveryRow: { id: EVENT_ID_UPPER, hook_id: HOOK_ID_UPPER, type: 'ping', body: {}, status: 'queued', attempts: 0 },
        targetRow: { user_id: USER_ID.toUpperCase(), url: 'https://hooks.example.com/p', secret_sealed: { keyId: 'k1', envelope: 'e1' }, previous_sealed: null },
      });
      expect(await meetingHookQueued.handler(sysH.commandCtx, { id: EVENT_ID_UPPER })).toEqual({ id: EVENT_ID, touched: true });
      expect(await meetingHookRecord.handler(sysH.commandCtx, { id: EVENT_ID_UPPER, outcome: 'sent', code: 200 })).toEqual({ id: EVENT_ID, recorded: true });
      expect(await meetingHookDelivery.handler(sysH.queryCtx, { id: EVENT_ID_UPPER })).toMatchObject({ id: EVENT_ID, hookId: HOOK_ID });
      expect(await meetingHookTarget.handler(sysH.queryCtx, { hookId: HOOK_ID_UPPER })).toMatchObject({ userId: USER_ID });
      expect(normalizeUuid(`  ${ORG_ID_UPPER}  `)).toBe(ORG_ID);
    });
  });
});
