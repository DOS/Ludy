// SPDX-License-Identifier: AGPL-3.0-only
// The dates and weekdays of a translation against its original (#7157): a numeric date is read day first on both sides, so "5/11" written "11/5" and "14.11.2026" written "11.14.2026" are other dates (the digit
// rules of meeting-translation.ts read both as the same groups); a weekday written as another one is caught; the forms that are not dates (1.250.000, 2024-2025, a range of days) and a form this check cannot read stay silent.
import { describe, expect, it } from 'vitest';
import { checkSegment, type TranslationSegmentInput } from '../src/member-vy/meeting-translation.ts';
import { datesIn, datesOrWeekdaysDiffer, weekdaysIn } from '../src/meeting-translation-dates.ts';

const seg = (text: string, key = 'summary'): TranslationSegmentInput => ({ key, text });

describe('the dates a text writes', () => {
  it('reads the numeric forms as (day, month, year), a dot date only with its four-digit year', () => {
    expect(datesIn('giao ngày 5/11')).toEqual([{ day: 5, month: 11 }]);
    expect(datesIn('Họp ngày 14.11.2026')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesIn('hạn 14/11/26')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesIn('due 2026-11-14')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesIn('Hẹn 3.5 triệu')).toEqual([]);
  });

  it('reads the Vietnamese and English written forms', () => {
    expect(datesIn('ngày 5 tháng 11 năm 2026')).toEqual([{ day: 5, month: 11, year: 2026 }]);
    expect(datesIn('November 5, 2026')).toEqual([{ day: 5, month: 11, year: 2026 }]);
    expect(datesIn('the 5th of November')).toEqual([{ day: 5, month: 11 }]);
    expect(datesIn('on 14 November 2026')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesIn('by Nov. 14')).toEqual([{ day: 14, month: 11 }]);
  });

  it('does not read a figure, a range of years or a range of days as a date', () => {
    expect(datesIn('Ngân sách 1.250.000 đồng')).toEqual([]);
    expect(datesIn('From 2024-2025')).toEqual([]);
    expect(datesIn('5-10/11 người')).toEqual([]);
  });
});

describe('the weekdays a text writes', () => {
  it('reads Vietnamese and English weekdays as indexes, Monday first', () => {
    expect([...weekdaysIn('Họp vào thứ hai')]).toEqual([1]);
    expect([...weekdaysIn('thứ 2 và thứ 7')]).toEqual([1, 6]);
    expect([...weekdaysIn('Họp chủ nhật')]).toEqual([7]);
    expect([...weekdaysIn('Monday and Tuesdays')]).toEqual([1, 2]);
    expect([...weekdaysIn('thứ tự ưu tiên')]).toEqual([]);
  });
});

describe('a date or weekday the translation changes', () => {
  it('finds the three scenarios of the issue: 5/11 written 11/5, 14.11.2026 written 11.14.2026, thứ hai written Tuesday', () => {
    expect(datesOrWeekdaysDiffer('giao ngày 5/11', 'deliver on 11/5')).toBe(true);
    expect(datesOrWeekdaysDiffer('14.11.2026', '11.14.2026')).toBe(true);
    expect(datesOrWeekdaysDiffer('thứ hai', 'Tuesday')).toBe(true);
  });

  it('finds another year, and a weekday the original does not hold next to one it does', () => {
    expect(datesOrWeekdaysDiffer('14/11/2026', '14/11/2027')).toBe(true);
    expect(datesOrWeekdaysDiffer('thứ hai và thứ ba', 'Monday, Tuesday and Wednesday')).toBe(true);
  });

  it('stays silent for the same date or weekday written in the other language or another way', () => {
    expect(datesOrWeekdaysDiffer('Họp ngày 14/11/2026', 'Meeting on 14.11.2026')).toBe(false);
    expect(datesOrWeekdaysDiffer('Họp ngày 14/11 với khách', 'Meeting on November 14 with the customer')).toBe(false);
    expect(datesOrWeekdaysDiffer('ngày 5 tháng 11 năm 2026', '5 November 2026')).toBe(false);
    expect(datesOrWeekdaysDiffer('14/11', 'November 14, 2026')).toBe(false);
    expect(datesOrWeekdaysDiffer('thứ hai', 'Monday')).toBe(false);
    expect(datesOrWeekdaysDiffer('thứ hai và thứ ba', 'Monday and Tuesday')).toBe(false);
  });

  it('stays silent when a text writes none of the kind, or a form it cannot read', () => {
    expect(datesOrWeekdaysDiffer('giao ngày 5/11', 'deliver soon')).toBe(false);
    expect(datesOrWeekdaysDiffer('Họp vào cuối tuần', 'Meet on Monday')).toBe(false);
    expect(datesOrWeekdaysDiffer('Ngân sách 1.250.000', 'Budget 1,250,000')).toBe(false);
    expect(datesOrWeekdaysDiffer('Gửi 5-10/11', 'Send 5 to 10 November')).toBe(false);
  });

  it('runs in linear time on a long run of separators, spaces or digits', () => {
    const started = performance.now();
    for (const text of ['1.'.repeat(100_000), `5${' '.repeat(100_000)}tháng`, `Nov${' '.repeat(100_000)}5`, '1/'.repeat(100_000), '-'.repeat(200_000), `thứ${' '.repeat(100_000)}hai`]) {
      datesOrWeekdaysDiffer(text, text);
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('checkSegment marks a date or weekday the translation changes', () => {
  it('warns, keeping the text with the existing figures mark, for each of the three scenarios', () => {
    expect(checkSegment(seg('Họp ngày 5/11 với khách'), 'Meeting on 11/5 with the customer')).toMatchObject({ state: 'warn', codes: ['NUMBER_DROPPED'] });
    expect(checkSegment(seg('Họp ngày 14.11.2026 với khách'), 'Meeting on 11.14.2026 with the customer')).toMatchObject({ state: 'warn', codes: ['NUMBER_DROPPED'] });
    expect(checkSegment(seg('Họp với khách vào thứ hai'), 'Meet the customer on Tuesday')).toMatchObject({ state: 'warn', codes: ['NUMBER_DROPPED'] });
  });

  it('keeps one mark when a figure is also dropped, and leaves a faithful date and weekday as they were', () => {
    expect(checkSegment(seg('Họp ngày 14/11 với khách'), 'Meeting on November 14 with the customer').codes).toEqual(['NUMBER_DROPPED']);
    expect(checkSegment(seg('Họp ngày 14/11/2026 với khách'), 'Meeting on 14.11.2026 with the customer')).toMatchObject({ state: 'ok', codes: [] });
    expect(checkSegment(seg('Họp với khách vào thứ hai'), 'Meet the customer on Monday')).toMatchObject({ state: 'ok', codes: [] });
  });
});

// The three false marks of #7173: a Vietnamese ordinal read as a weekday, a month-first source, and a dash pair read as a date.
describe('a faithful translation is not marked for an ordinal, a month-first date or a range (#7173)', () => {
  it('reads "thứ ba" after a noun an ordinal follows as a number in a series, and any other "thứ ba" as the weekday', () => {
    expect([...weekdaysIn('Đây là lần thứ ba, bước thứ hai, đợt thứ năm, tuần thứ tư, tháng thứ sáu, năm thứ hai, quý thứ ba')]).toEqual([]);
    // A weekday after a time word that is not its ordinal noun is still the weekday.
    expect([...weekdaysIn('Họp tuần sau vào thứ tư')]).toEqual([3]);
    expect([...weekdaysIn('Họp vào thứ ba, lần thứ hai')]).toEqual([2]);
    expect([...weekdaysIn('thứ hai tuần sau')]).toEqual([1]);
    expect([...weekdaysIn('Người thứ năm và vị trí thứ 2')]).toEqual([]);
    expect(datesOrWeekdaysDiffer('The meeting is on Monday, the third time', 'Họp vào thứ hai, lần thứ ba')).toBe(false);
    // A weekday the translation really changes is still found beside an ordinal.
    expect(datesOrWeekdaysDiffer('The meeting is on Monday, the third time', 'Họp vào thứ ba, lần thứ ba')).toBe(true);
  });

  it('reads a source whose second number is past 12 month first, and refuses a pair no calendar holds', () => {
    expect(datesIn('on 11/25', true)).toEqual([{ day: 25, month: 11 }]);
    expect(datesIn('on 11/25/2026', true)).toEqual([{ day: 25, month: 11, year: 2026 }]);
    expect(datesIn('on 25/11', true)).toEqual([{ day: 25, month: 11 }]);
    expect(datesIn('score 25/25', true)).toEqual([]);
    expect(datesIn('rating 0/5')).toEqual([]);
    expect(datesIn('rating 0/5', true)).toEqual([]);
    // A translation is still read day first, so one that writes a date month first is another date (the point of #7157).
    expect(datesIn('on 11/25')).toEqual([{ day: 11, month: 25 }]);
    expect(datesOrWeekdaysDiffer('Meeting on 11/25/2026', 'Họp ngày 25 tháng 11 năm 2026')).toBe(false);
    expect(datesOrWeekdaysDiffer('Họp ngày 25/11/2026', 'Meeting on 11/25/2026')).toBe(true);
    // An ambiguous date is still read day first, so a swap of it is still found.
    expect(datesOrWeekdaysDiffer('giao ngày 5/11', 'deliver on 11/5')).toBe(true);
    expect(datesOrWeekdaysDiffer('Meeting on 11/25/2026', 'Họp ngày 26 tháng 11 năm 2026')).toBe(true);
  });

  it('reads a dash pair as a date only with a year, so a range of people is no date', () => {
    expect(datesIn('5-10 người')).toEqual([]);
    expect(datesIn('hạn 14-11')).toEqual([]);
    expect(datesIn('hạn 14-11-2026')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesIn('hạn 14-11-26')).toEqual([{ day: 14, month: 11, year: 2026 }]);
    expect(datesOrWeekdaysDiffer('Cần 5-10 người, họp ngày 14/11', 'Need 5 to 10 people, meeting on November 14')).toBe(false);
    expect(datesOrWeekdaysDiffer('Cần 5-10 người, họp ngày 14/11', 'Need 5 people, meeting on 10 November')).toBe(true);
  });
});
