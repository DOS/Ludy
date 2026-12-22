// SPDX-License-Identifier: AGPL-3.0-only
// The pure parts of the Today view (#3955, review follow-ups of #3968): the time the day's events occupy, and the CRM stage names being read once for the whole day.
import { describe, expect, it, vi } from 'vitest';
import { capDeals, stageNamesOnce } from '../src/brief.ts';
import { dedupeCachedEvents } from '../src/agenda.ts';
import { resolveReminderDueDay } from '../src/reminder.ts';
import { vietnamClock } from '../src/today-home.ts';
import { occupiedMinutes } from '../src/today.ts';

const at = (hhmm: string) => `2026-11-19T${hhmm}:00+07:00`;
const ev = (from: string, to: string) => ({ startsAt: at(from), endsAt: at(to) });

describe('occupiedMinutes', () => {
  it('sums events that do not overlap, as a plain sum did', () => {
    expect(occupiedMinutes([ev('09:00', '10:00'), ev('13:00', '14:30'), ev('16:00', '17:00')])).toBe(60 + 90 + 60);
  });

  it('counts two simultaneous one hour events as one hour', () => {
    expect(occupiedMinutes([ev('09:00', '10:00'), ev('09:00', '10:00')])).toBe(60);
  });

  it('merges partly overlapping, nested and touching events, in any order', () => {
    expect(occupiedMinutes([ev('10:30', '11:30'), ev('09:00', '10:45')])).toBe(150);
    expect(occupiedMinutes([ev('09:00', '12:00'), ev('10:00', '11:00')])).toBe(180);
    expect(occupiedMinutes([ev('09:00', '10:00'), ev('10:00', '11:00')])).toBe(120);
  });

  it('counts nothing for no event, an event that ends before it starts or one with no time', () => {
    expect(occupiedMinutes([])).toBe(0);
    expect(occupiedMinutes([ev('10:00', '09:00'), { startsAt: 'x', endsAt: at('10:00') }])).toBe(0);
  });
});

describe('capDeals (#7309)', () => {
  const deals = (n: number) => Array.from({ length: n }, (_, i) => `d${i + 1}`);

  it('keeps the first five and says there are more when a sixth is there, or the CRM list has a next page', () => {
    expect(capDeals(deals(6), null)).toEqual({ kept: ['d1', 'd2', 'd3', 'd4', 'd5'], more: true });
    expect(capDeals(deals(5), { id: 'x' })).toEqual({ kept: deals(5), more: true });
  });

  it('says nothing is left out when the customer has five deals or fewer and no next page', () => {
    expect(capDeals(deals(5), null)).toEqual({ kept: deals(5), more: false });
    expect(capDeals(deals(2), undefined)).toEqual({ kept: deals(2), more: false });
    expect(capDeals([], null)).toEqual({ kept: [], more: false });
  });
});

// The Vietnam day of 2026-11-19 and the one after it, as ms.
const DAY = { from: Date.parse('2026-11-19T00:00:00+07:00'), to: Date.parse('2026-11-20T00:00:00+07:00') };
const NEXT_DAY = { from: DAY.to, to: DAY.to + 86_400_000 };

describe('occupiedMinutes inside a Vietnam day (#7310)', () => {
  it('counts only the part of an event that crosses midnight that is inside the day, on both days', () => {
    const late = [{ startsAt: '2026-11-19T23:00:00+07:00', endsAt: '2026-11-20T01:00:00+07:00' }];
    expect(occupiedMinutes(late)).toBe(120);
    expect(occupiedMinutes(late, DAY)).toBe(60);
    expect(occupiedMinutes(late, NEXT_DAY)).toBe(60);
  });

  it('counts a block of several days as the day, not as its whole length, and an event of another day as nothing', () => {
    const trip = [{ startsAt: '2026-11-18T09:00:00+07:00', endsAt: '2026-11-21T09:00:00+07:00' }];
    expect(occupiedMinutes(trip)).toBe(72 * 60);
    expect(occupiedMinutes(trip, DAY)).toBe(24 * 60);
    expect(occupiedMinutes([ev('09:00', '10:00')], NEXT_DAY)).toBe(0);
  });

  it('merges what overlaps after the clamp, and leaves an event wholly inside the day as it was', () => {
    expect(occupiedMinutes([ev('09:00', '10:00'), ev('09:30', '11:00')], DAY)).toBe(120);
    expect(occupiedMinutes([{ startsAt: '2026-11-18T22:00:00+07:00', endsAt: '2026-11-19T01:00:00+07:00' }, ev('00:30', '02:00')], DAY)).toBe(120);
  });

  it('returns 0 when day bounds are non-finite or reversed', () => {
    const sample = [ev('09:00', '10:00')];
    expect(occupiedMinutes(sample, { from: Number.NaN, to: DAY.to })).toBe(0);
    expect(occupiedMinutes(sample, { from: DAY.from, to: Number.NaN })).toBe(0);
    expect(occupiedMinutes(sample, { from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY })).toBe(0);
    expect(occupiedMinutes(sample, { from: DAY.to, to: DAY.from })).toBe(0);
    expect(occupiedMinutes(sample, { from: DAY.from, to: DAY.from })).toBe(0);
  });
});

describe('vietnamClock hardening (#11256)', () => {
  it('formats standard, midnight wraparound, pre-epoch, and extreme finite Dates without RangeError', () => {
    expect(vietnamClock(new Date('2026-11-19T08:00:00.000Z'))).toBe('15:00');
    expect(vietnamClock(new Date('2026-11-19T17:00:00.000Z'))).toBe('00:00');
    expect(vietnamClock(new Date('2026-11-19T16:59:59.999Z'))).toBe('23:59');
    expect(vietnamClock(new Date('1969-12-31T16:59:59.999Z'))).toBe('23:59');
    expect(vietnamClock(new Date('9999-12-31T20:15:00.000Z'))).toBe('03:15');
    expect(vietnamClock(new Date(8_640_000_000_000_000))).toBe('07:00');
    expect(vietnamClock(new Date(-8_640_000_000_000_000))).toBe('07:00');
  });

  it('returns safe fallback 00:00 for invalid Date values', () => {
    expect(vietnamClock(new Date(Number.NaN))).toBe('00:00');
    expect(vietnamClock(new Date('not-a-date'))).toBe('00:00');
  });
});

describe('resolveReminderDueDay hardening (#11256)', () => {
  it('prefers valid task due timestamp converted to Vietnam calendar day', () => {
    expect(resolveReminderDueDay('2026-11-18T17:30:00.000Z', '2026-11-10')).toBe('2026-11-19');
  });

  it('falls back to valid whenDate when task due is malformed or out of Vietnam date range', () => {
    expect(resolveReminderDueDay('not-a-date', '2026-11-10')).toBe('2026-11-10');
    expect(resolveReminderDueDay('9999-12-31T20:00:00.000Z', '2026-11-10')).toBe('2026-11-10');
    expect(resolveReminderDueDay('+275760-09-13T00:00:00.000Z', '2026-11-10')).toBe('2026-11-10');
  });

  it('returns null when both due and whenDate are invalid or impossible calendar dates', () => {
    expect(resolveReminderDueDay('not-a-date', null)).toBeNull();
    expect(resolveReminderDueDay('not-a-date', '2026-02-30')).toBeNull();
    expect(resolveReminderDueDay(null, '0000-01-01')).toBeNull();
    expect(resolveReminderDueDay(null, 'invalid')).toBeNull();
  });
});

describe('dedupeCachedEvents (#7310)', () => {
  const row = (over: Partial<{ external_id: string; starts_at: Date; meeting_id: string | null; id: string }>) => ({
    id: 'r',
    external_id: 'x',
    starts_at: new Date('2026-11-19T09:00:00+07:00'),
    meeting_id: null as string | null,
    ...over,
  });

  it('keeps the same invite cached on two connections once, and two events that only share a start', () => {
    const rows = [row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c', external_id: 'y' }), row({ id: 'd', starts_at: new Date('2026-11-19T10:00:00+07:00') })];
    expect(dedupeCachedEvents(rows).map((r) => r.id)).toEqual(['a', 'c', 'd']);
  });

  it('keeps the recorded copy when only one of the two is recorded, in the place of the first', () => {
    const rows = [row({ id: 'a' }), row({ id: 'z', external_id: 'y' }), row({ id: 'b', meeting_id: 'm1' })];
    expect(dedupeCachedEvents(rows).map((r) => r.id)).toEqual(['b', 'z']);
    expect(dedupeCachedEvents([row({ id: 'a', meeting_id: 'm1' }), row({ id: 'b' })]).map((r) => r.id)).toEqual(['a']);
  });
});

describe('stageNamesOnce', () => {
  it('asks the CRM module once however many times the names are wanted, and not at all when none is', async () => {
    const query = vi.fn(async () => ({ status: 'ok' as const, value: [{ id: 's1', name: 'Báo giá' }] }));
    const names = stageNamesOnce({ query: query as never });
    expect(query).not.toHaveBeenCalled();
    const [a, b, c] = await Promise.all([names(), names(), names()]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(a.get('s1')).toBe('Báo giá');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('gives no names where the CRM module is not installed', async () => {
    const names = stageNamesOnce({ query: (async () => ({ status: 'not_installed' })) as never });
    expect((await names()).size).toBe(0);
  });
});
