// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { SERIES_ITEMS_MAX } from '@ludy/kernel-contract';
import { openItemsOf, openItemsOfBatch, seriesCardItemsOf } from '../src/series.ts';

interface FakeRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string | null;
  when_parsed: string | null;
  status: string;
  task_id: string | null;
  task_status: string | null;
  task_due: string | Date | null;
  seat_title: string | null;
  seat_holder: string | null;
}

function makeFakeTrx(rows: FakeRow[]) {
  let executeCalls = 0;
  let orderBys = 0;
  const builder = {
    leftJoin() {
      return builder;
    },
    select() {
      return builder;
    },
    where() {
      return builder;
    },
    orderBy() {
      orderBys += 1;
      return builder;
    },
    async execute() {
      executeCalls += 1;
      return rows;
    },
  };
  const trx = {
    selectFrom() {
      return builder;
    },
  } as unknown as Parameters<typeof openItemsOfBatch>[0];
  return {
    trx,
    getExecuteCalls: () => executeCalls,
    getOrderBys: () => orderBys,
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
    expect(fake.getOrderBys()).toBe(4);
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

  // #7448: an accepted item whose task the caller cannot read (row security hides it: a private project they are not part of) has no status, and its task may be done, so it is not an open item. The readers
  // that count, remind or feed a model leave it out; only the series card shows it, without a status and marked hidden.
  it('leaves out an item whose task the caller cannot read, except for the series card, which marks it hidden with no status', async () => {
    const m = '00000000-0000-4000-8000-000000000004';
    const rows = [
      row(m, 'visible', { status: 'accepted', task_id: 't1', task_status: 'todo' }),
      row(m, 'hidden', { status: 'accepted', task_id: 't2', task_status: null }),
      row(m, 'suggested'),
    ];
    const open = (await openItemsOfBatch(makeFakeTrx(rows).trx, 'org-1', [m])).get(m) ?? [];
    expect(open.map((i) => i.id)).toEqual(['visible', 'suggested']);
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
});
