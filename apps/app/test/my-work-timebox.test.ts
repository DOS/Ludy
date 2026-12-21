// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for My Work Interactive Hourly Timebox Calendar pure layout, conflict detection,
// planned-hours meter, VN public holiday lookup, resize snapping, drag payload parsing, and i18n parity (#8566).
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import type { MyWorkCalendarItem } from '../src/lib/my-work.ts';
import {
  TIMEBOX_DURATION_PILLS,
  TIMEBOX_END_MIN,
  TIMEBOX_HOURS,
  TIMEBOX_MIN_UNOBSCURED_TARGET_PX,
  TIMEBOX_SLOTS,
  TIMEBOX_START_MIN,
  TIMEBOX_TOTAL_MIN,
  computeObscuredTimeboxSlotTimes,
  conflictKindOfCalendarItem,
  currentTimeIndicatorPosition,
  detectTimeboxConflicts,
  durationFromResizeDeltaPx,
  getVietnamHolidayForDay,
  hasUnobscuredTargetArea,
  layoutDayTimeboxBlocks,
  parseTimeboxDragPayload,
  serializeTimeboxDragPayload,
  snapDurationMinutes,
  sumPlannedMinutes,
  vietnamHolidaysForDays,
  type BoxRect,
} from '../src/lib/my-work-timebox.ts';

function makeCalendarItem(overrides: Partial<MyWorkCalendarItem> = {}): MyWorkCalendarItem {
  return {
    id: 'todo:t1',
    source: 'todo',
    kind: 'todo',
    day: '2026-04-30',
    startTime: '09:00',
    endTime: '10:00',
    startMin: 9 * 60,
    endMin: 10 * 60,
    durationMinutes: 60,
    title: 'Đối soát hóa đơn',
    ...overrides,
  };
}

describe('my-work-timebox geometry & slot constants (#8566)', () => {
  it('generates 28 half-hour slots from 07:00 to 20:30 and 14 hourly axis labels', () => {
    expect(TIMEBOX_START_MIN).toBe(420);
    expect(TIMEBOX_END_MIN).toBe(1260);
    expect(TIMEBOX_TOTAL_MIN).toBe(840);
    expect(TIMEBOX_SLOTS).toHaveLength(28);
    expect(TIMEBOX_SLOTS[0]).toEqual({ time: '07:00', minutes: 420, isHour: true });
    expect(TIMEBOX_SLOTS[1]).toEqual({ time: '07:30', minutes: 450, isHour: false });
    expect(TIMEBOX_SLOTS[TIMEBOX_SLOTS.length - 1]).toEqual({ time: '20:30', minutes: 1230, isHour: false });
    expect(TIMEBOX_HOURS).toHaveLength(14);
    expect(TIMEBOX_HOURS[0]).toEqual({ hour: 7, label: '07:00' });
    expect(TIMEBOX_HOURS[13]).toEqual({ hour: 20, label: '20:00' });
    expect([...TIMEBOX_DURATION_PILLS]).toEqual([15, 30, 45, 60, 90, 120]);
  });
});

describe('layoutDayTimeboxBlocks (#8566)', () => {
  it('places non-overlapping blocks at full width with exact top/height percentages', () => {
    const morning = makeCalendarItem({ id: 'todo:a', startMin: 7 * 60, endMin: 8 * 60, startTime: '07:00', endTime: '08:00', durationMinutes: 60 });
    const afternoon = makeCalendarItem({ id: 'todo:b', startMin: 14 * 60, endMin: 15 * 60 + 30, startTime: '14:00', endTime: '15:30', durationMinutes: 90 });

    const result = layoutDayTimeboxBlocks([afternoon, morning]);
    expect(result.overflow).toEqual([]);
    expect(result.blocks).toHaveLength(2);

    const first = result.blocks[0]!;
    expect(first.item.id).toBe('todo:a');
    expect(first.topPct).toBeCloseTo(0, 5);
    expect(first.heightPct).toBeCloseTo((60 / 840) * 100, 5);
    expect(first.leftPct).toBe(0);
    expect(first.widthPct).toBe(100);
    expect(first.columnCount).toBe(1);

    const second = result.blocks[1]!;
    expect(second.item.id).toBe('todo:b');
    expect(second.topPct).toBeCloseTo(((14 * 60 - 420) / 840) * 100, 5);
    expect(second.heightPct).toBeCloseTo((90 / 840) * 100, 5);
    expect(second.columnCount).toBe(1);
  });

  it('assigns side-by-side lanes within overlapping clusters and reuses freed lanes', () => {
    const longMeeting = makeCalendarItem({ id: 'meeting:m1', source: 'meeting', kind: 'meeting', startMin: 9 * 60, endMin: 11 * 60, startTime: '09:00', endTime: '11:00', durationMinutes: 120 });
    const earlyTodo = makeCalendarItem({ id: 'todo:t1', startMin: 9 * 60, endMin: 9 * 60 + 30, startTime: '09:00', endTime: '09:30', durationMinutes: 30 });
    const reusedLaneTodo = makeCalendarItem({ id: 'todo:t2', startMin: 10 * 60, endMin: 10 * 60 + 30, startTime: '10:00', endTime: '10:30', durationMinutes: 30 });
    const separateBlock = makeCalendarItem({ id: 'todo:t3', startMin: 15 * 60, endMin: 16 * 60, startTime: '15:00', endTime: '16:00', durationMinutes: 60 });

    const { blocks } = layoutDayTimeboxBlocks([earlyTodo, reusedLaneTodo, longMeeting, separateBlock]);
    const byId = new Map(blocks.map((b) => [b.item.id, b]));

    expect(byId.get('meeting:m1')?.columnCount).toBe(2);
    expect(byId.get('meeting:m1')?.column).toBe(0);
    expect(byId.get('todo:t1')?.columnCount).toBe(2);
    expect(byId.get('todo:t1')?.column).toBe(1);
    // Reuses lane 1 after todo:t1 ends at 09:30 instead of allocating a 3rd column.
    expect(byId.get('todo:t2')?.columnCount).toBe(2);
    expect(byId.get('todo:t2')?.column).toBe(1);
    expect(byId.get('todo:t2')?.leftPct).toBeCloseTo(50, 5);
    expect(byId.get('todo:t2')?.widthPct).toBeCloseTo(50, 5);
    // Non-overlapping later cluster stays full width.
    expect(byId.get('todo:t3')?.columnCount).toBe(1);
    expect(byId.get('todo:t3')?.widthPct).toBe(100);
  });

  it('routes strictly out-of-range items to overflow and clamps partially overlapping items', () => {
    const earlyOverflow = makeCalendarItem({ id: 'todo:early', startMin: 5 * 60 + 30, endMin: 6 * 60 + 30, startTime: '05:30', endTime: '06:30', durationMinutes: 60 });
    const lateOverflow = makeCalendarItem({ id: 'todo:late', startMin: 21 * 60, endMin: 22 * 60, startTime: '21:00', endTime: '22:00', durationMinutes: 60 });
    const nearEndOverflow = makeCalendarItem({ id: 'todo:near-end', startMin: 20 * 60 + 50, endMin: 21 * 60 + 20, startTime: '20:50', endTime: '21:20', durationMinutes: 30 });
    const partialTop = makeCalendarItem({ id: 'todo:top', startMin: 6 * 60 + 30, endMin: 8 * 60, startTime: '06:30', endTime: '08:00', durationMinutes: 90 });
    const partialBottom = makeCalendarItem({ id: 'todo:bottom', startMin: 20 * 60 + 30, endMin: 22 * 60, startTime: '20:30', endTime: '22:00', durationMinutes: 90 });

    const result = layoutDayTimeboxBlocks([lateOverflow, nearEndOverflow, partialBottom, earlyOverflow, partialTop]);
    expect(result.overflow.map((i) => i.id)).toEqual(['todo:early', 'todo:near-end', 'todo:late']);

    const byId = new Map(result.blocks.map((b) => [b.item.id, b]));
    expect(byId.get('todo:top')?.clampedTop).toBe(true);
    expect(byId.get('todo:top')?.topPct).toBe(0);
    expect(byId.get('todo:bottom')?.clampedBottom).toBe(true);
    expect((byId.get('todo:bottom')?.topPct ?? 0) + (byId.get('todo:bottom')?.heightPct ?? 0)).toBeCloseTo(100, 5);
  });
});

describe('detectTimeboxConflicts (#8566)', () => {
  it('flags personal to-dos overlapping meetings, bookings, time off, and external busy events', () => {
    const todoConflictMeeting = makeCalendarItem({ id: 'todo:1', startMin: 9 * 60, endMin: 10 * 60 });
    const todoConflictBooking = makeCalendarItem({ id: 'todo:2', startMin: 11 * 60 + 30, endMin: 12 * 60 + 30 });
    const todoConflictTimeOff = makeCalendarItem({ id: 'todo:3', startMin: 14 * 60, endMin: 15 * 60 });
    const todoConflictExternal = makeCalendarItem({ id: 'todo:4', startMin: 16 * 60, endMin: 17 * 60 });
    const todoBackToBack = makeCalendarItem({ id: 'todo:safe', startMin: 10 * 60, endMin: 11 * 60 });
    const todoOverlappingAnotherTodo = makeCalendarItem({ id: 'todo:peer', startMin: 10 * 60 + 15, endMin: 10 * 60 + 45 });

    const meeting = makeCalendarItem({ id: 'meeting:1', source: 'meeting', kind: 'meeting', startMin: 9 * 60 + 30, endMin: 10 * 60 });
    const booking = makeCalendarItem({ id: 'cal:b1', source: 'calendar', kind: 'booking', startMin: 11 * 60, endMin: 12 * 60 });
    const timeOff = makeCalendarItem({ id: 'cal:to1', source: 'calendar', kind: 'time_off', startMin: 13 * 60, endMin: 17 * 60 });
    const googleBusy = makeCalendarItem({ id: 'cal:g1', source: 'calendar', kind: 'google', startMin: 16 * 60 + 15, endMin: 16 * 60 + 45, title: null });
    const otherDayMeeting = makeCalendarItem({ id: 'meeting:other', source: 'meeting', kind: 'meeting', day: '2026-05-01', startMin: 10 * 60, endMin: 11 * 60 });

    const conflicts = detectTimeboxConflicts([
      todoConflictMeeting,
      todoConflictBooking,
      todoConflictTimeOff,
      todoConflictExternal,
      todoBackToBack,
      todoOverlappingAnotherTodo,
      meeting,
      booking,
      timeOff,
      googleBusy,
      otherDayMeeting,
    ]);

    expect(conflicts['todo:1']).toEqual({ conflictingIds: ['meeting:1'], reasons: ['meeting'] });
    expect(conflicts['todo:2']).toEqual({ conflictingIds: ['cal:b1'], reasons: ['booking'] });
    expect(conflicts['todo:3']).toEqual({ conflictingIds: ['cal:to1'], reasons: ['time_off'] });
    expect(conflicts['todo:4']?.conflictingIds).toEqual(['cal:to1', 'cal:g1']);
    expect(conflicts['todo:4']?.reasons).toEqual(['time_off', 'busy']);
    // Back-to-back (10:00 vs 09:30-10:00), todo-vs-todo, and other-day meetings do not conflict.
    expect(conflicts['todo:safe']).toBeUndefined();
    expect(conflicts['todo:peer']).toBeUndefined();

    expect(conflictKindOfCalendarItem(makeCalendarItem({ source: 'team_task', kind: 'team_task' }))).toBeNull();
    expect(conflictKindOfCalendarItem(makeCalendarItem({ source: 'calendar', kind: 'todo' }))).toBeNull();
  });
});

describe('sumPlannedMinutes, VN holidays, current-time line, resize & drag helpers (#8566)', () => {
  it('sums only personal to-do timeblocks for the daily planned-hours meter', () => {
    const summary = sumPlannedMinutes([
      makeCalendarItem({ id: 'todo:1', source: 'todo', durationMinutes: 45 }),
      makeCalendarItem({ id: 'todo:2', source: 'todo', durationMinutes: 60 }),
      makeCalendarItem({ id: 'meeting:1', source: 'meeting', kind: 'meeting', durationMinutes: 90 }),
      makeCalendarItem({ id: 'task:1', source: 'team_task', kind: 'team_task', durationMinutes: 30 }),
    ]);
    expect(summary).toEqual({
      totalMinutes: 105,
      todoCount: 2,
      hours: 1,
      remainingMinutes: 45,
    });
  });

  it('resolves Vietnamese fixed and lunar public holidays including across year boundaries', () => {
    const crossYear = vietnamHolidaysForDays([
      '2026-12-28',
      '2026-12-31',
      '2027-01-01',
      '2026-04-30',
      '2026-05-01',
      '2026-02-17',
    ]);
    expect(crossYear['2026-12-28']).toBeUndefined();
    expect(crossYear['2027-01-01']?.name).toBe('Tết Dương lịch');
    expect(crossYear['2026-04-30']?.name).toBe('Ngày Giải phóng miền Nam');
    expect(crossYear['2026-05-01']?.name).toBe('Ngày Quốc tế Lao động');
    expect(crossYear['2026-02-17']?.name).toBe('Tết Nguyên đán');
    expect(getVietnamHolidayForDay('2026-09-02')?.name).toBe('Quốc khánh');
    expect(getVietnamHolidayForDay('2026-04-26')?.name).toBe('Giỗ Tổ Hùng Vương');
    expect(getVietnamHolidayForDay('2026-06-15')).toBeNull();
  });

  it('computes current-time indicator inside 07:00-21:00 and returns null outside', () => {
    // 2026-04-30 14:00 in Asia/Ho_Chi_Minh = 2026-04-30T07:00:00Z (midpoint of 07:00-21:00)
    const midDay = currentTimeIndicatorPosition(Date.parse('2026-04-30T07:00:00.000Z'), DEFAULT_TIME_ZONE);
    expect(midDay).toEqual({ day: '2026-04-30', time: '14:00', topPct: 50 });

    // 2026-04-30 21:00 in Asia/Ho_Chi_Minh = 2026-04-30T14:00:00Z -> end boundary is outside [07:00, 21:00)
    expect(currentTimeIndicatorPosition(Date.parse('2026-04-30T14:00:00.000Z'), DEFAULT_TIME_ZONE)).toBeNull();
    // 2026-04-30 22:00 in Asia/Ho_Chi_Minh = 2026-04-30T15:00:00Z -> outside grid
    expect(currentTimeIndicatorPosition(Date.parse('2026-04-30T15:00:00.000Z'), DEFAULT_TIME_ZONE)).toBeNull();
  });

  it('snaps resized durations to 15-minute increments within contract and same-day bounds', () => {
    expect(snapDurationMinutes(5)).toBe(TODO_DURATION_MIN);
    expect(snapDurationMinutes(38)).toBe(45);
    expect(snapDurationMinutes(600)).toBe(TODO_DURATION_MAX);
    // Starting at 23:30 leaves at most 30 minutes before midnight.
    expect(snapDurationMinutes(90, 23 * 60 + 30)).toBe(30);

    // Dragging +44px on an 88px/hour grid adds +30 minutes.
    expect(durationFromResizeDeltaPx(30, 44, 88, 9 * 60)).toBe(60);
    expect(durationFromResizeDeltaPx(30, -88, 88, 9 * 60)).toBe(15);
  });

  it('round-trips drag payloads safely and rejects malformed strings', () => {
    const todoRaw = serializeTimeboxDragPayload({
      kind: 'todo',
      todoId: 'todo-1',
      revision: 3,
      durationMinutes: 45,
    });
    expect(parseTimeboxDragPayload(todoRaw)).toEqual({
      kind: 'todo',
      todoId: 'todo-1',
      revision: 3,
      durationMinutes: 45,
    });

    const taskRaw = serializeTimeboxDragPayload({
      kind: 'team_task',
      taskId: 'task-1',
      title: 'Gửi hợp đồng',
      durationMinutes: 30,
    });
    expect(parseTimeboxDragPayload(taskRaw)).toEqual({
      kind: 'team_task',
      taskId: 'task-1',
      title: 'Gửi hợp đồng',
      durationMinutes: 30,
    });

    expect(parseTimeboxDragPayload('')).toBeNull();
    expect(parseTimeboxDragPayload('{bad json')).toBeNull();
    expect(parseTimeboxDragPayload(JSON.stringify({ kind: 'todo', todoId: 'x', revision: 0 }))).toBeNull();
  });

  it('keeps strict Vietnamese and English i18n key parity for myWork.calendar', () => {
    const viKeys = Object.keys(viMessages.myWork.calendar).sort();
    const enKeys = Object.keys(en.myWork.calendar).sort();
    expect(viKeys).toEqual(enKeys);
  });
});

function makeBox(left: number, top: number, width: number, height: number): BoxRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

describe('computeObscuredTimeboxSlotTimes & hasUnobscuredTargetArea (#10941)', () => {
  it('marks both direct slots and the next slot obscured for a 30-min interactive todo card (08:30-09:00 -> 09:00)', () => {
    const { blocks } = layoutDayTimeboxBlocks([
      makeCalendarItem({
        id: 'todo:smart-30',
        source: 'todo',
        kind: 'todo',
        day: '2026-12-21',
        startTime: '08:30',
        endTime: '09:00',
        startMin: 8 * 60 + 30,
        endMin: 9 * 60,
        durationMinutes: 30,
      }),
    ]);

    const obscured = computeObscuredTimeboxSlotTimes(blocks, { writer: true });
    expect(obscured.has('08:00')).toBe(false);
    expect(obscured.has('08:30')).toBe(true);
    expect(obscured.has('09:00')).toBe(true);
    expect(obscured.has('09:30')).toBe(false);
  });

  it('marks fractional :15/:45 overlapping slots obscured while keeping exact-boundary following slots open', () => {
    const { blocks } = layoutDayTimeboxBlocks([
      makeCalendarItem({
        id: 'todo:exact-hour',
        source: 'todo',
        kind: 'todo',
        day: '2026-12-22',
        startTime: '08:00',
        endTime: '09:00',
        startMin: 8 * 60,
        endMin: 9 * 60,
        durationMinutes: 60,
      }),
      makeCalendarItem({
        id: 'booking:mid-slot',
        source: 'calendar',
        kind: 'booking',
        day: '2026-12-22',
        startTime: '11:15',
        endTime: '11:45',
        startMin: 11 * 60 + 15,
        endMin: 11 * 60 + 45,
        durationMinutes: 30,
      }),
      makeCalendarItem({
        id: 'todo:forty-five',
        source: 'todo',
        kind: 'todo',
        day: '2026-12-22',
        startTime: '15:00',
        endTime: '15:45',
        startMin: 15 * 60,
        endMin: 15 * 60 + 45,
        durationMinutes: 45,
      }),
    ]);

    const obscured = computeObscuredTimeboxSlotTimes(blocks, { writer: true });
    // Exact 08:00-09:00 does not falsely obscure 09:00.
    expect(obscured.has('08:00')).toBe(true);
    expect(obscured.has('08:30')).toBe(true);
    expect(obscured.has('09:00')).toBe(false);
    // Fractional 11:15-11:45 obscures both 11:00 and 11:30 (only 22px left in each).
    expect(obscured.has('10:30')).toBe(false);
    expect(obscured.has('11:00')).toBe(true);
    expect(obscured.has('11:30')).toBe(true);
    expect(obscured.has('12:00')).toBe(false);
    // 15:00-15:45 obscures both 15:00 and 15:30 and leaves 16:00 open.
    expect(obscured.has('14:30')).toBe(false);
    expect(obscured.has('15:00')).toBe(true);
    expect(obscured.has('15:30')).toBe(true);
    expect(obscured.has('16:00')).toBe(false);
  });

  it('detects unobscured >= 24px target rectangles accurately across single, partial, and multi-lane overlays', () => {
    const slot0900 = makeBox(0, 176, 160, 44);
    expect(TIMEBOX_MIN_UNOBSCURED_TARGET_PX).toBe(24);

    // No overlays: fully clear.
    expect(hasUnobscuredTargetArea(slot0900, [])).toBe(true);

    // Overflowing card covering top 30px (y=134..206) leaves only 14px below and 2px margins: obscured.
    const overflowingCard = makeBox(2, 134, 156, 72);
    expect(hasUnobscuredTargetArea(slot0900, [overflowingCard], 24)).toBe(false);

    // Mild 15px overlap (y=134..191) leaves 29px height below: still meets >= 24px target size.
    const mildOverlap = makeBox(2, 134, 156, 57);
    expect(hasUnobscuredTargetArea(slot0900, [mildOverlap], 24)).toBe(true);

    // Two side-by-side 50%-lane cards leave only 2px-4px horizontal gaps: obscured.
    const leftLane = makeBox(2, 176, 76, 44);
    const rightLane = makeBox(82, 176, 76, 44);
    expect(hasUnobscuredTargetArea(slot0900, [leftLane, rightLane], 24)).toBe(false);

    // Single half-width lane leaves 82px x 44px open on the right: clear.
    expect(hasUnobscuredTargetArea(slot0900, [leftLane], 24)).toBe(true);
  });
});
