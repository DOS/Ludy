// SPDX-License-Identifier: AGPL-3.0-only
// CalDAV calendar (C6d, issue #2126, part of #1374): any service that speaks RFC 4791 (Nextcloud, Fastmail, Baikal, Synology and others) read and written with the member's own app password, so there
// is no OAuth app to register. The same shape as the Google and Microsoft adapters for the kernel (busy times in, a booking's event out), with these differences:
//
// - The address is the member's, so every request goes through the egress guard of @ludy/kernel-runtime, which the kernel hands in as `fetch` (public addresses only, https only here, the default
//   port, the connection pinned to the checked address, no redirect followed). This file imports no network module of its own, and it counts every 3xx as a failure, so the credential never travels to
//   another place.
// - The credential is the account's user name and an app password, sealed by the kernel like the OAuth tokens; there is nothing to renew or revoke (a disconnect removes it, and the member deletes the
//   app password at their provider, which the screen says).
// - Busy times: a `free-busy-query` REPORT on the calendar the member's address names. The answer is plain iCalendar text (a VFREEBUSY), read line by line; the kernel image holds no XML parser (the
//   image check of CI says so), so this adapter reads no XML: it writes the one request body it sends and never reads a multistatus. A service that does not answer free-busy-query is refused when the
//   member connects, with a reason the screen words, not by a sync that fails every fifteen minutes. The calendar's events are never read: no title, attendee, location or description reaches Ludy.
// - Write-back: PUT of one VEVENT per booking under a resource name derived from the kernel's event id, and DELETE of it. Both are idempotent by that name.
import { ConnectorError, type Fetch } from './oauth.ts';
import type {
  BusyInterval,
  CalendarAdapter,
  CalendarAuthorizeInput,
  CalendarBusyResult,
  CalendarEventWrite,
  CalendarEventsResult,
  CalendarOwnedEventLookup,
  CalendarOwnedEventsResult,
  CalendarRefreshResult,
  CalendarWriteResult,
} from './calendar-google.ts';

// What a connection's `scopes` hold for CalDAV: a label, not a grant a provider issued. `caldav.write` is present for every connection (the service tells only a write that is refused, with a 403, which
// is handled as a calendar the account cannot write to); the member's own switch still decides whether a booking is written.
export const CALDAV_SCOPE = 'caldav';
export const CALDAV_WRITE_SCOPE = 'caldav.write';

export interface CalDavSecret {
  // The calendar (an https address, with a trailing slash), as the member typed it.
  url: string;
  username: string;
  password: string;
}

export function calDavSecretOf(secret: string): CalDavSecret | null {
  try {
    const s = JSON.parse(secret) as Partial<CalDavSecret>;
    return typeof s.url === 'string' && s.url && typeof s.username === 'string' && s.username && typeof s.password === 'string' && s.password ? { url: s.url, username: s.username, password: s.password } : null;
  } catch {
    return null;
  }
}

export interface CalDavConnectInput {
  serverUrl: string;
  username: string;
  password: string;
}

export interface CalDavAccount {
  externalAccount: string;
  displayName: string;
  scopes: string[];
  expiresAt: Date;
  secret: string;
}

// An answer that was not a success: the HTTP status only. Never holds the credential or the service's words (they can hold the account's address).
class CalDavError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`CalDAV service answered ${status}`);
    this.name = 'CalDavError';
    this.status = status;
  }
}

// A failure that is the adapter's own (a redirect, an answer it cannot read, a deadline), with a short code.
class CalDavRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`CalDAV: ${code}`);
    this.name = 'CalDavRefusal';
    this.code = code;
  }
}

// The most busy periods one read keeps.
const PERIODS_MAX = 5000;
// A credential's lifetime is not the service's to say: the sweep renews the (unchanged) secret once a year, as it does for a token that expires.
const RENEW_MS = 365 * 86_400_000;
const EVENT_NAME = /^[A-Za-z0-9_-]{5,128}$/;
// How long one request may take, how long a whole connect may take, and how long a busy read may take when the caller names no limit. The egress guard has a deadline of its own but does not read an
// AbortSignal, so these are enforced here: a call past its time is given up on (the request itself ends at the guard's own deadline, which the kernel sets to the same order).
const CALL_MS = 15_000;
// Connect runs a single 1-day free-busy-query REPORT check, so 10 s bounds interactive connects well below CALL_MS and the egress guard's 20 s timeout (#5521).
export const CALDAV_CONNECT_BUDGET_MS = 10_000;
const BUSY_BUDGET_MS = 30_000;
// Cap on Ludy-owned single-resource GETs per inbound sweep (#7763): keeps sweep latency bounded and never enumerates a collection.
export const CALDAV_OWNED_EVENTS_MAX = 50;
const OWNED_EVENTS_BUDGET_MS = 30_000;

// The promise's value, or a CalDavRefusal('TIMEOUT') once `ms` have passed. The promise is left to end on its own (its late answer or failure is ignored).
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CalDavRefusal('TIMEOUT')), Math.max(1, ms));
  });
  promise.catch(() => undefined);
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// --- iCalendar: only what a free-busy answer holds ------------------------------------------------------------------------------------------------------------------------
// Lines unfolded (a continuation starts with a space or a tab).
function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length > 0) lines[lines.length - 1] = (lines[lines.length - 1] ?? '') + raw.slice(1);
    else lines.push(raw);
  }
  return lines;
}

export interface IcsProperty {
  name: string;
  params: Map<string, string>;
  value: string;
}

function propertyOf(line: string): IcsProperty | null {
  // The name and parameters end at the first colon that is not inside a quoted parameter value.
  let quoted = false;
  let colon = -1;
  for (let i = 0; i < line.length; i += 1) {
    const c = line.charAt(i);
    if (c === '"') quoted = !quoted;
    else if (c === ':' && !quoted) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const parts = line.slice(0, colon).split(';');
  const name = (parts[0] ?? '').toUpperCase();
  const params = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq > 0) params.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1).replace(/^"|"$/g, ''));
  }
  return { name, params, value: line.slice(colon + 1) };
}

// A date-time of a free-busy period: UTC (`...Z`, which RFC 4791 requires of a FREEBUSY period). A time with no zone is read as UTC, and a date alone as UTC midnight.
export function icsTime(property: IcsProperty): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(property.value.trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
  return Number.isFinite(ms) ? ms : null;
}

// An ISO 8601 duration (P1D, PT1H30M, P1W...) in milliseconds.
function icsDuration(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m || value.trim() === 'P' || value.trim().endsWith('T')) return null;
  const ms = (Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * 86_400_000 + Number(m[4] ?? 0) * 3_600_000 + Number(m[5] ?? 0) * 60_000 + Number(m[6] ?? 0) * 1000;
  return m[1] === '-' ? -ms : ms;
}

// The busy periods of a VFREEBUSY: FREEBUSY lines of start/end or start/duration, in UTC, except the ones typed FREE. Null when the text holds no VFREEBUSY (the service did not answer the query). A
// period that cannot be read is an error, never a shorter list (a missing block lets a booking land on a busy time), and so are more periods than the cap.
export function blocksOfFreeBusy(text: string, limit = PERIODS_MAX): BusyInterval[] | null {
  const lines = unfold(text);
  if (!lines.some((l) => l.trim().toUpperCase() === 'BEGIN:VFREEBUSY')) return null;
  const out: BusyInterval[] = [];
  for (const line of lines) {
    const p = propertyOf(line);
    if (!p || p.name !== 'FREEBUSY') continue;
    if ((p.params.get('FBTYPE') ?? 'BUSY').toUpperCase() === 'FREE') continue;
    for (const period of p.value.split(',')) {
      const [a, b] = period.trim().split('/');
      const start = a ? icsTime({ name: 'DTSTART', params: new Map(), value: a }) : null;
      if (start === null || !b) throw new CalDavRefusal('BAD_TIME');
      let end: number | null;
      if (/^[+-]?P/.test(b)) {
        const d = icsDuration(b);
        end = d === null ? null : start + d;
      } else end = icsTime({ name: 'DTEND', params: new Map(), value: b });
      if (end === null) throw new CalDavRefusal('BAD_TIME');
      if (end > start) out.push({ start: new Date(start).toISOString(), end: new Date(end).toISOString() });
      if (out.length > limit) throw new CalDavRefusal('TOO_MANY_EVENTS');
    }
  }
  return out;
}

// --- Single-resource VEVENT time parser (Wave 15H Slice 3, #7763) ---------------------------------------------------------------------------------------------------------
// Strictly linear O(n) line scanner reading only DTSTART, DTEND (or DURATION), and STATUS from a single Ludy-owned
// ludy-<externalId>.ics file. Ignores VTIMEZONE/VALARM subcomponents and never reads SUMMARY, DESCRIPTION, LOCATION, or ATTENDEE.
function parseAsciiDigits(text: string, start: number, len: number): number | null {
  let value = 0;
  for (let i = start; i < start + len; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return null;
    value = value * 10 + (code - 48);
  }
  return value;
}

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number | null {
  let fmt: Intl.DateTimeFormat;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    return null;
  }
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetUtc;
  for (let pass = 0; pass < 3; pass += 1) {
    const parts = fmt.formatToParts(new Date(guess));
    let py = 0;
    let pmo = 0;
    let pd = 0;
    let ph = 0;
    let pmi = 0;
    let ps = 0;
    for (const part of parts) {
      if (part.type === 'year') py = Number(part.value);
      else if (part.type === 'month') pmo = Number(part.value);
      else if (part.type === 'day') pd = Number(part.value);
      else if (part.type === 'hour') ph = Number(part.value) % 24;
      else if (part.type === 'minute') pmi = Number(part.value);
      else if (part.type === 'second') ps = Number(part.value);
    }
    const shown = Date.UTC(py, pmo - 1, pd, ph, pmi, ps);
    const diff = targetUtc - shown;
    if (diff === 0) return guess;
    guess += diff;
  }
  return Number.isFinite(guess) ? guess : null;
}

function parseVEventDateTime(property: IcsProperty): { ms: number; isDateOnly: boolean } | null {
  const raw = property.value.trim();
  const valueParam = property.params.get('VALUE')?.toUpperCase();
  const tzid = property.params.get('TZID')?.trim();

  if (raw.length === 8) {
    if (valueParam !== undefined && valueParam !== 'DATE') return null;
    const year = parseAsciiDigits(raw, 0, 4);
    const month = parseAsciiDigits(raw, 4, 2);
    const day = parseAsciiDigits(raw, 6, 2);
    if (year === null || month === null || day === null || month < 1 || month > 12 || day < 1 || day > 31) return null;
    const check = new Date(Date.UTC(year, month - 1, day));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
    return { ms: check.getTime(), isDateOnly: true };
  }

  if (raw.length !== 15 && raw.length !== 16) return null;
  if (valueParam === 'DATE') return null;
  const sep = raw.charAt(8);
  if (sep !== 'T' && sep !== 't') return null;
  let isUtc = false;
  if (raw.length === 16) {
    const tail = raw.charAt(15);
    if (tail !== 'Z' && tail !== 'z') return null;
    isUtc = true;
  }

  const year = parseAsciiDigits(raw, 0, 4);
  const month = parseAsciiDigits(raw, 4, 2);
  const day = parseAsciiDigits(raw, 6, 2);
  const hour = parseAsciiDigits(raw, 9, 2);
  const minute = parseAsciiDigits(raw, 11, 2);
  const second = parseAsciiDigits(raw, 13, 2);
  if (
    year === null ||
    month === null ||
    day === null ||
    hour === null ||
    minute === null ||
    second === null ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 60
  ) {
    return null;
  }
  const dateCheck = new Date(Date.UTC(year, month - 1, day));
  if (dateCheck.getUTCFullYear() !== year || dateCheck.getUTCMonth() !== month - 1 || dateCheck.getUTCDate() !== day) return null;
  const clampedSec = Math.min(second, 59);

  if (isUtc || !tzid) {
    return { ms: Date.UTC(year, month - 1, day, hour, minute, clampedSec), isDateOnly: false };
  }
  const ms = zonedWallTimeToUtcMs(year, month, day, hour, minute, clampedSec, tzid);
  return ms === null ? null : { ms, isDateOnly: false };
}

interface ScannedVEvent {
  found: boolean;
  cancelled: boolean;
  dtStart: IcsProperty | null;
  dtEnd: IcsProperty | null;
  duration: IcsProperty | null;
}

function scanSingleVEvent(ics: string): ScannedVEvent {
  const lines = unfold(ics);
  let inVEvent = false;
  let closed = false;
  let subDepth = 0;
  let cancelled = false;
  let dtStart: IcsProperty | null = null;
  let dtEnd: IcsProperty | null = null;
  let duration: IcsProperty | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (!inVEvent) {
      if (upper === 'BEGIN:VEVENT') {
        inVEvent = true;
        subDepth = 0;
      }
      continue;
    }
    if (upper === 'END:VEVENT' && subDepth === 0) {
      closed = true;
      break;
    }
    if (upper.startsWith('BEGIN:')) {
      subDepth += 1;
      continue;
    }
    if (upper.startsWith('END:')) {
      if (subDepth > 0) subDepth -= 1;
      continue;
    }
    if (subDepth > 0) continue;
    const p = propertyOf(line);
    if (!p) continue;
    if (p.name === 'DTSTART' && dtStart === null) dtStart = p;
    else if (p.name === 'DTEND' && dtEnd === null) dtEnd = p;
    else if (p.name === 'DURATION' && duration === null) duration = p;
    else if (p.name === 'STATUS' && p.value.trim().toUpperCase() === 'CANCELLED') cancelled = true;
  }

  return { found: inVEvent && closed, cancelled, dtStart, dtEnd, duration };
}

const MAX_DATE_MS = 8_640_000_000_000_000;

function timesFromScannedVEvent(scanned: ScannedVEvent): { startAt: string; endAt: string } | null {
  if (!scanned.found || scanned.cancelled || scanned.dtStart === null) return null;
  const start = parseVEventDateTime(scanned.dtStart);
  if (!start || !Number.isFinite(start.ms) || Math.abs(start.ms) > MAX_DATE_MS) return null;

  let endMs: number;
  if (scanned.dtEnd !== null) {
    const end = parseVEventDateTime(scanned.dtEnd);
    if (!end) return null;
    endMs = end.ms;
  } else if (scanned.duration !== null) {
    const dur = icsDuration(scanned.duration.value);
    if (dur === null || dur <= 0) return null;
    endMs = start.ms + dur;
  } else if (start.isDateOnly) {
    endMs = start.ms + 86_400_000;
  } else {
    return null;
  }

  if (!Number.isFinite(endMs) || Math.abs(endMs) > MAX_DATE_MS || endMs <= start.ms) return null;
  return { startAt: new Date(start.ms).toISOString(), endAt: new Date(endMs).toISOString() };
}

export function parseSingleVEventTimes(ics: string): { startAt: string; endAt: string } | null {
  return timesFromScannedVEvent(scanSingleVEvent(ics));
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
// A booking's title carries a name a visitor typed on a public page: control characters (a bare CR or a line break would start a new property in the member's calendar) become spaces before the
// text is escaped, so the summary is always one line.
const oneLine = (text: string) => text.replace(/\p{Cc}|[\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
const escapeText = (text: string) => oneLine(text).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,');
// A content line folded at 75 octets (a fold never splits a character).
function fold(line: string): string {
  const out: string[] = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > (out.length === 0 ? 75 : 74)) {
      out.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  out.push(current);
  return out.join('\r\n ');
}

// The VEVENT of a booking: private and opaque, no attendee, no location, no alarm. The SEQUENCE grows with the time of the write, so a client takes a change.
export function eventCalendar(event: CalendarEventWrite, now = new Date()): string {
  return (
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Ludy//Booking//EN',
      'BEGIN:VEVENT',
      `UID:ludy-${event.externalId}@ludy`,
      `DTSTAMP:${stamp(now)}`,
      `SEQUENCE:${Math.floor(now.getTime() / 1000)}`,
      `DTSTART:${stamp(new Date(event.startsAt))}`,
      `DTEND:${stamp(new Date(event.endsAt))}`,
      fold(`SUMMARY:${escapeText(event.summary)}`),
      'STATUS:CONFIRMED',
      'TRANSP:OPAQUE',
      'CLASS:PRIVATE',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n'
  );
}

// --- the adapter ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The one request body this adapter sends to read: a free-busy-query over a time range (RFC 4791 section 7.10).
function freeBusyBody(from: Date, to: Date): string {
  return `<?xml version="1.0" encoding="utf-8"?><c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="${stamp(from)}" end="${stamp(to)}"/></c:free-busy-query>`;
}

// An https address with no credentials in it and no fragment; the guard holds it to the default port and to public addresses. The path ends with a slash: it names a calendar (a collection).
function httpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConnectorError('denied', 'The address is not a web address', 'BAD_URL');
  }
  if (url.protocol !== 'https:') throw new ConnectorError('denied', 'The address must start with https://', 'NOT_HTTPS');
  if (url.username || url.password) throw new ConnectorError('denied', 'The address must not hold a user name or password', 'BAD_URL');
  if (!url.hostname || (url.port !== '' && url.port !== '443')) throw new ConnectorError('denied', 'The address must use the standard https port', 'BAD_URL');
  url.hash = '';
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url;
}

export class CalDavAdapter implements CalendarAdapter {
  readonly provider = 'caldav' as const;
  // CalDAV has no connect dialog: these two exist because the shared adapter shape has them, and nothing calls them for this provider.
  readonly oauthProvider = 'caldav' as const;
  readonly pkce = false;
  private readonly fetch: Fetch;
  private readonly callMs: number;
  private readonly connectBudgetMs: number;

  // `fetch` is the egress guard's (the kernel builds it with `egressFetch`): the only way this adapter reaches the network. The times are for tests; a connect never takes longer than the budget.
  constructor(fetchImpl: Fetch, times: { callMs?: number; connectBudgetMs?: number } = {}) {
    this.fetch = fetchImpl;
    this.callMs = times.callMs ?? CALL_MS;
    this.connectBudgetMs = times.connectBudgetMs ?? CALDAV_CONNECT_BUDGET_MS;
  }

  authorizeUrl(_input: CalendarAuthorizeInput): string {
    throw new ConnectorError('provider', 'CalDAV has no connect dialog');
  }

  async exchange(): Promise<never> {
    throw new ConnectorError('provider', 'CalDAV has no authorization code');
  }

  private auth(secret: Pick<CalDavSecret, 'username' | 'password'>): string {
    return `Basic ${Buffer.from(`${secret.username}:${secret.password}`, 'utf8').toString('base64')}`;
  }

  // One request; the body as text and the status. A redirect is a failure (never followed), and an address off the origin of the stored one is refused before any call. The request has its own limit
  // and what is left of the call's (`until`); past it the call is given up on, whatever the transport does.
  private async request(
    method: 'GET' | 'REPORT' | 'PUT' | 'DELETE',
    url: string,
    auth: string,
    origin: string,
    options: { headers?: Record<string, string>; body?: string; until: number },
  ): Promise<{ status: number; text: string }> {
    if (new URL(url).origin !== origin) throw new CalDavRefusal('OFF_ORIGIN');
    const left = Math.min(this.callMs, options.until - Date.now());
    if (left <= 0) throw new CalDavRefusal('TIMEOUT');
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), left);
    try {
      return await within(
        (async () => {
          const response = await this.fetch(url, {
            method,
            headers: { authorization: auth, ...(options.body === undefined ? {} : { 'content-type': 'application/xml; charset=utf-8' }), ...options.headers },
            ...(options.body === undefined ? {} : { body: options.body }),
            signal: controller.signal,
          });
          if (response.status >= 300 && response.status < 400) throw new CalDavRefusal('REDIRECT');
          const text = await response.text().catch(() => '');
          return { status: response.status, text };
        })(),
        left,
      );
    } finally {
      clearTimeout(abort);
    }
  }

  // Checks the address and the credential with the one read the sweep makes (free and busy for a day): the one call that sees the password before it is sealed. The result is what the kernel stores, and
  // the secret is what it seals.
  async connect(input: CalDavConnectInput): Promise<CalDavAccount> {
    const start = httpsUrl(input.serverUrl);
    const username = input.username.trim();
    if (!username || username.includes(':') || input.password === '') throw new ConnectorError('denied', 'A user name and an app password are needed', 'NO_CREDENTIAL');
    const externalAccount = `${username}@${start.hostname}`.toLowerCase();
    if (externalAccount.length > 200) throw new ConnectorError('denied', 'The user name is too long', 'BAD_URL');
    const secret: CalDavSecret = { url: start.toString(), username, password: input.password };
    const answer = await this.busy(JSON.stringify(secret), new Date(), new Date(Date.now() + 86_400_000), this.connectBudgetMs, true);
    if ('refused' in answer) throw new ConnectorError('denied', 'The service refused this user name or app password', 'UNAUTHORIZED');
    if ('failed' in answer) throw connectFailure(answer.failed);
    return {
      externalAccount,
      displayName: `${username} (${start.hostname})`.slice(0, 200),
      scopes: [CALDAV_SCOPE, CALDAV_WRITE_SCOPE],
      expiresAt: new Date(Date.now() + RENEW_MS),
      secret: JSON.stringify(secret),
    };
  }

  // An app password does not expire and is not rotated: the secret comes back unchanged with a new renewal date, and a password the service stopped accepting shows at the next read.
  async refresh(secret: string): Promise<CalendarRefreshResult> {
    return calDavSecretOf(secret) ? { secret, expiresAt: new Date(Date.now() + RENEW_MS) } : { refused: 'NO_CREDENTIAL' };
  }

  // The `free-busy-query` REPORT on the calendar, with one deadline (the caller's, or BUSY_BUDGET_MS). `connecting` words a calendar that is not there or a service that does not answer the query, which
  // a sweep treats as a failure to try again.
  async busy(secret: string, from: Date, to: Date, timeoutMs?: number, connecting = false): Promise<CalendarBusyResult> {
    const s = calDavSecretOf(secret);
    if (!s) return { refused: 'NO_CREDENTIAL' };
    try {
      const answer = await this.request('REPORT', s.url, this.auth(s), new URL(s.url).origin, { headers: { depth: '1' }, body: freeBusyBody(from, to), until: Date.now() + (timeoutMs ?? BUSY_BUDGET_MS) });
      if (answer.status === 401) return { refused: 'unauthorized' };
      if (answer.status !== 200) return { failed: connecting && answer.status === 404 ? 'NO_CALENDAR' : connecting && [400, 403, 405, 415, 501].includes(answer.status) ? 'NO_FREEBUSY' : String(answer.status) };
      const periods = blocksOfFreeBusy(answer.text);
      if (!periods) return { failed: 'NO_FREEBUSY' };
      return { busy: periods };
    } catch (error) {
      if (error instanceof CalDavRefusal) return { failed: error.code };
      // The egress guard's own code (too_large, timeout, dns, blocked...) says why; anything else is the network.
      const code = (error as { code?: unknown } | null)?.code;
      return { failed: typeof code === 'string' && /^[a-z_]{3,20}$/.test(code) ? code : 'NETWORK' };
    }
  }

  // The member's own meetings are read through Google or Microsoft only.
  async events(): Promise<CalendarEventsResult> {
    return { scope: true };
  }

  // XML-free single-resource GET on known Ludy-created ludy-<externalId>.ics files only (#7763).
  // Never lists the collection or reads non-Ludy private user events; all requests go through the egress guard.
  async fetchOwnedEvents(secret: string, externalIds: readonly string[], timeoutMs?: number): Promise<CalendarOwnedEventsResult> {
    const s = calDavSecretOf(secret);
    if (!s) return { refused: 'NO_CREDENTIAL' };
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const id of externalIds) {
      if (unique.length >= CALDAV_OWNED_EVENTS_MAX) break;
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(id);
    }
    if (unique.length === 0) return { items: [] };

    const origin = new URL(s.url).origin;
    const authHeader = this.auth(s);
    const until = Date.now() + (timeoutMs ?? OWNED_EVENTS_BUDGET_MS);
    const items: CalendarOwnedEventLookup[] = [];
    let transientRun = 0;

    for (const externalId of unique) {
      if (!EVENT_NAME.test(externalId)) {
        items.push({ externalId, status: 'skipped', reason: 'BAD_EVENT_ID' });
        continue;
      }
      if (Date.now() >= until) {
        items.push({ externalId, status: 'skipped', reason: 'TIMEOUT' });
        break;
      }
      try {
        const answer = await this.request('GET', this.resource(s, externalId), authHeader, origin, {
          headers: { accept: 'text/calendar' },
          until,
        });
        if (answer.status === 401) return { refused: 'unauthorized' };
        if (answer.status === 404 || answer.status === 410) {
          transientRun = 0;
          items.push({ externalId, status: 'deleted' });
          continue;
        }
        if (answer.status === 200) {
          transientRun = 0;
          const scanned = scanSingleVEvent(answer.text);
          if (scanned.found && scanned.cancelled) {
            items.push({ externalId, status: 'deleted' });
            continue;
          }
          const times = timesFromScannedVEvent(scanned);
          if (times) items.push({ externalId, status: 'found', startAt: times.startAt, endAt: times.endAt });
          else items.push({ externalId, status: 'skipped', reason: 'BAD_ICS' });
          continue;
        }
        if (answer.status === 429) {
          items.push({ externalId, status: 'skipped', reason: '429' });
          break;
        }
        items.push({ externalId, status: 'skipped', reason: String(answer.status) });
        if (answer.status >= 500 || answer.status === 408) {
          transientRun += 1;
          if (transientRun >= 2) break;
        } else {
          transientRun = 0;
        }
      } catch (error) {
        if (error instanceof CalDavRefusal) {
          items.push({ externalId, status: 'skipped', reason: error.code });
          if (error.code === 'TIMEOUT' || error.code === 'OFF_ORIGIN') break;
          continue;
        }
        const code = (error as { code?: unknown } | null)?.code;
        const reason = typeof code === 'string' && /^[a-z_]{3,20}$/.test(code) ? code : 'NETWORK';
        items.push({ externalId, status: 'skipped', reason });
        if (reason === 'blocked' || reason === 'invalid_url') break;
        transientRun += 1;
        if (transientRun >= 2) break;
      }
    }

    return { items };
  }

  // There is no grant at the service to end: the connection and the sealed password are removed here, and the member deletes the app password where they made it (the screen says so).
  async revoke(secret: string): Promise<{ revoked: true } | { revoked: false; reason: string } | { failed: string }> {
    return calDavSecretOf(secret) ? { revoked: false, reason: 'no_provider_revoke' } : { revoked: false, reason: 'no_token' };
  }

  private resource(s: CalDavSecret, externalId: string): string {
    return new URL(`ludy-${externalId}.ics`, s.url).toString();
  }

  private writeFailure(error: unknown): CalendarWriteResult {
    // A call given up on for its time says nothing about the event: the rest of the batch waits for the next sweep.
    if (error instanceof CalDavRefusal) return error.code === 'TIMEOUT' ? { failed: 'TIMEOUT', transient: true } : { failed: error.code };
    // The egress guard refused the stored address for good (it now points inside, or is no longer a web address): not an outage, so the link counts the attempt and gives up.
    const guardCode = (error as { code?: unknown } | null)?.code;
    if (guardCode === 'blocked' || guardCode === 'invalid_url') return { failed: guardCode };
    if (!(error instanceof CalDavError)) return { failed: 'NETWORK', transient: true };
    if (error.status === 401) return { refused: 'unauthorized' };
    // A calendar the account may not write to (read only, or shared read only).
    if (error.status === 403) return { scope: true };
    if (error.status === 429) return { failed: String(error.status), transient: true, limited: true };
    return error.status >= 500 || error.status === 408 ? { failed: String(error.status), transient: true } : { failed: String(error.status) };
  }

  // PUT the event under its derived name: a new one is created, an existing one replaced, so a repeat is the same event.
  async writeEvent(secret: string, event: CalendarEventWrite): Promise<CalendarWriteResult> {
    const s = calDavSecretOf(secret);
    if (!s) return { refused: 'NO_CREDENTIAL' };
    if (!EVENT_NAME.test(event.externalId)) return { failed: 'BAD_EVENT_ID' };
    try {
      const answer = await this.request('PUT', this.resource(s, event.externalId), this.auth(s), new URL(s.url).origin, {
        headers: { 'content-type': 'text/calendar; charset=utf-8' },
        body: eventCalendar(event),
        until: Date.now() + this.callMs,
      });
      if (answer.status === 200 || answer.status === 201 || answer.status === 204) return { ok: true };
      throw new CalDavError(answer.status);
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  // DELETE the event; one that is not there is as good.
  async removeEvent(secret: string, externalId: string): Promise<CalendarWriteResult> {
    const s = calDavSecretOf(secret);
    if (!s) return { refused: 'NO_CREDENTIAL' };
    if (!EVENT_NAME.test(externalId)) return { failed: 'BAD_EVENT_ID' };
    try {
      const answer = await this.request('DELETE', this.resource(s, externalId), this.auth(s), new URL(s.url).origin, { until: Date.now() + this.callMs });
      if (answer.status === 200 || answer.status === 204) return { ok: true };
      if (answer.status === 404 || answer.status === 410) return { gone: true };
      throw new CalDavError(answer.status);
    } catch (error) {
      return this.writeFailure(error);
    }
  }
}

// What a failed first read means to the member: the code the screen words.
function connectFailure(code: string): ConnectorError {
  if (code === 'NO_CALENDAR' || code === 'NO_FREEBUSY') return new ConnectorError('denied', 'The address is not a calendar that gives free and busy times', code);
  if (code === 'REDIRECT' || code === 'OFF_ORIGIN') return new ConnectorError('denied', 'The service answered with a redirect; give the final address of the calendar', code);
  if (code === 'blocked' || code === 'invalid_url') return new ConnectorError('denied', 'The address could not be reached', code);
  return new ConnectorError('provider', 'The service could not give the calendar\'s busy times', code.slice(0, 40));
}
