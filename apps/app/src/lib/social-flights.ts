// SPDX-License-Identifier: AGPL-3.0-only
// Ad flights on the Social calendar (ads W5, issue #6491): the pure parts. `ads.flights` lists the campaigns a person or the AI coworker is building, the requests
// waiting for approval and the launches going or running; the calendar draws each on every day it covers, beside the date notes. Nothing here changes anything: a flight
// links to the Campaigns screen, where it is edited, approved and launched. Money is a decimal string, never a number.
import { ADS_FLIGHTS_RANGE_DAYS, type AdsFlightState, type AdsFlightView } from '@ludy/kernel-contract';
import { dayId, isWeekView, type View } from './social-calendar.ts';

export type Flight = AdsFlightView;

// The most days a request for flights covers (the contract's limit): a month view with its edge weeks is 42 days, a week 7.
export const FLIGHTS_RANGE_DAYS = ADS_FLIGHTS_RANGE_DAYS;

// The flights on each day a view shows: a flight covers every day from its first to its last, both included. A day with none has no entry.
export function flightsByDay(flights: readonly Flight[], days: readonly Date[]): Map<string, Flight[]> {
  const map = new Map<string, Flight[]>();
  for (const d of days) {
    const id = dayId(d);
    const on = flights.filter((fl) => fl.startOn <= id && id <= fl.endOn);
    if (on.length > 0) map.set(id, on);
  }
  return map;
}

// The days to ask for, or null when the view is too wide for one read (it never is for the month and week views).
export function flightsRange(days: readonly Date[]): { from: string; to: string } | null {
  if (days.length === 0 || days.length > FLIGHTS_RANGE_DAYS) return null;
  return { from: dayId(days[0] as Date), to: dayId(days.at(-1) as Date) };
}

// Whether a flight is only a plan (dashed on the calendar): nothing is running or queued yet.
export const flightIsPlan = (state: AdsFlightState): boolean => state === 'draft' || state === 'waiting';

// Whether the AI coworker drafted a flight nobody has sent for approval yet: the calendar says so in words, since it is what a person has to review.
export const flightIsCoworkerDraft = (fl: Pick<Flight, 'origin' | 'state'>): boolean => fl.origin === 'ai' && fl.state === 'draft';

// Whether a calendar day (YYYY-MM-DD, the viewer's own day) is over: nothing is planned into the past, so a past day offers no new plan, only its flights.
export const dayIsPast = (day: string, now: number = Date.now()): boolean => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y as number, (m as number) - 1, (d as number) + 1).getTime() <= now;
};

// Whether the ads read applies to this view at all: both apps installed and a role that may read it (members and above).
export const flightsWanted = (installed: readonly string[], canWrite: boolean, view: View): boolean => canWrite && installed.includes('ads') && installed.includes('social') && (view === 'month' || isWeekView(view));
