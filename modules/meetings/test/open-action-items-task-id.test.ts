// SPDX-License-Identifier: AGPL-3.0-only
// RLS fail-closed unit tests for taskId exposure on meetings.action_item.open_list (#12887):
// 1. Accepted action item whose task is readable under caller RLS returns lowercase taskId.
// 2. Unaccepted (suggested) action item returns taskId: null.
// 3. Accepted action item whose task is hidden by caller RLS (task_id non-null, task_status null)
//    sets taskHidden: true and strictly returns taskId: null without leaking task_id.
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
import { describe, expect, it } from 'vitest';
import type { Database, MemberRole } from '@ludy/db';
import type { Lookup, QueryContext } from '@ludy/kernel-runtime';
import { openActionItemsList } from '../src/open-action-items.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const USER_ID = '00000000-0000-7000-8000-0000000001a1';
const MEETING_ID = '00000000-0000-4000-8000-0000000003a1';
const ITEM_READABLE = '00000000-0000-4000-8000-0000000004a1';
const ITEM_UNACCEPTED = '00000000-0000-4000-8000-0000000004a2';
const ITEM_HIDDEN = '00000000-0000-4000-8000-0000000004a3';
const TASK_READABLE_UPPER = '00000000-0000-4000-8000-0000000009AB';
const TASK_READABLE_LOWER = TASK_READABLE_UPPER.toLowerCase();
const TASK_HIDDEN_SECRET = '00000000-0000-4000-8000-0000000009ff';

const FIXED_NOW = new Date('2026-12-20T09:00:00.000Z');

interface HarnessOpts {
  role?: MemberRole;
  execute: (sqlText: string, compiled: CompiledQuery) => unknown[] | Promise<unknown[]>;
}

function createHarness(opts: HarnessOpts) {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, parameters: compiled.parameters });
      const rows = await opts.execute(normalized, compiled);
      return { rows: rows as R[] };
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
  const ctx = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: USER_ID, aal: 'aal1' as const },
    role: opts.role ?? ('member' as const),
    trx,
    now: FIXED_NOW,
    query: async <O = unknown>(name: string): Promise<Lookup<O>> => ({
      status: 'not_installed' as const,
      module: name.split('.')[0] ?? 'unknown',
    }),
    reviserOf: () => null,
    agent: null,
  } as unknown as QueryContext;

  return { ctx, queries };
}

function makeRawRow(over: Record<string, unknown>) {
  return {
    id: ITEM_READABLE,
    meeting_id: MEETING_ID,
    meeting_title: 'Họp giao ban tuần',
    held_at: new Date('2026-12-20T02:00:00.000Z'),
    title: 'Gửi báo giá khách hàng',
    who_drafted: 'Lan',
    who_parsed: USER_ID,
    when_drafted: '22/12/2026',
    flags: [],
    effective_due: '2026-12-22',
    overdue: false,
    status: 'accepted',
    task_id: TASK_READABLE_UPPER,
    task_status: 'todo',
    seat_title: 'Trưởng nhóm Kinh doanh',
    seat_holder: USER_ID,
    updated_at: '2026-12-20T03:00:00.000Z',
    is_recorder: true,
    ...over,
  };
}

describe('openActionItemsList RLS-safe taskId exposure (#12887)', () => {
  it('returns canonical lowercase taskId for caller-readable accepted tasks', async () => {
    const harness = createHarness({
      execute: (sqlText) => {
        if (sqlText.includes('as total_open')) return [{ total_open: 1, overdue_count: 0 }];
        if (sqlText.includes('as held_at')) {
          return [
            makeRawRow({
              id: ITEM_READABLE,
              status: 'accepted',
              task_id: TASK_READABLE_UPPER,
              task_status: 'in_progress',
            }),
          ];
        }
        return [];
      },
    });

    const res = await openActionItemsList.handler(harness.ctx, {});
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]?.assigned).toBe(true);
    expect(res.rows[0]?.taskId).toBe(TASK_READABLE_LOWER);
    expect(res.rows[0]?.taskStatus).toBe('in_progress');
    expect(res.rows[0]?.taskHidden).toBeUndefined();
  });

  it('returns taskId: null for unaccepted (suggested) action items', async () => {
    const harness = createHarness({
      execute: (sqlText) => {
        if (sqlText.includes('as total_open')) return [{ total_open: 1, overdue_count: 0 }];
        if (sqlText.includes('as held_at')) {
          return [
            makeRawRow({
              id: ITEM_UNACCEPTED,
              status: 'suggested',
              task_id: null,
              task_status: null,
              seat_title: null,
              seat_holder: null,
            }),
          ];
        }
        return [];
      },
    });

    const res = await openActionItemsList.handler(harness.ctx, {});
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]?.assigned).toBe(false);
    expect(res.rows[0]?.taskId).toBeNull();
    expect(res.rows[0]?.taskStatus).toBeNull();
    expect(res.rows[0]?.taskHidden).toBeUndefined();
  });

  it('fails closed with taskId: null and taskHidden: true when caller RLS hides the linked task', async () => {
    const harness = createHarness({
      execute: (sqlText) => {
        if (sqlText.includes('as total_open')) return [{ total_open: 1, overdue_count: 0 }];
        if (sqlText.includes('as held_at')) {
          return [
            makeRawRow({
              id: ITEM_HIDDEN,
              status: 'accepted',
              task_id: TASK_HIDDEN_SECRET,
              task_status: null,
              seat_title: null,
              seat_holder: null,
            }),
          ];
        }
        return [];
      },
    });

    const res = await openActionItemsList.handler(harness.ctx, {});
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]?.assigned).toBe(true);
    expect(res.rows[0]?.taskHidden).toBe(true);
    expect(res.rows[0]?.taskStatus).toBeNull();
    expect(res.rows[0]?.taskId).toBeNull();
    expect(JSON.stringify(res)).not.toContain(TASK_HIDDEN_SECRET);
  });

  it('enforces per-row RLS taskId rules cleanly across mixed rows in one response', async () => {
    const harness = createHarness({
      execute: (sqlText) => {
        if (sqlText.includes('as total_open')) return [{ total_open: 3, overdue_count: 0 }];
        if (sqlText.includes('as held_at')) {
          return [
            makeRawRow({
              id: ITEM_READABLE,
              status: 'accepted',
              task_id: TASK_READABLE_UPPER,
              task_status: 'todo',
            }),
            makeRawRow({
              id: ITEM_UNACCEPTED,
              status: 'suggested',
              task_id: null,
              task_status: null,
              seat_title: null,
              seat_holder: null,
            }),
            makeRawRow({
              id: ITEM_HIDDEN,
              status: 'accepted',
              task_id: TASK_HIDDEN_SECRET,
              task_status: null,
              seat_title: null,
              seat_holder: null,
            }),
          ];
        }
        return [];
      },
    });

    const res = await openActionItemsList.handler(harness.ctx, {});
    expect(res.rows).toHaveLength(3);
    const byId = new Map(res.rows.map((row) => [row.id, row]));
    expect(byId.get(ITEM_READABLE)?.taskId).toBe(TASK_READABLE_LOWER);
    expect(byId.get(ITEM_READABLE)?.taskHidden).toBeUndefined();
    expect(byId.get(ITEM_UNACCEPTED)?.taskId).toBeNull();
    expect(byId.get(ITEM_UNACCEPTED)?.taskHidden).toBeUndefined();
    expect(byId.get(ITEM_HIDDEN)?.taskId).toBeNull();
    expect(byId.get(ITEM_HIDDEN)?.taskHidden).toBe(true);
    expect(JSON.stringify(res)).not.toContain(TASK_HIDDEN_SECRET);
  });

  it('applies urgency, assigneeUserId, and meetingId filters in SQL before LIMIT/OFFSET and returns whole-scope counts and options', async () => {
    const harness = createHarness({
      execute: (sqlText) => {
        if (sqlText.includes('as fallback_name')) {
          return [{ id: USER_ID, fallback_name: 'Lan' }];
        }
        if (sqlText.includes('member_profiles')) {
          return [{ user_id: USER_ID, email: 'lan@example.com', display_name: 'Chị Lan' }];
        }
        if (sqlText.includes('from ludy_meetings.meeting m') && sqlText.includes('m.title as name')) {
          return [{ id: MEETING_ID, name: 'Họp giao ban tuần' }];
        }
        if (sqlText.includes('as total_open')) {
          return [{ total_open: 45, overdue_count: 35, today_count: 4, this_week_count: 8 }];
        }
        if (sqlText.includes('as held_at')) {
          return [
            makeRawRow({
              id: ITEM_READABLE,
              effective_due: '2026-12-20',
              overdue: false,
            }),
          ];
        }
        return [];
      },
    });

    const res = await openActionItemsList.handler(harness.ctx, {
      urgency: 'today',
      assigneeUserId: USER_ID,
      meetingId: MEETING_ID,
    });

    expect(res.totalOpen).toBe(45);
    expect(res.overdueCount).toBe(35);
    expect(res.todayCount).toBe(4);
    expect(res.thisWeekCount).toBe(8);
    expect(res.assigneeOptions).toEqual([{ id: USER_ID, name: 'Chị Lan' }]);
    expect(res.meetingOptions).toEqual([{ id: MEETING_ID, name: 'Họp giao ban tuần' }]);

    const rowsQuery = harness.queries.find((q) => q.sql.includes('as held_at'));
    expect(rowsQuery).toBeDefined();
    expect(rowsQuery?.parameters).toContain(USER_ID);
    expect(rowsQuery?.parameters).toContain(MEETING_ID);
    expect(rowsQuery?.parameters).toContain('2026-12-20');
    expect(rowsQuery?.sql).toContain('m.id =');
    expect(rowsQuery?.sql).toContain('coalesce(p.holder_user_id, a.who_parsed) =');
  });
});
