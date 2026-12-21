// SPDX-License-Identifier: AGPL-3.0-only
// Helpers for the working hours card in Settings (issue #1313). The form shows one window per weekday; the server
// enforces every rule, these only turn the form into the saved shape and back.
import { WEEKDAYS, zonedDate, zonedInstant, type Weekday, type WorkingHours } from '@ludy/kernel-contract';
import { VIETNAM_ZONE, isVietnamZone, zoneOffset, zonePlace } from './booking.ts';

export interface DayHours {
  weekday: Weekday;
  on: boolean;
  // "HH:MM" on the member's wall clock; end "24:00" is midnight at the end of the day.
  start: string;
  end: string;
}

// The message key of each ISO weekday.
export const WEEKDAY_KEYS = { 1: 'mon', 2: 'tue', 3: 'wed', 4: 'thu', 5: 'fri', 6: 'sat', 7: 'sun' } as const satisfies Record<Weekday, string>;

const pad = (n: number) => String(n).padStart(2, '0');

/** "08:30" for 510 minutes after midnight; "24:00" for 1440. Out-of-range minutes clamp to the day; a non-number reads as midnight. */
export function timeOf(minute: number): string {
  const m = typeof minute === 'number' && Number.isFinite(minute) ? Math.min(1440, Math.max(0, Math.floor(minute))) : 0;
  return `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
}

/** Minutes after midnight for "HH:MM", or null when it is not a time of day ("24:00" is the end of the day). */
export function minuteOf(time: string): number | null {
  if (typeof time !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!m) return null;
  const minute = Number(m[1]) * 60 + Number(m[2]);
  return Number(m[2]) < 60 && minute <= 1440 ? minute : null;
}

const isMinute = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1440;

/**
 * The form's seven days from saved hours: a day with several windows shows from its first start to its last end. A window that is not a forward range within
 * the day is left out, so one bad saved row cannot break the form.
 */
export function daysOf(hours: WorkingHours): DayHours[] {
  const all = Array.isArray(hours?.windows) ? hours.windows : [];
  return WEEKDAYS.map((weekday) => {
    let first = Infinity;
    let last = -Infinity;
    for (const w of all) {
      if (w?.weekday !== weekday || !isMinute(w.start) || !isMinute(w.end) || w.end <= w.start) continue;
      if (w.start < first) first = w.start;
      if (w.end > last) last = w.end;
    }
    if (first === Infinity) return { weekday, on: false, start: '08:00', end: '17:00' };
    return { weekday, on: true, start: timeOf(first), end: timeOf(last) };
  });
}

/** The zone itself when this browser knows it, else Vietnam's, where most members are (#3650), so a blank or mistyped zone never throws. */
function knownZone(timeZone: string): string {
  if (typeof timeZone !== 'string' || timeZone.trim() === '' || /[\p{Cc}\p{Cf}]/u.test(timeZone)) return VIETNAM_ZONE;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return timeZone;
  } catch {
    return VIETNAM_ZONE;
  }
}

/** The hours to save from the form, or the first day whose times are not a forward range. A weekday listed twice counts once, its first entry; a blank zone saves as Vietnam's. */
export function hoursOf(timeZone: string, days: readonly DayHours[]): { hours: WorkingHours } | { invalid: Weekday } {
  const windows: WorkingHours['windows'] = [];
  const seen = new Set<Weekday>();
  for (const d of days) {
    if (!d.on || seen.has(d.weekday)) continue;
    seen.add(d.weekday);
    const start = minuteOf(d.start);
    const end = minuteOf(d.end === '00:00' ? '24:00' : d.end);
    if (start === null || end === null || start >= 1440 || end <= start) return { invalid: d.weekday };
    windows.push({ weekday: d.weekday, start, end });
  }
  // A zone this browser does not know may still be one the server knows (an older browser), so it is kept; only a blank or control-bearing one falls back.
  const blank = typeof timeZone !== 'string' || timeZone.trim() === '' || /[\p{Cc}\p{Cf}]/u.test(timeZone);
  return { hours: { timeZone: blank ? VIETNAM_ZONE : timeZone, windows } };
}

/** The date when `day` is a real Gregorian YYYY-MM-DD ("2026-02-30" is not), else null. */
function isoDay(day: string): string | null {
  if (typeof day !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d ? m[0] : null;
}

/**
 * A day off from `from` to `to` (dates, both included) on the member's wall clock, as the event to add. A `to` that is not a real date reads as `from` (one
 * day); when neither is a real date, or the browser cannot read the zone, both instants are empty, which the server refuses, instead of throwing.
 */
export function dayOffRange(timeZone: string, from: string, to: string): { startsAt: string; endsAt: string } {
  const first = isoDay(from) ?? isoDay(to);
  if (first === null) return { startsAt: '', endsAt: '' };
  const end = isoDay(to);
  const last = end === null || end < first ? first : end;
  // The day after 9999-12-31 has no four-digit year to write.
  if (last >= '9999-12-31') return { startsAt: '', endsAt: '' };
  const next = new Date(Date.parse(`${last}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  // A zone this browser cannot read is not swapped for another: the day off would be saved under its zone at another zone's midnights.
  if (knownZone(timeZone) !== timeZone) return { startsAt: '', endsAt: '' };
  return { startsAt: new Date(zonedInstant(timeZone, first, 0)).toISOString(), endsAt: new Date(zonedInstant(timeZone, next, 0)).toISOString() };
}

/** The first and last dates (included) an event covers on the member's wall clock; empty dates when its instants are not times or the browser cannot read its zone, one day when it ends before it starts. */
export function datesOf(timeZone: string, startsAt: string, endsAt: string): { from: string; to: string } {
  const start = Date.parse(startsAt);
  const end = Date.parse(endsAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { from: '', to: '' };
  // Dates read in another zone could be a day off, so a zone this browser cannot read gives no dates rather than wrong ones.
  if (knownZone(timeZone) !== timeZone) return { from: '', to: '' };
  const from = zonedDate(timeZone, start);
  return { from, to: end <= start ? from : zonedDate(timeZone, end - 1) };
}

/** The day off already listed that the dates picked would repeat (they share a moment, read in the member's zone), for the warning in the add dialog; null when none does. The range returned is the listed one as dates. */
export function overlappingDayOff(
  off: ReadonlyArray<{ timeZone: string; startsAt: string; endsAt: string }>,
  timeZone: string,
  from: string,
  to: string,
): { from: string; to: string } | null {
  const picked = dayOffRange(timeZone, from, to);
  const pickedStart = Date.parse(picked.startsAt);
  const pickedEnd = Date.parse(picked.endsAt);
  if (!Number.isFinite(pickedStart) || !Number.isFinite(pickedEnd)) return null;
  for (const e of Array.isArray(off) ? off : []) {
    // A saved row that is not a forward range of times is skipped, so it cannot hide a real overlap after it.
    const start = Date.parse(e?.startsAt);
    const end = Date.parse(e?.endsAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    if (start < pickedEnd && pickedStart < end) return datesOf(e.timeZone, e.startsAt, e.endsAt);
  }
  return null;
}

/** The IANA zones this browser knows, the member's own first when it is missing from the list. */
export function timeZones(current: string): string[] {
  let all: string[] = [];
  try {
    if (typeof Intl.supportedValuesOf === 'function') all = Intl.supportedValuesOf('timeZone');
  } catch {
    all = [];
  }
  // Vietnam first, where most members are (#3650); the rest as the browser lists them.
  const rest = all.filter((z) => !isVietnamZone(z));
  // The member's own Vietnam zone is the first entry, whichever of its two names was saved, so it is listed once.
  const first = isVietnamZone(current) ? current : VIETNAM_ZONE;
  const list = [first, ...rest];
  // A blank or control-bearing saved zone is not offered as a choice.
  const listable = typeof current === 'string' && current.trim() !== '' && !/[\p{Cc}\p{Cf}]/u.test(current);
  return !listable || list.includes(current) ? list : [current, ...list];
}

/** A zone as a person says it (#3650): "Việt Nam (GMT+7)", "Tokyo (GMT+9)", never "Asia/Tokyo". `vietnam` is the word for Vietnam in the page's language. */
export function zoneLabel(zone: string, vietnam: string, at: number = Date.now()): string {
  if (typeof zone !== 'string') return '';
  const offset = zoneOffset(zone, Number.isFinite(at) ? at : Date.now());
  const place = isVietnamZone(zone) ? vietnam : zonePlace(zone);
  return offset ? `${place} (${offset})` : place;
}
