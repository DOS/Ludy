// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for meetings digest hardening (#10502):
// - extractDigestDecisions (BOM, NBSP, BiDi, zero-width, non-array, non-string, scan bounds)
// - assembleDigestWindow (meeting/decision/item caps, cut accuracy, scanCut propagation)
// - digestFacts SQL guards (coalesce(started_at, created_at), CASE WHEN jsonb_typeof, keyset pagination across invisible-only batches, bounded scanCut)
// - digestStart live-run guard (409 VY_RUN_BUSY when live=true or run.live fails closed)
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
  DIGEST_DECISIONS_MAX,
  DIGEST_ITEMS_MAX,
  DIGEST_MEETINGS_MAX,
  type DigestMeeting,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  DIGEST_FEATURE,
  DIGEST_SCAN_BATCH,
  DIGEST_SCAN_BATCHES_MAX,
  assembleDigestWindow,
  digestFacts,
  digestStart,
  extractDigestDecisions,
  type DigestCandidate,
} from '../src/digest.ts';
import { setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000bb';
const USER_ID = '00000000-0000-7000-8000-000000000202';
const RUN_ID = '00000000-0000-7000-8000-000000000902';

const meetingId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const itemId = (n: number): string => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const sampleItem = (n: number): DigestMeeting['items'][number] => ({
  id: itemId(n),
  title: `Việc ${n}`,
  who: 'Lan',
  whoUserId: null,
  assigneeSeat: null,
  whoMoved: false,
  when: 'thứ sáu',
  whenDate: null,
  assigned: false,
  taskStatus: null,
  due: null,
});

interface MockBatchRow {
  id: string;
  title: string;
  started_at: Date;
  started_at_raw: string;
}

function createDigestHarness(opts: {
  batches?: MockBatchRow[][];
  resultsByMeeting?: Map<string, unknown>;
  liveStatus?: { status: 'ok'; value: { live: boolean } } | { status: 'error'; error: DomainError };
  now?: Date;
} = {}) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const queryCalls: Array<{ name: string; input: unknown }> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const audits: Record<string, unknown>[] = [];
  let batchIndex = 0;
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          events.push('advisory_lock');
          return { rows: [] as R[] };
        }
        if (lower.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: true }] as R[] };
        }
        if (lower.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: false }] as R[] };
        }
        if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: false }] as R[] };
        }
        if (lower.includes('from "ludy_meetings"."meeting" as "m"')) {
          events.push(`meetings_batch_${batchIndex}`);
          const rows = opts.batches?.[batchIndex] ?? [];
          batchIndex += 1;
          return { rows: rows as R[] };
        }
        if (lower.startsWith('select "meeting_id", "decisions" from "ludy_meetings"."meeting_result"')) {
          events.push('meeting_results');
          const rows: Array<{ meeting_id: string; decisions: unknown }> = [];
          const map = opts.resultsByMeeting ?? new Map<string, unknown>();
          for (const param of compiled.parameters) {
            if (typeof param === 'string' && map.has(param)) {
              rows.push({ meeting_id: param, decisions: map.get(param) });
            }
          }
          return { rows: rows as R[] };
        }
        if (lower.includes('from "ludy_meetings"."action_item" as "i"')) {
          events.push('open_items');
          return { rows: [] as R[] };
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
  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    now: opts.now ?? new Date('2026-11-16T08:00:00.000Z'),
    installed: () => false,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    query: async (name: string, input: unknown) => {
      events.push(`query:${name}`);
      queryCalls.push({ name, input });
      if (name === 'kernel.member_vy.run.live') {
        return opts.liveStatus ?? { status: 'ok' as const, value: { live: false } };
      }
      return { status: 'ok' as const, value: null };
    },
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      return { runId: RUN_ID };
    },
  };

  return {
    queries,
    events,
    queryCalls,
    runCalls,
    audits,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

beforeEach(() => {
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(false);
});

describe('meetings digest hardening (#10502)', () => {
  describe('extractDigestDecisions', () => {
    it('keeps real decisions and drops BOM, NBSP, BiDi, zero-width and blank entries', () => {
      expect(extractDigestDecisions(['Ship it', '\uFEFF', '\u00A0 ', '\u200B', '\u202E\u202C', '   ', ''])).toEqual(['Ship it']);
    });

    it('never throws on null, objects, scalars or mixed-type arrays', () => {
      expect(extractDigestDecisions(null)).toEqual([]);
      expect(extractDigestDecisions({ a: 1 })).toEqual([]);
      expect(extractDigestDecisions('scalar')).toEqual([]);
      expect(extractDigestDecisions([1, null, undefined, {}, 'ok'])).toEqual(['ok']);
    });
  });

  describe('assembleDigestWindow', () => {
    it('applies meeting, decision and item caps and tracks cut accurately', () => {
      const candidate = (n: number, decisions: string[], items: DigestMeeting['items']): DigestCandidate => ({
        meetingId: meetingId(n),
        title: `Họp ${n}`,
        startedAt: '2026-11-15T02:00:00.000Z',
        decisions,
        items,
      });

      // Empty-after-filter candidates do not set cut unless scanCut is true.
      expect(assembleDigestWindow([candidate(1, [], [])], false)).toEqual({ meetings: [], cut: false, empty: true });
      expect(assembleDigestWindow([candidate(1, [], [])], true)).toEqual({ meetings: [], cut: true, empty: true });

      // More than DIGEST_MEETINGS_MAX candidates caps at DIGEST_MEETINGS_MAX and flips cut=true.
      const overflowMeetings = Array.from({ length: DIGEST_MEETINGS_MAX + 1 }, (_, i) => candidate(i + 1, [`Q${i + 1}`], []));
      const cappedMeetings = assembleDigestWindow(overflowMeetings, false);
      expect(cappedMeetings.cut).toBe(true);
      expect(cappedMeetings.empty).toBe(false);
      expect(cappedMeetings.meetings.flatMap((m) => m.decisions)).toHaveLength(DIGEST_DECISIONS_MAX);

      // Item cap sets cut=true while keeping remaining decisions on later meetings.
      const itemsOverflow = assembleDigestWindow(
        [
          candidate(1, ['Q1'], Array.from({ length: DIGEST_ITEMS_MAX + 2 }, (_, i) => sampleItem(i + 1))),
          candidate(2, ['Q2'], [sampleItem(99)]),
        ],
        false,
      );
      expect(itemsOverflow.cut).toBe(true);
      expect(itemsOverflow.meetings).toHaveLength(2);
      expect(itemsOverflow.meetings[0]?.items).toHaveLength(DIGEST_ITEMS_MAX);
      expect(itemsOverflow.meetings[1]?.decisions).toEqual(['Q2']);
      expect(itemsOverflow.meetings[1]?.items).toEqual([]);
    });
  });

  describe('digestFacts keyset pagination and SQL guards', () => {
    it('uses coalesce(m.started_at, m.created_at), guards jsonb_typeof inside CASE WHEN, and paginates past 55 invisible-only meetings without false cut', async () => {
      const makeRow = (n: number): MockBatchRow => {
        const ts = new Date(Date.parse('2026-11-15T10:00:00.000Z') - n * 60_000);
        return {
          id: meetingId(n),
          title: `Họp ${n}`,
          started_at: ts,
          started_at_raw: ts.toISOString(),
        };
      };

      const batch1 = Array.from({ length: DIGEST_SCAN_BATCH }, (_, i) => makeRow(i + 1));
      const realMeeting = makeRow(DIGEST_SCAN_BATCH + 5);
      const batch2 = [
        ...Array.from({ length: 4 }, (_, i) => makeRow(DIGEST_SCAN_BATCH + i + 1)),
        realMeeting,
      ];

      const resultsByMeeting = new Map<string, unknown>();
      for (const row of [...batch1, ...batch2.slice(0, 4)]) {
        resultsByMeeting.set(row.id, ['\uFEFF', '\u00A0']);
      }
      resultsByMeeting.set(realMeeting.id, ['Chốt giá cuối cùng']);

      const h = createDigestHarness({ batches: [batch1, batch2], resultsByMeeting });
      const res = await digestFacts.handler(h.queryCtx, { days: 7 });

      expect(h.getMaxInFlight()).toBe(1);
      expect(res.empty).toBe(false);
      expect(res.cut).toBe(false);
      expect(res.meetings).toHaveLength(1);
      expect(res.meetings[0]).toMatchObject({
        meetingId: realMeeting.id,
        decisions: ['Chốt giá cuối cùng'],
      });

      const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting" as "m"'));
      expect(meetingQueries).toHaveLength(2);
      const firstSql = meetingQueries[0]?.sql ?? '';
      expect(firstSql).toContain('coalesce(m.started_at, m.created_at)');
      expect(firstSql).toContain("pg_catalog.jsonb_typeof(r.decisions) = 'array'");
      expect(firstSql).toContain("CASE WHEN pg_catalog.jsonb_typeof(r.decisions) = 'array' THEN r.decisions ELSE '[]'::jsonb END");

      // Second batch carries parenthesized keyset predicate matching (effective_at DESC, m.id ASC).
      const secondSql = meetingQueries[1]?.sql ?? '';
      expect(secondSql).toContain('coalesce(m.started_at, m.created_at) <');
      expect(secondSql).toContain('m.id >');
      expect(meetingQueries[1]?.parameters).toContain(batch1[batch1.length - 1]?.started_at_raw);
      expect(meetingQueries[1]?.parameters).toContain(batch1[batch1.length - 1]?.id);
    });

    it('caps scanning at DIGEST_SCAN_BATCHES_MAX and sets cut=true when every batch is full', async () => {
      const batches: MockBatchRow[][] = [];
      const resultsByMeeting = new Map<string, unknown>();
      for (let b = 0; b < DIGEST_SCAN_BATCHES_MAX; b += 1) {
        const rows = Array.from({ length: DIGEST_SCAN_BATCH }, (_, i) => {
          const n = b * DIGEST_SCAN_BATCH + i + 1;
          const ts = new Date(Date.parse('2026-11-15T10:00:00.000Z') - n * 1_000);
          const id = meetingId(n);
          resultsByMeeting.set(id, ['\uFEFF']);
          return { id, title: `Họp ẩn ${n}`, started_at: ts, started_at_raw: ts.toISOString() };
        });
        batches.push(rows);
      }

      const h = createDigestHarness({ batches, resultsByMeeting });
      const res = await digestFacts.handler(h.queryCtx, { days: 7 });

      expect(res).toEqual({ days: 7, meetings: [], cut: true, empty: true });
      const meetingQueries = h.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting" as "m"'));
      expect(meetingQueries).toHaveLength(DIGEST_SCAN_BATCHES_MAX);
    });
  });

  describe('digestStart live-run guard', () => {
    it('rejects with 409 VY_RUN_BUSY inside the advisory lock when a digest run is already live', async () => {
      const h = createDigestHarness({ liveStatus: { status: 'ok', value: { live: true } } });
      await expect(digestStart.handler(h.ctx, {})).rejects.toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
      expect(h.events).toEqual([
        'vy_use',
        'kill_switch',
        'budget_check',
        'advisory_lock',
        'vy_use',
        'kill_switch',
        'budget_check',
        'query:kernel.member_vy.run.live',
      ]);
      expect(h.queryCalls).toEqual([{ name: 'kernel.member_vy.run.live', input: { feature: DIGEST_FEATURE } }]);
      expect(h.runCalls).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    });

    it('fails closed with 409 VY_RUN_BUSY when kernel.member_vy.run.live returns a non-ok status', async () => {
      const h = createDigestHarness({
        liveStatus: { status: 'error', error: new DomainError('INTERNAL', 500, 'unavailable') },
      });
      await expect(digestStart.handler(h.ctx, {})).rejects.toMatchObject({ code: 'VY_RUN_BUSY', status: 409 });
      expect(h.runCalls).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    });
  });
});
