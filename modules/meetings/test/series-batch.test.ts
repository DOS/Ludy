// SPDX-License-Identifier: AGPL-3.0-only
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
import type { Database } from '@ludy/db';
import { SERIES_ITEMS_MAX, SERIES_TASK_STATUSES } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { SERIES_ITEMS_SQL_BOUND, openItemsOf, openItemsOfBatch, seriesCardItemsOf, seriesOpenItems, seriesSet } from '../src/series.ts';

interface FakeRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  when_parsed: string | null;
  status: string;
  task_id: string | null;
  task_status: string | null;
  task_due: string | Date | null;
  seat_title: string | null;
  seat_holder: string | null;
}

function makeFakeTrx(rows: FakeRow[]) {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return { rows: rows as unknown as R[] };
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
  return {
    trx: db as unknown as Transaction<Database>,
    queries,
    getExecuteCalls: () => queries.length,
  };
}

const row = (meetingId: string, id: string, over: Partial<FakeRow> = {}): FakeRow => ({
  meeting_id: meetingId,
  id,
  title: `Item ${id}`,
  who_drafted: 'Lan',
  who_parsed: 'u-lan',
  when_drafted: 'thứ sáu',
  when_parsed: null,
  status: 'suggested',
  task_id: null,
  task_status: null,
  task_due: null,
  seat_title: null,
  seat_holder: null,
  ...over,
});

describe('openItemsOfBatch (#6546)', () => {
  it('returns an empty map with zero queries when meetingIds is empty', async () => {
    const fake = makeFakeTrx([]);
    const result = await openItemsOfBatch(fake.trx, 'org-1', []);
    expect(result.size).toBe(0);
    expect(fake.getExecuteCalls()).toBe(0);
  });

  it('batches multiple meetings into one SQL round-trip, filters closed tasks, and caps each meeting at SERIES_ITEMS_MAX', async () => {
    const m1 = '00000000-0000-4000-8000-000000000001';
    const m2 = '00000000-0000-4000-8000-000000000002';
    const rows: FakeRow[] = [
      row(m1, 'i-open-1', { task_status: 'todo', status: 'accepted', task_id: 't1', task_due: '2026-12-01T00:00:00.000Z', seat_title: 'Sales', seat_holder: 'u-nam' }),
      row(m1, 'i-done', { task_status: 'done', status: 'accepted', task_id: 't2' }),
      row(m1, 'i-cancelled', { task_status: 'cancelled', status: 'accepted', task_id: 't3' }),
      row(m1, 'i-open-2', { task_status: null, when_parsed: '2026-12-05' }),
      ...Array.from({ length: SERIES_ITEMS_MAX + 5 }, (_, idx) => row(m2, `m2-${idx}`)),
    ];
    const fake = makeFakeTrx(rows);
    const map = await openItemsOfBatch(fake.trx, 'org-1', [m1, m2, m1]);

    expect(fake.getExecuteCalls()).toBe(1);
    const sqlText = fake.queries[0]!.sql.toLowerCase().replace(/\s+/g, ' ');
    expect(sqlText).toContain('row_number() over ( partition by i.meeting_id order by i.transcript_seconds, i.created_at, i.id )');
    expect(sqlText).toContain('order by meeting_id, rn');
    expect(fake.queries[0]!.parameters).toContain(SERIES_ITEMS_SQL_BOUND);
    expect(map.get(m1)).toEqual([
      {
        id: 'i-open-1',
        title: 'Item i-open-1',
        who: 'Lan',
        whoUserId: 'u-nam',
        assigneeSeat: 'Sales',
        when: 'thứ sáu',
        whenDate: null,
        whoMoved: true,
        assigned: true,
        taskStatus: 'todo',
        due: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'i-open-2',
        title: 'Item i-open-2',
        who: 'Lan',
        whoUserId: 'u-lan',
        assigneeSeat: null,
        when: 'thứ sáu',
        whenDate: '2026-12-05',
        whoMoved: false,
        assigned: false,
        taskStatus: null,
        due: null,
      },
    ]);
    expect(map.get(m2)).toHaveLength(SERIES_ITEMS_MAX);
  });

  // #7315: the drafted name no longer says who has the task when its seat is held by someone other than the person the item was parsed to (or by anyone when nobody was parsed).
  it('marks an item whose task moved to another seat holder, and only that one', async () => {
    const m = '00000000-0000-4000-8000-000000000003';
    const fake = makeFakeTrx([
      row(m, 'moved', { seat_holder: 'u-nam', who_parsed: 'u-lan' }),
      row(m, 'moved-unparsed', { seat_holder: 'u-nam', who_parsed: null }),
      row(m, 'same-person', { seat_holder: 'u-lan', who_parsed: 'u-lan' }),
      row(m, 'vacant-seat', { seat_title: 'Sales', seat_holder: null, who_parsed: 'u-lan' }),
      row(m, 'no-seat', { seat_holder: null, who_parsed: null }),
    ]);
    const items = (await openItemsOfBatch(fake.trx, 'org-1', [m])).get(m) ?? [];
    expect(items.map((i) => [i.id, i.whoMoved])).toEqual([
      ['moved', true],
      ['moved-unparsed', true],
      ['same-person', false],
      ['vacant-seat', false],
      ['no-seat', false],
    ]);
  });

  // #7448: an accepted item whose task the caller cannot read (row security hides it: a private project they are not part of) has no status. Every reader keeps listing it, as the digest and the weekly notice
  // count it as open on purpose; only the series card asks for it to be marked hidden, with no status.
  it('keeps listing an item whose task the caller cannot read, and marks it hidden only for the series card', async () => {
    const m = '00000000-0000-4000-8000-000000000004';
    const rows = [
      row(m, 'visible', { status: 'accepted', task_id: 't1', task_status: 'todo' }),
      row(m, 'hidden', { status: 'accepted', task_id: 't2', task_status: null }),
      row(m, 'suggested'),
    ];
    const open = (await openItemsOfBatch(makeFakeTrx(rows).trx, 'org-1', [m])).get(m) ?? [];
    expect(open.map((i) => i.id)).toEqual(['visible', 'hidden', 'suggested']);
    expect(open.some((i) => 'taskHidden' in i)).toBe(false);
    const card = await seriesCardItemsOf(makeFakeTrx(rows).trx, 'org-1', m);
    expect(card.cut).toBe(false);
    expect(card.items.map((i) => [i.id, i.taskStatus, i.taskHidden ?? false])).toEqual([
      ['visible', 'todo', false],
      ['hidden', null, true],
      ['suggested', null, false],
    ]);
  });

  // #7448: the list stops at SERIES_ITEMS_MAX, and the card is told so.
  it('says the list was cut at SERIES_ITEMS_MAX only when there was more behind it', async () => {
    const m = '00000000-0000-4000-8000-000000000005';
    const exact = Array.from({ length: SERIES_ITEMS_MAX }, (_, idx) => row(m, `x-${idx}`));
    expect(await seriesCardItemsOf(makeFakeTrx(exact).trx, 'org-1', m)).toMatchObject({ cut: false });
    const more = [...exact, row(m, 'one-more')];
    const card = await seriesCardItemsOf(makeFakeTrx(more).trx, 'org-1', m);
    expect(card.cut).toBe(true);
    expect(card.items).toHaveLength(SERIES_ITEMS_MAX);
  });

  it('delegates openItemsOf to the same batch query', async () => {
    const m1 = '00000000-0000-4000-8000-000000000001';
    const fake = makeFakeTrx([row(m1, 'i-1')]);
    const items = await openItemsOf(fake.trx, 'org-1', m1);
    expect(fake.getExecuteCalls()).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('i-1');
  });

  it('pushes open task-status filtering and per-meeting row bound into SQL while preserving null status for unaccepted and RLS-hidden items (#10145, #11469)', async () => {
    const m1 = '00000000-0000-4000-8000-000000000006';
    const fake = makeFakeTrx([]);
    await openItemsOfBatch(fake.trx, 'org-1', [m1]);
    expect(fake.queries).toHaveLength(1);
    const compiled = fake.queries[0]!;
    const sqlText = compiled.sql.toLowerCase().replace(/\s+/g, ' ');
    expect(sqlText).toContain('(t.status is null or t.status = any($3::text[]))');
    expect(sqlText).toContain('where rn <= $4');
    expect(compiled.parameters).toContainEqual([...SERIES_TASK_STATUSES]);
    expect(compiled.parameters).toContain(SERIES_ITEMS_SQL_BOUND);
  });
});

interface RecordedQuery {
  kind: 'select' | 'update';
  sql: string;
  parameters: readonly unknown[];
  forUpdate: boolean;
}

function makeSeriesTrx(plan: { responses: unknown[][] }) {
  const calls: RecordedQuery[] = [];
  const queue = [...plan.responses];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const normalized = compiled.sql.toLowerCase().replace(/\s+/g, ' ');
      calls.push({
        kind: normalized.startsWith('update') ? 'update' : 'select',
        sql: compiled.sql,
        parameters: compiled.parameters,
        forUpdate: normalized.includes('for update'),
      });
      return { rows: (queue.shift() ?? []) as R[] };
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

  return { trx: db as unknown as Transaction<Database>, calls };
}

describe('seriesSet and seriesOpenItems hardening (#10145)', () => {
  const orgId = '00000000-0000-4000-8000-000000000099';
  const recorderId = '00000000-0000-4000-8000-000000000088';
  const mLow = '00000000-0000-4000-8000-000000000010';
  const mHigh = '00000000-0000-4000-8000-000000000020';
  const existingSeries = '00000000-0000-4000-8000-000000000077';

  const makeQueryCtx = (trx: Parameters<typeof openItemsOfBatch>[0]): Parameters<typeof seriesOpenItems.handler>[0] =>
    ({ trx, orgId, actor: { type: 'user', userId: recorderId } }) as unknown as Parameters<typeof seriesOpenItems.handler>[0];

  const makeCmdCtx = (trx: Parameters<typeof openItemsOfBatch>[0], audits: unknown[] = []): Parameters<typeof seriesSet.handler>[0] =>
    ({
      trx,
      orgId,
      actor: { type: 'user', userId: recorderId },
      audit: (detail: unknown) => {
        audits.push(detail);
      },
    }) as unknown as Parameters<typeof seriesSet.handler>[0];

  it('throws typed 404 MEETING_NOT_FOUND instead of 500 NoResultError when current meeting vanishes in seriesOpenItems', async () => {
    const { trx } = makeSeriesTrx({
      responses: [
        [{ id: mHigh, recorder_user_id: recorderId, text_day: null }],
        [],
      ],
    });
    const err = await seriesOpenItems.handler(makeQueryCtx(trx), { meetingId: mHigh }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('normalizes string timestamps in seriesOpenItems without throwing on .toISOString()', async () => {
    const { trx } = makeSeriesTrx({
      responses: [
        [{ id: mHigh, recorder_user_id: recorderId, text_day: null }],
        [{ series_id: existingSeries, at: '2026-12-08T08:00:00Z' }],
        [{ id: mLow, title: 'Họp tuần trước', at: '2026-12-01T08:00:00Z' }],
        [],
      ],
    });
    const result = await seriesOpenItems.handler(makeQueryCtx(trx), { meetingId: mHigh });
    expect(result).toEqual({
      meetingId: mHigh,
      inSeries: true,
      previous: { meetingId: mLow, title: 'Họp tuần trước', startedAt: '2026-12-01T08:00:00.000Z' },
      items: [],
    });
  });

  it('locks both meetings in ascending id order FOR UPDATE, normalizes string timestamps, and only updates rows whose series_id changed', async () => {
    const audits: unknown[] = [];
    const { trx, calls } = makeSeriesTrx({
      responses: [
        [{ id: mHigh, recorder_user_id: recorderId, text_day: null }],
        [{ id: mLow, recorder_user_id: recorderId, text_day: null }],
        [
          { id: mLow, series_id: existingSeries, recorder_user_id: recorderId, text_day: null, at: '2026-12-01T08:00:00Z' },
          { id: mHigh, series_id: null, recorder_user_id: recorderId, text_day: null, at: '2026-12-08T08:00:00Z' },
        ],
        [],
      ],
    });

    // Pass reversed id order (mHigh -> mLow) to confirm sortedIds reorders the lock query to [mLow, mHigh].
    const res = await seriesSet.handler(makeCmdCtx(trx, audits), { meetingId: mHigh, previousMeetingId: mLow });
    expect(res).toEqual({ meetingId: mHigh, inSeries: true });
    const lockCall = calls.find((c) => c.kind === 'select' && c.forUpdate);
    expect(lockCall).toBeDefined();
    expect(lockCall?.sql.toLowerCase().replaceAll('"', '')).toContain('order by id asc for update');
    expect(lockCall?.parameters).toEqual([orgId, mLow, mHigh]);

    const updates = calls.filter((c) => c.kind === 'update');
    expect(updates).toHaveLength(1);
    expect(updates[0]?.parameters).toEqual([existingSeries, orgId, mHigh]);
    expect(audits).toEqual([{ meetingId: mHigh, previousMeetingId: mLow, inSeries: true }]);
  });

  it('throws typed 404 MEETING_NOT_FOUND instead of false 422 SERIES_ORDER when a meeting disappears before the lock', async () => {
    const { trx } = makeSeriesTrx({
      responses: [
        [{ id: mHigh, recorder_user_id: recorderId, text_day: null }],
        [{ id: mLow, recorder_user_id: recorderId, text_day: null }],
        [{ id: mHigh, series_id: null, recorder_user_id: recorderId, text_day: null, at: '2026-12-08T08:00:00Z' }],
      ],
    });
    const err = await seriesSet.handler(makeCmdCtx(trx), { meetingId: mHigh, previousMeetingId: mLow }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('locks input.meetingId FOR UPDATE when leaving a series and throws 404 if missing', async () => {
    const { trx, calls } = makeSeriesTrx({
      responses: [
        [{ id: mHigh, recorder_user_id: recorderId, text_day: null }],
        [],
      ],
    });
    const err = await seriesSet.handler(makeCmdCtx(trx), { meetingId: mHigh, previousMeetingId: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(calls.some((c) => c.kind === 'select' && c.forUpdate)).toBe(true);
    expect(calls.some((c) => c.kind === 'update')).toBe(false);
  });
});
