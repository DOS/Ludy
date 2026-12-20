// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic free-slot suggestions and conflict checks on meeting action item timeboxing (#8659).
import { describe, expect, it } from 'vitest';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';
import {
  describeSlotConflicts,
  findNextFreeTimeboxSlots,
} from '../src/lib/meeting-timebox-suggest.ts';

function makeCalendarItem(
  overrides: Partial<MyWorkCalendarItem> & Pick<MyWorkCalendarItem, 'id' | 'source' | 'kind' | 'day' | 'startTime' | 'endTime' | 'startMin' | 'endMin'>,
): MyWorkCalendarItem {
  return {
    durationMinutes: overrides.endMin - overrides.startMin,
    title: 'Sample item',
    ...overrides,
  };
}

describe('findNextFreeTimeboxSlots', () => {
  it('rounds up today with a 15-minute buffer, skips lunch, weekends, and VN holidays', () => {
    // 2027-04-29 (Thu) 11:20 Asia/Ho_Chi_Minh (+07:00) -> 11:20 + 15m = 11:35 -> next 30m slot is 12:00 (lunch!) -> 13:30!
    // Next day 2027-04-30 (Fri) is Reunification Day (VN holiday), 2027-05-01 (Sat) + 2027-05-02 (Sun) are weekend/Labor Day,
    // 2027-05-03 (Mon) is observed Labor Day holiday (if observed) or workday; verify 2027-04-30 is strictly skipped.
    const nowMs = Date.parse('2027-04-29T11:20:00+07:00');
    const busyAllAfternoon: MyWorkCalendarItem[] = [
      makeCalendarItem({
        id: 'm1',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-04-29',
        startTime: '13:30',
        endTime: '17:30',
        startMin: 13 * 60 + 30,
        endMin: 17 * 60 + 30,
      }),
    ];

    const slots = findNextFreeTimeboxSlots({
      startDay: '2027-04-29',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-04-29': busyAllAfternoon },
      maxDays: 10,
      maxSuggestions: 3,
    });

    expect(slots.length).toBe(3);
    // Must not schedule during 12:00-13:30 lunch on 2027-04-29 or on 2027-04-30 (VN holiday) or Sat/Sun.
    for (const slot of slots) {
      expect(slot.day).not.toBe('2027-04-29');
      expect(slot.day).not.toBe('2027-04-30');
      expect(slot.day).not.toBe('2027-05-01');
      expect(slot.day).not.toBe('2027-05-02');
    }
    expect(slots[0]?.startTime).toBe('09:00');
    expect(slots[0]?.endTime).toBe('09:30');
  });

  it('skips overlapping meetings, time_off, bookings, busy blocks, and other timeboxed todos while honoring excludeTodoId', () => {
    // 2027-06-08 is a Tuesday (non-holiday).
    const nowMs = Date.parse('2027-06-08T08:00:00+07:00');
    const items: MyWorkCalendarItem[] = [
      makeCalendarItem({
        id: 'meeting:1',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-06-08',
        startTime: '09:00',
        endTime: '09:30',
        startMin: 9 * 60,
        endMin: 9 * 60 + 30,
      }),
      makeCalendarItem({
        id: 'cal:booking',
        source: 'calendar',
        kind: 'booking',
        day: '2027-06-08',
        startTime: '09:30',
        endTime: '10:00',
        startMin: 9 * 60 + 30,
        endMin: 10 * 60,
      }),
      makeCalendarItem({
        id: 'todo:self',
        source: 'todo',
        kind: 'todo',
        day: '2027-06-08',
        startTime: '10:00',
        endTime: '10:30',
        startMin: 10 * 60,
        endMin: 10 * 60 + 30,
        todo: { id: 'todo-self-id' } as NonNullable<MyWorkCalendarItem['todo']>,
      }),
      makeCalendarItem({
        id: 'todo:other',
        source: 'todo',
        kind: 'todo',
        day: '2027-06-08',
        startTime: '10:30',
        endTime: '11:00',
        startMin: 10 * 60 + 30,
        endMin: 11 * 60,
        todo: { id: 'todo-other-id' } as NonNullable<MyWorkCalendarItem['todo']>,
      }),
    ];

    const withoutExclude = findNextFreeTimeboxSlots({
      startDay: '2027-06-08',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-06-08': items },
      maxSuggestions: 2,
    });
    expect(withoutExclude[0]).toMatchObject({
      day: '2027-06-08',
      startTime: '11:00',
      endTime: '11:30',
      labelKind: 'today',
    });

    const withExclude = findNextFreeTimeboxSlots({
      startDay: '2027-06-08',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-06-08': items },
      excludeTodoId: 'todo-self-id',
      maxSuggestions: 2,
    });
    expect(withExclude[0]).toMatchObject({
      day: '2027-06-08',
      startTime: '10:00',
      endTime: '10:30',
      labelKind: 'today',
    });
  });

  it('prioritizes preferredDay when valid and >= today, skipping days blocked by HR time_off', () => {
    const nowMs = Date.parse('2027-06-07T08:00:00+07:00'); // Monday
    const timeOffAllDay = makeCalendarItem({
      id: 'cal:leave',
      source: 'calendar',
      kind: 'time_off',
      day: '2027-06-09',
      startTime: '00:00',
      endTime: '24:00',
      startMin: 0,
      endMin: 24 * 60,
    });

    // Preferred day 2027-06-10 (Thu) is free -> appears first.
    const preferredSlots = findNextFreeTimeboxSlots({
      startDay: '2027-06-07',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 60,
      preferredDay: '2027-06-10',
      calendarItemsByDay: { '2027-06-09': [timeOffAllDay] },
      maxSuggestions: 2,
    });
    expect(preferredSlots[0]).toMatchObject({
      day: '2027-06-10',
      startTime: '09:00',
      endTime: '10:00',
      labelKind: 'upcoming',
    });

    // Preferred day 2027-06-09 has full-day time_off -> skipped completely.
    const skippedLeave = findNextFreeTimeboxSlots({
      startDay: '2027-06-07',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 60,
      preferredDay: '2027-06-09',
      calendarItemsByDay: { '2027-06-09': [timeOffAllDay] },
      maxSuggestions: 2,
    });
    expect(skippedLeave.every((s) => s.day !== '2027-06-09')).toBe(true);
    expect(skippedLeave[0]).toMatchObject({
      day: '2027-06-07',
      startTime: '09:00',
      endTime: '10:00',
      labelKind: 'today',
    });
  });

  it('never suggests yesterday when startDay is stale across midnight rollover', () => {
    const nowMs = Date.parse('2027-06-08T08:00:00+07:00');
    const slots = findNextFreeTimeboxSlots({
      startDay: '2027-06-07',
      nowMs,
      timeZone: 'Asia/Ho_Chi_Minh',
      durationMinutes: 30,
      calendarItemsByDay: {},
      maxSuggestions: 2,
    });
    expect(slots.every((s) => s.day >= '2027-06-08')).toBe(true);
    expect(slots[0]).toMatchObject({
      day: '2027-06-08',
      startTime: '09:00',
      endTime: '09:30',
    });
  });
});

describe('describeSlotConflicts', () => {
  it('detects VN public holiday, meeting, HR time_off, and other todo overlaps accurately', () => {
    const items: MyWorkCalendarItem[] = [
      makeCalendarItem({
        id: 'm1',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-09-02',
        startTime: '09:00',
        endTime: '10:00',
        startMin: 9 * 60,
        endMin: 10 * 60,
      }),
      makeCalendarItem({
        id: 'leave1',
        source: 'calendar',
        kind: 'time_off',
        day: '2027-09-02',
        startTime: '08:00',
        endTime: '12:00',
        startMin: 8 * 60,
        endMin: 12 * 60,
      }),
      makeCalendarItem({
        id: 'todo:a',
        source: 'todo',
        kind: 'todo',
        day: '2027-09-02',
        startTime: '09:30',
        endTime: '10:30',
        startMin: 9 * 60 + 30,
        endMin: 10 * 60 + 30,
        todo: { id: 'todo-a' } as NonNullable<MyWorkCalendarItem['todo']>,
      }),
    ];

    const summary = describeSlotConflicts({
      day: '2027-09-02',
      startTime: '09:30',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-09-02': items },
    });

    expect(summary.holiday).not.toBeNull();
    expect(summary.reasons).toContain('meeting');
    expect(summary.reasons).toContain('time_off');
    expect(summary.overlapsTodoCount).toBe(1);

    // Excluding todo-a clears the todo overlap count while preserving holiday/meeting/time_off.
    const selfExcluded = describeSlotConflicts({
      day: '2027-09-02',
      startTime: '09:30',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-09-02': items },
      excludeTodoId: 'todo-a',
    });
    expect(selfExcluded.overlapsTodoCount).toBe(0);
    expect(selfExcluded.reasons).toContain('meeting');
  });
});

describe('meeting timebox suggest hardening (#10455)', () => {
  const tuesdayEight = Date.parse('2027-06-08T08:00:00+07:00');
  const base = {
    nowMs: tuesdayEight,
    timeZone: 'Asia/Ho_Chi_Minh',
    durationMinutes: 30,
    calendarItemsByDay: {},
  };

  it('rejects impossible Gregorian dates for startDay, preferredDay and describeSlotConflicts', () => {
    for (const bad of ['2027-02-30', '2027-00-10', '2027-04-31', '2027-13-01', '2027-06-00']) {
      const slots = findNextFreeTimeboxSlots({ ...base, startDay: bad, preferredDay: bad, maxSuggestions: 6 });
      expect(slots.length).toBeGreaterThan(0);
      for (const slot of slots) {
        expect(slot.day).not.toBe(bad);
        expect(slot.day >= '2027-06-08').toBe(true);
      }
      expect(slots[0]).toMatchObject({ day: '2027-06-08', labelKind: 'today' });
      expect(
        describeSlotConflicts({ day: bad, startTime: '09:00', durationMinutes: 30, calendarItemsByDay: {} }),
      ).toEqual({ holiday: null, reasons: [], overlapsTodoCount: 0 });
    }
  });

  it('accepts a real leap day as preferredDay', () => {
    const slots = findNextFreeTimeboxSlots({
      ...base,
      nowMs: Date.parse('2028-02-28T08:00:00+07:00'),
      preferredDay: '2028-02-29',
      maxSuggestions: 1,
    });
    expect(slots[0]).toMatchObject({ day: '2028-02-29', labelKind: 'tomorrow' });
  });

  it('never throws on a non-finite or out-of-range nowMs', () => {
    for (const nowMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15, -8.64e15, 8.64e15 + 1]) {
      expect(() => findNextFreeTimeboxSlots({ ...base, nowMs })).not.toThrow();
      const slots = findNextFreeTimeboxSlots({ ...base, nowMs });
      expect(slots.length).toBeLessThanOrEqual(3);
    }
  });

  it('keeps caps when maxDays or maxSuggestions are not finite', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const slots = findNextFreeTimeboxSlots({ ...base, startDay: '2027-06-08', maxSuggestions: value, maxDays: value });
      expect(slots).toHaveLength(3);
      expect(slots[0]).toMatchObject({ day: '2027-06-08', startTime: '09:00' });
    }
  });

  it('ignores items with non-finite minutes and clamps a 23:55 item within the day', () => {
    const items: MyWorkCalendarItem[] = [
      makeCalendarItem({
        id: 'm-nan',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-06-08',
        startTime: '09:00',
        endTime: '10:00',
        startMin: Number.NaN,
        endMin: 10 * 60,
      }),
      makeCalendarItem({
        id: 'm-inf',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-06-08',
        startTime: '09:00',
        endTime: '10:00',
        startMin: 9 * 60,
        endMin: Number.POSITIVE_INFINITY,
      }),
      makeCalendarItem({
        id: 'm-late',
        source: 'meeting',
        kind: 'meeting',
        day: '2027-06-08',
        startTime: '23:55',
        endTime: '23:59',
        startMin: 23 * 60 + 55,
        endMin: 23 * 60 + 59,
      }),
    ];
    const slots = findNextFreeTimeboxSlots({
      ...base,
      startDay: '2027-06-08',
      calendarItemsByDay: { '2027-06-08': items },
      maxSuggestions: 1,
    });
    expect(slots[0]).toMatchObject({ day: '2027-06-08', startTime: '09:00', endTime: '09:30' });

    const late = describeSlotConflicts({
      day: '2027-06-08',
      startTime: '23:30',
      durationMinutes: 15,
      calendarItemsByDay: { '2027-06-08': items },
    });
    expect(late.reasons).toEqual([]);
    const lateOverlap = describeSlotConflicts({
      day: '2027-06-08',
      startTime: '23:50',
      durationMinutes: 15,
      calendarItemsByDay: { '2027-06-08': items },
    });
    expect(lateOverlap.reasons).toEqual(['meeting']);
  });

  it('anchors a stale startDay to the current day so its slots are labelled today', () => {
    const slots = findNextFreeTimeboxSlots({ ...base, startDay: '2027-06-07', maxSuggestions: 6, maxDays: 2 });
    expect(slots[0]).toMatchObject({ day: '2027-06-08', labelKind: 'today' });
    expect(slots.every((s) => s.day === '2027-06-08' ? s.labelKind === 'today' : s.labelKind === 'tomorrow')).toBe(
      true,
    );
    // maxDays counts from the anchored day, not the stale one, so the window still reaches tomorrow.
    const wide = findNextFreeTimeboxSlots({
      ...base,
      startDay: '2027-06-07',
      maxDays: 2,
      calendarItemsByDay: {
        '2027-06-08': [
          makeCalendarItem({
            id: 'busy',
            source: 'calendar',
            kind: 'time_off',
            day: '2027-06-08',
            startTime: '00:00',
            endTime: '23:59',
            startMin: 0,
            endMin: 24 * 60,
          }),
        ],
      },
      maxSuggestions: 1,
    });
    expect(wide[0]).toMatchObject({ day: '2027-06-09', labelKind: 'tomorrow' });
  });

  it('never reads inherited keys from calendarItemsByDay or crashes on non-array values', () => {
    const byDay = Object.create({ '2027-06-08': [{ bogus: true }] }) as Record<string, readonly MyWorkCalendarItem[]>;
    (byDay as Record<string, unknown>)['2027-06-09'] = 'not-an-array';
    const slots = findNextFreeTimeboxSlots({ ...base, startDay: '2027-06-08', calendarItemsByDay: byDay, maxDays: 2 });
    expect(slots[0]).toMatchObject({ day: '2027-06-08', startTime: '09:00' });
    expect(
      describeSlotConflicts({ day: '2027-06-09', startTime: '09:00', durationMinutes: 30, calendarItemsByDay: byDay }),
    ).toEqual({ holiday: null, reasons: [], overlapsTodoCount: 0 });
  });

  it('excludes a todo whose id is passed with surrounding whitespace and other case', () => {
    const todoItem = makeCalendarItem({
      id: 'todo:self',
      source: 'todo',
      kind: 'todo',
      day: '2027-06-08',
      startTime: '09:00',
      endTime: '09:30',
      startMin: 9 * 60,
      endMin: 9 * 60 + 30,
      todo: { id: 'Todo-Self' } as NonNullable<MyWorkCalendarItem['todo']>,
    });
    const slots = findNextFreeTimeboxSlots({
      ...base,
      startDay: '2027-06-08',
      calendarItemsByDay: { '2027-06-08': [todoItem] },
      excludeTodoId: '  todo-self \n',
      maxSuggestions: 1,
    });
    expect(slots[0]).toMatchObject({ startTime: '09:00' });
    const summary = describeSlotConflicts({
      day: '2027-06-08',
      startTime: '09:00',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-06-08': [todoItem] },
      excludeTodoId: ' TODO-SELF ',
    });
    expect(summary.overlapsTodoCount).toBe(0);
    const blank = describeSlotConflicts({
      day: '2027-06-08',
      startTime: '09:00',
      durationMinutes: 30,
      calendarItemsByDay: { '2027-06-08': [todoItem] },
      excludeTodoId: '   ',
    });
    expect(blank.overlapsTodoCount).toBe(1);
  });

  it('ignores a startDay beyond the one-year horizon', () => {
    const slots = findNextFreeTimeboxSlots({ ...base, startDay: '9999-12-31', maxSuggestions: 1 });
    expect(slots[0]).toMatchObject({ day: '2027-06-08', labelKind: 'today' });
  });

  it('ignores a preferredDay beyond the one-year horizon', () => {
    for (const far of ['9999-12-31', '2030-06-10']) {
      const slots = findNextFreeTimeboxSlots({ ...base, startDay: '2027-06-08', preferredDay: far, maxSuggestions: 1 });
      expect(slots[0]).toMatchObject({ day: '2027-06-08', startTime: '09:00' });
    }
    const nearSlots = findNextFreeTimeboxSlots({
      ...base,
      startDay: '2027-06-08',
      preferredDay: '2027-12-14',
      maxSuggestions: 1,
    });
    expect(nearSlots[0]).toMatchObject({ day: '2027-12-14', labelKind: 'upcoming' });
  });
});
