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
  const oauth = {
    clientId: 'client-id',
    clientSecret: 'client-secret',
    authorizeUrl: ({ scopes }: { state: string; redirectUri: string; codeChallenge: string; scopes?: readonly string[] }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?scope=${encodeURIComponent((scopes ?? []).join(' '))}`,
    exchange: async () => ({
      externalAccountId: 'acct-1',
      displayName: 'Lan',
      scopes: [GOOGLE_MEET_SPACE_READ_SCOPE, GOOGLE_MEET_SPACE_CREATE_SCOPE],
      secret: JSON.stringify(CRED),
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    }),
  };

  it('keeps default OAuth scopes read-only and adds space-create scope only when createMeeting is opted in', () => {
    const adapter = new GoogleMeetAdapter({ oauth });
    expect(hasMeetingCreation(adapter)).toBe(true);
    const defaultUrl = new URL(adapter.authorizeUrl({ state: 'st1', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc' }));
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

    const adapter = new GoogleMeetAdapter({ oauth, fetch });
    const created = await adapter.createInstantMeeting(CRED, { title: 'Hop nhanh' });
    expect(created).toEqual({
      provider: 'google_meet',
      externalId: 'spaces/abc123',
      joinUrl: 'https://meet.google.com/abc-defg-hij',
      meetingCode: 'abc-defg-hij',
    });

    const updated = await adapter.updateMeeting(CRED, 'spaces/abc123', { title: 'Hop cap nhat' });
    expect(updated.joinUrl).toBe('https://meet.google.com/abc-defg-hij');

    await adapter.cancelMeeting(CRED, 'spaces/abc123');
    expect(seen).toEqual([
      { method: 'POST', path: '/v2/spaces' },
      { method: 'GET', path: '/v2/spaces/abc123' },
      { method: 'POST', path: '/v2/spaces/abc123:endActiveConference' },
    ]);
  });

  it('rejects spoofed meetingUri and invalid space names without leaking tokens', async () => {
    const adapter = new GoogleMeetAdapter({
      oauth,
      fetch: async () =>
        new Response(JSON.stringify({ name: 'spaces/abc123', meetingUri: 'javascript:alert(1)' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    const err = await adapter.createInstantMeeting(CRED, { title: 'Bad' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MeetingPlatformError);
    expect((err as MeetingPlatformError).code).toBe('platform_unavailable');
    expect(String(err)).not.toContain(SECRET_TOKEN);

    await expect(adapter.cancelMeeting(CRED, '../bad/path')).rejects.toMatchObject({ code: 'platform_unavailable' });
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
          JSON.stringify({ id: 98765432101, join_url: 'https://us05web.zoom.us/j/98765432101?pwd=xyz' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'PATCH' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(
          JSON.stringify({ id: 98765432101, join_url: 'https://us05web.zoom.us/j/98765432101?pwd=xyz' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.pathname === '/v2/meetings/98765432101') {
        return new Response(null, { status: 404 });
      }
      return new Response('{}', { status: 500 });
    };

    const adapter = new ZoomMeetingPlatform({ clientId: 'cid', clientSecret: 'csec', fetch });
    expect(hasMeetingCreation(adapter)).toBe(true);

    const instant = await adapter.createInstantMeeting(CRED, { title: 'Zoom Instant', timeZone: 'Asia/Ho_Chi_Minh' });
    expect(instant).toEqual({
      provider: 'zoom',
      externalId: '98765432101',
      joinUrl: 'https://us05web.zoom.us/j/98765432101?pwd=xyz',
      meetingCode: '98765432101',
    });
    expect(requests[0]?.body).toMatchObject({ type: 1, topic: 'Zoom Instant' });

    const scheduled = await adapter.scheduleMeeting(CRED, {
      title: 'Zoom Scheduled',
      startsAt: '2027-06-15T09:00:00.000Z',
      endsAt: '2027-06-15T10:30:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(scheduled.externalId).toBe('98765432101');
    expect(requests[1]?.body).toMatchObject({ type: 2, duration: 90, timezone: 'Asia/Ho_Chi_Minh' });

    const updated = await adapter.updateMeeting(CRED, '98765432101', { title: 'Zoom Updated' });
    expect(updated.joinUrl).toBe('https://us05web.zoom.us/j/98765432101?pwd=xyz');

    // 404 on DELETE is idempotent.
    await expect(adapter.cancelMeeting(CRED, '98765432101')).resolves.toBeUndefined();
    await expect(adapter.cancelMeeting(CRED, 'not-numeric')).rejects.toMatchObject({ code: 'platform_unavailable' });
  });
});

describe('TeamsMeetingPlatform creation methods (#13369)', () => {
  it('opts into OnlineMeetings.ReadWrite on authorizeUrl and creates, updates, and cancels Teams meetings', async () => {
    const requests: Array<{ method: string; path: string }> = [];
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      if (url.hostname !== 'graph.microsoft.com') violations.push(`unexpected host ${url.hostname}`);
      const method = init?.method ?? 'GET';
      requests.push({ method, path: url.pathname });
      if (method === 'POST' && url.pathname === '/v1.0/me/onlineMeetings') {
        return new Response(
          JSON.stringify({
            id: 'MSo5M2Qx',
            joinWebUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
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

    const adapter = new TeamsMeetingPlatform({ clientId: 'cid', clientSecret: 'csec', fetch });
    expect(hasMeetingCreation(adapter)).toBe(true);

    const readAuth = new URL(adapter.authorizeUrl({ state: 's1', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc' }));
    expect(readAuth.searchParams.get('scope')).not.toContain(TEAMS_ONLINE_MEETING_WRITE_SCOPE);
    const writeAuth = new URL(
      adapter.authorizeUrl({ state: 's2', redirectUri: 'https://app.ludy.vn/cb', codeChallenge: 'cc', createMeeting: true }),
    );
    expect(writeAuth.searchParams.get('scope')).toContain(TEAMS_ONLINE_MEETING_WRITE_SCOPE);

    const created = await adapter.scheduleMeeting(CRED, {
      title: 'Teams Weekly',
      startsAt: '2027-06-15T09:00:00.000Z',
      endsAt: '2027-06-15T10:00:00.000Z',
    });
    expect(created).toEqual({
      provider: 'microsoft_teams',
      externalId: 'MSo5M2Qx',
      joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0',
    });

    const updated = await adapter.updateMeeting(CRED, 'MSo5M2Qx', { title: 'Teams Renamed' });
    expect(updated.externalId).toBe('MSo5M2Qx');

    await adapter.cancelMeeting(CRED, 'MSo5M2Qx');
    expect(requests).toEqual([
      { method: 'POST', path: '/v1.0/me/onlineMeetings' },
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
    const adapter = new MicrosoftCalendarAdapter({ clientId: 'cid', clientSecret: 'csec', fetch });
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
    const adapter = new MicrosoftCalendarAdapter({
      clientId: 'cid',
      clientSecret: 'csec',
      fetch: async () =>
        new Response(
          JSON.stringify({ id: 'ev-2', onlineMeeting: { joinUrl: 'https://evil.test/phish' } }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
    });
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
    const instant = await sandbox.createInstantMeeting({ accessToken: 'sandbox' }, { title: 'Instant Sandbox' });
    expect(instant.provider).toBe('sandbox');
    expect(meetingPlatformCallOf(instant.joinUrl)).toEqual({
      platform: 'google_meet',
      id: instant.meetingCode,
    });

    const scheduled = await sandbox.scheduleMeeting(
      { accessToken: 'sandbox' },
      { title: 'Planned Sandbox', startsAt: '2027-06-15T09:00:00.000Z', endsAt: '2027-06-15T10:00:00.000Z' },
    );
    expect(sandbox.listCreated()).toHaveLength(2);
    expect(sandbox.getCreated(scheduled.externalId)?.title).toBe('Planned Sandbox');

    await sandbox.updateMeeting({ accessToken: 'sandbox' }, scheduled.externalId, { title: 'Renamed Sandbox' });
    expect(sandbox.getCreated(scheduled.externalId)?.title).toBe('Renamed Sandbox');

    await sandbox.cancelMeeting({ accessToken: 'sandbox' }, scheduled.externalId);
    expect(sandbox.getCreated(scheduled.externalId)).toBeUndefined();
    expect(sandbox.listCreated()).toHaveLength(1);
  });
});
