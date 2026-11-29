// SPDX-License-Identifier: AGPL-3.0-only
// CalDAV calendar (C6d, issue #2126, part of #1374): any server that speaks RFC 4791 (Nextcloud, Fastmail, iCloud, Baikal, Radicale, Synology and others) read and written with the member's own
// app password, so there is no OAuth app to register. The same shape as the Google and Microsoft adapters for the kernel (busy times in, a booking's event out), with these differences:
//
// - The server address is the member's, so every request goes through the egress guard of @ludy/kernel-runtime, which the kernel hands in as `fetch` (public addresses only, https only here, the
//   default port, the connection pinned to the checked address, no redirect followed). This file imports no network module of its own. On top of the guard it refuses any address from the
//   server (a calendar's href) that is not on the origin the member typed, and counts every 3xx as a failure: a redirect is never followed, so the credential never travels to another place.
// - The credential is the account's user name and an app password, sealed by the kernel like the OAuth tokens; there is nothing to renew or revoke (a disconnect removes it, and the member
//   deletes the app password at their provider, which the screen says).
// - Busy times: a `free-busy-query` REPORT on the calendar collection, and when the server does not support it a `calendar-query` REPORT over the time range that asks the server to expand
//   recurrences and returns only DTSTART, DTEND, DURATION, TRANSP and STATUS of each event (the last three decide whether it blocks time): never a title, attendee, location or description.
// - Write-back: PUT of one VEVENT per booking under a resource name derived from the kernel's event id, and DELETE of it. Both are idempotent by that name.
import { ConnectorError, type Fetch } from './oauth.ts';
import type {
  BusyInterval,
  CalendarAdapter,
  CalendarAuthorizeInput,
  CalendarBusyResult,
  CalendarEventWrite,
  CalendarEventsResult,
  CalendarRefreshResult,
  CalendarWriteResult,
} from './calendar-google.ts';

// What a connection's `scopes` hold for CalDAV: a label, not a grant a provider issued. `caldav.write` is present when the account may write to the calendar (the server's privilege
// list says so, or says nothing); the member's own switch still decides whether a booking is written.
export const CALDAV_SCOPE = 'caldav';
export const CALDAV_WRITE_SCOPE = 'caldav.write';

export interface CalDavSecret {
  // The calendar collection (an https address, with a trailing slash), found when the member connected.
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

// An answer of the server that was not a success: the HTTP status only. Never holds the credential or the server's words (they can hold the account's address).
class CalDavError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`CalDAV server answered ${status}`);
    this.name = 'CalDavError';
    this.status = status;
  }
}

// A failure that is the adapter's own (an address off the origin, a redirect, an answer it cannot read), with a short code.
class CalDavRefusal extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`CalDAV: ${code}`);
    this.name = 'CalDavRefusal';
    this.code = code;
  }
}

// The most events one busy read keeps.
const EVENTS_MAX = 5000;
// How long one request may take, how long a whole connect may take, and how long a busy read or a write may take when the caller names no limit. The egress guard has a deadline of its own but
// does not read an AbortSignal, so these are enforced here: a call past its time is given up on (the request itself ends at the guard's own deadline, which the kernel sets to the same order).
const CALL_MS = 15_000;
const CONNECT_BUDGET_MS = 45_000;
const BUSY_BUDGET_MS = 30_000;

// The promise's value, or a CalDavRefusal('TIMEOUT') once `ms` have passed. The promise is left to end on its own (its late answer or failure is ignored).
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CalDavRefusal('TIMEOUT')), Math.max(1, ms));
  });
  promise.catch(() => undefined);
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
// A credential's lifetime is not the server's to say: the sweep renews the (unchanged) secret once a year, as it does for a token that expires.
const RENEW_MS = 365 * 86_400_000;
const EVENT_NAME = /^[A-Za-z0-9_-]{5,128}$/;

// --- XML: a small reader for a WebDAV multistatus ----------------------------------------------------------------------------------------------------------------------------
// Names are read by their local part (a server may write the prefix as d:, D:, ns0: or not at all). No DOCTYPE or entity declaration is read, so there is nothing to expand: only the five
// predefined entities and numeric references are decoded.
export interface DavXmlNode {
  name: string;
  // The raw text of the start tag after the name (attributes, read only by a pattern: a calendar component's `name="VEVENT"`).
  attrs: string;
  children: DavXmlNode[];
  text: string;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (all, e: string) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    const code = e.startsWith('#x') ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

export function parseXml(source: string): DavXmlNode | null {
  const root: DavXmlNode = { name: '#root', attrs: '', children: [], text: '' };
  const stack: DavXmlNode[] = [root];
  const top = () => stack[stack.length - 1] as DavXmlNode;
  let i = 0;
  let depth = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) {
      top().text += decodeEntities(source.slice(i));
      break;
    }
    if (lt > i) top().text += decodeEntities(source.slice(i, lt));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      if (end < 0) return null;
      i = end + 3;
    } else if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      if (end < 0) return null;
      top().text += source.slice(lt + 9, end);
      i = end + 3;
    } else if (source.startsWith('<?', lt)) {
      const end = source.indexOf('?>', lt + 2);
      if (end < 0) return null;
      i = end + 2;
    } else if (source.startsWith('<!', lt)) {
      // A DOCTYPE (or anything declared): not read, and not needed.
      return null;
    } else {
      const gt = source.indexOf('>', lt + 1);
      if (gt < 0) return null;
      const body = source.slice(lt + 1, gt);
      if (body.startsWith('/')) {
        if (stack.length <= 1) return null;
        stack.pop();
        depth -= 1;
      } else {
        const selfClosing = body.endsWith('/');
        const inner = (selfClosing ? body.slice(0, -1) : body).trim();
        const tag = inner.split(/\s+/)[0] ?? '';
        const name = tag.includes(':') ? tag.slice(tag.indexOf(':') + 1) : tag;
        if (name === '') return null;
        const node: DavXmlNode = { name, attrs: inner.slice(tag.length), children: [], text: '' };
        top().children.push(node);
        if (!selfClosing) {
          stack.push(node);
          depth += 1;
          if (depth > 64) return null;
        }
      }
      i = gt + 1;
    }
  }
  return stack.length === 1 ? (root.children[0] ?? null) : null;
}

const child = (node: DavXmlNode | undefined, name: string): DavXmlNode | undefined => node?.children.find((c) => c.name === name);
const childrenOf = (node: DavXmlNode | undefined, name: string): DavXmlNode[] => node?.children.filter((c) => c.name === name) ?? [];

interface DavResponse {
  href: string;
  // The properties the server answered with status 200, by local name.
  props: Map<string, DavXmlNode>;
}

// The responses of a multistatus, each with its 200 properties.
function davResponses(body: string): DavResponse[] {
  const root = parseXml(body);
  if (!root || root.name !== 'multistatus') return [];
  const out: DavResponse[] = [];
  for (const response of childrenOf(root, 'response')) {
    const href = child(response, 'href')?.text.trim();
    if (!href) continue;
    const props = new Map<string, DavXmlNode>();
    for (const propstat of childrenOf(response, 'propstat')) {
      if (!/\s200[\s]|\s200$/.test(child(propstat, 'status')?.text ?? '')) continue;
      for (const prop of childrenOf(propstat, 'prop')) for (const p of prop.children) props.set(p.name, p);
    }
    out.push({ href, props });
  }
  return out;
}

// --- iCalendar: only what blocks time -----------------------------------------------------------------------------------------------------------------------------------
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

// A calendar text the reader will not guess at (a zone it does not know, a time it cannot read, a recurrence the server did not expand): the busy read fails with this code, and the next sweep
// tries again, rather than lose or shift a block and let a booking land on a busy time.
export class IcsError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`iCalendar: ${code}`);
    this.name = 'IcsError';
    this.code = code;
  }
}

// The instant of a local time in a zone: the UTC time whose wall clock in `zone` is the given one (two passes settle a zone's offset at that moment). An unknown zone is an IcsError.
// One formatter per zone name, kept (building one is the costly part of a conversion) in a map bounded by ZONES_MAX: a calendar's events name a few zones, and a hostile one cannot grow it.
const ZONES_MAX = 64;
const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();
export const zoneFormatCacheSize = () => zoneFormats.size;
function formatOf(zone: string): Intl.DateTimeFormat | null {
  if (zoneFormats.has(zone)) return zoneFormats.get(zone) ?? null;
  let format: Intl.DateTimeFormat | null;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  } catch {
    format = null;
  }
  if (zoneFormats.size >= ZONES_MAX) zoneFormats.delete(zoneFormats.keys().next().value as string);
  zoneFormats.set(zone, format);
  return format;
}

function zonedInstant(zone: string, y: number, mo: number, d: number, h: number, mi: number, s: number): number {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const format = formatOf(zone.slice(0, 100));
  if (!format) throw new IcsError('UNKNOWN_TZID');
  const offsetAt = (instant: number): number => {
    const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map((p) => [p.type, Number(p.value)]));
    return Date.UTC(parts.year as number, (parts.month as number) - 1, parts.day as number, parts.hour as number, parts.minute as number, parts.second as number) - instant;
  };
  const first = wall - offsetAt(wall);
  return wall - offsetAt(first);
}

export interface IcsTime {
  ms: number;
  // A DATE value (an all-day event): no time of day, read as UTC midnight.
  date: boolean;
}

// A DTSTART or DTEND value: UTC (`...Z`), a local time with a TZID, a floating time (read as UTC), or a DATE.
export function icsTime(property: IcsProperty): IcsTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(property.value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (m[4] === undefined) return { ms: Date.UTC(y, mo - 1, d), date: true };
  const [h, mi, s] = [Number(m[4]), Number(m[5]), Number(m[6])];
  const zone = property.params.get('TZID');
  const ms = m[7] === 'Z' || !zone ? Date.UTC(y, mo - 1, d, h, mi, s) : zonedInstant(zone, y, mo, d, h, mi, s);
  return Number.isFinite(ms) ? { ms, date: false } : null;
}

// An ISO 8601 duration (P1D, PT1H30M, P1W...) in milliseconds.
function icsDuration(value: string): number | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m || value.trim() === 'P' || value.trim().endsWith('T')) return null;
  const ms = (Number(m[2] ?? 0) * 7 + Number(m[3] ?? 0)) * 86_400_000 + Number(m[4] ?? 0) * 3_600_000 + Number(m[5] ?? 0) * 60_000 + Number(m[6] ?? 0) * 1000;
  return m[1] === '-' ? -ms : ms;
}

// The blocks of the VEVENTs in a calendar text: not a cancelled one, not one that says it is transparent (a missing TRANSP is opaque, as RFC 5545 says). An all-day event (a DATE value) is read as
// UTC days, because the member's own zone is not known here. Components inside an event (an alarm) are not the event's properties. A recurring event the server did not expand, and a time the
// reader cannot read, are an IcsError.
export function blocksOfCalendar(text: string, limit = Number.POSITIVE_INFINITY, seen: { events: number } = { events: 0 }): BusyInterval[] {
  const out: BusyInterval[] = [];
  let event: IcsProperty[] | null = null;
  let nested = 0;
  for (const line of unfold(text)) {
    const upper = line.trim().toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      event = [];
      nested = 0;
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (event) {
        // Every event counts against the cap (also one that makes no block, such as a zero-length one), and `seen` carries the count across the answers of one read. It stops here, not after the
        // whole text has been read: a server cannot make this parse, and convert the times of, what it will then refuse.
        seen.events += 1;
        if (seen.events > limit) throw new IcsError('TOO_MANY_EVENTS');
        const block = blockOfEvent(event);
        if (block) out.push(block);
      }
      event = null;
      continue;
    }
    if (event) {
      // A component inside the event (a VALARM): its own properties (DURATION, TRIGGER...) are not the event's.
      if (upper.startsWith('BEGIN:')) nested += 1;
      else if (upper.startsWith('END:')) nested = Math.max(0, nested - 1);
      else if (nested === 0) {
        const p = propertyOf(line);
        if (p) event.push(p);
      }
    }
  }
  return out;
}

function blockOfEvent(props: IcsProperty[]): BusyInterval | null {
  const get = (name: string) => props.find((p) => p.name === name);
  if (get('STATUS')?.value.trim().toUpperCase() === 'CANCELLED') return null;
  const transp = get('TRANSP')?.value.trim().toUpperCase();
  if (transp === 'TRANSPARENT') return null;
  // The query asked the server to expand recurrences: an event that still carries its rule came from a server that did not, and its later occurrences are missing.
  if (get('RRULE') || get('RDATE')) throw new IcsError('UNEXPANDED_RECURRENCE');
  const startProp = get('DTSTART');
  if (!startProp) return null;
  const start = icsTime(startProp);
  if (!start) throw new IcsError('BAD_TIME');
  const endProp = get('DTEND');
  const durationProp = get('DURATION');
  let end: number;
  if (endProp) {
    const e = icsTime(endProp);
    if (!e) throw new IcsError('BAD_TIME');
    end = e.ms;
  } else if (durationProp) {
    const d = icsDuration(durationProp.value);
    if (d === null) throw new IcsError('BAD_TIME');
    end = start.ms + d;
  } else if (start.date) end = start.ms + 86_400_000;
  else return null;
  return end > start.ms ? { start: new Date(start.ms).toISOString(), end: new Date(end).toISOString() } : null;
}

// The busy periods of a VFREEBUSY: FREEBUSY lines of start/end or start/duration, in UTC, except the ones typed FREE.
export function blocksOfFreeBusy(text: string): BusyInterval[] | null {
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
      if (!start || !b) continue;
      const end = /^[+-]?P/.test(b) ? ((d) => (d === null ? null : start.ms + d))(icsDuration(b)) : (icsTime({ name: 'DTEND', params: new Map(), value: b })?.ms ?? null);
      if (end !== null && end > start.ms) out.push({ start: new Date(start.ms).toISOString(), end: new Date(end).toISOString() });
    }
  }
  return out;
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
const PROPFIND_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/><d:current-user-principal/><c:calendar-home-set/><d:current-user-privilege-set/><c:supported-calendar-component-set/></d:prop></d:propfind>';

const davStamp = (d: Date) => stamp(d);

function freeBusyBody(from: Date, to: Date): string {
  return `<?xml version="1.0" encoding="utf-8"?><c:free-busy-query xmlns:c="urn:ietf:params:xml:ns:caldav"><c:time-range start="${davStamp(from)}" end="${davStamp(to)}"/></c:free-busy-query>`;
}

// The calendar-query that reads times only: the server expands recurrences into the range, and names no property of the event beyond those that decide whether it blocks time.
function calendarQueryBody(from: Date, to: Date): string {
  const range = `start="${davStamp(from)}" end="${davStamp(to)}"`;
  return (
    '<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data>' +
    `<c:expand ${range}/><c:comp name="VCALENDAR"><c:comp name="VEVENT"><c:prop name="DTSTART"/><c:prop name="DTEND"/><c:prop name="DURATION"/><c:prop name="TRANSP"/><c:prop name="STATUS"/><c:prop name="RRULE"/><c:prop name="RDATE"/></c:comp></c:comp>` +
    `</c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
  );
}

// An https address with no credentials in it and no fragment; the guard holds it to the default port and to public addresses.
function httpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConnectorError('denied', 'The server address is not a web address', 'BAD_URL');
  }
  if (url.protocol !== 'https:') throw new ConnectorError('denied', 'The server address must start with https://', 'NOT_HTTPS');
  if (url.username || url.password) throw new ConnectorError('denied', 'The server address must not hold a user name or password', 'BAD_URL');
  if (!url.hostname || (url.port !== '' && url.port !== '443')) throw new ConnectorError('denied', 'The server address must use the standard https port', 'BAD_URL');
  url.hash = '';
  return url;
}

const withSlash = (url: URL): URL => {
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
  return url;
};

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
    this.connectBudgetMs = times.connectBudgetMs ?? CONNECT_BUDGET_MS;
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

  // One request; the body as text, the status, the content type. A redirect is a failure (never followed), and an address off the origin is refused before any call.
  private async request(
    method: 'PROPFIND' | 'REPORT' | 'PUT' | 'DELETE',
    url: string,
    auth: string,
    origin: string,
    options: { headers?: Record<string, string>; body?: string; until: number },
  ): Promise<{ status: number; type: string; text: string }> {
    if (new URL(url).origin !== origin) throw new CalDavRefusal('OFF_ORIGIN');
    // This request's time: its own limit, and what is left of the call's. Past it the call is given up on, whatever the transport does.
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
          return { status: response.status, type: response.headers.get('content-type') ?? '', text };
        })(),
        left,
      );
    } finally {
      clearTimeout(abort);
    }
  }

  private async propfind(url: string, depth: '0' | '1', auth: string, origin: string, until: number): Promise<DavResponse[]> {
    const answer = await this.request('PROPFIND', url, auth, origin, { headers: { depth }, body: PROPFIND_BODY, until });
    if (answer.status === 401) throw new CalDavError(401);
    if (answer.status !== 207) throw new CalDavError(answer.status);
    return davResponses(answer.text);
  }

  // The calendar a member's address leads to: the collection itself, or the first calendar of the account's calendar home (found through the principal when the address is the server's
  // root). Every address the server names must be on the origin the member typed. Returns the collection and whether the account may write to it.
  private async discover(start: URL, auth: string, until: number): Promise<{ url: URL; name: string; canWrite: boolean } | null> {
    const origin = start.origin;
    const own = (href: string): URL | null => {
      try {
        const u = new URL(href, start);
        return u.origin === origin && u.protocol === 'https:' ? withSlash(new URL(`${u.origin}${u.pathname}`)) : null;
      } catch {
        return null;
      }
    };
    // A calendar collection that holds events (a task list or an address book does not): by its resource type and, when it lists its components, by VEVENT among them.
    const calendarOf = (r: DavResponse): { name: string; canWrite: boolean } | null => {
      if (!child(r.props.get('resourcetype'), 'calendar')) return null;
      const components = r.props.get('supported-calendar-component-set');
      if (components && components.children.length > 0 && !components.children.some((c) => /name\s*=\s*["']VEVENT["']/i.test(c.attrs))) return null;
      return { name: r.props.get('displayname')?.text.trim() || '', canWrite: canWrite(r.props.get('current-user-privilege-set')) };
    };
    const first = await this.propfind(start.toString(), '0', auth, origin, until);
    const self = first[0];
    if (!self) return null;
    const direct = calendarOf(self);
    if (direct) return { url: withSlash(new URL(start.toString())), name: direct.name, canWrite: direct.canWrite };
    let homeHref = child(self.props.get('calendar-home-set'), 'href')?.text.trim();
    if (!homeHref) {
      const principal = child(self.props.get('current-user-principal'), 'href')?.text.trim();
      const principalUrl = principal ? own(principal) : null;
      if (!principalUrl) return null;
      const viaPrincipal = (await this.propfind(principalUrl.toString(), '0', auth, origin, until))[0];
      homeHref = child(viaPrincipal?.props.get('calendar-home-set'), 'href')?.text.trim();
    }
    const home = homeHref ? own(homeHref) : null;
    if (!home) return null;
    for (const r of await this.propfind(home.toString(), '1', auth, origin, until)) {
      const found = calendarOf(r);
      const url = found ? own(r.href) : null;
      if (found && url && url.pathname !== home.pathname) return { url, name: found.name, canWrite: found.canWrite };
    }
    return null;
  }

  // Checks the address and the credential and finds the calendar: the one call that sees the password before it is sealed. The result is what the kernel stores, and the secret is what it seals.
  async connect(input: CalDavConnectInput): Promise<CalDavAccount> {
    const start = httpsUrl(input.serverUrl);
    const username = input.username.trim();
    if (!username || username.includes(':') || input.password === '') throw new ConnectorError('denied', 'A user name and an app password are needed', 'NO_CREDENTIAL');
    const auth = this.auth({ username, password: input.password });
    // One budget for the whole connect (the discovery and the probe), so a slow or hostile server cannot hold the request for the sum of its calls.
    const until = Date.now() + this.connectBudgetMs;
    let found: { url: URL; name: string; canWrite: boolean } | null;
    try {
      found = await this.discover(start, auth, until);
    } catch (error) {
      throw connectorError(error);
    }
    if (!found) throw new ConnectorError('denied', 'No calendar was found at this address', 'NO_CALENDAR');
    const externalAccount = `${username}@${start.hostname}`.toLowerCase();
    if (externalAccount.length > 200) throw new ConnectorError('denied', 'The user name is too long', 'BAD_URL');
    const secret: CalDavSecret = { url: found.url.toString(), username, password: input.password };
    // The same read the sweep makes, for one day: a server that cannot give busy times is refused now, not by a sync that fails every fifteen minutes.
    const probe = await this.busy(JSON.stringify(secret), new Date(), new Date(Date.now() + 86_400_000), Math.max(1, until - Date.now()));
    if ('refused' in probe) throw new ConnectorError('denied', 'The server refused this user name or app password', 'UNAUTHORIZED');
    if ('failed' in probe) throw new ConnectorError('provider', 'The server could not give the calendar\'s busy times', probe.failed);
    return {
      externalAccount,
      displayName: `${found.name || username} (${start.hostname})`.slice(0, 200),
      scopes: found.canWrite ? [CALDAV_SCOPE, CALDAV_WRITE_SCOPE] : [CALDAV_SCOPE],
      expiresAt: new Date(Date.now() + RENEW_MS),
      secret: JSON.stringify(secret),
    };
  }

  // An app password does not expire and is not rotated: the secret comes back unchanged with a new renewal date, and a password the server stopped accepting shows at the next read.
  async refresh(secret: string): Promise<CalendarRefreshResult> {
    return calDavSecretOf(secret) ? { secret, expiresAt: new Date(Date.now() + RENEW_MS) } : { refused: 'NO_CREDENTIAL' };
  }

  async busy(secret: string, from: Date, to: Date, timeoutMs?: number): Promise<CalendarBusyResult> {
    const s = calDavSecretOf(secret);
    if (!s) return { refused: 'NO_CREDENTIAL' };
    const origin = new URL(s.url).origin;
    const auth = this.auth(s);
    // The whole read (both reports) has one deadline: the caller's, or BUSY_BUDGET_MS.
    const options = { headers: { depth: '1' }, until: Date.now() + (timeoutMs ?? BUSY_BUDGET_MS) };
    try {
      const freeBusy = await this.request('REPORT', s.url, auth, origin, { ...options, body: freeBusyBody(from, to) });
      if (freeBusy.status === 401) return { refused: 'unauthorized' };
      if (freeBusy.status === 200) {
        const periods = blocksOfFreeBusy(freeBusy.text);
        if (periods) return { busy: periods };
      }
      // Not supported (or not understood): the same answer from the events themselves.
      const query = await this.request('REPORT', s.url, auth, origin, { ...options, body: calendarQueryBody(from, to) });
      if (query.status === 401) return { refused: 'unauthorized' };
      if (query.status !== 207) return { failed: String(query.status) };
      const busy: BusyInterval[] = [];
      const seen = { events: 0 };
      for (const r of davResponses(query.text)) {
        const data = r.props.get('calendar-data')?.text;
        if (data) busy.push(...blocksOfCalendar(data, EVENTS_MAX, seen));
      }
      // Only what overlaps the range asked for (a server may answer more).
      return { busy: busy.filter((b) => Date.parse(b.end) > from.getTime() && Date.parse(b.start) < to.getTime()) };
    } catch (error) {
      if (error instanceof CalDavRefusal || error instanceof IcsError) return { failed: error.code };
      if (error instanceof CalDavError) return error.status === 401 ? { refused: 'unauthorized' } : { failed: String(error.status) };
      // The egress guard's own code (too_large, timeout, dns, blocked...) says why; anything else is the network.
      const code = (error as { code?: unknown } | null)?.code;
      return { failed: typeof code === 'string' && /^[a-z_]{3,20}$/.test(code) ? code : 'NETWORK' };
    }
  }

  // The member's own meetings are read through Google or Microsoft only.
  async events(): Promise<CalendarEventsResult> {
    return { scope: true };
  }

  // There is no grant at the server to end: the connection and the sealed password are removed here, and the member deletes the app password where they made it (the screen says so).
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
    return error.status >= 500 || error.status === 429 || error.status === 408 ? { failed: String(error.status), transient: true } : { failed: String(error.status) };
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

// Whether a privilege list lets the account write: it says `all`, or `write`, or both `write-content` and `bind`; a server that sends no list is given the benefit of the doubt (a write
// that is refused answers 403 and is handled as a calendar the account cannot write to).
function canWrite(privileges: DavXmlNode | undefined): boolean {
  if (!privileges) return true;
  const names = new Set<string>();
  const walk = (node: DavXmlNode) => {
    for (const c of node.children) {
      if (c.name === 'privilege') for (const p of c.children) names.add(p.name);
      else walk(c);
    }
  };
  walk(privileges);
  return names.has('all') || names.has('write') || (names.has('write-content') && names.has('bind'));
}

function connectorError(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error;
  if (error instanceof CalDavError) {
    if (error.status === 401) return new ConnectorError('denied', 'The server refused this user name or app password', 'UNAUTHORIZED');
    return new ConnectorError(error.status === 403 || error.status === 429 ? 'denied' : 'provider', error.message, String(error.status));
  }
  if (error instanceof CalDavRefusal) {
    return new ConnectorError(error.code === 'REDIRECT' || error.code === 'OFF_ORIGIN' ? 'denied' : 'provider', 'The server answered with a redirect or an address off its own site; give its final calendar address', error.code);
  }
  // The egress guard refused the address (a private or unresolvable host, a port): its code only, never its text.
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'NETWORK';
  return new ConnectorError(code === 'blocked' || code === 'invalid_url' ? 'denied' : 'provider', 'The server could not be reached', code.slice(0, 40));
}

