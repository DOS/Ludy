// SPDX-License-Identifier: AGPL-3.0-only
// Google Calendar free/busy against recorded answers (shapes from Google's Calendar API and OAuth docs); no live call.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorError, GOOGLE_CALENDAR_EVENTS_READ_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE, GOOGLE_CALENDAR_FREEBUSY_SCOPE, GoogleCalendarAdapter, agendaEventOf, googleCalendarSecretOf, joinUrlOf, titleOf, withCallSignal, type Fetch } from '../src/index.ts';

const APP = { clientId: '123456789-testclientid0001.apps.googleusercontent.com', clientSecret: 'test-google-secret-not-real' };
const SECRET = JSON.stringify({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' });
const REDIRECT = 'https://ludy.example/calendar/oauth/google_calendar/callback';

type RouteReply = { status?: number; body?: unknown; raw?: Response } | 'network' | ((init?: RequestInit) => Promise<Response>);

afterEach(() => {
  vi.restoreAllMocks();
});

function google(routes: Record<string, RouteReply[]>) {
  const calls: { route: string; body: unknown; auth: string | null; contentType: string | null; signal: AbortSignal | null }[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const route = `${init?.method ?? 'GET'} ${url.host}${url.pathname}`;
    const raw = init?.body;
    const headers = new Headers(init?.headers);
    calls.push({
      route,
      auth: headers.get('authorization'),
      contentType: headers.get('content-type'),
      signal: init?.signal ?? null,
      body: typeof raw === 'string' ? (headers.get('content-type')?.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : raw,
    });
    const answer = routes[route]?.shift() ?? { status: 500, body: { error: { code: 500, message: `no answer for ${route}`, status: 'INTERNAL' } } };
    if (answer === 'network') throw new Error(`network failure on ${route}`);
    if (typeof answer === 'function') return answer(init);
    if (answer.raw) return answer.raw;
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

describe('GoogleCalendarAdapter', () => {
  it('asks only for the free/busy scope and the email, offline, with PKCE', () => {
    const url = new URL(new GoogleCalendarAdapter(APP).authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: 'ch' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(['openid', 'email', GOOGLE_CALENDAR_FREEBUSY_SCOPE]);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('st');
  });

  it('asks for the events scope too only when the member opts in to write-back', () => {
    const url = new URL(new GoogleCalendarAdapter(APP).authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: 'ch', writeBack: true }));
    expect(url.searchParams.get('scope')?.split(' ')).toEqual(['openid', 'email', GOOGLE_CALENDAR_FREEBUSY_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE]);
  });

  it('refuses to start without both halves of the app', () => {
    expect(() => new GoogleCalendarAdapter({ clientId: '', clientSecret: 'x' })).toThrow();
    expect(() => new GoogleCalendarAdapter({ clientId: APP.clientId, clientSecret: '' })).toThrow();
  });

  it('connects the account whose email Google verified, with its tokens and expiry', async () => {
    const { fetchImpl, calls } = google({
      'POST oauth2.googleapis.com/token': [{ body: { access_token: 'ya29.token-1', refresh_token: '1//refresh-1', expires_in: 3599, scope: `openid email ${GOOGLE_CALENDAR_FREEBUSY_SCOPE}` } }],
      'GET www.googleapis.com/oauth2/v3/userinfo': [{ body: { email: 'Lan.Nguyen@Gmail.test', email_verified: true } }],
    });
    const now = Date.parse('2026-11-01T00:00:00Z');
    const account = await new GoogleCalendarAdapter(APP, fetchImpl).exchange({ code: 'code-1', redirectUri: REDIRECT, codeVerifier: 'v'.repeat(50) }, now);
    expect(account).toMatchObject({ externalAccount: 'lan.nguyen@gmail.test', displayName: 'lan.nguyen@gmail.test', expiresAt: new Date(now + 3599_000) });
    expect(googleCalendarSecretOf(account.secret)).toEqual({ accessToken: 'ya29.token-1', refreshToken: '1//refresh-1' });
    expect(calls[0]?.body).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', redirect_uri: REDIRECT, code_verifier: 'v'.repeat(50), client_id: APP.clientId });
    expect(calls[1]?.auth).toBe('Bearer ya29.token-1');
  });

  it('refuses a grant without the calendar permission, without a refresh token, or without a verified email', async () => {
    const exchange = (token: object, info: object = { email: 'a@b.test', email_verified: true }) =>
      new GoogleCalendarAdapter(APP, google({ 'POST oauth2.googleapis.com/token': [{ body: token }], 'GET www.googleapis.com/oauth2/v3/userinfo': [{ body: info }] }).fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null });
    await expect(exchange({ access_token: 'a', refresh_token: 'r', scope: 'openid email' })).rejects.toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
    await expect(exchange({ access_token: 'a', scope: `openid email ${GOOGLE_CALENDAR_FREEBUSY_SCOPE}` })).rejects.toBeInstanceOf(ConnectorError);
    await expect(exchange({ access_token: 'a', refresh_token: 'r', scope: GOOGLE_CALENDAR_FREEBUSY_SCOPE }, { email: 'a@b.test', email_verified: false })).rejects.toMatchObject({ kind: 'denied', code: 'NO_EMAIL' });
  });

  it('takes the grant away at Google when the connect refuses after Google issued tokens, and only then', async () => {
    const attempt = async (token: object, info: RouteReply = { body: { email: 'a@b.test', email_verified: true } }, revoke: RouteReply = { body: {} }) => {
      const fake = google({ 'POST oauth2.googleapis.com/token': [{ body: token }], 'GET www.googleapis.com/oauth2/v3/userinfo': [info], 'POST oauth2.googleapis.com/revoke': [revoke] });
      const failure = await new GoogleCalendarAdapter(APP, fake.fetchImpl).exchange({ code: 'secret-code', redirectUri: REDIRECT, codeVerifier: null }).catch((e: unknown) => e);
      const revokes = fake.calls.filter((c) => c.route === 'POST oauth2.googleapis.com/revoke');
      return { failure, routes: fake.calls.map((c) => c.route), revokes, revoked: revokes.map((c) => c.body) };
    };
    // The member unticked the calendar permission: userinfo is never called and the refresh token is revoked alone in the form.
    const noScope = await attempt({ access_token: 'a1', refresh_token: 'r1', scope: 'openid email' });
    expect(noScope.failure).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
    expect(noScope.routes).toEqual(['POST oauth2.googleapis.com/token', 'POST oauth2.googleapis.com/revoke']);
    expect(noScope.revoked).toEqual([{ token: 'r1' }]);
    expect(noScope.revokes[0]?.contentType).toBe('application/x-www-form-urlencoded');
    expect(noScope.revokes[0]?.signal).toBeInstanceOf(AbortSignal);
    // No refresh token came (absent or empty): the access token is what there is to revoke.
    for (const refresh of [undefined, '']) {
      const noRefresh = await attempt({ access_token: 'a2', ...(refresh === undefined ? {} : { refresh_token: refresh }), scope: `openid email ${GOOGLE_CALENDAR_FREEBUSY_SCOPE}` });
      expect(noRefresh.failure).toBeInstanceOf(ConnectorError);
      expect(noRefresh.revoked).toEqual([{ token: 'a2' }]);
    }
    // Missing or unverified email revokes the refresh token.
    for (const info of [{ email: 'a@b.test', email_verified: false }, { email: '', email_verified: true }, {}]) {
      const badEmail = await attempt({ access_token: 'a3', refresh_token: 'r3', scope: GOOGLE_CALENDAR_FREEBUSY_SCOPE }, { body: info });
      expect(badEmail.failure).toMatchObject({ kind: 'denied', code: 'NO_EMAIL' });
      expect(badEmail.revoked).toEqual([{ token: 'r3' }]);
    }
    // A userinfo failure (403, 500, network) revokes the refresh token and keeps the original refusal.
    for (const info of [{ status: 403, body: { error: { code: 403, message: 'denied' } } }, { status: 500, body: { error: { code: 500, message: 'server' } } }, 'network' as const]) {
      const profileFail = await attempt({ access_token: 'a4', refresh_token: 'r4', scope: GOOGLE_CALENDAR_FREEBUSY_SCOPE }, info);
      expect(profileFail.failure).toBeInstanceOf(ConnectorError);
      expect(profileFail.revoked).toEqual([{ token: 'r4' }]);
    }
    // A connect that works, and calls where Google issued no grant, revoke nothing.
    const worked = await attempt({ access_token: 'a5', refresh_token: 'r5', expires_in: 3599, scope: `openid email ${GOOGLE_CALENDAR_FREEBUSY_SCOPE}` });
    expect(worked.failure).toMatchObject({ externalAccount: 'a@b.test' });
    expect(worked.revoked).toEqual([]);
    for (const tokenReply of [
      { status: 400, body: { error: 'invalid_grant' } },
      { status: 503, body: { error: { code: 503, message: 'unavailable' } } },
      { body: { refresh_token: 'r6', scope: GOOGLE_CALENDAR_FREEBUSY_SCOPE } },
      { body: { access_token: '', refresh_token: 'r6', scope: GOOGLE_CALENDAR_FREEBUSY_SCOPE } },
      'network' as const,
    ]) {
      const fake = google({ 'POST oauth2.googleapis.com/token': [tokenReply] });
      await new GoogleCalendarAdapter(APP, fake.fetchImpl).exchange({ code: 'secret-code', redirectUri: REDIRECT, codeVerifier: null }).catch(() => undefined);
      expect(fake.calls.map((c) => c.route)).toEqual(['POST oauth2.googleapis.com/token']);
    }
  });

  it('keeps the original refusal, never parses the revoke body, uses a 5 s timeout, and leaks nothing when revoke fails', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const unparsed = new Response('google-revoke-body-leak-r4', { status: 502 });
    const jsonSpy = vi.spyOn(unparsed, 'json');
    const textSpy = vi.spyOn(unparsed, 'text');
    const arrayBufferSpy = vi.spyOn(unparsed, 'arrayBuffer');
    const cancelSpy = vi.spyOn(unparsed.body!, 'cancel');
    const failures: RouteReply[] = [
      { status: 500, body: { error: 'server', leak: 'r4' } },
      { status: 400, body: { error: 'invalid_token' } },
      { raw: unparsed },
      'network',
      async () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
    ];
    for (const revoke of failures) {
      const fake = google({
        'POST oauth2.googleapis.com/token': [{ body: { access_token: 'a4', refresh_token: 'r4', scope: 'openid email' } }],
        'POST oauth2.googleapis.com/revoke': [revoke],
      });
      const failure = await new GoogleCalendarAdapter(APP, fake.fetchImpl).exchange({ code: 'secret-code', redirectUri: REDIRECT, codeVerifier: null }).catch((e: unknown) => e);
      expect(failure).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
      const msg = (failure as Error).message;
      for (const secret of ['secret-code', 'a4', 'r4', APP.clientSecret, 'google-revoke-body-leak']) expect(msg).not.toContain(secret);
      expect(fake.calls.filter((c) => c.route === 'POST oauth2.googleapis.com/revoke').map((c) => c.body)).toEqual([{ token: 'r4' }]);
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(textSpy).not.toHaveBeenCalled();
    expect(arrayBufferSpy).not.toHaveBeenCalled();
    expect(timeoutSpy).toHaveBeenCalledWith(5_000);
  });

  it('skips revoke when the call signal is already aborted, and aborts an in-flight revoke cleanly', async () => {
    const abortDuringProfile = new AbortController();
    const skipped = google({
      'POST oauth2.googleapis.com/token': [{ body: { access_token: 'a1', refresh_token: 'r1', scope: `openid email ${GOOGLE_CALENDAR_FREEBUSY_SCOPE}` } }],
      'GET www.googleapis.com/oauth2/v3/userinfo': [async () => {
        abortDuringProfile.abort();
        throw new DOMException('Aborted', 'AbortError');
      }],
    });
    const profileFailure = await withCallSignal(abortDuringProfile.signal, () =>
      new GoogleCalendarAdapter(APP, skipped.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null }),
    ).catch((e: unknown) => e);
    expect(profileFailure).toBeInstanceOf(ConnectorError);
    expect(skipped.calls.map((c) => c.route)).toEqual(['POST oauth2.googleapis.com/token', 'GET www.googleapis.com/oauth2/v3/userinfo']);

    const abortDuringRevoke = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const hanging = google({
      'POST oauth2.googleapis.com/token': [{ body: { access_token: 'a2', refresh_token: 'r2', scope: 'openid email' } }],
      'POST oauth2.googleapis.com/revoke': [async (init) => {
        seenSignal = init?.signal ?? undefined;
        queueMicrotask(() => abortDuringRevoke.abort());
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }],
    });
    const revokeFailure = await withCallSignal(abortDuringRevoke.signal, () =>
      new GoogleCalendarAdapter(APP, hanging.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null }),
    ).catch((e: unknown) => e);
    expect(revokeFailure).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('maps a refused code to invalid_grant without putting the code or a token in the error', async () => {
    const { fetchImpl } = google({ 'POST oauth2.googleapis.com/token': [{ status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } }] });
    const failure = await new GoogleCalendarAdapter(APP, fetchImpl).exchange({ code: 'secret-code', redirectUri: REDIRECT, codeVerifier: null }).catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: 'invalid_grant' });
    expect(String((failure as Error).message)).not.toContain('secret-code');
  });

  it('renews the access token and keeps the refresh token unless Google rotates it; a revoked grant is refused', async () => {
    const { fetchImpl, calls } = google({
      'POST oauth2.googleapis.com/token': [
        { body: { access_token: 'ya29.token-2', expires_in: 3599 } },
        { body: { access_token: 'ya29.token-3', refresh_token: '1//refresh-2', expires_in: 3599 } },
        { status: 400, body: { error: 'invalid_grant' } },
        { status: 503, body: { error: { code: 503, message: 'unavailable', status: 'UNAVAILABLE' } } },
      ],
    });
    const adapter = new GoogleCalendarAdapter(APP, fetchImpl);
    const first = await adapter.refresh(SECRET);
    expect('secret' in first && googleCalendarSecretOf(first.secret)).toEqual({ accessToken: 'ya29.token-2', refreshToken: '1//refresh-1' });
    const second = await adapter.refresh(SECRET);
    expect('secret' in second && googleCalendarSecretOf(second.secret)).toEqual({ accessToken: 'ya29.token-3', refreshToken: '1//refresh-2' });
    expect(await adapter.refresh(SECRET)).toEqual({ refused: 'invalid_grant' });
    expect(await adapter.refresh(SECRET)).toEqual({ failed: 'UNAVAILABLE' });
    expect(await adapter.refresh('not json')).toEqual({ refused: 'NO_REFRESH_TOKEN' });
    expect(calls[0]?.body).toMatchObject({ grant_type: 'refresh_token', refresh_token: '1//refresh-1' });
  });

  it('asks free/busy for the primary calendar and keeps only start and end', async () => {
    const { fetchImpl, calls } = google({
      'POST www.googleapis.com/calendar/v3/freeBusy': [
        {
          body: {
            calendars: {
              primary: {
                busy: [
                  { start: '2026-11-03T02:00:00Z', end: '2026-11-03T03:30:00Z', summary: 'must never be read' },
                  { start: 'garbage', end: '2026-11-03T05:00:00Z' },
                  { start: '2026-11-03T06:00:00Z', end: '2026-11-03T06:00:00Z' },
                ],
              },
            },
          },
        },
      ],
    });
    const from = new Date('2026-11-03T00:00:00Z');
    const to = new Date('2027-01-02T00:00:00Z');
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).busy(SECRET, from, to);
    expect(answer).toEqual({ busy: [{ start: '2026-11-03T02:00:00.000Z', end: '2026-11-03T03:30:00.000Z' }] });
    expect(calls[0]?.body).toEqual({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] });
    expect(calls[0]?.auth).toBe('Bearer ya29.token-1');
  });

  it('reports a dead token as refused and anything else as a passing failure', async () => {
    const run = (route: { status?: number; body: unknown }) => new GoogleCalendarAdapter(APP, google({ 'POST www.googleapis.com/calendar/v3/freeBusy': [route] }).fetchImpl).busy(SECRET, new Date(0), new Date(1000));
    expect(await run({ status: 401, body: { error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } } })).toEqual({ refused: 'invalid_token' });
    expect(await run({ status: 403, body: { error: { code: 403, message: 'quota', errors: [{ reason: 'rateLimitExceeded' }] } } })).toEqual({ failed: 'rateLimitExceeded' });
    expect(await run({ body: { calendars: { primary: { errors: [{ reason: 'notFound' }] } } } })).toEqual({ failed: 'NO_FREEBUSY' });
    expect(await run({ body: {} })).toEqual({ failed: 'NO_FREEBUSY' });
  });

  it('revokes the whole grant with the refresh token, and counts a grant Google no longer knows as revoked', async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const { fetchImpl, calls } = google({
      'POST oauth2.googleapis.com/revoke': [{ body: {} }, { status: 400, body: { error: 'invalid_token', error_description: 'Token expired or revoked' } }, { status: 503, body: { error: 'backendError' } }, { status: 400, body: { error: 'invalid_request' } }],
    });
    const adapter = new GoogleCalendarAdapter(APP, fetchImpl);
    expect(await adapter.revoke(SECRET)).toEqual({ revoked: true });
    expect(calls[0]?.body).toEqual({ token: '1//refresh-1' });
    expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    expect(await adapter.revoke(SECRET)).toEqual({ revoked: true });
    expect(await adapter.revoke(SECRET)).toEqual({ failed: 'backendError' });
    expect(await adapter.revoke(SECRET)).toEqual({ failed: 'invalid_request' });
    // A secret with no token has nothing to revoke, and says so instead of reporting a revoke it did not make.
    expect(await adapter.revoke('not json')).toEqual({ revoked: false, reason: 'no_token' });
    expect(calls).toHaveLength(4);
  });

  it('answers a revoke it could not make as a passing failure', async () => {
    const down: Fetch = async () => {
      throw new Error('connection reset');
    };
    expect(await new GoogleCalendarAdapter(APP, down).revoke(SECRET)).toEqual({ failed: 'NETWORK' });
  });

  const EVENT = { externalId: 'abcde0123456789abcde0123456789abcde01234567890123456', summary: 'Tư vấn: Lan', startsAt: '2026-11-04T02:00:00.000Z', endsAt: '2026-11-04T03:00:00.000Z' };
  const EVENTS = 'POST www.googleapis.com/calendar/v3/calendars/primary/events';
  const ONE = `PATCH www.googleapis.com/calendar/v3/calendars/primary/events/${EVENT.externalId}`;

  it('inserts an event under the id the kernel chose, with the title and the instants and nothing else of the booking', async () => {
    const { fetchImpl, calls } = google({ [EVENTS]: [{ body: { id: EVENT.externalId } }] });
    expect(await new GoogleCalendarAdapter(APP, fetchImpl).writeEvent(SECRET, EVENT)).toEqual({ ok: true });
    expect(calls[0]?.body).toEqual({ id: EVENT.externalId, summary: 'Tư vấn: Lan', visibility: 'private', transparency: 'opaque', start: { dateTime: EVENT.startsAt, timeZone: 'UTC' }, end: { dateTime: EVENT.endsAt, timeZone: 'UTC' } });
    expect(calls[0]?.auth).toBe('Bearer ya29.token-1');
  });

  it('changes and confirms an event Google already has (a retry, a move, a deleted one), and says gone when it is gone for good', async () => {
    const exists = { status: 409, body: { error: { code: 409, message: 'The requested identifier already exists.', errors: [{ reason: 'duplicate' }] } } };
    const { fetchImpl, calls } = google({ [EVENTS]: [exists, exists], [ONE]: [{ body: {} }, { status: 404, body: { error: { code: 404, message: 'Not Found' } } }] });
    const adapter = new GoogleCalendarAdapter(APP, fetchImpl);
    expect(await adapter.writeEvent(SECRET, EVENT)).toEqual({ ok: true });
    expect(calls[1]?.body).toMatchObject({
      summary: 'Tư vấn: Lan',
      visibility: 'private',
      transparency: 'opaque',
      start: { dateTime: EVENT.startsAt, timeZone: 'UTC', date: null },
      end: { dateTime: EVENT.endsAt, timeZone: 'UTC', date: null },
      status: 'confirmed',
    });
    expect(await adapter.writeEvent(SECRET, EVENT)).toEqual({ gone: true });
  });

  it('writes all-day events as date-only on insert and clears opposite start/end fields on 409 PATCH transitions (#13257)', async () => {
    const ALL_DAY = {
      externalId: EVENT.externalId,
      summary: 'Nghỉ phép nhóm',
      startsAt: '2026-11-03T17:00:00.000Z',
      endsAt: '2026-11-04T17:00:00.000Z',
      allDay: true,
      timeZone: 'Asia/Ho_Chi_Minh',
    };
    const exists = { status: 409, body: { error: { code: 409, message: 'duplicate' } } };
    const { fetchImpl, calls } = google({
      [EVENTS]: [{ body: { id: ALL_DAY.externalId } }, exists, exists],
      [ONE]: [{ body: {} }, { body: {} }],
    });
    const adapter = new GoogleCalendarAdapter(APP, fetchImpl);

    // Fresh insert sends clean date-only start/end
    expect(await adapter.writeEvent(SECRET, ALL_DAY)).toEqual({ ok: true });
    expect(calls[0]?.body).toEqual({
      id: ALL_DAY.externalId,
      summary: 'Nghỉ phép nhóm',
      visibility: 'private',
      transparency: 'opaque',
      start: { date: '2026-11-04' },
      end: { date: '2026-11-05' },
    });

    // Timed -> All-day 409 PATCH explicitly nulls dateTime/timeZone so Google does not return 400
    expect(await adapter.writeEvent(SECRET, ALL_DAY)).toEqual({ ok: true });
    expect(calls[2]?.body).toEqual({
      summary: 'Nghỉ phép nhóm',
      visibility: 'private',
      transparency: 'opaque',
      start: { date: '2026-11-04', dateTime: null, timeZone: null },
      end: { date: '2026-11-05', dateTime: null, timeZone: null },
      status: 'confirmed',
    });

    // All-day -> Timed 409 PATCH explicitly nulls date so Google does not return 400
    expect(await adapter.writeEvent(SECRET, EVENT)).toEqual({ ok: true });
    expect(calls[4]?.body).toEqual({
      summary: 'Tư vấn: Lan',
      visibility: 'private',
      transparency: 'opaque',
      start: { dateTime: EVENT.startsAt, timeZone: 'UTC', date: null },
      end: { dateTime: EVENT.endsAt, timeZone: 'UTC', date: null },
      status: 'confirmed',
    });
  });

  it('answers a refused token, a missing permission and a passing failure as what the worker acts on', async () => {
    const run = (answer: { status: number; body: unknown }) => new GoogleCalendarAdapter(APP, google({ [EVENTS]: [answer] }).fetchImpl).writeEvent(SECRET, EVENT);
    expect(await run({ status: 401, body: { error: { code: 401, message: 'Invalid Credentials' } } })).toEqual({ refused: 'invalid_token' });
    expect(await run({ status: 403, body: { error: { code: 403, message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } } })).toEqual({ scope: true });
    // A limit or a server error says nothing about the event: marked transient (with limited for rate/quota). A refusal specific to the event is not.
    expect(await run({ status: 403, body: { error: { code: 403, message: 'quota', errors: [{ reason: 'rateLimitExceeded' }] } } })).toEqual({ failed: 'rateLimitExceeded', transient: true, limited: true });
    expect(await run({ status: 503, body: { error: { code: 503, message: 'x', status: 'UNAVAILABLE' } } })).toEqual({ failed: 'UNAVAILABLE', transient: true });
    expect(await run({ status: 429, body: { error: { code: 429, message: 'x' } } })).toEqual({ failed: '429', transient: true, limited: true });
    expect(await run({ status: 400, body: { error: { code: 400, message: 'x', errors: [{ reason: 'invalid' }] } } })).toEqual({ failed: 'invalid' });
    expect(await new GoogleCalendarAdapter(APP, google({}).fetchImpl).writeEvent('not json', EVENT)).toEqual({ refused: 'NO_ACCESS_TOKEN' });
  });

  it('deletes an event, and an event that is not there is as good', async () => {
    const del = `DELETE www.googleapis.com/calendar/v3/calendars/primary/events/${EVENT.externalId}`;
    const { fetchImpl, calls } = google({ [del]: [{ body: {} }, { status: 410, body: { error: { code: 410, message: 'Resource has been deleted' } } }, { status: 401, body: { error: { code: 401, message: 'x' } } }, { status: 500, body: { error: { code: 500, message: 'x' } } }] });
    const adapter = new GoogleCalendarAdapter(APP, fetchImpl);
    expect(await adapter.removeEvent(SECRET, EVENT.externalId)).toEqual({ ok: true });
    expect(await adapter.removeEvent(SECRET, EVENT.externalId)).toEqual({ gone: true });
    expect(await adapter.removeEvent(SECRET, EVENT.externalId)).toEqual({ refused: 'invalid_token' });
    expect(await adapter.removeEvent(SECRET, EVENT.externalId)).toEqual({ failed: '500', transient: true });
    expect(calls).toHaveLength(4);
  });

  it('talks only to Google, over https, and follows no redirect', async () => {
    let called = '';
    const hostile: Fetch = async (input) => {
      called = input;
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    };
    const answer = await new GoogleCalendarAdapter(APP, hostile).busy(SECRET, new Date(0), new Date(1000));
    expect(called).toBe('https://www.googleapis.com/calendar/v3/freeBusy');
    expect(answer).toMatchObject({ failed: expect.any(String) });
  });
});

describe('GoogleCalendarAdapter, the member\'s own meetings (B1, #3165)', () => {
  it('makes a title the database can hold: no NUL, no lone surrogate, no pair cut in half at 200', () => {
    expect(titleOf('Họp\u0000 giao ban')).toBe('Họp giao ban');
    expect(titleOf('a\uD83Db')).toBe('a\uFFFDb');
    expect(titleOf('\uDE00')).toBe('\uFFFD');
    // An emoji (two units) that would straddle the cut is dropped whole.
    const edge = `${'x'.repeat(199)}😀`;
    expect(titleOf(edge)).toBe('x'.repeat(199));
    expect(titleOf(`${'x'.repeat(198)}😀`)).toBe(`${'x'.repeat(198)}😀`);
    expect(JSON.parse(JSON.stringify(titleOf(edge)))).toBe('x'.repeat(199));
    expect(titleOf(42)).toBe('');
    expect(titleOf('Họp với khách A')).toBe('Họp với khách A');
  });

  const EVENTS = 'GET www.googleapis.com/calendar/v3/calendars/primary/events';
  const FROM = new Date('2026-11-13T00:00:00Z');
  const TO = new Date('2026-11-21T00:00:00Z');
  const timed = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    status: 'confirmed',
    summary: `Họp ${id}`,
    start: { dateTime: '2026-11-14T09:00:00+07:00', timeZone: 'Asia/Ho_Chi_Minh' },
    end: { dateTime: '2026-11-14T10:00:00+07:00' },
    ...over,
  });

  it('asks for the events-read scope next to free/busy only when the member turns the read on, and for neither the write scope nor anything else', () => {
    const url = (input: object) => new URL(new GoogleCalendarAdapter(APP).authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: 'ch', ...input }));
    expect(url({ readEvents: true }).searchParams.get('scope')?.split(' ')).toEqual(['openid', 'email', GOOGLE_CALENDAR_FREEBUSY_SCOPE, GOOGLE_CALENDAR_EVENTS_READ_SCOPE]);
    expect(url({ readEvents: true, writeBack: true }).searchParams.get('scope')?.split(' ')).toEqual(['openid', 'email', GOOGLE_CALENDAR_FREEBUSY_SCOPE, GOOGLE_CALENDAR_EVENTS_SCOPE, GOOGLE_CALENDAR_EVENTS_READ_SCOPE]);
    expect(url({}).searchParams.get('scope')?.split(' ')).not.toContain(GOOGLE_CALENDAR_EVENTS_READ_SCOPE);
    expect(GOOGLE_CALENDAR_EVENTS_READ_SCOPE).toBe('https://www.googleapis.com/auth/calendar.events.owned.readonly');
  });

  it('reads the primary calendar in time order with the events unfolded, asking for no address, description, attachment or location', async () => {
    const { fetchImpl, calls } = google({ [EVENTS]: [{ body: { items: [timed('a')] } }] });
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    expect(answer).toEqual({ events: [{ id: 'a', title: 'Họp a', startsAt: '2026-11-14T02:00:00.000Z', endsAt: '2026-11-14T03:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh', joinUrl: null, invitees: 0, series: null, attendeeEmails: [], allDay: false, rsvpStatus: 'accepted' }] });
    expect(calls[0]?.auth).toBe('Bearer ya29.token-1');
  });

  it('carries the recurring event id of an occurrence as its series, and none for a single event or an unusable id (#3542)', async () => {
    const { fetchImpl } = google({ [EVENTS]: [{ body: { items: [timed('a_20261114T020000Z', { recurringEventId: 'a' }), timed('b'), timed('c', { recurringEventId: '' }), timed('d', { recurringEventId: 42 }), timed('e', { recurringEventId: 'x'.repeat(1025) })] } }] });
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    expect('events' in answer ? answer.events.map((e) => [e.id, e.series]) : answer).toEqual([['a_20261114T020000Z', 'a'], ['b', null], ['c', null], ['d', null], ['e', null]]);
  });

  it('sends a field mask that names attendee emails only (no displayName, description, attachment, location or organizer)', async () => {
    const seen: URL[] = [];
    const fetchImpl: Fetch = async (input) => {
      seen.push(new URL(input));
      return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    const q = seen[0]?.searchParams;
    expect(q?.get('singleEvents')).toBe('true');
    expect(q?.get('orderBy')).toBe('startTime');
    expect(q?.get('timeMin')).toBe(FROM.toISOString());
    expect(q?.get('timeMax')).toBe(TO.toISOString());
    const fields = q?.get('fields') ?? '';
    for (const forbidden of ['displayName', 'description', 'attachments', 'location', 'organizer', 'creator', 'htmlLink']) expect(fields, forbidden).not.toContain(forbidden);
    expect(fields).toBe(
      'nextPageToken,timeZone,items(id,status,eventType,summary,recurringEventId,start,end,hangoutLink,conferenceData(entryPoints(entryPointType,uri)),attendees(email,self,responseStatus,optional,resource))',
    );
    expect(q?.getAll('eventTypes')).toEqual(['default', 'focusTime', 'outOfOffice', 'fromGmail']);
  });

  it('keeps a timed event, extracts case-folded non-self attendee emails, counts invitees, and keeps Meet, Zoom or Teams address only', async () => {
    const meet = timed('m', {
      hangoutLink: 'https://meet.google.com/abc-defg-hij',
      attendees: [
        { email: 'Me@Company.Test', self: true, responseStatus: 'accepted' },
        { email: ' Khach@Example.Test ', responseStatus: 'needsAction' },
        { email: 'khach@example.test', optional: true },
        { email: 'room@resource.test', resource: true },
      ],
    });
    const zoom = timed('z', { conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+84123' }, { entryPointType: 'video', uri: 'https://us02web.zoom.us/j/123456789?pwd=abc' }] } });
    const odd = timed('o', { hangoutLink: 'https://evil.example/meet.google.com', conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'http://zoom.us/j/1' }] } });
    const { fetchImpl } = google({ [EVENTS]: [{ body: { items: [meet, zoom, odd] } }] });
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    expect('events' in answer && answer.events.map((e) => [e.id, e.joinUrl, e.invitees, e.attendeeEmails])).toEqual([
      ['m', 'https://meet.google.com/abc-defg-hij', 4, ['khach@example.test']],
      ['z', 'https://us02web.zoom.us/j/123456789?pwd=abc', 0, []],
      ['o', null, 0, []],
    ]);
  });

  it('keeps all-day events and RSVP statuses while dropping cancelled or invalid events (#13243)', () => {
    expect(agendaEventOf({ id: 'd', summary: 'Nghỉ lễ', start: { date: '2026-11-14' }, end: { date: '2026-11-15' } })).toMatchObject({
      id: 'd',
      title: 'Nghỉ lễ',
      startsAt: '2026-11-14T00:00:00.000Z',
      endsAt: '2026-11-15T00:00:00.000Z',
      allDay: true,
      rsvpStatus: 'accepted',
    });
    expect(agendaEventOf({ id: 'd-bad', summary: 'Bad date', start: { date: '2026-02-30' }, end: { date: '2026-03-01' } })).toBeNull();
    expect(agendaEventOf(timed('c', { status: 'cancelled' }))).toBeNull();
    expect(agendaEventOf(timed('x', { attendees: [{ self: true, responseStatus: 'declined' }] }))).toMatchObject({ id: 'x', rsvpStatus: 'declined', allDay: false });
    expect(agendaEventOf(timed('t', { attendees: [{ self: true, responseStatus: 'tentative' }] }))).toMatchObject({ id: 't', rsvpStatus: 'tentative' });
    expect(agendaEventOf(timed('n', { attendees: [{ self: true, responseStatus: 'needsAction' }] }))).toMatchObject({ id: 'n', rsvpStatus: 'needs_action' });
    expect(agendaEventOf(timed('y', { attendees: [{ self: false, responseStatus: 'declined' }] }))).toMatchObject({ id: 'y', rsvpStatus: 'accepted' });
    expect(agendaEventOf(timed('', {}))).toBeNull();
    expect(agendaEventOf({ ...timed('e'), end: { dateTime: '2026-11-14T08:00:00+07:00' } })).toBeNull();
    expect(agendaEventOf({ ...timed('f'), start: { dateTime: 'not a time' } })).toBeNull();
    expect(agendaEventOf({ ...timed('g'), end: { dateTime: '2026-12-31T10:00:00+07:00' } })).toBeNull();
    expect(agendaEventOf(timed('h', { summary: 'x'.repeat(500) }))?.title).toHaveLength(200);
    expect(agendaEventOf(timed('wl', { eventType: 'workingLocation', start: { date: '2026-11-14' }, end: { date: '2026-11-15' } }))).toBeNull();
    expect(agendaEventOf(timed('bd', { eventType: 'birthday', start: { date: '2026-11-14' }, end: { date: '2026-11-15' } }))).toBeNull();
    expect(agendaEventOf({ id: 'ad-tz', status: 'confirmed', summary: 'Offsite', start: { date: '2026-11-14' }, end: { date: '2026-11-15' } }, 'Asia/Ho_Chi_Minh')?.timeZone).toBe('Asia/Ho_Chi_Minh');
    expect(agendaEventOf(timed('i', { summary: undefined }))?.title).toBe('');
  });

  it('reads three pages at most, drops a repeated id and cuts at 500 (#13243)', async () => {
    const page = (ids: string[], next?: string) => ({ body: { items: ids.map((id) => timed(id)), ...(next ? { nextPageToken: next } : {}) } });
    const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `e${from + i}`);
    const { fetchImpl, calls } = google({ [EVENTS]: [page(ids(0, 250), 'p2'), page(ids(240, 250), 'p3'), page(ids(480, 50), 'p4')] });
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    expect(calls).toHaveLength(3);
    expect('events' in answer && answer.events.length).toBe(500);
    expect('events' in answer && new Set(answer.events.map((e) => e.id)).size).toBe(500);
    expect('events' in answer && answer.truncated).toBe(true);

    // Two complete pages with no trailing nextPageToken and fewer than 500 events are not truncated.
    const twoComplete = google({ [EVENTS]: [page(ids(0, 10), 'p2'), page(ids(10, 5))] });
    const completeAnswer = await new GoogleCalendarAdapter(APP, twoComplete.fetchImpl).events(SECRET, FROM, TO);
    expect('events' in completeAnswer && completeAnswer.events.length).toBe(15);
    expect('events' in completeAnswer && completeAnswer.truncated).toBeUndefined();
  });

  it('says a refused token, a missing permission and any other failure in fixed words', async () => {
    const run = (route: { status?: number; body: unknown }) => new GoogleCalendarAdapter(APP, google({ [EVENTS]: [route] }).fetchImpl).events(SECRET, FROM, TO);
    expect(await run({ status: 401, body: { error: { code: 401, message: 'Invalid Credentials', status: 'UNAUTHENTICATED' } } })).toEqual({ refused: 'invalid_token' });
    expect(await run({ status: 403, body: { error: { code: 403, message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } } })).toEqual({ scope: true });
    expect(await run({ status: 429, body: { error: { code: 429, message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] } } })).toEqual({ failed: 'rateLimitExceeded' });
    expect(await new GoogleCalendarAdapter(APP, async () => { throw new Error('socket hang up'); }).events(SECRET, FROM, TO)).toEqual({ failed: 'NETWORK' });
    expect(await new GoogleCalendarAdapter(APP).events('not json', FROM, TO)).toEqual({ refused: 'NO_ACCESS_TOKEN' });
  });

  it('ignores a hostile answer: items that are not objects, odd types and a missing list', async () => {
    const { fetchImpl } = google({ [EVENTS]: [{ body: { items: [null, 7, 'x', [], { id: 5 }, timed('ok')] } }] });
    const answer = await new GoogleCalendarAdapter(APP, fetchImpl).events(SECRET, FROM, TO);
    expect('events' in answer && answer.events.map((e) => e.id)).toEqual(['ok']);
    expect(await new GoogleCalendarAdapter(APP, google({ [EVENTS]: [{ body: {} }] }).fetchImpl).events(SECRET, FROM, TO)).toEqual({ events: [] });
  });

  it('keeps a join address only for https on a known host, with no credentials in it', () => {
    expect(joinUrlOf('https://meet.google.com/abc-defg-hij')).toBe('https://meet.google.com/abc-defg-hij');
    expect(joinUrlOf('https://teams.microsoft.com/l/meetup-join/19%3a')).not.toBeNull();
    expect(joinUrlOf('https://user:pass@zoom.us/j/1')).toBeNull();
    expect(joinUrlOf('https://notzoom.us/j/1')).toBeNull();
    expect(joinUrlOf('https://zoom.us.evil.example/j/1')).toBeNull();
    expect(joinUrlOf('http://zoom.us/j/1')).toBeNull();
    expect(joinUrlOf(`https://zoom.us/j/${'1'.repeat(600)}`)).toBeNull();
    expect(joinUrlOf(undefined)).toBeNull();
  });
});
