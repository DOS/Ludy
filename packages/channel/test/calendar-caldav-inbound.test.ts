// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 15H Slice 3 (#7763): strictly linear O(n) single-VEVENT time parsing
// (UTC, TZID, VTIMEZONE/VALARM skipping, RFC 5545 folded lines, all-day VALUE=DATE, DURATION)
// and XML-free single-resource CalDAV GET ludy-<externalId>.ics lookup through the egress guard.
import { describe, expect, it } from 'vitest';
import {
  CALDAV_OWNED_EVENTS_MAX,
  CalDavAdapter,
  parseSingleVEventTimes,
  type Fetch,
} from '../src/index.ts';

const HOST = 'cal.example.com';
const CAL = `https://${HOST}/dav/calendars/lan/personal/`;
const USER = 'lan@example.com';
const PASSWORD = 'app-password-not-real-0001';
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
const SECRET = JSON.stringify({ url: CAL, username: USER, password: PASSWORD });
const EXT_A = 'k3m5q7s9u1b3d5f7h9j1l3n5p7r9t1v3x5z7a9c1e3g5i7k9m1o3';
const EXT_B = 'm1o3q5s7u9b1d3f5h7j9l1n3p5r7t9v1x3z5a7c9e1g3i5k7m9o1';

interface RecordedCall {
  method: string;
  url: string;
  auth: string | null;
  accept: string | null;
}

interface MockReply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
}

function scriptedServer(
  handler: (call: RecordedCall) => MockReply | Promise<MockReply>,
  options: { throwWith?: Error } = {},
) {
  const calls: RecordedCall[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    if (options.throwWith) throw options.throwWith;
    const headers = new Headers(init?.headers);
    const call: RecordedCall = {
      method: init?.method ?? 'GET',
      url: input,
      auth: headers.get('authorization'),
      accept: headers.get('accept'),
    };
    calls.push(call);
    const reply = await handler(call);
    const status = reply.status ?? 200;
    return new Response(status === 204 ? null : (reply.body ?? ''), {
      status,
      headers: { 'content-type': 'text/calendar; charset=utf-8', ...reply.headers },
    });
  };
  return { calls, fetchImpl };
}

const vevent = (...lines: string[]) =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR', ''].join('\r\n');

describe('parseSingleVEventTimes (#7763)', () => {
  it('parses UTC DTSTART and DTEND cleanly', () => {
    const ics = vevent(
      `UID:ludy-${EXT_A}@ludy`,
      'DTSTART:20261114T040000Z',
      'DTEND:20261114T053000Z',
      'SUMMARY:Private title never returned',
    );
    expect(parseSingleVEventTimes(ics)).toEqual({
      startAt: '2026-11-14T04:00:00.000Z',
      endAt: '2026-11-14T05:30:00.000Z',
    });
  });

  it('converts TZID local wall times to UTC and ignores VTIMEZONE and VALARM subcomponents', () => {
    const appleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS Calendar//EN',
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Ho_Chi_Minh',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0700',
      'TZOFFSETTO:+0700',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      `UID:ludy-${EXT_A}@ludy`,
      'DTSTART;TZID=Asia/Ho_Chi_Minh:20261114T110000',
      'DTEND;TZID=Asia/Ho_Chi_Minh:20261114T123000',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'DTSTART:20200101T000000Z',
      'END:VALARM',
      'SUMMARY:Busy',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\r\n');
    expect(parseSingleVEventTimes(appleIcs)).toEqual({
      startAt: '2026-11-14T04:00:00.000Z',
      endAt: '2026-11-14T05:30:00.000Z',
    });

    // Quoted DST timezone (America/New_York EDT = UTC-4 in July)
    const nyIcs = vevent(
      'DTSTART;TZID="America/New_York":20260714T090000',
      'DTEND;TZID="America/New_York":20260714T101500',
    );
    expect(parseSingleVEventTimes(nyIcs)).toEqual({
      startAt: '2026-07-14T13:00:00.000Z',
      endAt: '2026-07-14T14:15:00.000Z',
    });
  });

  it('unfolds RFC 5545 continuation lines and handles VALUE=DATE and DURATION fallback', () => {
    const folded = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'DTSTART;TZID=Asia/',
      ' Ho_Chi_Minh:20261114T140000',
      'DURATION:PT45M',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    expect(parseSingleVEventTimes(folded)).toEqual({
      startAt: '2026-11-14T07:00:00.000Z',
      endAt: '2026-11-14T07:45:00.000Z',
    });

    const allDayExplicit = vevent(
      'DTSTART;VALUE=DATE:20261114',
      'DTEND;VALUE=DATE:20261115',
    );
    expect(parseSingleVEventTimes(allDayExplicit)).toEqual({
      startAt: '2026-11-14T00:00:00.000Z',
      endAt: '2026-11-15T00:00:00.000Z',
    });

    const allDayImplicit = vevent('DTSTART;VALUE=DATE:20261114');
    expect(parseSingleVEventTimes(allDayImplicit)).toEqual({
      startAt: '2026-11-14T00:00:00.000Z',
      endAt: '2026-11-15T00:00:00.000Z',
    });
  });

  it('returns null for empty, malformed, unclosed, cancelled, inverted, or invalid-TZID ICS', () => {
    expect(parseSingleVEventTimes('')).toBeNull();
    expect(parseSingleVEventTimes('<html>not ics</html>')).toBeNull();
    expect(parseSingleVEventTimes('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20261114T040000Z\r\nDTEND:20261114T050000Z')).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART:20261114T050000Z', 'DTEND:20261114T040000Z'))).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART:20260230T040000Z', 'DTEND:20260230T050000Z'))).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART;TZID=Invalid/Zone:20261114T040000', 'DTEND;TZID=Invalid/Zone:20261114T050000'))).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART:20261114T040000Z', 'DTEND:20261114T050000Z', 'STATUS:CANCELLED'))).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART:20261114T040000Z', 'DURATION:P1000000000D'))).toBeNull();
    expect(parseSingleVEventTimes(vevent('DTSTART:20261114T040000Z', 'DURATION:P999999999999W'))).toBeNull();
  });
});

describe('CalDavAdapter.fetchOwnedEvents (#7763)', () => {
  it('fetches only known ludy-<externalId>.ics URLs with GET and classifies 200, 404, 410, and STATUS:CANCELLED', async () => {
    const extCancelled = 'c1d2e3f4g5h6i7j8k9l0m1n2o3p4q5r6s7t8u9v0a1b2c3d4e5f6';
    const extGone = 'd1e2f3g4h5i6j7k8l9m0n1o2p3q4r5s6t7u8v9a0b1c2d3e4f5g6';
    const s = scriptedServer((call) => {
      if (call.url.endsWith(`ludy-${EXT_A}.ics`)) {
        return { status: 200, body: vevent('DTSTART:20261114T060000Z', 'DTEND:20261114T073000Z') };
      }
      if (call.url.endsWith(`ludy-${EXT_B}.ics`)) {
        return { status: 404 };
      }
      if (call.url.endsWith(`ludy-${extGone}.ics`)) {
        return { status: 410 };
      }
      if (call.url.endsWith(`ludy-${extCancelled}.ics`)) {
        return {
          status: 200,
          body: vevent('DTSTART:20261114T060000Z', 'DTEND:20261114T070000Z', 'STATUS:CANCELLED'),
        };
      }
      return { status: 500 };
    });

    const adapter = new CalDavAdapter(s.fetchImpl);
    const result = await adapter.fetchOwnedEvents(SECRET, [EXT_A, EXT_B, extGone, extCancelled, EXT_A]);
    expect(result).toEqual({
      items: [
        { externalId: EXT_A, status: 'found', startAt: '2026-11-14T06:00:00.000Z', endAt: '2026-11-14T07:30:00.000Z' },
        { externalId: EXT_B, status: 'deleted' },
        { externalId: extGone, status: 'deleted' },
        { externalId: extCancelled, status: 'deleted' },
      ],
    });
    // Deduplicated: 4 GET calls total, zero REPORT/PROPFIND/XML, exact ludy-<id>.ics paths only.
    expect(s.calls).toHaveLength(4);
    expect(s.calls.every((c) => c.method === 'GET' && c.auth === BASIC && c.accept === 'text/calendar')).toBe(true);
    expect(s.calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/dav/calendars/lan/personal/ludy-${EXT_A}.ics`,
      `/dav/calendars/lan/personal/ludy-${EXT_B}.ics`,
      `/dav/calendars/lan/personal/ludy-${extGone}.ics`,
      `/dav/calendars/lan/personal/ludy-${extCancelled}.ics`,
    ]);
  });

  it('skips transient 5xx, malformed 200, redirects, and egress blocks without reporting deletion', async () => {
    const s500 = scriptedServer(() => ({ status: 500 }));
    expect(await new CalDavAdapter(s500.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A, EXT_B, 'third0123456789'])).toEqual({
      items: [
        { externalId: EXT_A, status: 'skipped', reason: '500' },
        { externalId: EXT_B, status: 'skipped', reason: '500' },
      ],
    });
    // Stops after 2 consecutive transient 5xx errors instead of hammering an unhealthy server.
    expect(s500.calls).toHaveLength(2);

    const sBadIcs = scriptedServer(() => ({ status: 200, body: 'not a calendar file' }));
    expect(await new CalDavAdapter(sBadIcs.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A])).toEqual({
      items: [{ externalId: EXT_A, status: 'skipped', reason: 'BAD_ICS' }],
    });

    const sOverflowDur = scriptedServer(() => ({
      status: 200,
      body: vevent('DTSTART:20261114T040000Z', 'DURATION:P1000000000D'),
    }));
    expect(await new CalDavAdapter(sOverflowDur.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A])).toEqual({
      items: [{ externalId: EXT_A, status: 'skipped', reason: 'BAD_ICS' }],
    });

    const sRedirect = scriptedServer(() => ({ status: 302, headers: { location: 'https://evil.example.net/' } }));
    expect(await new CalDavAdapter(sRedirect.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A])).toEqual({
      items: [{ externalId: EXT_A, status: 'skipped', reason: 'REDIRECT' }],
    });

    const blocked = Object.assign(new Error('private address 10.0.0.1'), { code: 'blocked' });
    const sBlocked = scriptedServer(() => ({ status: 200 }), { throwWith: blocked });
    expect(await new CalDavAdapter(sBlocked.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A, EXT_B])).toEqual({
      items: [{ externalId: EXT_A, status: 'skipped', reason: 'blocked' }],
    });

    const s401 = scriptedServer(() => ({ status: 401 }));
    expect(await new CalDavAdapter(s401.fetchImpl).fetchOwnedEvents(SECRET, [EXT_A, EXT_B])).toEqual({
      refused: 'unauthorized',
    });
    expect(s401.calls).toHaveLength(1);
  });

  it('rejects path-traversal ids before any network call and enforces CALDAV_OWNED_EVENTS_MAX cap', async () => {
    const s = scriptedServer(() => ({
      status: 200,
      body: vevent('DTSTART:20261114T040000Z', 'DTEND:20261114T050000Z'),
    }));
    const adapter = new CalDavAdapter(s.fetchImpl);

    const bad = await adapter.fetchOwnedEvents(SECRET, ['../../other-user.ics', 'a/b/c/d/e', `${EXT_A}?q=1`]);
    expect(bad).toEqual({
      items: [
        { externalId: '../../other-user.ics', status: 'skipped', reason: 'BAD_EVENT_ID' },
        { externalId: 'a/b/c/d/e', status: 'skipped', reason: 'BAD_EVENT_ID' },
        { externalId: `${EXT_A}?q=1`, status: 'skipped', reason: 'BAD_EVENT_ID' },
      ],
    });
    expect(s.calls).toHaveLength(0);

    const many = Array.from({ length: CALDAV_OWNED_EVENTS_MAX + 15 }, (_, i) => `validid_${String(i).padStart(4, '0')}`);
    const capped = await adapter.fetchOwnedEvents(SECRET, many);
    expect('items' in capped && capped.items).toHaveLength(CALDAV_OWNED_EVENTS_MAX);
    expect(s.calls).toHaveLength(CALDAV_OWNED_EVENTS_MAX);
  });
});
