// SPDX-License-Identifier: AGPL-3.0-only
// The "Sắp họp" card (B2, #3166): the agenda scope is asked for only when the member chooses it, a damaged answer draws no card, the line names the service of a join host and never an
// address, and the client reads the next meetings from the one route the agenda scope opens, with the token, and nothing else.
import { describe, expect, it } from 'vitest';
import {
  AGENDA_SCOPE,
  agendaLine,
  agendaPrepUrl,
  formatAgendaCountdown,
  readAgendaNext,
  readAgendaPrep,
  serviceOfHost,
  signInScopes,
} from '../src/agenda.ts';
import { connectUrl, newPkce } from '../src/auth.ts';
import { createClient, LudyError } from '../src/api.ts';
import { FEATURES } from '../src/features.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

const AGENDA_ID = '11111111-1111-4111-8111-111111111111';
const PREV_MEETING_ID = '22222222-2222-4222-8222-222222222222';
const event = { title: 'Họp giao ban', startsAt: '2026-11-14T02:00:00.000Z', endsAt: '2026-11-14T03:00:00.000Z', joinHost: 'meet.google.com' };
const prepItem = {
  agendaId: AGENDA_ID,
  previousMeetingId: PREV_MEETING_ID,
  previousMeetingTitle: 'Họp giao ban tuần trước',
  previousMeetingDate: '2026-11-07T02:00:00.000Z',
  decisions: ['Chốt ngân sách quý 4'],
  openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-11-20' }],
};

describe('the agenda scope in the sign-in', () => {
  it('is left out of the plain sign-in and added when the member chose it', async () => {
    const pkce = await newPkce();
    const scopes = (withAgenda?: boolean) => new URL(connectUrl('https://ludy.example', pkce, 'https://x.chromiumapp.org/connect', 'Tiện ích', withAgenda)).searchParams.get('scope');
    expect(scopes()).toBe(FEATURES.map((f) => f.scope).join(' '));
    expect(scopes(false)).not.toContain(AGENDA_SCOPE);
    expect(scopes(true)?.split(' ')).toEqual([...FEATURES.map((f) => f.scope), AGENDA_SCOPE]);
    expect(signInScopes(['meetings'], false)).toEqual(['meetings']);
    expect(signInScopes(['meetings'], true)).toEqual(['meetings', 'agenda']);
    expect(signInScopes(['meetings', 'agenda'], true)).toEqual(['meetings', 'agenda']);
    expect(signInScopes(['agenda', 'meetings', 'meetings'], true)).toEqual(['agenda', 'meetings']);
    expect(signInScopes(['meetings', 'meetings', 'notes'], false)).toEqual(['meetings', 'notes']);
    expect(signInScopes(['  meetings  ', '', '   '], true)).toEqual(['meetings', 'agenda']);
  });
});

describe('the answer of the next-meetings read', () => {
  it('keeps a well-formed answer, with at most 5 events and the title cut at 200', () => {
    expect(readAgendaNext({ json: { enabled: true, events: [event] } })).toEqual({ enabled: true, events: [event] });
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, id: AGENDA_ID }] } })).toEqual({
      enabled: true,
      events: [{ ...event, id: AGENDA_ID }],
    });
    expect(readAgendaNext({ enabled: false, events: [] })).toEqual({ enabled: false, events: [] });
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, title: 'x'.repeat(300), joinHost: null }] } })?.events[0]?.title).toHaveLength(200);
  });

  it('draws nothing for a damaged answer', () => {
    expect(readAgendaNext(null)).toBeNull();
    expect(readAgendaNext('x')).toBeNull();
    expect(readAgendaNext({ json: { enabled: 'yes', events: [] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [event, event, event, event, event, event] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, id: 'not-a-uuid' }] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, startsAt: 'not a time' }] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, title: 7 }] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [{ ...event, joinHost: 7 }] } })).toBeNull();
    expect(readAgendaNext({ json: { enabled: true, events: [42] } })).toBeNull();
    // Inverted time window (endsAt < startsAt) and impossible ISO calendar dates are rejected.
    expect(
      readAgendaNext({
        json: { enabled: true, events: [{ ...event, startsAt: event.endsAt, endsAt: event.startsAt }] },
      }),
    ).toBeNull();
    expect(
      readAgendaNext({
        json: { enabled: true, events: [{ ...event, startsAt: '2026-02-31T02:00:00.000Z' }] },
      }),
    ).toBeNull();
    expect(
      readAgendaNext({
        json: { enabled: true, events: [{ ...event, startsAt: '2026-02-31t00:00:00Z' }] },
      }),
    ).toBeNull();
    expect(
      readAgendaNext({
        json: { enabled: true, events: [{ ...event, startsAt: 'foo 1', endsAt: 'foo 2' }] },
      }),
    ).toBeNull();
    // Impossible ISO clock values, out-of-range offsets, and year 0000 are rejected (#10641).
    for (const badStartsAt of [
      '2026-05-01T24:00:00Z',
      '2026-05-01T12:60:00Z',
      '2026-05-01T12:00:60Z',
      '2026-05-01T10:00:00+25:00',
      '2026-05-01T10:00:00+24:00',
      '2026-05-01T10:00:00-07:60',
      '0000-01-01T00:00:00Z',
    ]) {
      expect(
        readAgendaNext({
          json: { enabled: true, events: [{ ...event, startsAt: badStartsAt, endsAt: '2026-05-02T00:00:00Z' }] },
        }),
        badStartsAt,
      ).toBeNull();
    }
  });

  it('deduplicates repeated IDs, accepts zero-duration windows, strips control/bidi chars, and truncates by code points (#10133)', () => {
    const secondId = '33333333-3333-4333-8333-333333333333';
    const deduped = readAgendaNext({
      json: {
        enabled: true,
        events: [
          { ...event, id: AGENDA_ID, title: 'First title', endsAt: event.startsAt },
          { ...event, id: AGENDA_ID.toUpperCase(), title: 'Duplicate title' },
          { ...event, id: secondId, title: 'Second title' },
        ],
      },
    });
    expect(deduped?.events).toHaveLength(2);
    expect(deduped?.events[0]?.id).toBe(AGENDA_ID);
    expect(deduped?.events[0]?.title).toBe('First title');
    expect(deduped?.events[1]?.id).toBe(secondId);

    const emojiTitle = '🎉'.repeat(210);
    const emojiHost = '🚀'.repeat(110);
    const sanitized = readAgendaNext({
      json: {
        enabled: true,
        events: [
          { ...event, title: emojiTitle, joinHost: emojiHost },
          {
            ...event,
            title: 'Họp\r\ngiao\tban\u0007\u009F\u200E\u200F\u202E\u2066\u2069\u061C',
            joinHost: 'meet.google.com\u202E\u0000\n',
          },
          { ...event, title: 'No host', joinHost: ' \u202E\u0007 ' },
        ],
      },
    });
    expect(sanitized?.events[0]?.title).toBe('🎉'.repeat(200));
    expect(sanitized?.events[0]?.title.isWellFormed()).toBe(true);
    expect(sanitized?.events[0]?.joinHost).toBe('🚀'.repeat(100));
    expect(sanitized?.events[0]?.joinHost?.isWellFormed()).toBe(true);
    expect(sanitized?.events[1]?.title).toBe('Họp giao ban');
    expect(sanitized?.events[1]?.joinHost).toBe('meet.google.com');
    expect(sanitized?.events[2]?.joinHost).toBeNull();

    // Strips lone UTF-16 surrogates, zero-width/invisible/format/tag chars, and NFC-normalizes NFD Vietnamese before slicing (#10641).
    const tagChars = String.fromCodePoint(0xe0001, 0xe0041, 0xe007f);
    const nfdVietnamese200 = 'ệ'.normalize('NFD').repeat(200);
    const unicodeHardened = readAgendaNext({
      json: {
        enabled: true,
        events: [
          {
            ...event,
            title: `Họp\uDC00\uD800\u00AD\u034F\u200B\u200C\u200D\u2060\u2064\u2800\u3164\uFFA0\uFEFF\uFFF9\uFFFB${tagChars} Việt`,
            joinHost: `meet.google.com\uD800\u200B\uFEFF${tagChars}`,
          },
          {
            ...event,
            title: `${nfdVietnamese200}x`,
            joinHost: '\u200B\u2800\u3164\uFFA0\uFEFF\uD800',
          },
        ],
      },
    });
    expect(unicodeHardened?.events[0]?.title).toBe('Họp Việt');
    expect(unicodeHardened?.events[0]?.title.isWellFormed()).toBe(true);
    expect(unicodeHardened?.events[0]?.joinHost).toBe('meet.google.com');
    expect(unicodeHardened?.events[1]?.title).toBe('ệ'.repeat(200));
    expect(unicodeHardened?.events[1]?.title.isWellFormed()).toBe(true);
    expect(unicodeHardened?.events[1]?.joinHost).toBeNull();
  });
});

describe('pre-meeting prep parsing, deep link guard, and bilingual copy (#8914)', () => {
  it('parses valid agendaPrep answers and rejects malformed shapes', () => {
    expect(readAgendaPrep({ json: { enabled: true, items: [prepItem] } })).toEqual({ enabled: true, items: [prepItem] });
    expect(readAgendaPrep({ enabled: false, items: [] })).toEqual({ enabled: false, items: [] });
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, decisions: [], openActions: [] }] } })).toEqual({ enabled: true, items: [] });

    expect(readAgendaPrep(null)).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, agendaId: 'bad' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, previousMeetingId: '../x' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, previousMeetingDate: 'invalid' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, previousMeetingDate: '2026-02-31T02:00:00.000Z' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, decisions: ['1', '2', '3', '4'] }] } })).toBeNull();
    expect(
      readAgendaPrep({
        json: {
          enabled: true,
          items: [{ ...prepItem, openActions: [{ title: '1', dueDate: null }, { title: '2', dueDate: null }, { title: '3', dueDate: null }, { title: '4', dueDate: null }] }],
        },
      }),
    ).toBeNull();

    // Strips control/bidi chars, truncates by code points, and normalizes unparseable/impossible dueDate values to null (#10133).
    const hardened = readAgendaPrep({
      json: {
        enabled: true,
        items: [
          {
            ...prepItem,
            previousMeetingTitle: `Tuần\r\ntrước\u202E\u0007 ${'🔥'.repeat(150)}`,
            decisions: ['Chốt\nngân\tsách\u200F\u202E\u2066\u2069'],
            openActions: [
              { title: 'Hợp lệ ISO', dueDate: ' 2026-12-17T17:00:00+07:00 ' },
              { title: 'Ngày không tồn tại\u202E\u0007', dueDate: '2026-02-31' },
              { title: 'Chuỗi rác', dueDate: 'foo 1' },
            ],
          },
        ],
      },
    });
    expect(hardened?.items).toHaveLength(1);
    const first = hardened?.items[0];
    expect(first?.previousMeetingTitle.isWellFormed()).toBe(true);
    expect([...(first?.previousMeetingTitle ?? '')]).toHaveLength(140);
    expect(first?.previousMeetingTitle).toBe(`Tuần trước ${'🔥'.repeat(129)}`);
    expect(first?.decisions).toEqual(['Chốt ngân sách']);
    expect(first?.openActions).toEqual([
      { title: 'Hợp lệ ISO', dueDate: '2026-12-17T17:00:00+07:00' },
      { title: 'Ngày không tồn tại', dueDate: null },
      { title: 'Chuỗi rác', dueDate: null },
    ]);

    const invalidDueVariants = readAgendaPrep({
      json: {
        enabled: true,
        items: [
          {
            ...prepItem,
            openActions: [
              { title: 'Impossible timestamp', dueDate: '2026-02-31T00:00:00Z' },
              { title: 'Numeric garbage', dueDate: '1' },
              { title: 'Bidi prefixed', dueDate: '\u202E2026-11-20' },
            ],
          },
        ],
      },
    });
    expect(invalidDueVariants?.items[0]?.openActions.map((a) => a.dueDate)).toEqual([null, null, null]);

    // Rejects impossible ISO clock/offset in previousMeetingDate and normalizes bad dueDate clocks/years to null (#10641).
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, previousMeetingDate: '2026-05-01T24:00:00Z' }] } })).toBeNull();
    expect(readAgendaPrep({ json: { enabled: true, items: [{ ...prepItem, previousMeetingDate: '2026-05-01T10:00:00+25:00' }] } })).toBeNull();
    const invalidClockDue = readAgendaPrep({
      json: {
        enabled: true,
        items: [
          {
            ...prepItem,
            previousMeetingTitle: `${'ệ'.normalize('NFD').repeat(140)}z`,
            decisions: [`Chốt\uD800\u200B\uFEFF${String.fromCodePoint(0xe0001, 0xe007f)} báo giá`],
            openActions: [
              { title: 'Clock 24h', dueDate: '2026-05-01T24:00:00Z' },
              { title: 'Offset +25', dueDate: '2026-05-01T10:00:00+25:00' },
              { title: 'Year 10000 VN', dueDate: '9999-12-31T17:00:00Z' },
            ],
          },
        ],
      },
    });
    expect(invalidClockDue?.items[0]?.previousMeetingTitle).toBe('ệ'.repeat(140));
    expect(invalidClockDue?.items[0]?.decisions).toEqual(['Chốt báo giá']);
    expect(invalidClockDue?.items[0]?.openActions.map((a) => a.dueDate)).toEqual([null, null, null]);
  });

  it('builds safe Ludy deep links strictly after UUID and origin validation', () => {
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos')).toBe(`https://app.ludy.vn/dos/meetings/${PREV_MEETING_ID}`);
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'a')).toBe(`https://app.ludy.vn/a/meetings/${PREV_MEETING_ID}`);
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'cong-ty_1')).toBe(`https://app.ludy.vn/cong-ty_1/meetings/${PREV_MEETING_ID}`);
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'o')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'O')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID)).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, '')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', 'not-a-uuid', 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', '../settings', 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', 'javascript:alert(1)', 'dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, '../evil')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos?x=1')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos#frag')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos evil')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, ' dos ')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos\n')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos\u0007')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos\u202E')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, '-dos')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'dos-')).toBeNull();
    expect(agendaPrepUrl('https://app.ludy.vn', PREV_MEETING_ID, 'a'.repeat(65))).toBeNull();
    expect(agendaPrepUrl('http://evil.example', PREV_MEETING_ID, 'dos')).toBeNull();
  });

  it('keeps bilingual prep strings concise (<= 75 chars) and free of em dashes', () => {
    const keys = ['agendaPrepTitle', 'agendaPrepFrom', 'agendaPrepActions', 'agendaPrepDecisions', 'agendaPrepDue', 'agendaPrepOpen'] as const;
    for (const strings of [VIETNAMESE, ENGLISH]) {
      for (const key of keys) {
        expect(strings[key].length, key).toBeGreaterThan(0);
        expect(strings[key].length, key).toBeLessThanOrEqual(75);
        expect(strings[key], key).not.toContain('—');
      }
    }
  });
});

describe('the card line', () => {
  it('names the service of a join host, and never an address', () => {
    expect(serviceOfHost('meet.google.com')).toBe('meet');
    expect(serviceOfHost('  MEET.GOOGLE.COM\t')).toBe('meet');
    expect(serviceOfHost('us02web.zoom.us')).toBe('zoom');
    expect(serviceOfHost('  sub.my-org.zoom.us  ')).toBe('zoom');
    expect(serviceOfHost('a.zoom.us')).toBe('zoom');
    expect(serviceOfHost(`${'a'.repeat(63)}.zoom.us`)).toBe('zoom');
    expect(serviceOfHost(`${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(62)}.zoom.us`)).toBe('zoom');
    expect(serviceOfHost('zoom.us')).toBe('zoom');
    expect(serviceOfHost('teams.microsoft.com')).toBe('teams');
    expect(serviceOfHost(' teams.live.com ')).toBe('teams');
    expect(serviceOfHost('evil.example')).toBeNull();
    expect(serviceOfHost('notzoom.us')).toBeNull();
    expect(serviceOfHost('.zoom.us')).toBeNull();
    expect(serviceOfHost('a..zoom.us')).toBeNull();
    expect(serviceOfHost('evil/path.zoom.us')).toBeNull();
    expect(serviceOfHost('-bad.zoom.us')).toBeNull();
    expect(serviceOfHost('bad-.zoom.us')).toBeNull();
    expect(serviceOfHost('bad_host.zoom.us')).toBeNull();
    expect(serviceOfHost('bad space.zoom.us')).toBeNull();
    expect(serviceOfHost('zoom.us.')).toBeNull();
    expect(serviceOfHost(`${'a'.repeat(64)}.zoom.us`)).toBeNull();
    expect(serviceOfHost(`${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(63)}.zoom.us`)).toBeNull();
    expect(serviceOfHost('   ')).toBeNull();
    expect(serviceOfHost(null)).toBeNull();
    const line = agendaLine(VIETNAMESE.agendaLine, VIETNAMESE.agendaUntitled, event, 'vi-VN');
    expect(line).toContain('Sắp họp: Họp giao ban');
    expect(line).toContain('(Google Meet)');
    expect(line).not.toContain('http');
    expect(agendaLine(ENGLISH.agendaLine, ENGLISH.agendaUntitled, { ...event, title: ' ', joinHost: null }, 'en-US')).toMatch(/^Starting soon: \(no title\) /);
    // A title is data: replacement patterns and placeholders in it are shown as written.
    const odd = agendaLine('Soon: {title} {time}{where}', 'x', { ...event, title: "Q&A $& $' {time} {where} $$" }, 'en-US');
    expect(odd.startsWith("Soon: Q&A $& $' {time} {where} $$ ")).toBe(true);
    expect(odd.endsWith(' (Google Meet)')).toBe(true);

    // Invalid timestamps never render "Invalid Date", collapse whitespace around {time}, and preserve literal tokens + sanitize titles (#10133).
    const badTimeWithHost = agendaLine(
      VIETNAMESE.agendaLine,
      VIETNAMESE.agendaUntitled,
      { ...event, startsAt: 'not-a-date', title: 'Họp\r\ngiao\tban\u202E\u0007' },
      'vi-VN',
    );
    expect(badTimeWithHost).toBe('Sắp họp: Họp giao ban (Google Meet)');
    expect(badTimeWithHost).not.toContain('Invalid Date');

    const badTimeNoHost = agendaLine(
      VIETNAMESE.agendaLine,
      VIETNAMESE.agendaUntitled,
      { ...event, startsAt: '2026-02-31T00:00:00Z', joinHost: null },
      'vi-VN',
    );
    expect(badTimeNoHost).toBe('Sắp họp: Họp giao ban');

    const badTimeOddTitle = agendaLine(
      'Soon: {title} {time}{where}',
      '(no title)',
      { ...event, startsAt: 'invalid', title: "Q&A $& $' {time} {where} $$" },
      'en-US',
    );
    expect(badTimeOddTitle).toBe("Soon: Q&A $& $' {time} {where} $$ (Google Meet)");

    const controlOnlyTitle = agendaLine(
      ENGLISH.agendaLine,
      ENGLISH.agendaUntitled,
      { ...event, startsAt: 'invalid', title: ' \u202E\u0007\n ', joinHost: null },
      'en-US',
    );
    expect(controlOnlyTitle).toBe('Starting soon: (no title)');

    // Malformed BCP-47 locales never throw RangeError and impossible ISO clocks omit {time} (#10641).
    const malformedLocaleLine = agendaLine(VIETNAMESE.agendaLine, VIETNAMESE.agendaUntitled, event, 'vi_VN');
    expect(malformedLocaleLine).toContain('Sắp họp: Họp giao ban ');
    expect(malformedLocaleLine).toContain(' (Google Meet)');
    expect(malformedLocaleLine).not.toContain('Invalid Date');
    expect(() => agendaLine(ENGLISH.agendaLine, ENGLISH.agendaUntitled, event, 'not_a_locale!')).not.toThrow();

    const impossibleClockLine = agendaLine(
      VIETNAMESE.agendaLine,
      VIETNAMESE.agendaUntitled,
      { ...event, startsAt: '2026-05-01T24:00:00Z', joinHost: 'evil/path.zoom.us' },
      'vi-VN',
    );
    expect(impossibleClockLine).toBe('Sắp họp: Họp giao ban');
  });
});

describe('the client', () => {
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('asks the one route of the agenda scope with the token and reads the answer', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = createClient('https://ludy.example', 'crx_token', async (url, init) => (calls.push({ url, init }), answer({ json: { enabled: true, events: [event] } })));
    expect(await client.agendaNext()).toEqual({ enabled: true, events: [event] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://ludy.example/api/rpc/meetings/agenda/next');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer crx_token');
    expect(calls[0]?.init?.credentials).toBe('omit');
  });

  it('throws the HTTP status for a token without the scope, and answers null for a damaged answer', async () => {
    const refused = createClient('https://ludy.example', 'crx_token', async () => answer({ code: 'FORBIDDEN' }, 403));
    await expect(refused.agendaNext()).rejects.toMatchObject({ status: 403 });
    await expect(refused.agendaNext()).rejects.toBeInstanceOf(LudyError);
    expect(await createClient('https://ludy.example', 'crx_token', async () => answer({ json: { enabled: 1 } })).agendaNext()).toBeNull();
  });

  it('calls POST /api/rpc/meetings/agenda/prep with Bearer auth and strict parsing (#8914)', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const client = createClient('https://ludy.example', 'crx_token', async (url, init) => (calls.push({ url, init }), answer({ json: { enabled: true, items: [prepItem] } })));
    expect(await client.agendaPrep()).toEqual({ enabled: true, items: [prepItem] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://ludy.example/api/rpc/meetings/agenda/prep');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.redirect).toBe('error');
    expect(calls[0]?.init?.credentials).toBe('omit');
    expect(new Headers(calls[0]?.init?.headers).get('authorization')).toBe('Bearer crx_token');

    const refused = createClient('https://ludy.example', 'crx_token', async () => answer({ code: 'FORBIDDEN' }, 403));
    await expect(refused.agendaPrep()).rejects.toMatchObject({ status: 403 });
    expect(await createClient('https://ludy.example', 'crx_token', async () => answer({ json: { enabled: 1 } })).agendaPrep()).toBeNull();
  });
});

describe('pre-recording agenda countdown badges (#9708)', () => {
  const STARTS = '2026-12-17T10:00:00.000Z';
  const ENDS = '2026-12-17T10:30:00.000Z';
  const startMs = Date.parse(STARTS);

  it('computes deterministic in_progress, imminent, and upcoming countdown labels in VI and EN', () => {
    expect(formatAgendaCountdown(STARTS, ENDS, startMs, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'in_progress',
      label: 'Đang diễn ra',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs + 10 * 60_000, ENGLISH.agendaCountdown)).toEqual({
      tone: 'in_progress',
      label: 'In progress',
    });

    // Under 1 minute -> imminent "Starting soon".
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 30_000, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'imminent',
      label: 'Sắp bắt đầu',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 59_999, ENGLISH.agendaCountdown)).toEqual({
      tone: 'imminent',
      label: 'Starting soon',
    });

    // 1..5 minutes -> imminent "In Xm".
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 60_000, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'imminent',
      label: 'Còn 1 phút',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 5 * 60_000, ENGLISH.agendaCountdown)).toEqual({
      tone: 'imminent',
      label: 'In 5m',
    });

    // > 5 minutes -> upcoming minutes or hours + minutes.
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 6 * 60_000, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'upcoming',
      label: 'Còn 6 phút',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 60 * 60_000, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'upcoming',
      label: 'Còn 1g',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 90 * 60_000, VIETNAMESE.agendaCountdown)).toEqual({
      tone: 'upcoming',
      label: 'Còn 1g 30p',
    });
    expect(formatAgendaCountdown(STARTS, ENDS, startMs - 90 * 60_000, ENGLISH.agendaCountdown)).toEqual({
      tone: 'upcoming',
      label: 'In 1h 30m',
    });
  });

  it('returns null when an event has ended or timestamps are invalid', () => {
    expect(formatAgendaCountdown(STARTS, ENDS, Date.parse(ENDS), VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown(STARTS, ENDS, Date.parse(ENDS) + 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown('bad', ENDS, startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown(STARTS, 'bad', startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown(ENDS, STARTS, startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown(STARTS, ENDS, Number.NaN, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown('2026-05-01T24:00:00Z', '2026-05-02T00:00:00Z', startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown('2026-05-01T12:60:00Z', '2026-05-02T00:00:00Z', startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
    expect(formatAgendaCountdown('2026-05-01T10:00:00+25:00', '2026-05-02T00:00:00Z', startMs - 60_000, VIETNAMESE.agendaCountdown)).toBeNull();
  });
});
