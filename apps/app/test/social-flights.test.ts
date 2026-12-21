// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { viewDays } from '../src/lib/social-calendar.ts';
import { dayIsPast, flightIsCoworkerDraft, flightIsPlan, flightsByDay, flightsRange, flightsWanted, FLIGHTS_RANGE_DAYS, type Flight } from '../src/lib/social-flights.ts';

const flight = (over: Partial<Flight> = {}): Flight => ({
  draftId: '11111111-1111-4111-8111-111111111111',
  launchId: null,
  state: 'draft',
  name: 'Autumn sale',
  objective: 'traffic',
  startOn: '2027-03-10',
  endOn: '2027-03-12',
  dailyBudget: '150000',
  currency: 'VND',
  origin: 'human',
  sourcePostId: null,
  ...over,
});

describe('flightsByDay', () => {
  const days = viewDays('week', new Date(2027, 2, 10)); // Monday 8 to Sunday 14 March 2027

  it('puts a flight on every day it covers, first and last day included', () => {
    const map = flightsByDay([flight()], days);
    expect([...map.keys()]).toEqual(['2027-03-10', '2027-03-11', '2027-03-12']);
  });

  it('shows the days inside the view of a flight that starts before or ends after it', () => {
    const map = flightsByDay([flight({ startOn: '2027-03-01', endOn: '2027-03-09' }), flight({ draftId: '22222222-2222-4222-8222-222222222222', startOn: '2027-03-13', endOn: '2027-04-30' })], days);
    expect([...map.keys()]).toEqual(['2027-03-08', '2027-03-09', '2027-03-13', '2027-03-14']);
  });

  it('keeps several flights of one day and leaves other days out', () => {
    const map = flightsByDay([flight(), flight({ draftId: '22222222-2222-4222-8222-222222222222', startOn: '2027-03-12', endOn: '2027-03-12' })], days);
    expect(map.get('2027-03-12')?.length).toBe(2);
    expect(map.has('2027-03-09')).toBe(false);
  });
});

describe('flightsRange', () => {
  it('asks for the first to the last day of a month view, within the read limit', () => {
    const days = viewDays('month', new Date(2027, 2, 10));
    expect(days.length).toBeLessThanOrEqual(FLIGHTS_RANGE_DAYS);
    expect(flightsRange(days)).toEqual({ from: '2027-03-01', to: '2027-04-11' });
  });

  it('asks for nothing when there are no days or too many', () => {
    expect(flightsRange([])).toBeNull();
    expect(flightsRange(Array.from({ length: FLIGHTS_RANGE_DAYS + 1 }, (_, i) => new Date(2027, 0, i + 1)))).toBeNull();
  });
});

describe('what a flight says about itself', () => {
  it('a draft and a waiting request are plans; a launch is not', () => {
    expect(flightIsPlan('draft')).toBe(true);
    expect(flightIsPlan('waiting')).toBe(true);
    for (const s of ['queued', 'launching', 'live', 'needs_attention'] as const) expect(flightIsPlan(s)).toBe(false);
  });

  it('only a draft the AI coworker made and nobody has sent for approval is marked as the coworker\'s', () => {
    expect(flightIsCoworkerDraft({ origin: 'ai', state: 'draft' })).toBe(true);
    expect(flightIsCoworkerDraft({ origin: 'ai', state: 'waiting' })).toBe(false);
    expect(flightIsCoworkerDraft({ origin: 'human', state: 'draft' })).toBe(false);
  });
});

describe('flightsWanted', () => {
  it('needs Ads and Social installed, a role that writes, and a month or week view', () => {
    expect(flightsWanted(['social', 'ads'], true, 'month')).toBe(true);
    expect(flightsWanted(['social', 'ads'], true, 'week')).toBe(true);
    expect(flightsWanted(['social', 'ads'], true, 'week-condensed')).toBe(true);
    expect(flightsWanted(['social'], true, 'month')).toBe(false);
    expect(flightsWanted(['ads'], true, 'month')).toBe(false);
    expect(flightsWanted(['social', 'ads'], false, 'month')).toBe(false);
  });
});

describe('dayIsPast', () => {
  const noon = new Date(2027, 2, 10, 12, 0).getTime();

  it('is false for today and for later days, so a plan can start there', () => {
    expect(dayIsPast('2027-03-10', noon)).toBe(false);
    expect(dayIsPast('2027-03-11', noon)).toBe(false);
  });

  it('is true from the day after, since nothing is planned into the past', () => {
    expect(dayIsPast('2027-03-09', noon)).toBe(true);
    expect(dayIsPast('2027-03-10', new Date(2027, 2, 11, 0, 0).getTime())).toBe(true);
  });
});
