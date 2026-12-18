// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 29A Slice 1 (#9782, Epic #9780): contracts, multi-day capacity math, and Lock DAG order.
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
import {
  DEFAULT_WORKING_HOURS,
  MY_WORK_WEEK_CAPACITY_MAX_DAYS,
  TODO_TIMEBLOCK_BATCH_ITEMS_MAX,
  TODO_TIMEBLOCK_BATCH_TASK_BLOCKS_MAX,
  zMyWorkWeekCapacityInput,
  zTodoTimeblockBatch,
  zonedInstant,
  type WorkingHours,
} from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { todoTimeblockBatch } from '../src/todos.ts';
import { computeWeekCapacityAndWindows } from '../src/vy.ts';

const VN = 'Asia/Ho_Chi_Minh';
const ORG_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a50';
const USER_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a51';
const TODO_A = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b01';
const TODO_B = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b02';
const EVENT_A = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c01';
const EVENT_B = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c02';
const TASK_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4d01';

describe('Wave 29A Slice 1 contracts (#9782)', () => {
  it('validates zTodoTimeblockBatch bounds, defaults, and duplicate todoId rejection', () => {
    const parsed = zTodoTimeblockBatch.parse({
      items: [
        { todoId: TODO_A, revision: 2, dueOn: '2026-05-04', dueTime: '09:00', durationMinutes: 60 },
      ],
      taskFocusBlocks: [
        { taskId: TASK_ID, title: '  Hoan thanh bao cao  ', dueOn: '2026-05-04', dueTime: '14:00', durationMinutes: 90 },
      ],
    });
    expect(parsed.items[0]?.timeZone).toBe(VN);
    expect(parsed.taskFocusBlocks[0]?.title).toBe('Hoan thanh bao cao');
    expect(parsed.taskFocusBlocks[0]?.timeZone).toBe(VN);

    // Empty batch is rejected.
    expect(() => zTodoTimeblockBatch.parse({})).toThrow();
    expect(() => zTodoTimeblockBatch.parse({ items: [], taskFocusBlocks: [] })).toThrow();

    // Duplicate todoId (case-insensitive) is rejected.
    expect(() =>
      zTodoTimeblockBatch.parse({
        items: [
          { todoId: TODO_A, dueOn: '2026-05-04', dueTime: '09:00', durationMinutes: 30 },
          { todoId: TODO_A.toUpperCase(), dueOn: '2026-05-04', dueTime: '10:00', durationMinutes: 30 },
        ],
      }),
    ).toThrow();

    // Exceeding max 20 items or max 10 taskFocusBlocks is rejected.
    expect(() =>
      zTodoTimeblockBatch.parse({
        items: Array.from({ length: TODO_TIMEBLOCK_BATCH_ITEMS_MAX + 1 }, (_, i) => ({
          todoId: `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f${String(i).padStart(4, '0')}`,
          dueOn: '2026-05-04',
          dueTime: '09:00',
          durationMinutes: 30,
        })),
      }),
    ).toThrow();
    expect(() =>
      zTodoTimeblockBatch.parse({
        taskFocusBlocks: Array.from({ length: TODO_TIMEBLOCK_BATCH_TASK_BLOCKS_MAX + 1 }, (_, i) => ({
          taskId: TASK_ID,
          title: `Block ${i + 1}`,
          dueOn: '2026-05-04',
          dueTime: '09:00',
          durationMinutes: 30,
        })),
      }),
    ).toThrow();
  });

  it('validates zMyWorkWeekCapacityInput bounds and defaults', () => {
    expect(zMyWorkWeekCapacityInput.parse({ fromDay: '2026-04-27' })).toEqual({
      fromDay: '2026-04-27',
      days: MY_WORK_WEEK_CAPACITY_MAX_DAYS,
      timeZone: VN,
      skipVietnamHolidays: true,
    });
    expect(() => zMyWorkWeekCapacityInput.parse({ fromDay: '2026-04-27', days: 0 })).toThrow();
    expect(() => zMyWorkWeekCapacityInput.parse({ fromDay: '2026-04-27', days: 8 })).toThrow();
    expect(() => zMyWorkWeekCapacityInput.parse({ fromDay: '2026-02-30' })).toThrow();
  });
});

describe('computeWeekCapacityAndWindows (#9782)', () => {
  const monToFri8h: WorkingHours = {
    timeZone: VN,
    windows: [1, 2, 3, 4, 5].flatMap((weekday) => [
      { weekday, start: 8 * 60, end: 12 * 60 },
      { weekday, start: 13 * 60, end: 17 * 60 },
    ]),
  };

  it('marks Vietnam public holidays as 0-capacity off_day when skipVietnamHolidays is true and respects year boundaries', () => {
    // 2026-04-29 (Wed normal), 2026-04-30 (Thu Reunification Day), 2026-05-01 (Fri Labor Day), 2026-05-02 (Sat off).
    const res = computeWeekCapacityAndWindows({
      fromDay: '2026-04-29',
      days: 4,
      timeZone: VN,
      hours: monToFri8h,
      saved: true,
      allBusy: [],
      externalBusy: [],
      plannedTodoIntervals: [],
      skipVietnamHolidays: true,
    });
    expect(res.fromDay).toBe('2026-04-29');
    expect(res.toDay).toBe('2026-05-02');
    expect(res.days.map((d) => [d.day, d.holidayName, d.workingMinutes, d.status])).toEqual([
      ['2026-04-29', null, 480, 'free'],
      ['2026-04-30', 'Ngày Giải phóng miền Nam', 0, 'off_day'],
      ['2026-05-01', 'Ngày Quốc tế Lao động', 0, 'off_day'],
      ['2026-05-02', null, 0, 'off_day'],
    ]);
    expect(res.days[1]?.freeWindows).toEqual([]);
    expect(res.totals.workingMinutes).toBe(480);

    // Cross-year range picks up 2027-01-01.
    const crossYear = computeWeekCapacityAndWindows({
      fromDay: '2026-12-31',
      days: 2,
      timeZone: VN,
      hours: DEFAULT_WORKING_HOURS,
      saved: false,
      allBusy: [],
      externalBusy: [],
      plannedTodoIntervals: [],
      skipVietnamHolidays: true,
    });
    expect(crossYear.days[1]).toMatchObject({
      day: '2027-01-01',
      holidayName: 'Tết Dương lịch',
      workingMinutes: 0,
      status: 'off_day',
    });

    // With skipVietnamHolidays: false, holidayName stays populated while working hours remain active.
    const noSkip = computeWeekCapacityAndWindows({
      fromDay: '2026-04-30',
      days: 1,
      timeZone: VN,
      hours: monToFri8h,
      saved: true,
      allBusy: [],
      externalBusy: [],
      plannedTodoIntervals: [],
      skipVietnamHolidays: false,
    });
    expect(noSkip.days[0]).toMatchObject({
      day: '2026-04-30',
      holidayName: 'Ngày Giải phóng miền Nam',
      workingMinutes: 480,
      availableFocusMinutes: 480,
      status: 'free',
    });
  });

  it('subtracts in-hours external busy only, computes free windows, and classifies balanced/tight/overloaded days', () => {
    const mon = '2026-05-04'; // Monday: 480m work
    const tue = '2026-05-05'; // Tuesday: 480m work
    const wed = '2026-05-06'; // Wednesday: 480m work
    const interval = (day: string, startMin: number, endMin: number) => ({
      start: zonedInstant(VN, day, startMin),
      end: zonedInstant(VN, day, endMin),
    });

    // Mon: 120m meeting inside work + 120m dinner outside work (ignored for working capacity) + 120m todo -> 240/480 = 50% balanced.
    const monMeeting = interval(mon, 9 * 60, 11 * 60);
    const monDinner = interval(mon, 19 * 60, 21 * 60);
    const monTodo = interval(mon, 13 * 60, 15 * 60);

    // Tue: 180m meeting + 240m todo -> 420/480 = 88% tight, 60m available.
    const tueMeeting = interval(tue, 8 * 60, 11 * 60);
    const tueTodo = interval(tue, 13 * 60, 17 * 60);

    // Wed: 240m meeting + two overlapping 180m todos (360m planned) -> 600/480 = 125% overloaded, 0m available.
    const wedMeeting = interval(wed, 8 * 60, 12 * 60);
    const wedTodo1 = interval(wed, 13 * 60, 16 * 60);
    const wedTodo2 = interval(wed, 14 * 60, 17 * 60);

    const externalBusy = [monMeeting, monDinner, tueMeeting, wedMeeting];
    const plannedTodoIntervals = [monTodo, tueTodo, wedTodo1, wedTodo2];
    const allBusy = [...externalBusy, ...plannedTodoIntervals];

    const res = computeWeekCapacityAndWindows({
      fromDay: mon,
      days: 3,
      timeZone: VN,
      hours: monToFri8h,
      saved: true,
      allBusy,
      externalBusy,
      plannedTodoIntervals,
      skipVietnamHolidays: true,
    });

    expect(res.days[0]).toMatchObject({
      day: mon,
      workingMinutes: 480,
      externalBusyMinutes: 120,
      plannedTodoMinutes: 120,
      availableFocusMinutes: 240,
      utilizationPct: 50,
      status: 'balanced',
    });
    expect(res.days[0]?.freeWindows).toEqual([
      { startMinute: 480, endMinute: 540, startTime: '08:00', endTime: '09:00', minutes: 60 },
      { startMinute: 660, endMinute: 720, startTime: '11:00', endTime: '12:00', minutes: 60 },
      { startMinute: 900, endMinute: 1020, startTime: '15:00', endTime: '17:00', minutes: 120 },
    ]);

    expect(res.days[1]).toMatchObject({
      day: tue,
      workingMinutes: 480,
      externalBusyMinutes: 180,
      plannedTodoMinutes: 240,
      availableFocusMinutes: 60,
      utilizationPct: 88,
      status: 'tight',
    });

    expect(res.days[2]).toMatchObject({
      day: wed,
      workingMinutes: 480,
      externalBusyMinutes: 240,
      plannedTodoMinutes: 360,
      availableFocusMinutes: 0,
      utilizationPct: 125,
      status: 'overloaded',
    });
    expect(res.totals).toEqual({
      workingMinutes: 1440,
      externalBusyMinutes: 540,
      plannedTodoMinutes: 720,
      availableFocusMinutes: 300,
      overloadedDays: 1,
    });
  });

  it('preserves exact wall-clock freeWindows across DST spring-forward and fall-back transitions', () => {
    const ny = 'America/New_York';
    const sundayHours: WorkingHours = {
      timeZone: ny,
      windows: [
        { weekday: 7, start: 8 * 60, end: 17 * 60 },
        { weekday: 7, start: 23 * 60, end: 24 * 60 },
      ],
    };

    // 2026-03-08: spring-forward (23h day). 08:00-17:00 and 23:00-24:00 must stay at exact wall-clock times.
    const spring = computeWeekCapacityAndWindows({
      fromDay: '2026-03-08',
      days: 1,
      timeZone: ny,
      hours: sundayHours,
      saved: true,
      allBusy: [],
      externalBusy: [],
      plannedTodoIntervals: [],
      skipVietnamHolidays: false,
    });
    expect(spring.days[0]?.workingMinutes).toBe(600);
    expect(spring.days[0]?.freeWindows).toEqual([
      { startMinute: 480, endMinute: 1020, startTime: '08:00', endTime: '17:00', minutes: 540 },
      { startMinute: 1380, endMinute: 1440, startTime: '23:00', endTime: '24:00', minutes: 60 },
    ]);

    // 2026-11-01: fall-back (25h day). 23:00-24:00 must not be truncated by elapsed-minute clamping.
    const fall = computeWeekCapacityAndWindows({
      fromDay: '2026-11-01',
      days: 1,
      timeZone: ny,
      hours: sundayHours,
      saved: true,
      allBusy: [],
      externalBusy: [],
      plannedTodoIntervals: [],
      skipVietnamHolidays: false,
    });
    expect(fall.days[0]?.workingMinutes).toBe(600);
    expect(fall.days[0]?.freeWindows).toEqual([
      { startMinute: 480, endMinute: 1020, startTime: '08:00', endTime: '17:00', minutes: 540 },
      { startMinute: 1380, endMinute: 1440, startTime: '23:00', endTime: '24:00', minutes: 60 },
    ]);
  });
});

describe('todoTimeblockBatch Lock DAG ordering (#9782)', () => {
  it('acquires todo_sort_order -> sorted ludy_notes.todo FOR UPDATE -> sorted calendar_event FOR UPDATE', async () => {
    const queries: CompiledQuery[] = [];
    const conn: DatabaseConnection = {
      executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
        queries.push(compiled);
        const s = compiled.sql.toLowerCase();
        if (s.includes('from "ludy_kernel"."task"')) {
          return { rows: [{ id: TASK_ID }] } as QueryResult<R>;
        }
        if (s.includes('pg_advisory_xact_lock')) {
          return { rows: [{ pg_advisory_xact_lock: '' }] } as QueryResult<R>;
        }
        if (s.includes('select "id", "sort_key" from "ludy_notes"."todo"')) {
          return { rows: [] } as QueryResult<R>;
        }
        if (s.includes('with locked as materialized')) {
          return { rows: [{ n: 2 }] } as QueryResult<R>;
        }
        if (s.includes('from "ludy_notes"."todo"') && s.includes('"calendar_event_id"')) {
          return {
            rows: [
              {
                id: TODO_A,
                status: 'open',
                due_on: null,
                due_at: null,
                time_zone: VN,
                duration_minutes: 30,
                calendar_event_id: EVENT_B,
                task_id: null,
                remind_at: null,
                revision: 1,
                deleted_at: null,
              },
              {
                id: TODO_B,
                status: 'open',
                due_on: null,
                due_at: null,
                time_zone: VN,
                duration_minutes: 30,
                calendar_event_id: EVENT_A,
                task_id: null,
                remind_at: null,
                revision: 1,
                deleted_at: null,
              },
            ],
          } as QueryResult<R>;
        }
        if (s.includes('from "ludy_kernel"."calendar_event"') && s.includes('for update')) {
          return {
            rows: [
              { id: EVENT_A, status: 'active' },
              { id: EVENT_B, status: 'active' },
            ],
          } as QueryResult<R>;
        }
        if (s.startsWith('update "ludy_notes"."todo"')) {
          const todoId = compiled.parameters.find((p) => p === TODO_A || p === TODO_B) as string;
          return { rows: [{ id: todoId, revision: 2 }] } as QueryResult<R>;
        }
        if (s.startsWith('insert into "ludy_kernel"."calendar_event"')) {
          return { rows: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c99' }] } as QueryResult<R>;
        }
        if (s.startsWith('insert into "ludy_notes"."todo"')) {
          return { rows: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b99', revision: 1 }] } as QueryResult<R>;
        }
        return { rows: [] } as QueryResult<R>;
      },
      streamQuery: (() => {
        throw new Error('streamQuery not implemented');
      }) as DatabaseConnection['streamQuery'],
    };

    const driver: Driver = {
      init: async () => {},
      acquireConnection: async () => conn,
      beginTransaction: async () => {},
      commitTransaction: async () => {},
      rollbackTransaction: async () => {},
      releaseConnection: async () => {},
      destroy: async () => {},
    };
    const db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (inst) => new PostgresIntrospector(inst),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
    const audits: Record<string, unknown>[] = [];
    const ctx = {
      orgId: ORG_ID,
      now: new Date('2026-05-04T01:00:00.000Z'),
      role: 'member',
      actor: { type: 'user', userId: USER_ID, sessionId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99' },
      trx: db as unknown as Transaction<Database>,
      audit: (fact: Record<string, unknown>) => {
        audits.push(fact);
      },
    } as unknown as CommandContext;

    const input = zTodoTimeblockBatch.parse({
      // Deliberately reverse UUID order to prove canonical sorting in lockTodosInOrder.
      items: [
        { todoId: TODO_B, revision: 1, dueOn: '2026-05-04', dueTime: '09:00', durationMinutes: 60 },
        { todoId: TODO_A, revision: 1, dueOn: '2026-05-04', dueTime: '10:30', durationMinutes: 45 },
      ],
      taskFocusBlocks: [
        { taskId: TASK_ID, title: 'Bi mat focus block', dueOn: '2026-05-04', dueTime: '14:00', durationMinutes: 60 },
      ],
    });

    const out = await todoTimeblockBatch.handler(ctx, input);
    expect(out.applied).toHaveLength(2);
    expect(out.createdFocusTodos).toHaveLength(1);
    expect(out.skipped).toEqual([]);

    const sortLockIdx = queries.findIndex((q) => q.sql.includes('pg_advisory_xact_lock'));
    const todoLockIdx = queries.findIndex((q) => q.sql.toLowerCase().includes('with locked as materialized'));
    const calLockIdx = queries.findIndex(
      (q) => q.sql.toLowerCase().includes('from "ludy_kernel"."calendar_event"') && q.sql.toLowerCase().includes('for update'),
    );
    expect(sortLockIdx).toBeGreaterThanOrEqual(0);
    expect(todoLockIdx).toBeGreaterThan(sortLockIdx);
    expect(calLockIdx).toBeGreaterThan(todoLockIdx);

    // lockTodosInOrder received sorted UUIDs [TODO_A, TODO_B] even though input passed [TODO_B, TODO_A].
    expect(queries[todoLockIdx]?.parameters[1]).toEqual([TODO_A, TODO_B]);
    // Audit has zero PII text and does not leak linked taskId.
    expect(JSON.stringify(audits[0])).not.toContain('Bi mat focus block');
    expect(JSON.stringify(audits[0])).not.toContain(TASK_ID);
  });
});
