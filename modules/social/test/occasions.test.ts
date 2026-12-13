import { describe, expect, it } from 'vitest';
import { vietnamDayOf } from '@ludy/kernel-contract';
import { PACK_OCCASIONS, addDays, daysBetween, isPackWindowOpen, lunarToSolar, occasionsBetween, packLabelName, packOccasionsBetween, packOccasionsDue } from '../src/domain/occasions.ts';

const dateOf = (id: string, year: number) => occasionsBetween(`${year}-01-01`, `${year}-12-31`).filter((o) => o.id === id).map((o) => o.date);

describe('Vietnamese occasions (#702)', () => {
  it('converts lunar days as the published Vietnamese calendar has them', () => {
    // Tết Nguyên Đán.
    expect(lunarToSolar(1, 1, 2024)).toEqual([10, 2, 2024]);
    expect(lunarToSolar(1, 1, 2025)).toEqual([29, 1, 2025]);
    expect(lunarToSolar(1, 1, 2026)).toEqual([17, 2, 2026]);
    expect(lunarToSolar(1, 1, 2027)).toEqual([6, 2, 2027]);
    expect(lunarToSolar(1, 1, 2028)).toEqual([26, 1, 2028]);
    expect(lunarToSolar(1, 1, 2029)).toEqual([13, 2, 2029]);
    // The new moon falls late on 2 February at UTC+7, early on 3 February in China: Vietnam's Tết comes a day sooner.
    expect(lunarToSolar(1, 1, 2030)).toEqual([2, 2, 2030]);
    // Trung thu; 2025 has a leap 6th month, so its 7th and 8th months come a month later.
    expect(lunarToSolar(15, 8, 2024)).toEqual([17, 9, 2024]);
    expect(lunarToSolar(15, 8, 2025)).toEqual([6, 10, 2025]);
    expect(lunarToSolar(15, 8, 2026)).toEqual([25, 9, 2026]);
    expect(lunarToSolar(15, 7, 2025)).toEqual([6, 9, 2025]);
    // Giỗ Tổ Hùng Vương.
    expect(lunarToSolar(10, 3, 2025)).toEqual([7, 4, 2025]);
    expect(lunarToSolar(10, 3, 2026)).toEqual([26, 4, 2026]);
  });

  it('lists each occasion on its day in a solar year, lunar ones included', () => {
    expect(dateOf('tet', 2026)).toEqual(['2026-02-17']);
    // Ông Công Ông Táo of the lunar year before falls in this solar year.
    expect(dateOf('kitchen_gods', 2025)).toEqual(['2025-01-22']);
    expect(dateOf('kitchen_gods', 2026)).toEqual(['2026-02-10']);
    expect(dateOf('mid_autumn', 2026)).toEqual(['2026-09-25']);
    expect(dateOf('women_day', 2026)).toEqual(['2026-03-08']);
    expect(dateOf('mothers_day', 2026)).toEqual(['2026-05-10']);
    expect(dateOf('fathers_day', 2026)).toEqual(['2026-06-21']);
    expect(dateOf('black_friday', 2026)).toEqual(['2026-11-27']);
    expect(dateOf('black_friday', 2027)).toEqual(['2027-11-26']);
    // November 2030 starts on a Friday: the fourth Friday is the 22nd, Black Friday the 29th.
    expect(dateOf('black_friday', 2030)).toEqual(['2030-11-29']);
    expect(dateOf('black_friday', 2024)).toEqual(['2024-11-29']);
  });

  it('keeps to the range, sorted, across a year end', () => {
    const list = occasionsBetween('2026-12-20', '2027-02-10');
    expect(list.map((o) => `${o.date} ${o.id}`)).toEqual([
      '2026-12-24 christmas',
      '2027-01-01 new_year',
      '2027-01-30 kitchen_gods',
      '2027-02-06 tet',
    ]);
    expect(list[3]?.kind).toBe('lunar');
    expect(occasionsBetween('2026-05-01', '2026-04-01')).toEqual([]);
    expect(occasionsBetween('x', 'y')).toEqual([]);
    expect(occasionsBetween('', '')).toEqual([]);
    expect(occasionsBetween('0001-01-01', '0001-12-31')).toEqual([]);
  });
});

describe('the occasion campaign pack (#8177)', () => {
  it('moves and counts calendar days across month and year ends', () => {
    expect(addDays('2027-01-16', 21)).toBe('2027-02-06');
    expect(addDays('2026-12-25', 10)).toBe('2027-01-04');
    expect(addDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(daysBetween('2027-01-16', '2027-02-06')).toBe(21);
    expect(daysBetween('2027-02-06', '2027-01-16')).toBe(-21);
  });

  it('wakes 21 days before Tết 2027 (2027-02-06), from the lunar rule and never a typed date', () => {
    expect(packOccasionsDue('2027-01-16')).toEqual([{ id: 'tet', kind: 'lunar', date: '2027-02-06' }]);
    expect(packOccasionsDue('2027-01-15')).toEqual([]);
  });

  it('keeps the wake open for a late sweep for seven more days, and no longer', () => {
    expect(packOccasionsDue('2027-01-23').map((o) => o.id)).toEqual(['tet']);
    expect(packOccasionsDue('2027-01-24')).toEqual([]);
  });

  it('knows only the four pack occasions', () => {
    expect([...PACK_OCCASIONS]).toEqual(['tet', 'women_day', 'vietnam_women_day', 'black_friday']);
    const year = packOccasionsBetween('2027-01-01', '2027-12-31');
    expect(year.map((o) => [o.id, o.date])).toEqual([
      ['tet', '2027-02-06'],
      ['women_day', '2027-03-08'],
      ['vietnam_women_day', '2027-10-20'],
      ['black_friday', '2027-11-26'],
    ]);
    // 8/3, 20/10 and Black Friday each get their wake three weeks ahead.
    expect(packOccasionsDue('2027-02-15').map((o) => o.id)).toEqual(['women_day']);
    expect(packOccasionsDue('2027-09-29').map((o) => o.id)).toEqual(['vietnam_women_day']);
    expect(packOccasionsDue('2027-11-05').map((o) => o.id)).toEqual(['black_friday']);
    // A day with no pack occasion near it (Mother's Day is not in the pack).
    expect(packOccasionsDue('2027-04-20')).toEqual([]);
  });

  it('names the label after the occasion and the year of its day', () => {
    expect(packLabelName('tet', '2027-02-06')).toBe('Tết 2027');
    expect(packLabelName('women_day', '2027-03-08')).toBe('8/3 2027');
    expect(packLabelName('vietnam_women_day', '2027-10-20')).toBe('20/10 2027');
    expect(packLabelName('black_friday', '2027-11-26')).toBe('Black Friday 2027');
  });

  it('opens the pack create/apply window from 21 days before through the occasion day itself in Vietnam\'s day (#8435)', () => {
    // 8/3/2027: Feb 2027 has 28 days, so 21 days before is 2027-02-15 (UTC 2027-02-14T17:00:00Z).
    expect(isPackWindowOpen(vietnamDayOf('2027-02-14T16:59:59Z'), '2027-03-08')).toBe(false);
    expect(isPackWindowOpen(vietnamDayOf('2027-02-14T17:00:00Z'), '2027-03-08')).toBe(true);
    expect(isPackWindowOpen(vietnamDayOf('2027-03-08T16:59:59Z'), '2027-03-08')).toBe(true);
    expect(isPackWindowOpen(vietnamDayOf('2027-03-08T17:00:00Z'), '2027-03-08')).toBe(false);
    expect(isPackWindowOpen('2026-03-08', '2027-03-08')).toBe(false);
  });
});
