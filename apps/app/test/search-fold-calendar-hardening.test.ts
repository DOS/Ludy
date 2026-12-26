// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the meeting search marker and the working hours helpers (#11279): decomposed Vietnamese words, duplicate and huge queries, and malformed
// dates, zones and saved rows never throw.
import { describe, expect, it } from 'vitest';
import { DEFAULT_WORKING_HOURS } from '@ludy/kernel-contract';
import { foldWord, markMatches } from '../src/lib/search-fold.ts';
import { dayOffRange, datesOf, daysOf, hoursOf, minuteOf, overlappingDayOff, timeOf, timeZones, zoneLabel } from '../src/lib/calendar.ts';

const joined = (parts: ReturnType<typeof markMatches>) => parts.map((p) => (p.mark ? `[${p.text}]` : p.text)).join('');

describe('markMatches on decomposed and pasted text', () => {
  it('keeps an NFD Vietnamese word whole and matches it from a plain query', () => {
    const line = 'Cuọc họp duyẹt giá';
    expect(joined(markMatches(line, 'hop duyet'))).toBe('Cuọc [họp] [duyẹt] giá');
    expect(markMatches(line, 'hop duyet').map((p) => p.text).join('')).toBe(line);
  });
  it('folds away invisible format characters inside a word', () => {
    expect(foldWord('chi​ết')).toBe('chiet');
    expect(joined(markMatches('đề nghị chi​ết khấu', 'chiet'))).toBe('đề nghị [chi​ết] khấu');
  });
  it('lets duplicate typed words not use up the 8-word cap', () => {
    const typed = `${'a '.repeat(10)}khau`;
    expect(joined(markMatches('chiết khấu', typed))).toBe('chiết [khấu]');
  });
  it('reads a huge query in bounded work and still marks its first words', () => {
    const typed = `khau ${'x'.repeat(200_000)}`;
    expect(joined(markMatches('chiết khấu', typed))).toBe('chiết [khấu]');
  });
  it('returns an empty or non-string line as one unmarked run', () => {
    expect(markMatches('', 'hop')).toEqual([{ text: '', mark: false }]);
    expect(markMatches('', '')).toEqual([{ text: '', mark: false }]);
    expect(markMatches(undefined as unknown as string, 'hop')).toEqual([{ text: '', mark: false }]);
    expect(markMatches('họp', null as unknown as string)).toEqual([{ text: 'họp', mark: false }]);
    expect(foldWord(42 as unknown as string)).toBe('');
  });
});

describe('working hours with bad input', () => {
  it('clamps and floors minutes, and reads a non-number as midnight', () => {
    expect(timeOf(-5)).toBe('00:00');
    expect(timeOf(2000)).toBe('24:00');
    expect(timeOf(510.9)).toBe('08:30');
    expect(timeOf(Number.NaN)).toBe('00:00');
    expect(timeOf(Number.POSITIVE_INFINITY)).toBe('00:00');
  });
  it('trims a time and refuses a non-string', () => {
    expect(minuteOf(' 08:30 ')).toBe(510);
    expect(minuteOf(undefined as unknown as string)).toBeNull();
    expect(minuteOf(510 as unknown as string)).toBeNull();
  });
  it('skips malformed, non-finite and inverted windows', () => {
    const days = daysOf({
      timeZone: 'UTC',
      windows: [
        { weekday: 1, start: 480, end: 720 },
        { weekday: 1, start: Number.NaN, end: 1000 },
        { weekday: 1, start: 900, end: 600 },
        { weekday: 1, start: -10, end: 2000 },
        { weekday: 2, start: 600, end: 600 },
      ],
    });
    expect(days[0]).toEqual({ weekday: 1, on: true, start: '08:00', end: '12:00' });
    expect(days[1]).toEqual({ weekday: 2, on: false, start: '08:00', end: '17:00' });
    expect(daysOf({ timeZone: 'UTC', windows: null } as unknown as Parameters<typeof daysOf>[0]).every((d) => !d.on)).toBe(true);
  });
  it('reads many windows without a spread', () => {
    const windows = Array.from({ length: 200_000 }, (_, i) => ({ weekday: 3 as const, start: i % 600, end: 600 + (i % 600) }));
    expect(daysOf({ timeZone: 'UTC', windows })[2]).toEqual({ weekday: 3, on: true, start: '00:00', end: '19:59' });
  });
  it('counts a weekday listed twice once and falls back only from a blank or control-bearing zone', () => {
    const days = daysOf(DEFAULT_WORKING_HOURS);
    const twice = [...days, { ...days[0]!, start: '06:00', end: '07:00' }];
    const result = hoursOf('UTC', twice);
    expect(result).toEqual({ hours: { timeZone: 'UTC', windows: DEFAULT_WORKING_HOURS.windows } });
    expect(hoursOf('', days)).toMatchObject({ hours: { timeZone: 'Asia/Ho_Chi_Minh' } });
    // A zone this browser does not know is kept for the server to judge.
    expect(hoursOf('Not/AZone', days)).toMatchObject({ hours: { timeZone: 'Not/AZone' } });
    expect(hoursOf('UTC\n', days)).toMatchObject({ hours: { timeZone: 'Asia/Ho_Chi_Minh' } });
    expect(hoursOf('UTC\u200B', days)).toMatchObject({ hours: { timeZone: 'Asia/Ho_Chi_Minh' } });
  });
});

describe('days off with bad input', () => {
  it('refuses a date that rolls over and never throws', () => {
    expect(dayOffRange('UTC', '2026-02-30', '2026-02-30')).toEqual({ startsAt: '', endsAt: '' });
    expect(dayOffRange('UTC', 'nope', '')).toEqual({ startsAt: '', endsAt: '' });
    // A bad end is one day; a bad start takes the end.
    expect(dayOffRange('UTC', '2026-11-05', '2026-11-31')).toEqual({ startsAt: '2026-11-05T00:00:00.000Z', endsAt: '2026-11-06T00:00:00.000Z' });
    expect(dayOffRange('UTC', '2026-13-01', '2026-11-05')).toEqual({ startsAt: '2026-11-05T00:00:00.000Z', endsAt: '2026-11-06T00:00:00.000Z' });
    expect(dayOffRange('UTC', '2028-02-29', '2028-02-29').startsAt).toBe('2028-02-29T00:00:00.000Z');
    expect(dayOffRange('UTC', '9999-12-31', '9999-12-31')).toEqual({ startsAt: '', endsAt: '' });
  });
  it('refuses an unknown zone for a day off and reads listed dates from it without throwing', () => {
    expect(dayOffRange('Not/AZone', '2026-11-02', '2026-11-02')).toEqual({ startsAt: '', endsAt: '' });
    expect(dayOffRange('', '2026-11-02', '2026-11-02')).toEqual({ startsAt: '', endsAt: '' });
    expect(overlappingDayOff([{ timeZone: 'UTC', startsAt: '2026-11-01T00:00:00.000Z', endsAt: '2026-11-09T00:00:00.000Z' }], 'Not/AZone', '2026-11-02', '2026-11-02')).toBeNull();
    expect(datesOf('', '2026-11-01T17:00:00.000Z', '2026-11-02T17:00:00.000Z')).toEqual({ from: '', to: '' });
    expect(datesOf('Not/AZone', '2026-11-01T17:00:00.000Z', '2026-11-02T17:00:00.000Z')).toEqual({ from: '', to: '' });
  });
  it('reads non-times as empty dates and an inverted range as one day', () => {
    expect(datesOf('UTC', 'bad', '2026-11-02T00:00:00.000Z')).toEqual({ from: '', to: '' });
    expect(datesOf('UTC', '2026-11-05T00:00:00.000Z', '2026-11-01T00:00:00.000Z')).toEqual({ from: '2026-11-05', to: '2026-11-05' });
    expect(datesOf('UTC', '2026-11-05T00:00:00.000Z', '2026-11-05T00:00:00.000Z')).toEqual({ from: '2026-11-05', to: '2026-11-05' });
  });
  it('skips malformed saved rows and still finds a real overlap after them', () => {
    const real = { timeZone: 'UTC', ...dayOffRange('UTC', '2026-11-03', '2026-11-04') };
    const off = [
      { timeZone: 'UTC', startsAt: 'garbage', endsAt: '2026-11-04T00:00:00.000Z' },
      { timeZone: 'Not/AZone', startsAt: '2026-11-05T00:00:00.000Z', endsAt: '2026-11-01T00:00:00.000Z' },
      null as unknown as { timeZone: string; startsAt: string; endsAt: string },
      real,
    ];
    expect(overlappingDayOff(off, 'UTC', '2026-11-04', '2026-11-06')).toEqual({ from: '2026-11-03', to: '2026-11-04' });
    expect(overlappingDayOff(off, 'UTC', '2026-02-30', '2026-02-30')).toBeNull();
  });
});

describe('zone list and labels with bad input', () => {
  it('does not list a blank or control-bearing saved zone', () => {
    expect(timeZones('')[0]).toBe('Asia/Ho_Chi_Minh');
    expect(timeZones('')).not.toContain('');
    expect(timeZones('Bad\u0000Zone')).not.toContain('Bad\u0000Zone');
    expect(timeZones('Asia/Tokyo')).toContain('Asia/Tokyo');
  });
  it('survives a browser whose zone list throws', () => {
    const original = Intl.supportedValuesOf;
    Object.defineProperty(Intl, 'supportedValuesOf', { value: () => { throw new RangeError('no'); }, configurable: true, writable: true });
    try {
      expect(timeZones('Asia/Tokyo')).toEqual(['Asia/Tokyo', 'Asia/Ho_Chi_Minh']);
    } finally {
      Object.defineProperty(Intl, 'supportedValuesOf', { value: original, configurable: true, writable: true });
    }
  });
  it('labels a zone at a non-finite time as now', () => {
    expect(zoneLabel('Asia/Tokyo', 'Việt Nam', Number.NaN)).toBe('Tokyo (GMT+9)');
    expect(zoneLabel(undefined as unknown as string, 'Việt Nam')).toBe('');
  });
});
