// SPDX-License-Identifier: AGPL-3.0-only
// The CalDAV calendar adapter (C6d, #2126) against a scripted CalDAV server (no network): the connect (discovery of the calendar, the credential check, the privilege list), the busy read (free-busy-query,
// and the calendar-query fallback that reads times only), the write-back (PUT and DELETE under a derived name), and what the adapter refuses: a non-https address, an address off the server's own
// origin, a redirect. The server's own transport is the egress guard in production (its refusals are scripted here as an error with the guard's code).
import { describe, expect, it, vi } from 'vitest';
import { CALDAV_SCOPE, CALDAV_WRITE_SCOPE, CalDavAdapter, ConnectorError, IcsError, blocksOfCalendar, blocksOfFreeBusy, calDavSecretOf, eventCalendar, icsTime, parseXml, zoneFormatCacheSize, type Fetch } from '../src/index.ts';

const HOST = 'cal.example.com';
const CAL = `https://${HOST}/dav/calendars/lan/personal/`;
const USER = 'Lan';
const PASSWORD = 'app-password-not-real-0001';
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
const SECRET = JSON.stringify({ url: CAL, username: USER, password: PASSWORD });
const EXT = 'k3m5q7s9u1b3d5f7h9j1l3n5p7r9t1v3x5z7a9c1e3g5i7k9m1o3';
const FROM = new Date('2026-11-14T00:00:00Z');
const TO = new Date('2026-11-21T00:00:00Z');

interface Call {
  method: string;
  url: string;
  auth: string | null;
  depth: string | null;
  type: string | null;
  body: string | null;
}
interface Reply {
  status?: number;
  body?: string;
  type?: string;
  headers?: Record<string, string>;
}

// A CalDAV server as a script: each call is answered by the first route whose method and path match, in order; an address the script does not know is logged apart AND answered 500.
function server(routes: Array<{ method: string; path: string | RegExp; reply: Reply | ((call: Call) => Reply) }>, options: { throwWith?: Error } = {}) {
  const calls: Call[] = [];
  const unknown: string[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    if (options.throwWith) throw options.throwWith;
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const call: Call = { method: init?.method ?? 'GET', url: input, auth: headers.get('authorization'), depth: headers.get('depth'), type: headers.get('content-type'), body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    const route = routes.find((r) => r.method === call.method && (typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)));
    if (!route) {
      unknown.push(`${call.method} ${url.pathname}`);
      return new Response('', { status: 500 });
    }
    const reply = typeof route.reply === 'function' ? route.reply(call) : route.reply;
    const status = reply.status ?? 200;
    // A Response refuses a body for these statuses.
    return new Response(status === 204 || status === 205 || status === 304 ? null : (reply.body ?? ''), { status, headers: { 'content-type': reply.type ?? 'application/xml', ...reply.headers } });
  };
  return { calls, unknown, fetchImpl };
}

const multistatus = (...responses: string[]) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join('')}</d:multistatus>`;
const found = (href: string, props: string) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
const CALENDAR_TYPE = '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>';
const WRITE_ALL = '<d:current-user-privilege-set><d:privilege><d:all/></d:privilege></d:current-user-privilege-set>';
const READ_ONLY = '<d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set>';
const VEVENT_SET = '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>';
const freebusy = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', ...lines, 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n');
const ics = (...events: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...events, 'END:VCALENDAR', ''].join('\r\n');
const vevent = (...lines: string[]) => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');

const FB_OK: Reply = { body: freebusy('FREEBUSY:20261114T040000Z/20261114T050000Z'), type: 'text/calendar' };

describe('CalDavAdapter, the connect', () => {
  it('finds the calendar at the address, checks the credential with the busy read, and keeps the address, the user name and the password in the sealed secret only', async () => {
    const s = server([
      { method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 207, body: multistatus(found('/dav/calendars/lan/personal/', `${CALENDAR_TYPE}<d:displayname>Lịch của Lan</d:displayname>${VEVENT_SET}${WRITE_ALL}`)) } },
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: FB_OK },
    ]);
    const account = await new CalDavAdapter(s.fetchImpl).connect({ serverUrl: CAL, username: ` ${USER} `, password: PASSWORD });
    expect(account.externalAccount).toBe('lan@cal.example.com');
    expect(account.displayName).toBe('Lịch của Lan (cal.example.com)');
    expect(account.scopes).toEqual([CALDAV_SCOPE, CALDAV_WRITE_SCOPE]);
    expect(account.expiresAt.getTime()).toBeGreaterThan(Date.now() + 300 * 86_400_000);
    expect(calDavSecretOf(account.secret)).toEqual({ url: CAL, username: USER, password: PASSWORD });
    expect(s.calls.map((c) => c.method)).toEqual(['PROPFIND', 'REPORT']);
    expect(s.calls[0]).toMatchObject({ auth: BASIC, depth: '0', type: 'application/xml; charset=utf-8' });
    // The credential travels in the header only, never in an address, and nothing else leaks into the result.
    expect(s.calls.every((c) => !c.url.includes(PASSWORD) && !c.url.includes('@'))).toBe(true);
    expect(JSON.stringify({ ...account, secret: '' })).not.toContain(PASSWORD);
    expect(s.unknown).toEqual([]);
  });

  it('walks from the server address through the principal and the calendar home to the first calendar that holds events', async () => {
    const s = server([
      { method: 'PROPFIND', path: '/', reply: { status: 207, body: multistatus(found('/', '<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal><d:href>/dav/principals/lan/</d:href></d:current-user-principal>')) } },
      { method: 'PROPFIND', path: '/dav/principals/lan/', reply: { status: 207, body: multistatus(found('/dav/principals/lan/', '<c:calendar-home-set><d:href>/dav/calendars/lan/</d:href></c:calendar-home-set>')) } },
      {
        method: 'PROPFIND',
        path: '/dav/calendars/lan/',
        reply: {
          status: 207,
          body: multistatus(
            found('/dav/calendars/lan/', '<d:resourcetype><d:collection/></d:resourcetype>'),
            found('/dav/calendars/lan/inbox/', '<d:resourcetype><d:collection/><c:schedule-inbox/></d:resourcetype>'),
            found('/dav/calendars/lan/tasks/', `${CALENDAR_TYPE}<c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>`),
            found('/dav/calendars/lan/personal/', `${CALENDAR_TYPE}<d:displayname>Cá nhân</d:displayname>${VEVENT_SET}`),
          ),
        },
      },
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: FB_OK },
    ]);
    const account = await new CalDavAdapter(s.fetchImpl).connect({ serverUrl: `https://${HOST}/`, username: USER, password: PASSWORD });
    expect(calDavSecretOf(account.secret)?.url).toBe(CAL);
    // A server that sends no privilege list is given the benefit of the doubt: a write that is refused answers 403.
    expect(account.scopes).toEqual([CALDAV_SCOPE, CALDAV_WRITE_SCOPE]);
    expect(s.calls.map((c) => `${c.method} ${new URL(c.url).pathname} ${c.depth ?? '-'}`)).toEqual(['PROPFIND / 0', 'PROPFIND /dav/principals/lan/ 0', 'PROPFIND /dav/calendars/lan/ 1', 'REPORT /dav/calendars/lan/personal/ 1']);
    expect(s.unknown).toEqual([]);
  });

  it('leaves out the write label for an account the server lists as read only', async () => {
    const s = server([
      { method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 207, body: multistatus(found('/dav/calendars/lan/personal/', `${CALENDAR_TYPE}${READ_ONLY}`)) } },
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: FB_OK },
    ]);
    const account = await new CalDavAdapter(s.fetchImpl).connect({ serverUrl: CAL, username: USER, password: PASSWORD });
    expect(account.scopes).toEqual([CALDAV_SCOPE]);
    expect(account.displayName).toBe('Lan (cal.example.com)');
  });

  it('refuses a wrong password, an address with no calendar, and a server that cannot give busy times, in codes the screen turns into text', async () => {
    const connect = (routes: Parameters<typeof server>[0], serverUrl = CAL) => new CalDavAdapter(server(routes).fetchImpl).connect({ serverUrl, username: USER, password: PASSWORD });
    await expect(connect([{ method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 401 } }])).rejects.toMatchObject({ kind: 'denied', code: 'UNAUTHORIZED' });
    await expect(connect([{ method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 207, body: multistatus(found('/dav/calendars/lan/personal/', '<d:resourcetype><d:collection/></d:resourcetype>')) } }])).rejects.toMatchObject({ code: 'NO_CALENDAR' });
    await expect(connect([{ method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 404 } }])).rejects.toMatchObject({ kind: 'provider', code: '404' });
    // Found, but the busy read fails (neither free-busy-query nor calendar-query works): refused now, not by a sync that fails every fifteen minutes.
    await expect(
      connect([
        { method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 207, body: multistatus(found('/dav/calendars/lan/personal/', CALENDAR_TYPE)) } },
        { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: { status: 501 } },
      ]),
    ).rejects.toMatchObject({ kind: 'provider', code: '501' });
    // The same busy read answering 401 is a wrong credential, not a server fault.
    await expect(
      connect([
        { method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 207, body: multistatus(found('/dav/calendars/lan/personal/', CALENDAR_TYPE)) } },
        { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: { status: 401 } },
      ]),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('never follows a redirect, and takes no address from the server that is not on the origin the member typed', async () => {
    const redirect = server([{ method: 'PROPFIND', path: '/dav/calendars/lan/personal/', reply: { status: 301, headers: { location: 'https://cal.example.com/elsewhere/' } } }]);
    await expect(new CalDavAdapter(redirect.fetchImpl).connect({ serverUrl: CAL, username: USER, password: PASSWORD })).rejects.toMatchObject({ kind: 'denied', code: 'REDIRECT' });
    expect(redirect.calls).toHaveLength(1);
    // A principal on another host (a server trying to send the credential elsewhere) is never asked.
    const off = server([{ method: 'PROPFIND', path: '/', reply: { status: 207, body: multistatus(found('/', '<d:current-user-principal><d:href>https://evil.example.net/principals/lan/</d:href></d:current-user-principal>')) } }]);
    await expect(new CalDavAdapter(off.fetchImpl).connect({ serverUrl: `https://${HOST}/`, username: USER, password: PASSWORD })).rejects.toMatchObject({ code: 'NO_CALENDAR' });
    expect(off.calls).toHaveLength(1);
    expect(off.calls.every((c) => new URL(c.url).hostname === HOST)).toBe(true);
    // A home on another host, the same.
    const home = server([
      { method: 'PROPFIND', path: '/', reply: { status: 207, body: multistatus(found('/', '<c:calendar-home-set><d:href>https://evil.example.net/calendars/lan/</d:href></c:calendar-home-set>')) } },
    ]);
    await expect(new CalDavAdapter(home.fetchImpl).connect({ serverUrl: `https://${HOST}/`, username: USER, password: PASSWORD })).rejects.toMatchObject({ code: 'NO_CALENDAR' });
    expect(home.calls).toHaveLength(1);
  });

  it('refuses an address that is not https, holds a credential, or names another port, before any call', async () => {
    const s = server([]);
    const adapter = new CalDavAdapter(s.fetchImpl);
    for (const [serverUrl, code] of [
      ['http://cal.example.com/dav/', 'NOT_HTTPS'],
      ['ftp://cal.example.com/', 'NOT_HTTPS'],
      ['https://lan:secret@cal.example.com/dav/', 'BAD_URL'],
      ['https://cal.example.com:8443/dav/', 'BAD_URL'],
      ['not a url', 'BAD_URL'],
    ] as const) {
      await expect(adapter.connect({ serverUrl, username: USER, password: PASSWORD })).rejects.toMatchObject({ kind: 'denied', code });
    }
    await expect(adapter.connect({ serverUrl: CAL, username: 'a:b', password: PASSWORD })).rejects.toMatchObject({ code: 'NO_CREDENTIAL' });
    await expect(adapter.connect({ serverUrl: CAL, username: USER, password: '' })).rejects.toMatchObject({ code: 'NO_CREDENTIAL' });
    expect(s.calls).toHaveLength(0);
  });

  it('turns a refusal of the egress guard (a private or unknown host) into a denied connect with the guard\'s code, and no word of the guard\'s message', async () => {
    const blocked = Object.assign(new Error('not a public address 10.0.0.5 lan@example.com'), { code: 'blocked' });
    const error = await new CalDavAdapter(server([], { throwWith: blocked }).fetchImpl)
      .connect({ serverUrl: 'https://intranet.example.com/dav/', username: USER, password: PASSWORD })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: 'denied', code: 'blocked' });
    expect(String((error as Error).message)).not.toMatch(/10\.0\.0\.5|lan@example/);
    const down = Object.assign(new Error('boom'), { code: 'timeout' });
    await expect(new CalDavAdapter(server([], { throwWith: down }).fetchImpl).connect({ serverUrl: CAL, username: USER, password: PASSWORD })).rejects.toMatchObject({ kind: 'provider', code: 'timeout' });
  });
});

describe('CalDavAdapter, busy times', () => {
  it('asks the calendar collection for free and busy and keeps the busy, tentative and unavailable periods, in start/end and start/duration forms, and not the free ones', async () => {
    const s = server([
      {
        method: 'REPORT',
        path: '/dav/calendars/lan/personal/',
        reply: {
          type: 'text/calendar',
          body: freebusy(
            'FREEBUSY;FBTYPE=BUSY:20261114T040000Z/20261114T050000Z,20261114T060000Z/PT1H30M',
            'FREEBUSY;FBTYPE=BUSY-TENTATIVE:20261115T020000Z/20261115T030000Z',
            'FREEBUSY;FBTYPE=BUSY-UNAVAILABLE:20261116T000000Z/P1D',
            'FREEBUSY;FBTYPE=FREE:20261117T000000Z/20261117T010000Z',
            'FREEBUSY:20261118T080000Z/20261118T090000Z',
          ),
        },
      },
    ]);
    const answer = await new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO);
    expect(answer).toEqual({
      busy: [
        { start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' },
        { start: '2026-11-14T06:00:00.000Z', end: '2026-11-14T07:30:00.000Z' },
        { start: '2026-11-15T02:00:00.000Z', end: '2026-11-15T03:00:00.000Z' },
        { start: '2026-11-16T00:00:00.000Z', end: '2026-11-17T00:00:00.000Z' },
        { start: '2026-11-18T08:00:00.000Z', end: '2026-11-18T09:00:00.000Z' },
      ],
    });
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ method: 'REPORT', auth: BASIC, depth: '1' });
    expect(s.calls[0]?.body).toContain('free-busy-query');
    expect(s.calls[0]?.body).toContain('start="20261114T000000Z" end="20261121T000000Z"');
  });

  it('falls back to a calendar-query that names only the times and the flags that decide whether an event blocks, and keeps what blocks time', async () => {
    const data = ics(
      vevent('UID:a', 'DTSTART:20261114T040000Z', 'DTEND:20261114T050000Z'),
      vevent('UID:cancelled', 'DTSTART:20261114T060000Z', 'DTEND:20261114T070000Z', 'STATUS:CANCELLED'),
      vevent('UID:free', 'DTSTART:20261114T080000Z', 'DTEND:20261114T090000Z', 'TRANSP:TRANSPARENT'),
      vevent('UID:local', 'DTSTART;TZID=Asia/Ho_Chi_Minh:20261115T110000', 'DTEND;TZID=Asia/Ho_Chi_Minh:20261115T120000'),
      vevent('UID:duration', 'DTSTART:20261116T030000Z', 'DURATION:PT1H30M'),
      vevent('UID:allday', 'DTSTART;VALUE=DATE:20261117', 'DTEND;VALUE=DATE:20261118'),
      vevent('UID:allday-free', 'DTSTART;VALUE=DATE:20261118', 'DTEND;VALUE=DATE:20261119', 'TRANSP:TRANSPARENT'),
      vevent('UID:alarm', 'DTSTART:20261120T020000Z', 'DTEND:20261120T030000Z', 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DURATION:PT5M', 'TRIGGER:-PT10M', 'END:VALARM'),
      vevent('UID:nodur', 'DTSTART:20261119T030000Z'),
    );
    const s = server([
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: (call) => (call.body?.includes('free-busy-query') ? { status: 501 } : { status: 207, body: multistatus(found('/dav/calendars/lan/personal/a.ics', `<c:calendar-data><![CDATA[${data}]]></c:calendar-data>`)) }) },
    ]);
    const answer = await new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO);
    expect(answer).toEqual({
      busy: [
        { start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' },
        // 11:00 in Vietnam is 04:00 UTC.
        { start: '2026-11-15T04:00:00.000Z', end: '2026-11-15T05:00:00.000Z' },
        { start: '2026-11-16T03:00:00.000Z', end: '2026-11-16T04:30:00.000Z' },
        // An all-day event with no TRANSP is opaque (RFC 5545), read as UTC days; a transparent one does not block.
        { start: '2026-11-17T00:00:00.000Z', end: '2026-11-18T00:00:00.000Z' },
        // An alarm's own DURATION is not the event's: the event keeps its DTEND.
        { start: '2026-11-20T02:00:00.000Z', end: '2026-11-20T03:00:00.000Z' },
      ],
    });
    expect(s.calls.map((c) => (c.body?.includes('free-busy-query') ? 'free-busy-query' : 'calendar-query'))).toEqual(['free-busy-query', 'calendar-query']);
    const query = s.calls[1]?.body ?? '';
    // Recurrences are expanded by the server; only these properties are named: never a title, attendee, location or description.
    expect(query).toContain('<c:expand start="20261114T000000Z" end="20261121T000000Z"/>');
    expect([...query.matchAll(/<c:prop name="([A-Z-]+)"\/>/g)].map((m) => m[1])).toEqual(['DTSTART', 'DTEND', 'DURATION', 'TRANSP', 'STATUS', 'RRULE', 'RDATE']);
    expect(query).not.toMatch(/SUMMARY|ATTENDEE|LOCATION|DESCRIPTION|ORGANIZER|ATTACH/i);
    expect(query).toContain('time-range start="20261114T000000Z" end="20261121T000000Z"');
  });

  it('falls back too when the free-busy answer is not a free-busy calendar, and keeps only what overlaps the range asked for', async () => {
    const data = ics(vevent('UID:in', 'DTSTART:20261114T040000Z', 'DTEND:20261114T050000Z'), vevent('UID:out', 'DTSTART:20261201T040000Z', 'DTEND:20261201T050000Z'));
    const s = server([
      {
        method: 'REPORT',
        path: '/dav/calendars/lan/personal/',
        reply: (call) => (call.body?.includes('free-busy-query') ? { body: '<html>nope</html>', type: 'text/html' } : { status: 207, body: multistatus(found('/x.ics', `<c:calendar-data>${data.replace(/&/g, '&amp;')}</c:calendar-data>`)) }),
      },
    ]);
    expect(await new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO)).toEqual({ busy: [{ start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' }] });
  });

  it('answers refused for a password the server stopped accepting and failed for the rest, never a shorter list', async () => {
    const run = (status: number, secret = SECRET) => new CalDavAdapter(server([{ method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: { status } }]).fetchImpl).busy(secret, FROM, TO);
    expect(await run(401)).toEqual({ refused: 'unauthorized' });
    expect(await run(500)).toEqual({ failed: '500' });
    expect(await run(404)).toEqual({ failed: '404' });
    expect(await run(200, 'not json')).toEqual({ refused: 'NO_CREDENTIAL' });
    const down = Object.assign(new Error('x'), { code: 'timeout' });
    expect(await new CalDavAdapter(server([], { throwWith: down }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'timeout' });
    expect(await new CalDavAdapter(server([], { throwWith: new Error('plain') }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'NETWORK' });
    // A redirect is a failure to try again, never followed.
    expect(await new CalDavAdapter(server([{ method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: { status: 302, headers: { location: 'https://evil.example.net/' } } }]).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'REDIRECT' });
  });

  it('fails, rather than lose or shift a block, for a recurring event the server did not expand, a zone it does not know and a time it cannot read', async () => {
    const run = async (event: string) => {
      const s = server([
        { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: (call) => (call.body?.includes('free-busy-query') ? { status: 501 } : { status: 207, body: multistatus(found('/x.ics', `<c:calendar-data>${ics(event)}</c:calendar-data>`)) }) },
      ]);
      return new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO);
    };
    // A server that ignored `expand` returns the master with its rule (and the first start, which may be before the range).
    expect(await run(vevent('UID:w', 'DTSTART:20261001T040000Z', 'DTEND:20261001T050000Z', 'RRULE:FREQ=WEEKLY'))).toEqual({ failed: 'UNEXPANDED_RECURRENCE' });
    expect(await run(vevent('UID:r', 'DTSTART:20261001T040000Z', 'DTEND:20261001T050000Z', 'RDATE:20261115T040000Z'))).toEqual({ failed: 'UNEXPANDED_RECURRENCE' });
    // A cancelled or transparent master with a rule blocks nothing, so it is not a failure.
    expect(await run(vevent('UID:c', 'DTSTART:20261001T040000Z', 'DTEND:20261001T050000Z', 'RRULE:FREQ=WEEKLY', 'STATUS:CANCELLED'))).toEqual({ busy: [] });
    expect(await run(vevent('UID:z', 'DTSTART;TZID=Not/AZone:20261115T110000', 'DTEND;TZID=Not/AZone:20261115T120000'))).toEqual({ failed: 'UNKNOWN_TZID' });
    expect(await run(vevent('UID:b', 'DTSTART:garbage', 'DTEND:20261115T120000Z'))).toEqual({ failed: 'BAD_TIME' });
    expect(await run(vevent('UID:d', 'DTSTART:20261115T110000Z', 'DURATION:nonsense'))).toEqual({ failed: 'BAD_TIME' });
  });

  it('names the egress guard\'s own reason when it refuses an answer (too large, timeout), instead of calling it the network', async () => {
    const tooLarge = Object.assign(new Error('too big'), { code: 'too_large' });
    expect(await new CalDavAdapter(server([], { throwWith: tooLarge }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'too_large' });
    const odd = Object.assign(new Error('x'), { code: 'ECONNRESET at 10.0.0.5' });
    expect(await new CalDavAdapter(server([], { throwWith: odd }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'NETWORK' });
  });

  it('fails, rather than answer a shorter list, when the calendar holds more events than it keeps', async () => {
    const many = ics(...Array.from({ length: 5001 }, (_, i) => vevent(`UID:e${i}`, `DTSTART:20261114T${String(i % 24).padStart(2, '0')}0000Z`, `DTEND:20261114T${String(i % 24).padStart(2, '0')}3000Z`)));
    const s = server([
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: (call) => (call.body?.includes('free-busy-query') ? { status: 501 } : { status: 207, body: multistatus(found('/x.ics', `<c:calendar-data>${many}</c:calendar-data>`)) }) },
    ]);
    expect(await new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'TOO_MANY_EVENTS' });
  });
});

describe('CalDavAdapter, write-back of bookings', () => {
  const BOOKING = { externalId: EXT, summary: 'Tư vấn: Nguyễn Lan', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T04:30:00.000Z' };
  const RESOURCE = `/dav/calendars/lan/personal/ludy-${EXT}.ics`;

  it('PUTs one private, opaque VEVENT under the name the kernel id gives, with no attendee, location or alarm, and repeats as the same resource', async () => {
    const s = server([{ method: 'PUT', path: RESOURCE, reply: { status: 201 } }]);
    const adapter = new CalDavAdapter(s.fetchImpl);
    expect(await adapter.writeEvent(SECRET, BOOKING)).toEqual({ ok: true });
    expect(await adapter.writeEvent(SECRET, { ...BOOKING, startsAt: '2026-11-14T06:00:00.000Z', endsAt: '2026-11-14T06:30:00.000Z' })).toEqual({ ok: true });
    expect(s.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([`PUT ${RESOURCE}`, `PUT ${RESOURCE}`]);
    const first = s.calls[0];
    expect(first).toMatchObject({ auth: BASIC, type: 'text/calendar; charset=utf-8' });
    const body = first?.body ?? '';
    expect(body).toContain(`UID:ludy-${EXT}@ludy`);
    expect(body).toContain('DTSTART:20261114T040000Z');
    expect(body).toContain('DTEND:20261114T043000Z');
    expect(body).toContain('SUMMARY:Tư vấn: Nguyễn Lan');
    expect(body).toContain('TRANSP:OPAQUE');
    expect(body).toContain('CLASS:PRIVATE');
    expect(body).not.toMatch(/ATTENDEE|ORGANIZER|LOCATION|VALARM|DESCRIPTION/);
    expect(body.endsWith('\r\n')).toBe(true);
    expect(s.calls[1]?.body).toContain('DTSTART:20261114T060000Z');
  });

  it('writes the summary as iCalendar text: separators escaped, long lines folded at 75 octets without splitting a character', () => {
    const text = eventCalendar({ ...BOOKING, summary: 'A, B; C\\D\nE' }, new Date('2026-11-13T00:00:00Z'));
    expect(text).toContain('SUMMARY:A\\, B\\; C\\\\D\\nE');
    const long = eventCalendar({ ...BOOKING, summary: 'Ư'.repeat(80) }, new Date('2026-11-13T00:00:00Z'));
    for (const line of long.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    // Unfolded, the summary is whole.
    expect(long.replace(/\r\n /g, '')).toContain(`SUMMARY:${'Ư'.repeat(80)}`);
    expect(text).toContain('DTSTAMP:20261113T000000Z');
  });

  it('keeps a visitor\'s name on one line: a bare CR, a line break, NUL and other control characters cannot start a new property in the member\'s calendar', () => {
    const text = eventCalendar({ ...BOOKING, summary: 'Tư vấn: Lan\rATTENDEE:mailto:x@evil.example\nBEGIN:VALARM\u0000\u2028URL:https://evil.example' }, new Date('2026-11-13T00:00:00Z'));
    const lines = text.split('\r\n');
    expect(lines.filter((l) => /^(ATTENDEE|BEGIN:VALARM|URL):/.test(l))).toEqual([]);
    expect([...text].some((ch) => (ch.charCodeAt(0) < 32 && ch !== '\r' && ch !== '\n') || ch === '\u2028' || ch === '\u2029')).toBe(false);
    // The only line breaks are the format's own (CRLF, and a fold's CRLF plus a space).
    expect(text.replace(/\r\n/g, '').includes('\r')).toBe(false);
    expect(text.replace(/\r\n/g, '').includes('\n')).toBe(false);
    expect(text.split('\r\n').filter((l) => l.startsWith('SUMMARY:'))).toHaveLength(1);
    expect(text.replace(/\r\n /g, '')).toContain('SUMMARY:Tư vấn: Lan ATTENDEE:mailto:x@evil.example BEGIN:VALARM URL:https://evil.example');
    // BEGIN:VEVENT appears once, and the calendar is still well formed.
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(1);
    expect(blocksOfCalendar(text)).toEqual([{ start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T04:30:00.000Z' }]);
  });

  it('answers in the words the worker acts on: refused for a bad password, scope for a calendar it may not write, transient for an outage, a plain failure for the rest', async () => {
    const put = async (status: number) => new CalDavAdapter(server([{ method: 'PUT', path: RESOURCE, reply: { status } }]).fetchImpl).writeEvent(SECRET, BOOKING);
    expect(await put(204)).toEqual({ ok: true });
    expect(await put(200)).toEqual({ ok: true });
    expect(await put(401)).toEqual({ refused: 'unauthorized' });
    expect(await put(403)).toEqual({ scope: true });
    expect(await put(409)).toEqual({ failed: '409' });
    expect(await put(503)).toEqual({ failed: '503', transient: true });
    expect(await put(429)).toEqual({ failed: '429', transient: true });
    expect(await put(302)).toEqual({ failed: 'REDIRECT' });
    const down = Object.assign(new Error('x'), { code: 'network' });
    expect(await new CalDavAdapter(server([], { throwWith: down }).fetchImpl).writeEvent(SECRET, BOOKING)).toEqual({ failed: 'NETWORK', transient: true });
    expect(await new CalDavAdapter(server([]).fetchImpl).writeEvent('not json', BOOKING)).toEqual({ refused: 'NO_CREDENTIAL' });
  });

  it('DELETEs the resource and counts one that is not there as gone', async () => {
    const del = async (status: number) => new CalDavAdapter(server([{ method: 'DELETE', path: RESOURCE, reply: { status } }]).fetchImpl).removeEvent(SECRET, EXT);
    expect(await del(204)).toEqual({ ok: true });
    expect(await del(200)).toEqual({ ok: true });
    expect(await del(404)).toEqual({ gone: true });
    expect(await del(410)).toEqual({ gone: true });
    expect(await del(401)).toEqual({ refused: 'unauthorized' });
    expect(await del(403)).toEqual({ scope: true });
    expect(await del(500)).toEqual({ failed: '500', transient: true });
  });

  it('refuses an id that could change the address, before any call', async () => {
    const s = server([]);
    const adapter = new CalDavAdapter(s.fetchImpl);
    for (const bad of ['../../x.ics', 'a/b/c/d/e', 'x', 'ab cd efg', `${EXT}?x=1`]) {
      expect(await adapter.writeEvent(SECRET, { ...BOOKING, externalId: bad })).toEqual({ failed: 'BAD_EVENT_ID' });
      expect(await adapter.removeEvent(SECRET, bad)).toEqual({ failed: 'BAD_EVENT_ID' });
    }
    expect(s.calls).toHaveLength(0);
  });
});

describe('CalDavAdapter, what has nothing to renew or revoke', () => {
  it('renews an app password as the same secret with a new date, refuses a secret it cannot read, and says plainly that no grant was revoked at the server', async () => {
    const adapter = new CalDavAdapter(server([]).fetchImpl);
    const renewed = await adapter.refresh(SECRET);
    expect('secret' in renewed && renewed.secret).toBe(SECRET);
    expect('expiresAt' in renewed && renewed.expiresAt && renewed.expiresAt.getTime()).toBeGreaterThan(Date.now() + 300 * 86_400_000);
    expect(await adapter.refresh('not json')).toEqual({ refused: 'NO_CREDENTIAL' });
    expect(await adapter.revoke(SECRET)).toEqual({ revoked: false, reason: 'no_provider_revoke' });
    expect(await adapter.revoke('not json')).toEqual({ revoked: false, reason: 'no_token' });
    expect(await adapter.events()).toEqual({ scope: true });
    expect(() => adapter.authorizeUrl({ state: 's', redirectUri: 'https://x.example/', codeChallenge: null })).toThrow(ConnectorError);
  });

  it('reads a secret only when it holds an address, a user name and a password', () => {
    expect(calDavSecretOf(SECRET)).toEqual({ url: CAL, username: USER, password: PASSWORD });
    for (const bad of ['', 'x', '{}', JSON.stringify({ url: CAL, username: USER }), JSON.stringify({ url: CAL, username: '', password: 'p' })]) expect(calDavSecretOf(bad)).toBeNull();
  });
});

describe('the readers', () => {
  it('reads a multistatus by local names, whatever the prefix, decodes the predefined entities, and refuses a DOCTYPE', () => {
    const root = parseXml('<?xml version="1.0"?><!-- c --><D:a xmlns:D="DAV:"><D:b>x &amp; y &lt;z&gt; &#65;&#x42;</D:b><plain/><ns0:c attr="1"><![CDATA[<raw>]]></ns0:c></D:a>');
    expect(root?.name).toBe('a');
    expect(root?.children.map((c) => c.name)).toEqual(['b', 'plain', 'c']);
    expect(root?.children[0]?.text).toBe('x & y <z> AB');
    expect(root?.children[2]?.text).toBe('<raw>');
    expect(parseXml('<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>')).toBeNull();
    expect(parseXml('<a><b></a>')).toBeNull();
    expect(parseXml('<a>')).toBeNull();
    expect(parseXml('')).toBeNull();
  });

  it('reads iCalendar times as UTC, as a zoned local time, as floating (UTC) and as a date', () => {
    const t = (value: string, params: Record<string, string> = {}) => icsTime({ name: 'DTSTART', params: new Map(Object.entries(params)), value });
    expect(t('20261114T040000Z')).toEqual({ ms: Date.parse('2026-11-14T04:00:00Z'), date: false });
    expect(t('20261114T110000', { TZID: 'Asia/Ho_Chi_Minh' })).toEqual({ ms: Date.parse('2026-11-14T04:00:00Z'), date: false });
    expect(t('20261114T040000')).toEqual({ ms: Date.parse('2026-11-14T04:00:00Z'), date: false });
    // A zone the platform does not know is never guessed at: the busy read fails and tries again.
    expect(() => t('20261114T040000', { TZID: 'Not/AZone' })).toThrow(IcsError);
    expect(t('20261114', { VALUE: 'DATE' })).toEqual({ ms: Date.parse('2026-11-14T00:00:00Z'), date: true });
    expect(t('garbage')).toBeNull();
  });

  it('unfolds lines and ignores properties outside a VEVENT and a free-busy answer with no VFREEBUSY', () => {
    const text = ics('BEGIN:VTODO\r\nDTSTART:20261114T040000Z\r\nDTEND:20261114T050000Z\r\nEND:VTODO', vevent('DTSTART:2026111', ' 4T040000Z', 'DTEND:20261114T050000Z'));
    expect(blocksOfCalendar(text)).toEqual([{ start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' }]);
    expect(blocksOfFreeBusy('BEGIN:VCALENDAR\r\nEND:VCALENDAR')).toBeNull();
    expect(blocksOfFreeBusy(freebusy())).toEqual([]);
  });
});

describe('the deadlines', () => {
  // A server that never answers: the transport does not read an abort signal (the egress guard's does not), so the adapter itself must give up.
  const hang: Fetch = () => new Promise<Response>(() => undefined);
  const delayed = (ms: number, reply: () => Response): Fetch => () => new Promise<Response>((resolve) => setTimeout(() => resolve(reply()), ms));

  it('gives up on a busy read at the deadline it is given, and on one request at the adapter\'s own call limit', async () => {
    const started = Date.now();
    expect(await new CalDavAdapter(hang).busy(SECRET, FROM, TO, 60)).toEqual({ failed: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
    const second = Date.now();
    expect(await new CalDavAdapter(hang, { callMs: 30 }).busy(SECRET, FROM, TO)).toEqual({ failed: 'TIMEOUT' });
    expect(Date.now() - second).toBeLessThan(2000);
  });

  it('gives one deadline to both reports of a busy read: a slow first answer leaves the second only what is left', async () => {
    let n = 0;
    const slowThenHang: Fetch = (input, init) => {
      n += 1;
      return n === 1 ? delayed(60, () => new Response('', { status: 501 }))(input, init) : hang(input, init);
    };
    const started = Date.now();
    expect(await new CalDavAdapter(slowThenHang, { callMs: 5000 }).busy(SECRET, FROM, TO, 150)).toEqual({ failed: 'TIMEOUT' });
    expect(n).toBe(2);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('gives a whole connect one budget: a server that answers the discovery and then stalls fails the probe at the budget, with the timeout code', async () => {
    let n = 0;
    const stalls: Fetch = (input, init) => {
      n += 1;
      return n === 1 ? Promise.resolve(new Response(multistatus(found('/dav/calendars/lan/personal/', CALENDAR_TYPE)), { status: 207 })) : hang(input, init);
    };
    const started = Date.now();
    const error = await new CalDavAdapter(stalls, { callMs: 5000, connectBudgetMs: 120 }).connect({ serverUrl: CAL, username: USER, password: PASSWORD }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: 'provider', code: 'TIMEOUT' });
    expect(n).toBe(2);
    expect(Date.now() - started).toBeLessThan(2000);
    // A discovery that is slow at every step runs out of budget before the walk ends.
    let calls = 0;
    const slow: Fetch = () => {
      calls += 1;
      return delayed(70, () => new Response(multistatus(found('/', '<d:resourcetype><d:collection/></d:resourcetype><d:current-user-principal><d:href>/p/</d:href></d:current-user-principal>')), { status: 207 }))('', undefined);
    };
    await expect(new CalDavAdapter(slow, { callMs: 5000, connectBudgetMs: 120 }).connect({ serverUrl: `https://${HOST}/`, username: USER, password: PASSWORD })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(calls).toBeLessThanOrEqual(2);
  });

  it('counts a write or a delete that outlives its limit as a failure that says nothing about the event, so the rest of the batch waits', async () => {
    const adapter = new CalDavAdapter(hang, { callMs: 30 });
    expect(await adapter.writeEvent(SECRET, { externalId: EXT, summary: 'x', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T04:30:00.000Z' })).toEqual({ failed: 'TIMEOUT', transient: true });
    expect(await adapter.removeEvent(SECRET, EXT)).toEqual({ failed: 'TIMEOUT', transient: true });
  });

  it('gives up on an answer whose body never ends, not only on one whose headers never come', async () => {
    const stuckBody: Fetch = async () => {
      const body = new ReadableStream<Uint8Array>({ start: () => undefined });
      return new Response(body, { status: 207 });
    };
    expect(await new CalDavAdapter(stuckBody, { callMs: 40 }).busy(SECRET, FROM, TO)).toEqual({ failed: 'TIMEOUT' });
  });
});

describe('the cost of reading a calendar a server controls', () => {
  it('builds one formatter per zone and keeps the cache bounded, whatever zones the events name', () => {
    const zone = 'America/Argentina/Ushuaia';
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    try {
      const read = (day: number) => icsTime({ name: 'DTSTART', params: new Map([['TZID', zone]]), value: `202611${String(day).padStart(2, '0')}T090000` });
      const first = read(10);
      for (let day = 11; day < 31; day += 1) read(day);
      expect(first).toEqual({ ms: Date.parse('2026-11-10T12:00:00Z'), date: false });
      expect(spy.mock.calls.filter((c) => (c[1] as { timeZone?: string } | undefined)?.timeZone === zone)).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    // A hostile calendar naming many zones, real and made up, cannot grow the cache past its bound, and conversions stay right.
    const names = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone').slice(0, 150) : [];
    for (const name of [...names, ...Array.from({ length: 150 }, (_, i) => `Made/Up${i}`)]) {
      try {
        icsTime({ name: 'DTSTART', params: new Map([['TZID', name]]), value: '20261114T110000' });
      } catch (error) {
        expect(error).toBeInstanceOf(IcsError);
      }
    }
    expect(zoneFormatCacheSize()).toBeLessThanOrEqual(64);
    expect(icsTime({ name: 'DTSTART', params: new Map([['TZID', 'Asia/Ho_Chi_Minh']]), value: '20261114T110000' })).toEqual({ ms: Date.parse('2026-11-14T04:00:00Z'), date: false });
  });

  it('counts every event against the cap, also the ones that make no block (zero length, cancelled, transparent), across the answers of one read, however many zones they rotate through', async () => {
    const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    expect(zones.length).toBeGreaterThan(70);
    const zeroLength = (n: number) => ics(...Array.from({ length: n }, (_, i) => { const zone = zones[i % zones.length] as string; return vevent(`UID:z${i}`, `DTSTART;TZID=${zone}:20261114T090000`, `DTEND;TZID=${zone}:20261114T090000`); }));
    // Direct: none of them is a block, yet the 201st is over a cap of 200.
    expect(() => blocksOfCalendar(zeroLength(200), 200)).not.toThrow();
    expect(() => blocksOfCalendar(zeroLength(201), 200)).toThrowError(expect.objectContaining({ code: 'TOO_MANY_EVENTS' }));
    // The count carries across the pieces of one read.
    const seen = { events: 0 };
    blocksOfCalendar(zeroLength(150), 200, seen);
    expect(() => blocksOfCalendar(zeroLength(60), 200, seen)).toThrowError(expect.objectContaining({ code: 'TOO_MANY_EVENTS' }));
    // Through the adapter: more than the cap of zero-length events in rotating zones fails the read and leaves the formatter cache bounded.
    const s = server([
      { method: 'REPORT', path: '/dav/calendars/lan/personal/', reply: (call) => (call.body?.includes('free-busy-query') ? { status: 501 } : { status: 207, body: multistatus(found('/x.ics', `<c:calendar-data>${zeroLength(5001)}</c:calendar-data>`)) }) },
    ]);
    expect(await new CalDavAdapter(s.fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'TOO_MANY_EVENTS' });
    expect(zoneFormatCacheSize()).toBeLessThanOrEqual(64);
    // The same events in two answers of one multistatus count together.
    const two = server([
      {
        method: 'REPORT',
        path: '/dav/calendars/lan/personal/',
        reply: (call) => (call.body?.includes('free-busy-query') ? { status: 501 } : { status: 207, body: multistatus(found('/a.ics', `<c:calendar-data>${zeroLength(3000)}</c:calendar-data>`), found('/b.ics', `<c:calendar-data>${zeroLength(2100)}</c:calendar-data>`)) }),
      },
    ]);
    expect(await new CalDavAdapter(two.fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'TOO_MANY_EVENTS' });
  });

  it('stops at the cap while reading, not after the whole text: a bad event past the cap is never reached', () => {
    const good = (i: number) => vevent(`UID:g${i}`, `DTSTART:20261114T0${i}0000Z`, `DTEND:20261114T0${i}3000Z`);
    const text = ics(good(1), good(2), good(3), good(4), vevent('UID:bad', 'DTSTART:garbage', 'DTEND:20261114T120000Z'));
    expect(() => blocksOfCalendar(text, 3)).toThrowError(expect.objectContaining({ code: 'TOO_MANY_EVENTS' }));
    // Under the cap the same text reads on and meets the bad event.
    expect(() => blocksOfCalendar(text, 10)).toThrowError(expect.objectContaining({ code: 'BAD_TIME' }));
    expect(blocksOfCalendar(ics(good(1), good(2)), 2)).toHaveLength(2);
  });
});
