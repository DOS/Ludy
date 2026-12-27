// SPDX-License-Identifier: AGPL-3.0-only
// The Microsoft Outlook calendar adapter against recorded-shape answers (Microsoft identity platform and Graph; no live call): the connect dialog, the token exchange and its refusals (the
// admin-consent one in particular), the rotating refresh token, the busy times, the events the app keeps (no description, attachment or invitee address), and what the adapter never asks for.
import { describe, expect, it } from 'vitest';
import { ConnectorError, MICROSOFT_CALENDAR_READ_SCOPE, MICROSOFT_CALENDAR_WRITE_SCOPE, MICROSOFT_CALENDAR_HOSTS, MicrosoftCalendarAdapter, agendaEventOfGraph, aadstsOf, grantedScopesOf, idTokenClaims, joinUrlFromLocation, microsoftCalendarSecretOf, needsAdminConsent, type Fetch } from '../src/index.ts';

const APP = { clientId: '00000000-0000-4000-8000-000000000001', clientSecret: 'test-microsoft-secret-not-real' };
const SECRET = JSON.stringify({ accessToken: 'eyJ.access-1', refreshToken: 'M.refresh-1' });
const REDIRECT = 'https://ludy.example/calendar/oauth/microsoft_calendar/callback';
const NOW = new Date('2026-11-14T03:00:00Z');

const idToken = (claims: Record<string, unknown>) => `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

interface Call {
  route: string;
  url: URL;
  auth: string | null;
  prefer: string | null;
  form: Record<string, string> | null;
}
function microsoft(routes: Record<string, { status?: number; body: unknown }[]>) {
  const calls: Call[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const route = `${init?.method ?? 'GET'} ${url.host}${url.pathname}`;
    const headers = new Headers(init?.headers);
    const raw = init?.body;
    calls.push({ route, url, auth: headers.get('authorization'), prefer: headers.get('prefer'), form: typeof raw === 'string' ? Object.fromEntries(new URLSearchParams(raw)) : null });
    const answer = routes[route]?.shift() ?? { status: 500, body: { error: { code: 'NoAnswer', message: `no answer for ${route}` } } };
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

const TOKEN = 'POST login.microsoftonline.com/common/oauth2/v2.0/token';
const VIEW = 'GET graph.microsoft.com/v1.0/me/calendarView';
const goodToken = (extra: Record<string, unknown> = {}) => ({
  body: {
    access_token: 'eyJ.access-2',
    refresh_token: 'M.refresh-2',
    expires_in: 3599,
    scope: `openid profile email ${MICROSOFT_CALENDAR_READ_SCOPE}`,
    id_token: idToken({ aud: APP.clientId, email: 'Lan.Nguyen@Congty.example', name: 'Nguyễn Lan' }),
    ...extra,
  },
});

describe('MicrosoftCalendarAdapter, the connect dialog', () => {
  it('asks for the one calendar permission, offline access and the account, with PKCE, on the configured tenant', () => {
    const url = new URL(new MicrosoftCalendarAdapter(APP).authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: 'ch' }));
    expect(url.origin + url.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(['openid', 'profile', 'email', 'offline_access', MICROSOFT_CALENDAR_READ_SCOPE]);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('prompt')).toBe('select_account');
    expect(url.searchParams.get('response_mode')).toBe('query');
    // Without the member's opt-in to write-back no write or broader permission is named, whatever else the caller asks for.
    const more = new URL(new MicrosoftCalendarAdapter(APP).authorizeUrl({ state: 's', redirectUri: REDIRECT, codeChallenge: 'c', readEvents: true }));
    expect(more.searchParams.get('scope')).toBe(url.searchParams.get('scope'));
    expect(url.searchParams.get('scope')).not.toMatch(/ReadWrite|Read\.All|Read\.Shared|Mail|Files/);
  });

  it('asks for the write permission in place of the read one, and nothing broader, only for a member who opts in to write-back (C6c)', () => {
    const url = new URL(new MicrosoftCalendarAdapter(APP).authorizeUrl({ state: 's', redirectUri: REDIRECT, codeChallenge: 'c', writeBack: true, readEvents: true }));
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(['openid', 'profile', 'email', 'offline_access', MICROSOFT_CALENDAR_WRITE_SCOPE]);
    expect(MICROSOFT_CALENDAR_WRITE_SCOPE).toBe('Calendars.ReadWrite');
    expect(url.searchParams.get('scope')).not.toMatch(/Read\.All|Shared|Mail|Files|ReadBasic/);
  });

  it('uses the tenant it is given, and refuses one that is not a tenant', () => {
    const pinned = new URL(new MicrosoftCalendarAdapter({ ...APP, tenant: 'contoso.example' }).authorizeUrl({ state: 's', redirectUri: REDIRECT, codeChallenge: 'c' }));
    expect(pinned.pathname).toBe('/contoso.example/oauth2/v2.0/authorize');
    expect(new MicrosoftCalendarAdapter({ ...APP, tenant: 'organizations' })).toBeTruthy();
    for (const bad of ['../evil', 'a/b', 'x y', 'https://evil.example', 'common?x=1']) expect(() => new MicrosoftCalendarAdapter({ ...APP, tenant: bad })).toThrow(/tenant/);
    expect(() => new MicrosoftCalendarAdapter({ ...APP, clientId: '' })).toThrow();
    expect(() => new MicrosoftCalendarAdapter({ ...APP, clientSecret: '' })).toThrow();
  });
});

describe('MicrosoftCalendarAdapter, the token exchange', () => {
  it('trades the code for the tokens and the account, and keeps the short names of the granted permissions', async () => {
    const { calls, fetchImpl } = microsoft({ [TOKEN]: [goodToken()] });
    const account = await new MicrosoftCalendarAdapter(APP, fetchImpl).exchange({ code: 'the-code', redirectUri: REDIRECT, codeVerifier: 'ver' }, NOW.getTime());
    expect(account.externalAccount).toBe('lan.nguyen@congty.example');
    expect(account.displayName).toBe('Nguyễn Lan');
    expect(account.scopes).toEqual(['openid', 'profile', 'email', MICROSOFT_CALENDAR_READ_SCOPE]);
    expect(account.expiresAt?.toISOString()).toBe('2026-11-14T03:59:59.000Z');
    expect(microsoftCalendarSecretOf(account.secret)).toEqual({ accessToken: 'eyJ.access-2', refreshToken: 'M.refresh-2' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.form).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', code_verifier: 'ver', redirect_uri: REDIRECT, client_id: APP.clientId, client_secret: APP.clientSecret });
    // The token never leaves in a URL.
    expect(calls[0]?.url.search).toBe('');
  });

  it('reads Graph permissions written with their full address as the short names', () => {
    expect(grantedScopesOf(`openid https://graph.microsoft.com/calendars.readbasic email`)).toEqual(['openid', MICROSOFT_CALENDAR_READ_SCOPE, 'email']);
    expect(grantedScopesOf(undefined)).toEqual([]);
  });

  it('refuses a grant without the calendar permission, without an address and without a refresh token', async () => {
    const run = (answer: ReturnType<typeof goodToken>) => new MicrosoftCalendarAdapter(APP, microsoft({ [TOKEN]: [answer] }).fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: 'v' });
    await expect(run(goodToken({ scope: 'openid profile email' }))).rejects.toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
    await expect(run(goodToken({ id_token: idToken({ aud: APP.clientId, name: 'Không email' }) }))).rejects.toMatchObject({ kind: 'denied', code: 'NO_EMAIL' });
    // An ID token for another app is not read.
    await expect(run(goodToken({ id_token: idToken({ aud: 'someone-else', email: 'a@b.example' }) }))).rejects.toMatchObject({ code: 'NO_EMAIL' });
    await expect(run(goodToken({ refresh_token: undefined }))).rejects.toBeInstanceOf(ConnectorError);
  });

  it('says a tenant that needs its administrator needs it, and never takes a plain denial for it', async () => {
    const admin = async (body: Record<string, unknown>) =>
      new MicrosoftCalendarAdapter(APP, microsoft({ [TOKEN]: [{ status: 400, body }] }).fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: 'v' }).then(() => null, (e: unknown) => e as ConnectorError);
    expect(await admin({ error: 'consent_required', error_description: 'AADSTS65001: The user or administrator has not consented to use the application.\r\nTrace ID: 1\r\nCorrelation ID: 2', error_codes: [65001] })).toMatchObject({ kind: 'denied', code: 'ADMIN_CONSENT_REQUIRED' });
    expect(await admin({ error: 'invalid_grant', error_description: 'AADSTS90094: The grant requires admin permission.', error_codes: [90094] })).toMatchObject({ code: 'ADMIN_CONSENT_REQUIRED' });
    expect(await admin({ error: 'access_denied', error_description: 'AADSTS90095: Admin approval is required.', error_codes: [90095] })).toMatchObject({ code: 'ADMIN_CONSENT_REQUIRED' });
    // A code that was already used is the member's to start over, not an administrator's.
    expect(await admin({ error: 'invalid_grant', error_description: 'AADSTS70008: The provided authorization code has expired.', error_codes: [70008] })).toMatchObject({ kind: 'invalid_grant' });
    expect((await admin({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.', error_codes: [7000215] }))?.kind).toBe('provider');
  });

  it('keeps Microsoft\'s own words, which can hold the member\'s sign-in name, out of an error message', async () => {
    const error = (await new MicrosoftCalendarAdapter(APP, microsoft({ [TOKEN]: [{ status: 400, body: { error: 'invalid_request', error_description: 'AADSTS50020: User account \'lan.nguyen@congty.example\' from identity provider does not exist in tenant.', error_codes: [50020] } }] }).fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: 'v' }).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toMatch(/@|congty|User account/);
    expect(error.message).toContain('50020');
    const graph = (await new MicrosoftCalendarAdapter(APP, microsoft({ [VIEW]: [{ status: 400, body: { error: { code: 'ErrorInvalidUser', message: 'The user lan.nguyen@congty.example was not found.' } } }] }).fetchImpl).events(SECRET, new Date(), new Date()));
    expect(JSON.stringify(graph)).not.toMatch(/@|congty/);
  });

  it('puts no token, code or trace identifier in an error', async () => {
    const error = (await new MicrosoftCalendarAdapter(APP, microsoft({ [TOKEN]: [{ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS70008: expired.\r\nTrace ID: 11111111-2222\r\nCorrelation ID: 33333333', error_codes: [70008] } }] }).fetchImpl)
      .exchange({ code: 'SECRET-CODE', redirectUri: REDIRECT, codeVerifier: 'SECRET-VERIFIER' })
      .catch((e: unknown) => e)) as Error;
    expect(error.message).not.toMatch(/SECRET|Trace ID|Correlation/);
  });
});

describe('the ID token and the AADSTS codes', () => {
  it('reads an address from the sign-in name or email, only for this app, the sign-in name first', () => {
    expect(idTokenClaims(idToken({ aud: APP.clientId, preferred_username: 'Boss@Cty.example', name: 'Sếp' }), APP.clientId)).toEqual({ email: 'boss@cty.example', name: 'Sếp' });
    expect(idTokenClaims(idToken({ aud: APP.clientId, email: 'other@cty.example', preferred_username: 'upn@cty.example' }), APP.clientId)?.email).toBe('upn@cty.example');
    expect(idTokenClaims(idToken({ aud: APP.clientId, email: 'only@cty.example', preferred_username: 'not-an-address' }), APP.clientId)?.email).toBe('only@cty.example');
    expect(idTokenClaims(idToken({ aud: APP.clientId, preferred_username: 'not-an-address' }), APP.clientId)).toBeNull();
    expect(idTokenClaims(idToken({ aud: 'other', email: 'a@b.example' }), APP.clientId)).toBeNull();
    expect(idTokenClaims('not.a-jwt', APP.clientId)).toBeNull();
    expect(idTokenClaims(undefined, APP.clientId)).toBeNull();
  });

  it('finds the AADSTS numbers and the admin-consent ones', () => {
    expect(aadstsOf('AADSTS65001: x AADSTS90094: y')).toEqual([65001, 90094]);
    expect(aadstsOf(7)).toEqual([]);
    expect(needsAdminConsent({ reason: 'consent_required', codes: [] })).toBe(true);
    expect(needsAdminConsent({ reason: 'invalid_grant', codes: [90094] })).toBe(true);
    expect(needsAdminConsent({ reason: 'access_denied', codes: [90095] })).toBe(true);
    expect(needsAdminConsent({ reason: 'access_denied', codes: [65004] })).toBe(false);
  });
});

describe('MicrosoftCalendarAdapter, the refresh', () => {
  it('stores the new refresh token of a rotating answer, and keeps the old one when none comes', async () => {
    const { calls, fetchImpl } = microsoft({ [TOKEN]: [{ body: { access_token: 'eyJ.access-3', refresh_token: 'M.refresh-3', expires_in: 3600 } }, { body: { access_token: 'eyJ.access-4', expires_in: 3600 } }] });
    const adapter = new MicrosoftCalendarAdapter(APP, fetchImpl);
    const first = await adapter.refresh(SECRET);
    expect('secret' in first && microsoftCalendarSecretOf(first.secret)).toEqual({ accessToken: 'eyJ.access-3', refreshToken: 'M.refresh-3' });
    const second = await adapter.refresh(SECRET);
    expect('secret' in second && microsoftCalendarSecretOf(second.secret)).toEqual({ accessToken: 'eyJ.access-4', refreshToken: 'M.refresh-1' });
    expect(calls[0]?.form).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'M.refresh-1' });
  });

  it('refuses for a grant that is gone or that now needs something only a new connect gives, and fails softly for the rest', async () => {
    const run = async (status: number, body: unknown) => new MicrosoftCalendarAdapter(APP, microsoft({ [TOKEN]: [{ status, body }] }).fetchImpl).refresh(SECRET);
    expect(await run(400, { error: 'invalid_grant', error_codes: [700082] })).toEqual({ refused: 'invalid_grant' });
    expect(await run(400, { error: 'interaction_required', error_codes: [50076] })).toEqual({ refused: 'interaction_required' });
    expect(await run(400, { error: 'consent_required', error_codes: [65001] })).toEqual({ refused: 'consent_required' });
    expect(await run(503, { error: 'temporarily_unavailable' })).toEqual({ failed: 'temporarily_unavailable' });
    expect(await new MicrosoftCalendarAdapter(APP).refresh('not json')).toEqual({ refused: 'NO_REFRESH_TOKEN' });
  });
});

const graphEvent = (over: Record<string, unknown> = {}) => ({
  id: 'AAMkAGI2',
  subject: 'Họp giao ban',
  start: { dateTime: '2026-11-14T04:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-11-14T05:00:00.0000000', timeZone: 'UTC' },
  isAllDay: false,
  isCancelled: false,
  onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%7d' },
  responseStatus: { response: 'accepted' },
  attendees: [{ emailAddress: { address: 'khach@congty.example', name: 'Khách' } }, { emailAddress: { address: 'dong.nghiep@congty.example' } }],
  ...over,
});

describe('MicrosoftCalendarAdapter, events', () => {
  it('carries the series master id of an occurrence as its series, and none for a single event or an unusable id (#3542)', async () => {
    const { calls, fetchImpl } = microsoft({ [VIEW]: [{ body: { value: [graphEvent({ id: 'occ1', seriesMasterId: 'master1' }), graphEvent({ id: 'single' }), graphEvent({ id: 'empty', seriesMasterId: '' }), graphEvent({ id: 'num', seriesMasterId: 7 })] } }] });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect('events' in answer ? answer.events.map((e) => [e.id, e.series]) : answer).toEqual([['occ1', 'master1'], ['single', null], ['empty', null], ['num', null]]);
    expect(calls[0]?.url.searchParams.get('$select')).toContain('seriesMasterId');
  });

  it('asks Graph for the calendar view in UTC with the narrow field list and reads the events as the app keeps them', async () => {
    const { calls, fetchImpl } = microsoft({ [VIEW]: [{ body: { value: [graphEvent()] } }] });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect(answer).toEqual({
      events: [{ id: 'AAMkAGI2', title: 'Họp giao ban', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T05:00:00.000Z', timeZone: 'UTC', joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%7d', invitees: 2, attendeeEmails: ['dong.nghiep@congty.example', 'khach@congty.example'], series: null }],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.auth).toBe('Bearer eyJ.access-1');
    expect(calls[0]?.prefer).toContain('outlook.timezone="UTC"');
    const select = calls[0]?.url.searchParams.get('$select') ?? '';
    // `location` is selected solely to extract allowlisted Zoom, Meet or Teams join URLs in memory; no body, bodyPreview, organizer, attachment or extended property is asked for.
    expect(select.split(',').sort()).toEqual(['attendees', 'end', 'id', 'isAllDay', 'isCancelled', 'location', 'onlineMeeting', 'responseStatus', 'seriesMasterId', 'start', 'subject']);
    expect(select).not.toMatch(/body|organizer|attachments|extensions|bodyPreview/);
    expect(calls[0]?.url.searchParams.get('startDateTime')).toBe('2026-11-13T03:00:00.000Z');
    expect(calls[0]?.url.searchParams.get('endDateTime')).toBe('2026-11-21T03:00:00.000Z');
    expect(calls[0]?.url.searchParams.get('$expand')).toContain('ludyBookingEvent');
    // The token is in the header, never the address.
    expect(calls[0]?.url.href).not.toContain('eyJ.access-1');
  });

  it('extracts Ludy externalId from singleValueExtendedProperties when present and marks truncated when pages remain (#7086)', async () => {
    const extId = '0123456789abcdefghij';
    const { fetchImpl } = microsoft({
      [VIEW]: [
        {
          body: {
            value: [
              graphEvent({
                id: 'AAMkGraph1',
                singleValueExtendedProperties: [
                  { id: 'String {5d1b9d0c-2f6e-4a52-9b53-6c1f4a7e3b10} Name ludyBookingEvent', value: extId },
                ],
              }),
            ],
          },
        },
      ],
    });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect('events' in answer && answer.events[0]?.externalId).toBe(extId);
    expect('events' in answer && answer.truncated).toBeUndefined();

    const paged = microsoft({
      [VIEW]: [
        { body: { value: [graphEvent({ id: 'p1' })], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?$skip=1' } },
        { body: { value: [graphEvent({ id: 'p2' })], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?$skip=2' } },
        { body: { value: [graphEvent({ id: 'p3' })], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?$skip=3' } },
      ],
    });
    const truncatedAnswer = await new MicrosoftCalendarAdapter(APP, paged.fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect('events' in truncatedAnswer && truncatedAnswer.truncated).toBe(true);
  });

  it('keeps normalized attendee emails and excludes organizer, names, description, raw location or attachment', async () => {
    const { fetchImpl } = microsoft({
      [VIEW]: [
        {
          body: {
            value: [
              graphEvent({
                subject: 'Họp giao ban',
                organizer: { emailAddress: { address: 'chu.tri@congty.example', name: 'Chủ trì' } },
                attendees: [
                  { type: 'required', emailAddress: { address: 'A@X.example', name: 'Anh A' } },
                  { type: 'optional', emailAddress: { address: 'b@y.example' } },
                  { type: 'resource', emailAddress: { address: 'room@z.example', name: 'Room 1' } },
                ],
              }),
            ],
          },
        },
      ],
    });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect('events' in answer && answer.events).toHaveLength(1);
    expect('events' in answer && answer.events[0]?.attendeeEmails).toEqual(['a@x.example', 'b@y.example']);
    expect(JSON.stringify(answer)).not.toMatch(/chu\.tri@|Chủ trì|Anh A|room@z\.example|Room 1/);
    expect('events' in answer && answer.events[0]?.invitees).toBe(3);
  });

  it('keeps no attendee name, organizer, description, raw location or attachment in what it returns', async () => {
    const event = graphEvent({
      organizer: { emailAddress: { address: 'boss@congty.example' } },
      body: { content: 'PRIVATE DESCRIPTION', contentType: 'text' },
      bodyPreview: 'PRIVATE',
      hasAttachments: true,
      attachments: [{ name: 'secret.pdf' }],
      location: { displayName: 'Phòng họp kín' },
    });
    const kept = JSON.stringify(agendaEventOfGraph(event));
    expect(kept).not.toMatch(/PRIVATE|secret\.pdf|boss@|Khách|kín/);
    expect(Object.keys(agendaEventOfGraph(event) ?? {}).sort()).toEqual(['attendeeEmails', 'endsAt', 'id', 'invitees', 'joinUrl', 'series', 'startsAt', 'timeZone', 'title']);
    const withoutOnlineMeeting = agendaEventOfGraph({ ...event, onlineMeeting: null });
    expect(withoutOnlineMeeting?.joinUrl).toBeNull();
    expect(JSON.stringify(withoutOnlineMeeting)).not.toMatch(/Phòng họp kín|kín/);
  });

  it('extracts Zoom, Google Meet or Teams join links from location.displayName when onlineMeeting.joinUrl is missing, and gives onlineMeeting.joinUrl precedence (#3267)', async () => {
    // onlineMeeting.joinUrl wins over location.displayName when both are valid.
    const both = agendaEventOfGraph(graphEvent({ location: { displayName: 'https://meet.google.com/abc-defg-hij' } }));
    expect(both?.joinUrl).toBe('https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%7d');

    // When onlineMeeting is absent, null, or holds a non-allowlisted host, location.displayName is checked.
    expect(agendaEventOfGraph(graphEvent({ onlineMeeting: null, location: { displayName: 'https://us02web.zoom.us/j/123456' } }))?.joinUrl).toBe('https://us02web.zoom.us/j/123456');
    expect(agendaEventOfGraph(graphEvent({ onlineMeeting: undefined, location: { displayName: 'https://meet.google.com/abc-defg-hij' } }))?.joinUrl).toBe('https://meet.google.com/abc-defg-hij');
    expect(agendaEventOfGraph(graphEvent({ onlineMeeting: { joinUrl: 'https://evil.example/fake' }, location: { displayName: 'https://teams.live.com/meet/938475612' } }))?.joinUrl).toBe('https://teams.live.com/meet/938475612');

    // End-to-end through adapter.events() without leaking room text.
    const { fetchImpl } = microsoft({
      [VIEW]: [{ body: { value: [graphEvent({ onlineMeeting: null, location: { displayName: 'Phòng họp A - https://meet.google.com/abc-defg-hij' } })] } }],
    });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date('2026-11-13T03:00:00Z'), new Date('2026-11-21T03:00:00Z'));
    expect('events' in answer && answer.events[0]?.joinUrl).toBe('https://meet.google.com/abc-defg-hij');
    expect(JSON.stringify(answer)).not.toContain('Phòng họp A');
  });

  it('extracts clean allowlisted join URLs from location.displayName and drops raw text, http links and non-allowlisted hosts (#3267)', () => {
    // Bare URLs (including surrounding whitespace and case-insensitive scheme).
    expect(joinUrlFromLocation({ displayName: '  https://zoom.us/j/987654321?pwd=abc  ' })).toBe('https://zoom.us/j/987654321?pwd=abc');
    expect(joinUrlFromLocation({ displayName: 'https://us02web.zoom.us/j/123456' })).toBe('https://us02web.zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: 'https://meet.google.com/abc-defg-hij' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: 'HTTPS://MEET.GOOGLE.COM/abc-defg-hij' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%7d' })).toBe('https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=%7b%7d');

    // Mixed text and punctuation wrappers strip trailing punctuation and never keep surrounding room names or addresses.
    expect(joinUrlFromLocation({ displayName: 'Phòng họp A - https://meet.google.com/abc-defg-hij' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: '(https://us02web.zoom.us/j/123456)' })).toBe('https://us02web.zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: '<https://meet.google.com/abc-defg-hij>,' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: '[https://us02web.zoom.us/j/123456];' })).toBe('https://us02web.zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: '"https://meet.google.com/abc-defg-hij".' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: "'https://meet.google.com/abc-defg-hij'" })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: '“https://meet.google.com/abc-defg-hij”!' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: '‘https://us02web.zoom.us/j/123456’:' })).toBe('https://us02web.zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: 'https://meet.google.com/abc-defg-hij (Tầng 3, 123 Nguyễn Huệ)' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: 'Phòng họp A; https://us02web.zoom.us/j/123456' })).toBe('https://us02web.zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: 'https://meet.google.com/abc-defg-hij\tRoom A' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: 'https://meet.google.com/abc-defg-hij\u0000Room A' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: '\u200bhttps://meet.google.com/abc-defg-hij\u200b\ufeff' })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: 'https://zoom.us/j/123456\u200d(Phòng B)' })).toBe('https://zoom.us/j/123456');
    expect(joinUrlFromLocation({ displayName: 'https://evil.example.com/room https://meet.google.com/abc-defg-hij https://zoom.us/j/999' })).toBe('https://meet.google.com/abc-defg-hij');

    // Adversarial long trailing-punctuation input runs in linear time (no regex backtracking).
    const startMs = performance.now();
    expect(joinUrlFromLocation({ displayName: '.'.repeat(50_000) })).toBeNull();
    expect(joinUrlFromLocation({ displayName: `https://meet.google.com/abc-defg-hij${'.'.repeat(50_000)}` })).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlFromLocation({ displayName: `https://evil.example.com/${'.'.repeat(50_000)}` })).toBeNull();
    expect(performance.now() - startMs).toBeLessThan(100);

    // Plain addresses, http:// links, embedded credentials, non-allowlisted hosts, and other location fields return null.
    expect(joinUrlFromLocation({ displayName: 'Tầng 3, 123 Nguyễn Huệ' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'http://meet.google.com/abc-defg-hij' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'http://us02web.zoom.us/j/123456' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'https://evil.example.com/meet.google.com/abc-defg-hij' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'https://evil.example.com/?next=https://meet.google.com/abc-defg-hij' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'https://user:pass@zoom.us/j/123456' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 'https://zoom.us.evil.example/j/123456' })).toBeNull();
    expect(joinUrlFromLocation({ locationUri: 'https://meet.google.com/abc-defg-hij' })).toBeNull();
    expect(joinUrlFromLocation({ address: { street: 'https://meet.google.com/abc-defg-hij' } })).toBeNull();
    expect(joinUrlFromLocation({ displayName: '' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: '   ' })).toBeNull();
    expect(joinUrlFromLocation({ displayName: 123 })).toBeNull();
    expect(joinUrlFromLocation(null)).toBeNull();
    expect(joinUrlFromLocation(undefined)).toBeNull();
    expect(joinUrlFromLocation('https://meet.google.com/abc-defg-hij')).toBeNull();
    expect(joinUrlFromLocation(['https://meet.google.com/abc-defg-hij'])).toBeNull();
  });

  it('drops all-day, cancelled and declined events and ones without a usable time, and a join address that is not Teams, Zoom or Meet', () => {
    expect(agendaEventOfGraph(graphEvent({ isAllDay: true }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ isCancelled: true }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ responseStatus: { response: 'declined' } }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ start: { dateTime: 'not a time' } }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ end: { dateTime: '2026-11-14T03:00:00.0000000' } }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ id: '' }))).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ onlineMeeting: { joinUrl: 'https://evil.example/teams.microsoft.com' } }))?.joinUrl).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ onlineMeeting: null }))?.joinUrl).toBeNull();
    expect(agendaEventOfGraph(graphEvent({ attendees: undefined }))?.invitees).toBe(0);
    // A title the database can hold.
    expect(agendaEventOfGraph(graphEvent({ subject: `a\u0000${'x'.repeat(300)}` }))?.title).toHaveLength(200);
  });

  it('reads a time with no offset as UTC, and one with an offset as written', () => {
    expect(agendaEventOfGraph(graphEvent({ start: { dateTime: '2026-11-14T09:00:00.0000000' }, end: { dateTime: '2026-11-14T10:00:00.0000000' } }))?.startsAt).toBe('2026-11-14T09:00:00.000Z');
    expect(agendaEventOfGraph(graphEvent({ start: { dateTime: '2026-11-14T09:00:00+07:00' }, end: { dateTime: '2026-11-14T10:00:00+07:00' } }))?.startsAt).toBe('2026-11-14T02:00:00.000Z');
  });

  it('follows Graph\'s own next link up to three pages and stops at 500 events, and never follows another host', async () => {
    const many = (n: number, from: number) => Array.from({ length: n }, (_, i) => graphEvent({ id: `e${from + i}` }));
    const next = 'https://graph.microsoft.com/v1.0/me/calendarView?%24skiptoken=abc';
    const { calls, fetchImpl } = microsoft({
      [VIEW]: [
        { body: { value: many(250, 0), '@odata.nextLink': next } },
        { body: { value: many(250, 250), '@odata.nextLink': next } },
        { body: { value: many(50, 500), '@odata.nextLink': next } },
      ],
    });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).events(SECRET, new Date(), new Date());
    expect('events' in answer && answer.events).toHaveLength(500);
    expect(calls).toHaveLength(2);
    const evil = microsoft({ [VIEW]: [{ body: { value: many(2, 0), '@odata.nextLink': 'https://evil.example/steal?x=1' } }] });
    const kept = await new MicrosoftCalendarAdapter(APP, evil.fetchImpl).events(SECRET, new Date(), new Date());
    expect('events' in kept && kept.events).toHaveLength(2);
    expect(evil.calls).toHaveLength(1);
  });

  it('answers in the words the worker acts on: refused for a dead token, scope for a missing permission, failed for the rest', async () => {
    const run = async (status: number, body: unknown) => new MicrosoftCalendarAdapter(APP, microsoft({ [VIEW]: [{ status, body }] }).fetchImpl).events(SECRET, new Date(), new Date());
    expect(await run(401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token has expired.' } })).toEqual({ refused: 'invalid_token' });
    expect(await run(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } })).toEqual({ scope: true });
    expect(await run(429, { error: { code: 'TooManyRequests', message: 'x' } })).toEqual({ failed: 'TooManyRequests' });
    expect(await run(404, { error: { code: 'MailboxNotEnabledForRESTAPI', message: 'x' } })).toEqual({ failed: 'MailboxNotEnabledForRESTAPI' });
    expect(await new MicrosoftCalendarAdapter(APP).events('not json', new Date(), new Date())).toEqual({ refused: 'NO_ACCESS_TOKEN' });
    const net: Fetch = async () => {
      throw new Error('connection reset');
    };
    expect(await new MicrosoftCalendarAdapter(APP, net).events(SECRET, new Date(), new Date())).toEqual({ failed: 'NETWORK' });
  });

  it('names its two hosts and no other', async () => {
    const adapter = new MicrosoftCalendarAdapter(APP, microsoft({}).fetchImpl);
    expect(adapter.authorizeUrl({ state: 's', redirectUri: REDIRECT, codeChallenge: 'c' })).toMatch(/^https:\/\/login\.microsoftonline\.com\//);
    // A fetch to any other host is refused before it is made.
    const stray = new MicrosoftCalendarAdapter(APP, async () => new Response('{}'));
    const guarded = (stray as unknown as { fetch: Fetch }).fetch;
    await expect(guarded('https://evil.example/x')).rejects.toThrow(/host not allowed/);
    await expect(guarded('http://graph.microsoft.com/v1.0/me')).rejects.toThrow(/host not allowed/);
  });
});

describe('MicrosoftCalendarAdapter, busy times', () => {
  it('reads start, end and the availability flag only, and keeps the busy, tentative and out-of-office ones', async () => {
    const { calls, fetchImpl } = microsoft({
      [VIEW]: [
        {
          body: {
            value: [
              { start: { dateTime: '2026-11-14T04:00:00.0000000' }, end: { dateTime: '2026-11-14T05:00:00.0000000' }, showAs: 'busy', isCancelled: false },
              { start: { dateTime: '2026-11-14T06:00:00.0000000' }, end: { dateTime: '2026-11-14T07:00:00.0000000' }, showAs: 'free', isCancelled: false },
              { start: { dateTime: '2026-11-14T08:00:00.0000000' }, end: { dateTime: '2026-11-14T09:00:00.0000000' }, showAs: 'tentative', isCancelled: false },
              { start: { dateTime: '2026-11-14T10:00:00.0000000' }, end: { dateTime: '2026-11-14T11:00:00.0000000' }, showAs: 'oof', isCancelled: false },
              { start: { dateTime: '2026-11-14T12:00:00.0000000' }, end: { dateTime: '2026-11-14T13:00:00.0000000' }, showAs: 'workingElsewhere', isCancelled: false },
              { start: { dateTime: '2026-11-14T14:00:00.0000000' }, end: { dateTime: '2026-11-14T15:00:00.0000000' }, showAs: 'busy', isCancelled: true },
              { start: { dateTime: 'bad' }, end: { dateTime: '2026-11-14T15:00:00.0000000' }, showAs: 'busy' },
            ],
          },
        },
      ],
    });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).busy(SECRET, new Date('2026-11-14T00:00:00Z'), new Date('2026-11-15T00:00:00Z'));
    expect(answer).toEqual({
      busy: [
        { start: '2026-11-14T04:00:00.000Z', end: '2026-11-14T05:00:00.000Z' },
        { start: '2026-11-14T08:00:00.000Z', end: '2026-11-14T09:00:00.000Z' },
        { start: '2026-11-14T10:00:00.000Z', end: '2026-11-14T11:00:00.000Z' },
      ],
    });
    // The busy read never asks for a title, a location, an attendee or a join address.
    expect((calls[0]?.url.searchParams.get('$select') ?? '').split(',').sort()).toEqual(['end', 'isCancelled', 'showAs', 'start']);
    expect(calls[0]?.url.search).not.toMatch(/subject|attendees|onlineMeeting|location|body|organizer/);
  });

  it('fails, rather than answer a shorter list, when Graph points to a next page it will not be followed to', async () => {
    const body = (link: string) => ({ value: [{ start: { dateTime: '2026-11-14T04:00:00.0000000' }, end: { dateTime: '2026-11-14T05:00:00.0000000' }, showAs: 'busy' }], '@odata.nextLink': link });
    for (const link of ['https://evil.example/next', 'http://graph.microsoft.com/v1.0/me/calendarView?x=1', 'not a url']) {
      const { calls, fetchImpl } = microsoft({ [VIEW]: Array.from({ length: 40 }, () => ({ body: body(link) })) });
      expect(await new MicrosoftCalendarAdapter(APP, fetchImpl).busy(SECRET, new Date('2026-11-14T00:00:00Z'), new Date('2026-11-14T06:00:00Z'))).toEqual({ failed: 'TOO_MANY_EVENTS' });
      expect(calls.every((c) => c.url.host === 'graph.microsoft.com')).toBe(true);
    }
  });

  it('cuts a range that does not fit its pages in halves and reads each, and fails only for a day that still does not fit', async () => {
    const more = { value: [{ start: { dateTime: '2026-11-14T04:00:00.0000000' }, end: { dateTime: '2026-11-14T05:00:00.0000000' }, showAs: 'busy' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?%24skiptoken=abc' };
    const route = async (input: string) => {
      const url = new URL(input);
      const span = Date.parse(url.searchParams.get('endDateTime') ?? '') - Date.parse(url.searchParams.get('startDateTime') ?? '');
      // The 8 day read has too many events for its pages; each 4 day half fits.
      return span > 5 * 86_400_000 || url.searchParams.has('$skiptoken') ? more : { value: [{ start: { dateTime: '2026-11-14T08:00:00.0000000' }, end: { dateTime: '2026-11-14T09:00:00.0000000' }, showAs: 'busy' }] };
    };
    const fetchImpl: Fetch = async (input) => new Response(JSON.stringify(await route(input)), { headers: { 'content-type': 'application/json' } });
    const answer = await new MicrosoftCalendarAdapter(APP, fetchImpl).busy(SECRET, new Date('2026-11-14T00:00:00Z'), new Date('2026-11-22T00:00:00Z'));
    expect(answer).toEqual({ busy: [{ start: '2026-11-14T08:00:00.000Z', end: '2026-11-14T09:00:00.000Z' }, { start: '2026-11-14T08:00:00.000Z', end: '2026-11-14T09:00:00.000Z' }] });
  });

  it('fails, rather than answer a shorter list, when the calendar holds more events than the pages do', async () => {
    const page = { value: [{ start: { dateTime: '2026-11-14T04:00:00.0000000' }, end: { dateTime: '2026-11-14T05:00:00.0000000' }, showAs: 'busy' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?%24skiptoken=abc' };
    const urls: URL[] = [];
    const fetchImpl: Fetch = async (input) => (urls.push(new URL(input)), new Response(JSON.stringify(page), { headers: { 'content-type': 'application/json' } }));
    expect(await new MicrosoftCalendarAdapter(APP, fetchImpl).busy(SECRET, new Date('2026-11-14T00:00:00Z'), new Date('2026-11-17T00:00:00Z'))).toEqual({ failed: 'TOO_MANY_EVENTS' });
    const calls = urls.map((url) => ({ url }));
    // It was cut in halves down to a day and still did not fit: a failure, with every request on Graph.
    expect(calls.length).toBeGreaterThan(12);
    expect(calls.every((c) => c.url.host === 'graph.microsoft.com')).toBe(true);
    // The last page ends the list: nothing is missing.
    const done = microsoft({ [VIEW]: [...Array.from({ length: 11 }, () => ({ body: page })), { body: { value: [] } }] });
    expect('busy' in (await new MicrosoftCalendarAdapter(APP, done.fetchImpl).busy(SECRET, new Date(), new Date()))).toBe(true);
  });

  it('answers refused for a dead token and failed for the rest', async () => {
    const run = async (status: number, body: unknown) => new MicrosoftCalendarAdapter(APP, microsoft({ [VIEW]: [{ status, body }] }).fetchImpl).busy(SECRET, new Date(), new Date());
    expect(await run(401, { error: { code: 'InvalidAuthenticationToken' } })).toEqual({ refused: 'invalid_token' });
    expect(await run(503, { error: { code: 'ServiceNotAvailable' } })).toEqual({ failed: 'ServiceNotAvailable' });
    expect(await new MicrosoftCalendarAdapter(APP).busy('not json', new Date(), new Date())).toEqual({ refused: 'NO_ACCESS_TOKEN' });
  });
});

describe('MicrosoftCalendarAdapter, what it does not do', () => {
  it('says plainly that no grant was revoked at Microsoft', async () => {
    const adapter = new MicrosoftCalendarAdapter(APP);
    expect(await adapter.revoke(SECRET)).toEqual({ revoked: false, reason: 'no_provider_revoke' });
    expect(await adapter.revoke('not json')).toEqual({ revoked: false, reason: 'no_token' });
  });
});

// Write-back (C6c, #2125), against a scripted Graph: a stub of the events endpoint that keeps the events it is given, finds them by the extended property and answers as Graph does.
const EXT = 'k3m5q7s9u1b3d5f7h9j1l3n5p7r9t1v3x5z7a9c1e3g5i7k9m1o3';
const WRITE_SECRET = JSON.stringify({ accessToken: 'eyJ.access-w', refreshToken: 'M.refresh-w', calendarScope: MICROSOFT_CALENDAR_WRITE_SCOPE });
const BOOKING = { externalId: EXT, summary: 'Tư vấn: Nguyễn Lan', startsAt: '2026-11-14T04:00:00.000Z', endsAt: '2026-11-14T04:30:00.000Z' };

function graphStore() {
  const events = new Map<string, Record<string, unknown>>();
  const calls: Array<{ method: string; path: string; search: URLSearchParams; body: Record<string, unknown> | null; auth: string | null }> = [];
  let created = 0;
  const failWith: { next: { status: number; body: unknown } | null } = { next: null };
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, path: url.pathname, search: url.searchParams, body, auth: new Headers(init?.headers).get('authorization') });
    const reply = (status: number, answer: unknown) => new Response(answer === null ? null : JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } });
    if (failWith.next) {
      const f = failWith.next;
      failWith.next = null;
      return reply(f.status, f.body);
    }
    if (url.host !== 'graph.microsoft.com') throw new Error(`unexpected host ${url.host}`);
    if (method === 'GET' && url.pathname === '/v1.0/me/events') {
      const filter = url.searchParams.get('$filter') ?? '';
      const value = /ep\/value eq '([^']*)'/.exec(filter)?.[1];
      const found = [...events.entries()].filter(([, e]) => (e.singleValueExtendedProperties as Array<{ value: string }> | undefined)?.some((p) => p.value === value));
      return reply(200, { value: found.slice(0, 1).map(([id]) => ({ id })) });
    }
    if (method === 'POST' && url.pathname === '/v1.0/me/events') {
      created += 1;
      const id = `AAMkAD-${created}`;
      events.set(id, { ...body });
      return reply(201, { id });
    }
    const id = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    if (method === 'PATCH') {
      const had = events.get(id);
      if (!had) return reply(404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
      events.set(id, { ...had, ...body });
      return reply(200, { id });
    }
    if (method === 'DELETE') {
      if (!events.delete(id)) return reply(404, { error: { code: 'ErrorItemNotFound', message: 'gone' } });
      return reply(204, null);
    }
    throw new Error(`unexpected call ${method} ${url.pathname}`);
  };
  return { events, calls, fetchImpl, failWith };
}

describe('MicrosoftCalendarAdapter, the write permission in the secret (C6c)', () => {
  it('keeps the write permission through the exchange and every rotation, so a renewal never narrows the token to the read', async () => {
    const { calls, fetchImpl } = microsoft({ [TOKEN]: [goodToken({ scope: `openid profile email https://graph.microsoft.com/${MICROSOFT_CALENDAR_WRITE_SCOPE}` }), { body: { access_token: 'eyJ.access-5', refresh_token: 'M.refresh-5', expires_in: 3600 } }] });
    const adapter = new MicrosoftCalendarAdapter(APP, fetchImpl);
    const account = await adapter.exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: 'v' }, NOW.getTime());
    // The write permission covers the read: the connection carries both names.
    expect(account.scopes).toEqual(['openid', 'profile', 'email', MICROSOFT_CALENDAR_WRITE_SCOPE, MICROSOFT_CALENDAR_READ_SCOPE]);
    expect(microsoftCalendarSecretOf(account.secret)).toEqual({ accessToken: 'eyJ.access-2', refreshToken: 'M.refresh-2', calendarScope: MICROSOFT_CALENDAR_WRITE_SCOPE });
    // The code is traded with no scope named: naming the read would narrow a write grant.
    expect(calls[0]?.form).not.toHaveProperty('scope');
    const renewed = await adapter.refresh(account.secret);
    expect('secret' in renewed && microsoftCalendarSecretOf(renewed.secret)).toEqual({ accessToken: 'eyJ.access-5', refreshToken: 'M.refresh-5', calendarScope: MICROSOFT_CALENDAR_WRITE_SCOPE });
    expect(calls[1]?.form?.scope?.split(' ')).toEqual(['openid', 'profile', 'email', 'offline_access', MICROSOFT_CALENDAR_WRITE_SCOPE]);
  });

  it('keeps asking for the read alone for a connection that never opted in', async () => {
    const { calls, fetchImpl } = microsoft({ [TOKEN]: [{ body: { access_token: 'eyJ.access-6', refresh_token: 'M.refresh-6', expires_in: 3600 } }] });
    const renewed = await new MicrosoftCalendarAdapter(APP, fetchImpl).refresh(SECRET);
    expect('secret' in renewed && microsoftCalendarSecretOf(renewed.secret)).toEqual({ accessToken: 'eyJ.access-6', refreshToken: 'M.refresh-6' });
    expect(calls[0]?.form?.scope).toContain(MICROSOFT_CALENDAR_READ_SCOPE);
    expect(calls[0]?.form?.scope).not.toContain('ReadWrite');
  });
});

describe('MicrosoftCalendarAdapter, write-back of bookings (C6c)', () => {
  it('creates the event private and busy with no attendee, carries the kernel id as an extended property and a transaction id, and writes only through Graph', async () => {
    const graph = graphStore();
    const adapter = new MicrosoftCalendarAdapter(APP, graph.fetchImpl);
    expect(await adapter.writeEvent(WRITE_SECRET, BOOKING)).toEqual({ ok: true });
    expect(graph.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /v1.0/me/events', 'POST /v1.0/me/events']);
    const post = graph.calls[1];
    expect(post?.auth).toBe('Bearer eyJ.access-w');
    expect(post?.body).toEqual({
      subject: 'Tư vấn: Nguyễn Lan',
      start: { dateTime: '2026-11-14T04:00:00.000', timeZone: 'UTC' },
      end: { dateTime: '2026-11-14T04:30:00.000', timeZone: 'UTC' },
      showAs: 'busy',
      sensitivity: 'private',
      transactionId: EXT,
      singleValueExtendedProperties: [{ id: expect.stringMatching(/^String \{[0-9a-f-]{36}\} Name ludyBookingEvent$/), value: EXT }],
    });
    // No attendee, body, location or online meeting: the visitor's name is the only personal data, in the member's own calendar.
    expect(Object.keys(post?.body ?? {})).not.toEqual(expect.arrayContaining(['attendees', 'body', 'location', 'isOnlineMeeting']));
    expect(graph.calls[0]?.search.get('$filter')).toContain(`ep/value eq '${EXT}'`);
  });

  it('writes the same booking twice as one event: a repeat finds it and changes it, and a move is a change', async () => {
    const graph = graphStore();
    const adapter = new MicrosoftCalendarAdapter(APP, graph.fetchImpl);
    await adapter.writeEvent(WRITE_SECRET, BOOKING);
    expect(await adapter.writeEvent(WRITE_SECRET, { ...BOOKING, startsAt: '2026-11-14T06:00:00.000Z', endsAt: '2026-11-14T06:30:00.000Z' })).toEqual({ ok: true });
    expect(graph.events.size).toBe(1);
    const patch = graph.calls.find((c) => c.method === 'PATCH');
    expect(patch?.path).toBe('/v1.0/me/events/AAMkAD-1');
    expect(patch?.body).toEqual({ subject: 'Tư vấn: Nguyễn Lan', start: { dateTime: '2026-11-14T06:00:00.000', timeZone: 'UTC' }, end: { dateTime: '2026-11-14T06:30:00.000', timeZone: 'UTC' }, showAs: 'busy', sensitivity: 'private' });
    // A change carries neither the transaction id nor the property again.
    expect(patch?.body).not.toHaveProperty('transactionId');
    expect(patch?.body).not.toHaveProperty('singleValueExtendedProperties');
  });

  it('says an event the member deleted before the change is gone, and creates a missing one again when its booking is written', async () => {
    const graph = graphStore();
    const adapter = new MicrosoftCalendarAdapter(APP, graph.fetchImpl);
    await adapter.writeEvent(WRITE_SECRET, BOOKING);
    graph.events.clear();
    // The look finds nothing, so the booking is written as new.
    expect(await adapter.writeEvent(WRITE_SECRET, BOOKING)).toEqual({ ok: true });
    expect(graph.events.size).toBe(1);
    // Deleted between the look and the change: Graph answers 404 to the change.
    const racing = graphStore();
    const first = new MicrosoftCalendarAdapter(APP, racing.fetchImpl);
    await first.writeEvent(WRITE_SECRET, BOOKING);
    const original = racing.fetchImpl;
    const racy: Fetch = async (input, init) => {
      const answer = await original(input, init);
      if ((init?.method ?? 'GET') === 'GET') racing.events.clear();
      return answer;
    };
    expect(await new MicrosoftCalendarAdapter(APP, racy).writeEvent(WRITE_SECRET, BOOKING)).toEqual({ gone: true });
  });

  it('removes the event it finds by the kernel id, and counts one that is not there as gone', async () => {
    const graph = graphStore();
    const adapter = new MicrosoftCalendarAdapter(APP, graph.fetchImpl);
    await adapter.writeEvent(WRITE_SECRET, BOOKING);
    expect(await adapter.removeEvent(WRITE_SECRET, EXT)).toEqual({ ok: true });
    expect(graph.events.size).toBe(0);
    expect(graph.calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1.0/me/events/AAMkAD-1' });
    expect(await adapter.removeEvent(WRITE_SECRET, EXT)).toEqual({ gone: true });
  });

  it('answers in the words the worker acts on: refused for a dead token, scope for a refused write, transient for an outage or a limit, a plain failure for the rest', async () => {
    const run = async (status: number, body: unknown) => {
      const graph = graphStore();
      graph.failWith.next = { status, body };
      return new MicrosoftCalendarAdapter(APP, graph.fetchImpl).writeEvent(WRITE_SECRET, BOOKING);
    };
    expect(await run(401, { error: { code: 'InvalidAuthenticationToken', message: 'lan@x.example' } })).toEqual({ refused: 'invalid_token' });
    expect(await run(403, { error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } })).toEqual({ scope: true });
    expect(await run(429, { error: { code: 'ApplicationThrottled' } })).toEqual({ failed: 'ApplicationThrottled', transient: true, limited: true });
    expect(await run(503, { error: { code: 'ServiceNotAvailable' } })).toEqual({ failed: 'ServiceNotAvailable', transient: true });
    expect(await run(400, { error: { code: 'ErrorInvalidIdMalformed' } })).toEqual({ failed: 'ErrorInvalidIdMalformed' });
    // A transport failure says nothing about the event.
    const down: Fetch = async () => {
      throw new TypeError('fetch failed');
    };
    expect(await new MicrosoftCalendarAdapter(APP, down).writeEvent(WRITE_SECRET, BOOKING)).toEqual({ failed: 'NETWORK', transient: true });
    expect(await new MicrosoftCalendarAdapter(APP, down).removeEvent(WRITE_SECRET, EXT)).toEqual({ failed: 'NETWORK', transient: true });
  });

  it('refuses without a token, and an id that could change the query, before any call', async () => {
    const graph = graphStore();
    const adapter = new MicrosoftCalendarAdapter(APP, graph.fetchImpl);
    expect(await adapter.writeEvent('not json', BOOKING)).toEqual({ refused: 'NO_ACCESS_TOKEN' });
    expect(await adapter.removeEvent('not json', EXT)).toEqual({ refused: 'NO_ACCESS_TOKEN' });
    for (const bad of ["abc' or 1 eq 1 or '", 'a b c d e', 'x', '../../me']) {
      expect(await adapter.writeEvent(WRITE_SECRET, { ...BOOKING, externalId: bad })).toEqual({ failed: 'BAD_EVENT_ID' });
      expect(await adapter.removeEvent(WRITE_SECRET, bad)).toEqual({ failed: 'BAD_EVENT_ID' });
    }
    expect(graph.calls).toHaveLength(0);
  });

  it('puts no token or Microsoft word in a failure it returns, and calls only Graph\'s events endpoint', async () => {
    const graph = graphStore();
    graph.failWith.next = { status: 400, body: { error: { code: 'ErrorInvalidRequest', message: 'secret-reason-not-real lan@x.example' } } };
    const result = await new MicrosoftCalendarAdapter(APP, graph.fetchImpl).writeEvent(WRITE_SECRET, BOOKING);
    expect(JSON.stringify(result)).not.toMatch(/secret-reason|lan@x|eyJ\.access-w/);
    expect([...MICROSOFT_CALENDAR_HOSTS]).toEqual(['login.microsoftonline.com', 'graph.microsoft.com']);
    expect(graph.calls.every((c) => c.path.startsWith('/v1.0/me/events'))).toBe(true);
  });
});
