// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 1 (#13369): provider creation/update/cancel adapters (Google Meet, Zoom, Microsoft Teams,
// Microsoft Calendar online conference write-back, SandboxMeetingPlatform) and strict joinUrl validation.
import { afterEach, describe, expect, it } from 'vitest';
import {
  GOOGLE_MEET_SPACE_CREATE_SCOPE,
  GOOGLE_MEET_SPACE_READ_SCOPE,
  GoogleMeetAdapter,
  MeetingPlatformError,
  MicrosoftCalendarAdapter,
  SandboxMeetingPlatform,
  TEAMS_ONLINE_MEETING_WRITE_SCOPE,
  TeamsMeetingPlatform,
  ZOOM_MEETING_WRITE_SCOPE,
  ZoomMeetingPlatform,
  hasMeetingCreation,
  meetingPlatformCallOf,
  safeProviderJoinUrl,
  type MeetingPlatformCredential,
} from '../src/index.ts';

const SECRET_TOKEN = 'super-secret-oauth-bearer-token-9999';
const CRED: MeetingPlatformCredential = { accessToken: SECRET_TOKEN, refreshToken: 'refresh-secret-9999' };

const violations: string[] = [];
afterEach(() => {
  const found = violations.splice(0);
  expect(found).toEqual([]);
});

describe('safeProviderJoinUrl (#13369)', () => {
  it('accepts valid https provider links and normalizes them', () => {
    expect(safeProviderJoinUrl('google_meet', 'https://meet.google.com/abc-defg-hij')).toBe(
      'https://meet.google.com/abc-defg-hij',
    );
    expect(safeProviderJoinUrl('zoom', 'https://us05web.zoom.us/j/12345678901?pwd=abc')).toBe(
      'https://us05web.zoom.us/j/12345678901?pwd=abc',
    );
    expect(safeProviderJoinUrl('microsoft_teams', 'https://teams.microsoft.com/l/meetup-join/19%3ameeting/0')).toBe(
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting/0',
    );
    expect(safeProviderJoinUrl('sandbox', 'https://meet.google.com/aaa-bbbb-ccc')).toBe(
      'https://meet.google.com/aaa-bbbb-ccc',
    );
  });

  it('rejects non-https schemes, credentials, ports, control/BiDi chars, and spoofed hosts', () => {
    const bad = [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://meet.google.com/abc-defg-hij',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com:8443/abc-defg-hij',
      'https://meet.google.com/abc-\u202edefg-hij',
      'https://meet.google.com/abc\u0000def',
      'https://evil.example/abc-defg-hij',
      'https://meet.google.com.evil.test/abc-defg-hij',
    ];
    for (const raw of bad) {
      expect(safeProviderJoinUrl('google_meet', raw), raw).toBeNull();
      expect(safeProviderJoinUrl('zoom', raw), raw).toBeNull();
      expect(safeProviderJoinUrl('microsoft_teams', raw), raw).toBeNull();
    }
    expect(safeProviderJoinUrl('google_meet', 'https://zoom.us/j/12345678901')).toBeNull();
    expect(safeProviderJoinUrl('zoom', 'https://meet.google.com/abc-defg-hij')).toBeNull();
    expect(safeProviderJoinUrl('microsoft_teams', 'https://zoom.us/j/12345678901')).toBeNull();
  });
});

describe('GoogleMeetAdapter creation methods (#13369)', () => {
  const refresher = {
    async refresh(secret: string) {
      const s = JSON.parse(secret) as { accessToken: string; refreshToken: string };
      return {
        secret: JSON.stringify({ accessToken: `${s.accessToken}-renewed`, refreshToken: s.refreshToken }),
        expiresAt: new Date('2027-01-01T00:00:00Z'),
      };
    },
  };
  const app = { clientId: 'client-id', clientSecret: 'client-secret' };

  it('keeps default OAuth scopes read-only and adds space-create scope only when createMeeting is opted in', () => {
    const adapter = new GoogleMeetAdapter({ refresher, app });
    expect(hasMeetingCreation(adapter)).toBe(true);
    const defaultUrl = new URL(
      adapter.authorizeUrl({ state: 'st1', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc' }),
    );
    const defaultScopes = (defaultUrl.searchParams.get('scope') ?? '').split(' ');
    expect(defaultScopes).toContain(GOOGLE_MEET_SPACE_READ_SCOPE);
    expect(defaultScopes).not.toContain(GOOGLE_MEET_SPACE_CREATE_SCOPE);

    const writeUrl = new URL(
      adapter.authorizeUrl({ state: 'st2', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc', createMeeting: true }),
    );
    const writeScopes = (writeUrl.searchParams.get('scope') ?? '').split(' ');
    expect(writeScopes).toContain(GOOGLE_MEET_SPACE_CREATE_SCOPE);
  });

  it('creates, updates, and cancels a Google Meet space and validates returned joinUrl', async () => {
    const seen: Array<{ method: string; path: string }> = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.hostname !== 'meet.googleapis.com') violations.push(`unexpected host ${url.hostname}`);
      if ((init?.headers as Record<string, string> | undefined)?.authorization !== `Bearer ${SECRET_TOKEN}`) {
        violations.push('missing bearer');
      }
      const method = init?.method ?? 'GET';
      seen.push({ method, path: url.pathname });
      if (method === 'POST' && url.pathname === '/v2/spaces') {
        return new Response(
          JSON.stringify({ name: 'spaces/abc123', meetingUri: 'https://meet.google.com/abc-defg-hij', meetingCode: 'abc-defg-hij' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.pathname === '/v2/spaces/abc123') {
        return new Response(
          JSON.stringify({ name: 'spaces/abc123', meetingUri: 'https://meet.google.com/abc-defg-hij', meetingCode: 'abc-defg-hij' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.pathname === '/v2/spaces/abc123:endActiveConference') {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const adapter = new GoogleMeetAdapter({ refresher, app, fetch });
    const created = await adapter.createInstantMeeting(CRED, { topic: 'Hop nhanh' });
    expect(created).toEqual({
      provider: 'google_meet',
      externalMeetingId: 'spaces/abc123',
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      passcode: null,
      call: { platform: 'google_meet', id: 'abc-defg-hij' },
    });

    const updated = await adapter.updateMeeting(CRED, { externalMeetingId: 'spaces/abc123', topic: 'Hop cap nhat' });
    expect(updated.joinUrl).toBe('https://meet.google.com/abc-defg-hij');

    await expect(adapter.cancelMeeting(CRED, 'spaces/abc123')).resolves.toEqual({ cancelled: true });
    expect(seen).toEqual([
      { method: 'POST', path: '/v2/spaces' },
      { method: 'GET', path: '/v2/spaces/abc123' },
      { method: 'POST', path: '/v2/spaces/abc123:endActiveConference' },
    ]);
  });

  it('rejects spoofed meetingUri and invalid space names without leaking tokens', async () => {
    const adapter = new GoogleMeetAdapter({
      refresher,
      app,
      fetch: async () =>
        new Response(JSON.stringify({ name: 'spaces/abc123', meetingUri: 'javascript:alert(1)' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const err = await adapter.createInstantMeeting(CRED, { topic: 'Bad' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MeetingPlatformError);
    expect((err as MeetingPlatformError).code).toBe('platform_refused');
    expect(String(err)).not.toContain(SECRET_TOKEN);

    await expect(adapter.cancelMeeting(CRED, '../bad/path')).rejects.toMatchObject({ code: 'recording_gone' });
  });
});

describe('ZoomMeetingPlatform creation methods (#13369)', () => {
  it('exports write scope and creates instant (type 1), scheduled (type 2), updates, and cancels meetings', async () => {
    expect(ZOOM_MEETING_WRITE_SCOPE).toBe('meeting:write:meeting');
    const requests: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.hostname !== 'api.zoom.us') violations.push(`unexpected host ${url.hostname}`);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
      requests.push({ method, path: url.pathname, body });
      if (method === 'POST' && url.pathname === '/v2/users/me/meetings') {
        return new Response(
          JSON.stringify({ id: 98765432101, join_url: 'https://us05web.zoom.us/j/98765432101?pwd=xyz', password: 'xyz' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(
          JSON.stringify({ id: 98765432101, join_url: 'https://us05web.zoom.us/j/98765432101?pwd=xyz', password: 'xyz' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(null, { status: 404 });
      }
      return new Response('{}', { status: 500 });
    };

    const adapter = new ZoomMeetingPlatform({ clientId: 'cid', clientSecret: 'csec' }, { fetch });
    expect(hasMeetingCreation(adapter)).toBe(true);

    const instant = await adapter.createInstantMeeting(CRED, { topic: 'Zoom Instant', timeZone: 'Asia/Ho_Chi_Minh' });
    expect(instant).toEqual({
      provider: 'zoom',
      externalMeetingId: '98765432101',
      joinUrl: 'https://us05web.zoom.us/j/98765432101?pwd=xyz',
      passcode: 'xyz',
      call: { platform: 'zoom', id: '98765432101' },
    });
    expect(requests[0]?.body).toMatchObject({ type: 1, topic: 'Zoom Instant' });

    const scheduled = await adapter.scheduleMeeting(CRED, {
      topic: 'Zoom Scheduled',
      startsAt: '2027-06-15T09:00:00.000Z',
      durationMinutes: 90,
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(scheduled.externalMeetingId).toBe('98765432101');
    expect(requests[1]?.body).toMatchObject({ type: 2, duration: 90, timezone: 'Asia/Ho_Chi_Minh' });

    const updated = await adapter.updateMeeting(CRED, { externalMeetingId: '98765432101', topic: 'Zoom Updated' });
    expect(updated.joinUrl).toBe('https://us05web.zoom.us/j/98765432101?pwd=xyz');

    // 404 on DELETE is idempotent.
    await expect(adapter.cancelMeeting(CRED, '98765432101')).resolves.toEqual({ cancelled: true });
    await expect(adapter.cancelMeeting(CRED, 'not-numeric')).rejects.toMatchObject({ code: 'recording_gone' });
  });
});

describe('TeamsMeetingPlatform creation methods (#13369)', () => {
  it('opts into OnlineMeetings.ReadWrite on authorizeUrl, preserves scopes on exchange/refresh, and creates/updates/cancels Teams meetings', async () => {
    const requests: Array<{ method: string; path: string; body: string | null }> = [];
    const oid = '11111111-1111-1111-1111-111111111111';
    const tid = '22222222-2222-2222-2222-222222222222';
    const idToken = [
      Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
      Buffer.from(JSON.stringify({ oid, tid, name: 'Lan' })).toString('base64url'),
      '',
    ].join('.');

    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.hostname !== 'graph.microsoft.com' && url.hostname !== 'login.microsoftonline.com') {
        violations.push(`unexpected host ${url.hostname}`);
      }
      const method = init?.method ?? 'GET';
      const bodyStr = typeof init?.body === 'string' ? init.body : null;
      requests.push({ method, path: url.pathname, body: bodyStr });
      if (url.hostname === 'login.microsoftonline.com' && url.pathname.endsWith('/token')) {
        return new Response(
          JSON.stringify({
            access_token: 'teams-write-access',
            refresh_token: 'teams-write-refresh',
            expires_in: 3600,
            scope:
              'openid profile offline_access Calendars.ReadBasic OnlineMeetings.Read OnlineMeetings.ReadWrite OnlineMeetingRecording.Read.All OnlineMeetingTranscript.Read.All',
            id_token: idToken,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'POST' && url.pathname === '/v1.0/me/onlineMeetings') {
        return new Response(
          JSON.stringify({
            id: 'MSo5M2Qx',
            joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'GET' && url.pathname === '/v1.0/me/onlineMeetings/MSo5M2Qx') {
        return new Response(
          JSON.stringify({
            id: 'MSo5M2Qx',
            startDateTime: '2027-06-15T09:00:00.000Z',
            endDateTime: '2027-06-15T10:00:00.000Z',
            joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH' && url.pathname === '/v1.0/me/onlineMeetings/MSo5M2Qx') {
        return new Response(
          JSON.stringify({
            id: 'MSo5M2Qx',
            joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.pathname === '/v1.0/me/onlineMeetings/MSo5M2Qx') {
        return new Response(null, { status: 204 });
      }
      return new Response('{}', { status: 500 });
    };

    const adapter = new TeamsMeetingPlatform({ clientId: 'cid', clientSecret: 'csec' }, { fetch });
    expect(hasMeetingCreation(adapter)).toBe(true);

    const readAuth = new URL(adapter.authorizeUrl({ state: 's1', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc' }));
    expect(readAuth.searchParams.get('scope')).not.toContain(TEAMS_ONLINE_MEETING_WRITE_SCOPE);
    const writeAuth = new URL(
      adapter.authorizeUrl({ state: 's2', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc', createMeeting: true }),
    );
    expect(writeAuth.searchParams.get('scope')).toContain(TEAMS_ONLINE_MEETING_WRITE_SCOPE);

    // Exchange & refresh omit narrow read-only scope so Entra retains OnlineMeetings.ReadWrite.
    const account = await adapter.exchange({ code: 'auth-code', redirectUri: 'https://app.ludy.vn/cb', codeVerifier: 'cv' });
    expect(account.scopes).toContain(TEAMS_ONLINE_MEETING_WRITE_SCOPE);
    expect(new URLSearchParams(requests[0]?.body ?? '').has('scope')).toBe(false);

    const refreshed = await adapter.refresh(CRED);
    expect('accessToken' in refreshed && refreshed.accessToken).toBe('teams-write-access');
    expect(new URLSearchParams(requests[1]?.body ?? '').has('scope')).toBe(false);

    const created = await adapter.scheduleMeeting(CRED, {
      topic: 'Teams Weekly',
      startsAt: '2027-06-15T09:00:00.000Z',
      durationMinutes: 60,
    });
    expect(created).toEqual({
      provider: 'microsoft_teams',
      externalMeetingId: 'MSo5M2Qx',
      joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
      passcode: null,
      call: meetingPlatformCallOf('https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0'),
    });

    const updated = await adapter.updateMeeting(CRED, {
      externalMeetingId: 'MSo5M2Qx',
      topic: 'Teams Renamed',
      durationMinutes: 90,
    });
    expect(updated.externalMeetingId).toBe('MSo5M2Qx');
    const patchReq = requests.find((r) => r.method === 'PATCH' && r.path === '/v1.0/me/onlineMeetings/MSo5M2Qx');
    expect(JSON.parse(patchReq?.body ?? '{}')).toMatchObject({
      subject: 'Teams Renamed',
      endDateTime: '2027-06-15T10:30:00.000Z',
    });

    await expect(adapter.cancelMeeting(CRED, 'MSo5M2Qx')).resolves.toEqual({ cancelled: true });
    expect(requests.slice(2).map((r) => ({ method: r.method, path: r.path }))).toEqual([
      { method: 'POST', path: '/v1.0/me/onlineMeetings' },
      { method: 'GET', path: '/v1.0/me/onlineMeetings/MSo5M2Qx' },
      { method: 'PATCH', path: '/v1.0/me/onlineMeetings/MSo5M2Qx' },
      { method: 'DELETE', path: '/v1.0/me/onlineMeetings/MSo5M2Qx' },
    ]);
  });
});

describe('MicrosoftCalendarAdapter conference write-back (#13369)', () => {
  it('requests a Teams online meeting when conference is true and returns sanitized meetUrl', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      if (typeof init?.body === 'string') {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(
        JSON.stringify({
          id: 'ev-1',
          onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_cal/0' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    };
    const adapter = new MicrosoftCalendarAdapter({ clientId: 'cid', clientSecret: 'csec' }, fetch);
    const res = await adapter.writeEvent(JSON.stringify(CRED), {
      externalId: 'ext-1',
      summary: 'Teams Review',
      startsAt: '2027-06-15T09:00:00.000Z',
      endsAt: '2027-06-15T10:00:00.000Z',
      conference: true,
    });
    expect(res).toEqual({
      ok: true,
      meetUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_cal/0',
    });
    expect(bodies[0]).toMatchObject({
      isOnlineMeeting: true,
      onlineMeetingProvider: 'teamsForBusiness',
    });
  });

  it('drops spoofed onlineMeeting.joinUrl to null', async () => {
    const adapter = new MicrosoftCalendarAdapter(
      { clientId: 'cid', clientSecret: 'csec' },
      async () =>
        new Response(
          JSON.stringify({ id: 'ev-2', onlineMeeting: { joinUrl: 'https://evil.test/phish' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
    );
    const res = await adapter.writeEvent(JSON.stringify(CRED), {
      externalId: 'ext-2',
      summary: 'Spoofed',
      startsAt: '2027-06-15T09:00:00.000Z',
      endsAt: '2027-06-15T10:00:00.000Z',
      conference: true,
    });
    expect(res).toEqual({ ok: true, meetUrl: null });
  });
});

describe('SandboxMeetingPlatform creation methods (#13369)', () => {
  it('deterministically creates, updates, lists, and cancels offline sandbox meetings', async () => {
    const sandbox = new SandboxMeetingPlatform();
    expect(hasMeetingCreation(sandbox)).toBe(true);
    const instant = await sandbox.createInstantMeeting({ accessToken: 'sandbox' }, { topic: 'Instant Sandbox' });
    expect(instant.provider).toBe('sandbox');
    expect(meetingPlatformCallOf(instant.joinUrl)).toEqual(instant.call);

    const scheduled = await sandbox.scheduleMeeting(
      { accessToken: 'sandbox' },
      { topic: 'Planned Sandbox', startsAt: '2027-06-15T09:00:00.000Z', durationMinutes: 60 },
    );
    expect(sandbox.listCreated()).toHaveLength(2);
    expect(sandbox.getCreated(scheduled.externalMeetingId)?.topic).toBe('Planned Sandbox');

    await sandbox.updateMeeting(
      { accessToken: 'sandbox' },
      { externalMeetingId: scheduled.externalMeetingId, topic: 'Renamed Sandbox' },
    );
    expect(sandbox.getCreated(scheduled.externalMeetingId)?.topic).toBe('Renamed Sandbox');

    await expect(sandbox.cancelMeeting({ accessToken: 'sandbox' }, scheduled.externalMeetingId)).resolves.toEqual({
      cancelled: true,
    });
    expect(sandbox.getCreated(scheduled.externalMeetingId)?.cancelled).toBe(true);
    expect(sandbox.listCreated()).toHaveLength(2);
  });
});

describe('MeetingConferenceAdapter port, error mapping, timeouts, and secret redaction (#13501)', () => {
  const refresher = {
    async refresh(secret: string) {
      return { secret, expiresAt: new Date('2027-01-01T00:00:00Z') };
    },
  };

  it('exposes MeetingConferenceAdapter methods consistently across all 4 adapters', () => {
    const google = new GoogleMeetAdapter({ refresher, app: { clientId: 'cid', clientSecret: 'csec' } });
    const zoom = new ZoomMeetingPlatform({ clientId: 'cid', clientSecret: 'csec' });
    const teams = new TeamsMeetingPlatform({ clientId: 'cid', clientSecret: 'csec' });
    const sandbox = new SandboxMeetingPlatform();
    for (const adapter of [google, zoom, teams, sandbox]) {
      expect(hasMeetingCreation(adapter)).toBe(true);
      expect(typeof adapter.createInstantMeeting).toBe('function');
      expect(typeof adapter.scheduleMeeting).toBe('function');
      expect(typeof adapter.updateMeeting).toBe('function');
      expect(typeof adapter.cancelMeeting).toBe('function');
    }
  });

  it('maps 401 to connection_expired and 429/503 to platform_unavailable without leaking OAuth tokens', async () => {
    const echoErrorFetch = (status: number) => async (): Promise<Response> =>
      new Response(JSON.stringify({ error: `rejected token=${SECRET_TOKEN}` }), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    const adapters = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: echoErrorFetch(401) }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(401) }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(401) }),
    ];
    for (const adapter of adapters) {
      const err = await adapter.createInstantMeeting(CRED, { topic: 'Expired check' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('connection_expired');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }

    const rateLimited = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: echoErrorFetch(429) }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(503) }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(503) }),
    ];
    for (const adapter of rateLimited) {
      const err = await adapter.scheduleMeeting(CRED, { topic: 'Rate limited', startsAt: '2027-06-15T09:00:00Z' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('platform_unavailable');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }
  });

  it('handles aborted/timed-out requests as platform_unavailable without leaking tokens', async () => {
    const abortingFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) {
        throw new DOMException(`aborted ${SECRET_TOKEN}`, 'AbortError');
      }
      throw new TypeError(`network timeout ${SECRET_TOKEN}`);
    };
    const ac = new AbortController();
    ac.abort();

    const adapters = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: abortingFetch }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: abortingFetch }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: abortingFetch }),
    ];
    for (const adapter of adapters) {
      const err = await adapter.createInstantMeeting(CRED, { topic: 'Timeout' }, ac.signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('platform_unavailable');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }
  });

  it('rejects private/loopback join URLs returned by external conference APIs', () => {
    const privateUrls = [
      'https://127.0.0.1/meet',
      'https://localhost/abc-defg-hij',
      'https://10.0.0.5/j/12345678901',
      'https://192.168.1.1/l/meetup-join/19%3ameeting/0',
      'https://[::1]/abc-defg-hij',
      'https://169.254.169.254/latest/meta-data',
    ];
    for (const url of privateUrls) {
      expect(safeProviderJoinUrl('google_meet', url), url).toBeNull();
      expect(safeProviderJoinUrl('zoom', url), url).toBeNull();
      expect(safeProviderJoinUrl('microsoft_teams', url), url).toBeNull();
      expect(safeProviderJoinUrl('sandbox', url), url).toBeNull();
    }
  });
});
