// SPDX-License-Identifier: AGPL-3.0-only
// What a stored cursor still promises: the first day whose transactions a next pull will all fetch (#4218). Each form is read strictly, the way its adapter writes it; anything else, or a time that is not on the
// calendar, gives null, so no day is vouched for. Pure: no clock, no network, no credential.

const DAY_MS = 86_400_000;

// A day of the calendar as `YYYY-MM-DD`, or null for one that is not (2026-02-30).
export function calendarDay(text: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = new Date(`${text}T00:00:00Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== text ? null : text;
}

const dayAfter = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

// The sandbox's cursor is the last day pulled (2026-11-20): the next pull starts the day after.
export function firstDayAfterDay(cursor: string): string | null {
  const day = calendarDay(cursor);
  return day === null ? null : dayAfter(day);
}

// Tingee's cursor and SePay's: a Vietnam time stamp yyyyMMddHHmmss the next pull reads from. Lines of its day from that moment on are still fetched, earlier ones are not, so it is the next day, except for a stamp
// at midnight, where the whole day is.
export function firstDayOfVietnamStamp(cursor: string): string | null {
  const stamp = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(cursor);
  if (!stamp) return null;
  const [, y, mo, d, h, mi, s] = stamp as unknown as [string, string, string, string, string, string, string];
  const day = calendarDay(`${y}-${mo}-${d}`);
  if (day === null || Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return null;
  return h === '00' && mi === '00' && s === '00' ? day : dayAfter(day);
}

// Wise's cursor as milliseconds: an ISO 8601 UTC instant exactly as toISOString() writes it, or null.
export function parseIsoInstant(cursor: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(cursor)) return null;
  const ms = Date.parse(cursor);
  return Number.isNaN(ms) || new Date(ms).toISOString() !== cursor ? null : ms;
}

// Read like the stamp above, in UTC (a Wise line's day is the UTC day of its instant).
export function firstDayOfIsoInstant(cursor: string): string | null {
  const ms = parseIsoInstant(cursor);
  if (ms === null) return null;
  const day = cursor.slice(0, 10);
  return ms % DAY_MS === 0 ? day : dayAfter(day);
}

// Stripe's cursor, `YYYY-MM-DD|<token>`: the token is the id of the transaction the next pull starts after, and the day is that transaction's (UTC). Without a token the pull starts at the beginning of the day.
export function parseDayToken(cursor: string): { day: string; token: string | null } | null {
  const parts = /^(\d{4}-\d{2}-\d{2})\|([A-Za-z0-9_]{0,90})$/.exec(cursor);
  const day = parts ? calendarDay(parts[1] as string) : null;
  if (!parts || day === null) return null;
  return { day, token: parts[2] === '' ? null : (parts[2] as string) };
}

export function firstDayOfDayToken(cursor: string): string | null {
  const at = parseDayToken(cursor);
  if (at === null) return null;
  return at.token === null ? at.day : dayAfter(at.day);
}
