// SPDX-License-Identifier: AGPL-3.0-only
// The CalDAV calendar adapter (C6d, #2126) against a scripted CalDAV service (no network): the connect (the free-busy read that checks the address and the credential), the busy read, the write-back
// (PUT and DELETE under a derived name), the deadlines, and what the adapter refuses: a non-https address, a redirect. The adapter reads no XML (the kernel image holds no XML parser): its one request
// body is written, and the answer is plain iCalendar text. The service's own transport is the egress guard in production (its refusals are scripted here as an error with the guard's code).
import { describe, expect, it } from 'vitest';
import { CALDAV_CONNECT_BUDGET_MS, CALDAV_SCOPE, CALDAV_WRITE_SCOPE, CalDavAdapter, ConnectorError, blocksOfFreeBusy, calDavSecretOf, eventCalendar, icsTime, type Fetch } from '../src/index.ts';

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

// A CalDAV service as a script: each call is answered by the first route whose method and path match, in order; an address the script does not know is logged apart AND answered 500.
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
    return new Response(status === 204 || status === 205 || status === 304 ? null : (reply.body ?? ''), { status, headers: { 'content-type': reply.type ?? 'text/calendar', ...reply.headers } });
  };
  return { calls, unknown, fetchImpl };
}

const freebusy = (...lines: string[]) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VFREEBUSY', ...lines, 'END:VFREEBUSY', 'END:VCALENDAR', ''].join('\r\n');
const FB_OK: Reply = { body: freebusy('FREEBUSY:20261114T040000Z/20261114T050000Z') };
const REPORT = { method: 'REPORT', path: '/dav/calendars/lan/personal/' };

describe('CalDavAdapter, the connect', () => {
  it('checks the address and the credential with the free-busy read, and keeps the address, the user name and the password in the sealed secret only', async () => {
    const s = server([{ ...REPORT, reply: FB_OK }]);
    const account = await new CalDavAdapter(s.fetchImpl).connect({ serverUrl: CAL, username: ` ${USER} `, password: PASSWORD });
    expect(account.externalAccount).toBe('lan@cal.example.com');
    expect(account.displayName).toBe('Lan (cal.example.com)');
    expect(account.scopes).toEqual([CALDAV_SCOPE, CALDAV_WRITE_SCOPE]);
    expect(account.expiresAt.getTime()).toBeGreaterThan(Date.now() + 300 * 86_400_000);
    expect(calDavSecretOf(account.secret)).toEqual({ url: CAL, username: USER, password: PASSWORD });
    // One call: the free-busy-query of the next day, with the credential in the header only.
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ method: 'REPORT', auth: BASIC, depth: '1', type: 'application/xml; charset=utf-8' });
    expect(s.calls[0]?.body).toContain('free-busy-query');
    expect(s.calls.every((c) => !c.url.includes(PASSWORD) && !c.url.includes('@'))).toBe(true);
    expect(JSON.stringify({ ...account, secret: '' })).not.toContain(PASSWORD);
    expect(s.unknown).toEqual([]);
  });

  it('puts the slash a calendar address needs on one that lacks it, and takes it as the calendar', async () => {
    const s = server([{ ...REPORT, reply: FB_OK }]);
    const account = await new CalDavAdapter(s.fetchImpl).connect({ serverUrl: CAL.slice(0, -1), username: USER, password: PASSWORD });
    expect(calDavSecretOf(account.secret)?.url).toBe(CAL);
    expect(new URL(s.calls[0]?.url ?? '').pathname).toBe('/dav/calendars/lan/personal/');
  });

  it('refuses a wrong password, an address that is not a calendar, and a service that does not answer the query, in codes the screen turns into text', async () => {
    const connect = (reply: Reply, serverUrl = CAL) => new CalDavAdapter(server([{ ...REPORT, reply }]).fetchImpl).connect({ serverUrl, username: USER, password: PASSWORD });
    await expect(connect({ status: 401 })).rejects.toMatchObject({ kind: 'denied', code: 'UNAUTHORIZED' });
    await expect(connect({ status: 404 })).rejects.toMatchObject({ kind: 'denied', code: 'NO_CALENDAR' });
    for (const status of [400, 403, 405, 415, 501]) await expect(connect({ status })).rejects.toMatchObject({ kind: 'denied', code: 'NO_FREEBUSY' });
    // A 200 that is not a free-busy calendar (a web page, say) is the same: the address is not a calendar that gives busy times.
    await expect(connect({ body: '<html>welcome</html>', type: 'text/html' })).rejects.toMatchObject({ kind: 'denied', code: 'NO_FREEBUSY' });
    await expect(connect({ status: 503 })).rejects.toMatchObject({ kind: 'provider', code: '503' });
    // An address on another path than the script knows (a service's home page) is a 500 here.
    await expect(new CalDavAdapter(server([{ ...REPORT, reply: FB_OK }]).fetchImpl).connect({ serverUrl: `https://${HOST}/`, username: USER, password: PASSWORD })).rejects.toMatchObject({ kind: 'provider', code: '500' });
  });

  it('never follows a redirect: the credential goes only to the address the member typed', async () => {
    const redirect = server([{ ...REPORT, reply: { status: 301, headers: { location: 'https://evil.example.net/' } } }]);
    await expect(new CalDavAdapter(redirect.fetchImpl).connect({ serverUrl: CAL, username: USER, password: PASSWORD })).rejects.toMatchObject({ kind: 'denied', code: 'REDIRECT' });
    expect(redirect.calls).toHaveLength(1);
    expect(redirect.calls.every((c) => new URL(c.url).hostname === HOST)).toBe(true);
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
  it('asks the calendar for free and busy and keeps the busy, tentative and unavailable periods, in start/end and start/duration forms, and not the free ones', async () => {
    const s = server([
      {
        ...REPORT,
        reply: {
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
    expect(s.calls[0]?.body).toContain('start="20261114T000000Z" end="20261121T000000Z"');
    // The request names no property of any event: it is a time range and nothing else.
    expect(s.calls[0]?.body).not.toMatch(/SUMMARY|ATTENDEE|LOCATION|DESCRIPTION|calendar-data|comp-filter/i);
  });

  it('answers an empty list for a free calendar, and reads folded lines', async () => {
    expect(await new CalDavAdapter(server([{ ...REPORT, reply: { body: freebusy() } }]).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ busy: [] });
    const folded = freebusy('FREEBUSY:20261114T040000Z/2026111', ' 4T050000Z');
    expect(blocksOfFreeBusy(folded)).toEqual([{ start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' }]);
  });

  it('fails, rather than answer a shorter list, for an answer with no VFREEBUSY, a period it cannot read, and more periods than it keeps', async () => {
    const run = (body: string) => new CalDavAdapter(server([{ ...REPORT, reply: { body } }]).fetchImpl).busy(SECRET, FROM, TO);
    expect(await run('<html>nope</html>')).toEqual({ failed: 'NO_FREEBUSY' });
    expect(await run(freebusy('FREEBUSY:garbage/20261114T050000Z'))).toEqual({ failed: 'BAD_TIME' });
    expect(await run(freebusy('FREEBUSY:20261114T040000Z/nonsense'))).toEqual({ failed: 'BAD_TIME' });
    expect(await run(freebusy('FREEBUSY:20261114T040000Z/PXYZ'))).toEqual({ failed: 'BAD_TIME' });
    const many = freebusy(...Array.from({ length: 5001 }, (_, i) => `FREEBUSY:2026${String(1 + (i % 12)).padStart(2, '0')}14T${String(i % 24).padStart(2, '0')}0000Z/PT10M`));
    expect(await run(many)).toEqual({ failed: 'TOO_MANY_EVENTS' });
    expect(blocksOfFreeBusy('BEGIN:VCALENDAR\r\nEND:VCALENDAR')).toBeNull();
    expect(() => blocksOfFreeBusy(freebusy('FREEBUSY:20261114T040000Z/PT10M', 'FREEBUSY:20261115T040000Z/PT10M'), 1)).toThrowError(expect.objectContaining({ code: 'TOO_MANY_EVENTS' }));
  });

  it('answers refused for a password the service stopped accepting and failed for the rest, never a shorter list', async () => {
    const run = (status: number, secret = SECRET) => new CalDavAdapter(server([{ ...REPORT, reply: { status } }]).fetchImpl).busy(secret, FROM, TO);
    expect(await run(401)).toEqual({ refused: 'unauthorized' });
    expect(await run(500)).toEqual({ failed: '500' });
    expect(await run(404)).toEqual({ failed: '404' });
    expect(await run(501)).toEqual({ failed: '501' });
    expect(await run(200, 'not json')).toEqual({ refused: 'NO_CREDENTIAL' });
    const down = Object.assign(new Error('x'), { code: 'timeout' });
    expect(await new CalDavAdapter(server([], { throwWith: down }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'timeout' });
    expect(await new CalDavAdapter(server([], { throwWith: new Error('plain') }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'NETWORK' });
    const odd = Object.assign(new Error('x'), { code: 'ECONNRESET at 10.0.0.5' });
    expect(await new CalDavAdapter(server([], { throwWith: odd }).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'NETWORK' });
    // A redirect is a failure to try again, never followed.
    expect(await new CalDavAdapter(server([{ ...REPORT, reply: { status: 302, headers: { location: 'https://evil.example.net/' } } }]).fetchImpl).busy(SECRET, FROM, TO)).toEqual({ failed: 'REDIRECT' });
  });

  it('reads a time as UTC, with or without the Z, and a date alone as UTC midnight', () => {
    const t = (value: string) => icsTime({ name: 'FREEBUSY', params: new Map(), value });
    expect(t('20261114T040000Z')).toBe(Date.parse('2026-11-14T04:00:00Z'));
    expect(t('20261114T040000')).toBe(Date.parse('2026-11-14T04:00:00Z'));
    expect(t('20261114')).toBe(Date.parse('2026-11-14T00:00:00Z'));
    expect(t('garbage')).toBeNull();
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
    const text = eventCalendar({ ...BOOKING, summary: 'A, B; C\\D' }, new Date('2026-11-13T00:00:00Z'));
    expect(text).toContain('SUMMARY:A\\, B\\; C\\\\D');
    const long = eventCalendar({ ...BOOKING, summary: 'Ư'.repeat(80) }, new Date('2026-11-13T00:00:00Z'));
    for (const line of long.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    // Unfolded, the summary is whole.
    expect(long.replace(/\r\n /g, '')).toContain(`SUMMARY:${'Ư'.repeat(80)}`);
    expect(text).toContain('DTSTAMP:20261113T000000Z');
  });

  it('keeps a visitor\'s name on one line: a bare CR, a line break, NUL and other control characters cannot start a new property in the member\'s calendar', () => {
    const text = eventCalendar({ ...BOOKING, summary: 'Tư vấn: Lan\rATTENDEE:mailto:x@evil.example\nBEGIN:VALARM\u0000 URL:https://evil.example' }, new Date('2026-11-13T00:00:00Z'));
    const lines = text.split('\r\n');
    expect(lines.filter((l) => /^(ATTENDEE|BEGIN:VALARM|URL):/.test(l))).toEqual([]);
    expect([...text].some((ch) => (ch.charCodeAt(0) < 32 && ch !== '\r' && ch !== '\n') || ch === ' ' || ch === ' ')).toBe(false);
    // The only line breaks are the format's own (CRLF, and a fold's CRLF plus a space).
    expect(text.replace(/\r\n/g, '').includes('\r')).toBe(false);
    expect(text.replace(/\r\n/g, '').includes('\n')).toBe(false);
    expect(lines.filter((l) => l.startsWith('SUMMARY:'))).toHaveLength(1);
    expect(text.replace(/\r\n /g, '')).toContain('SUMMARY:Tư vấn: Lan ATTENDEE:mailto:x@evil.example BEGIN:VALARM URL:https://evil.example');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(1);
  });

  it('answers in the words the worker acts on: refused for a bad password, scope for a calendar it may not write, transient for an outage, a plain failure for the rest', async () => {
    const put = async (status: number) => new CalDavAdapter(server([{ method: 'PUT', path: RESOURCE, reply: { status } }]).fetchImpl).writeEvent(SECRET, BOOKING);
    expect(await put(204)).toEqual({ ok: true });
    expect(await put(200)).toEqual({ ok: true });
    expect(await put(401)).toEqual({ refused: 'unauthorized' });
    expect(await put(403)).toEqual({ scope: true });
    expect(await put(409)).toEqual({ failed: '409' });
    expect(await put(503)).toEqual({ failed: '503', transient: true });
    expect(await put(429)).toEqual({ failed: '429', transient: true, limited: true });
    expect(await put(302)).toEqual({ failed: 'REDIRECT' });
    const down = Object.assign(new Error('x'), { code: 'network' });
    expect(await new CalDavAdapter(server([], { throwWith: down }).fetchImpl).writeEvent(SECRET, BOOKING)).toEqual({ failed: 'NETWORK', transient: true });
    expect(await new CalDavAdapter(server([]).fetchImpl).writeEvent('not json', BOOKING)).toEqual({ refused: 'NO_CREDENTIAL' });
    // An address the guard refuses for good is not an outage.
    const blocked = Object.assign(new Error('x'), { code: 'blocked' });
    expect(await new CalDavAdapter(server([], { throwWith: blocked }).fetchImpl).writeEvent(SECRET, BOOKING)).toEqual({ failed: 'blocked' });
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
  it('renews an app password as the same secret with a new date, refuses a secret it cannot read, and says plainly that no grant was revoked at the service', async () => {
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

describe('the deadlines', () => {
  // A service that never answers: the transport does not read an abort signal (the egress guard's does not), so the adapter itself must give up.
  const hang: Fetch = () => new Promise<Response>(() => undefined);

  it('gives up on a busy read at the deadline it is given, and on one request at the adapter\'s own call limit', async () => {
    const started = Date.now();
    expect(await new CalDavAdapter(hang).busy(SECRET, FROM, TO, 60)).toEqual({ failed: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
    const second = Date.now();
    expect(await new CalDavAdapter(hang, { callMs: 30 }).busy(SECRET, FROM, TO)).toEqual({ failed: 'TIMEOUT' });
    expect(Date.now() - second).toBeLessThan(2000);
  });

  it('gives a whole connect one bounded 10 s default budget, with the timeout code', async () => {
    expect(CALDAV_CONNECT_BUDGET_MS).toBe(10_000);
    const started = Date.now();
    const error = await new CalDavAdapter(hang, { callMs: 5000, connectBudgetMs: 80 }).connect({ serverUrl: CAL, username: USER, password: PASSWORD }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: 'provider', code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('counts a write or a delete that outlives its limit as a failure that says nothing about the event, so the rest of the batch waits', async () => {
    const adapter = new CalDavAdapter(hang, { callMs: 30 });
    expect(await adapter.writeEvent(SECRET, { externalId: EXT, summary: 'x', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T04:30:00.000Z' })).toEqual({ failed: 'TIMEOUT', transient: true });
    expect(await adapter.removeEvent(SECRET, EXT)).toEqual({ failed: 'TIMEOUT', transient: true });
  });

  it('gives up on an answer whose body never ends, not only on one whose headers never come', async () => {
    const stuckBody: Fetch = async () => new Response(new ReadableStream<Uint8Array>({ start: () => undefined }), { status: 200 });
    expect(await new CalDavAdapter(stuckBody, { callMs: 40 }).busy(SECRET, FROM, TO)).toEqual({ failed: 'TIMEOUT' });
  });
});
