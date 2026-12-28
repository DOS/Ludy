// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Meetings Hub conference creation adapters (Epic #13354, Refs #13501):
// - OAuth tokens never leak into MeetingPlatformError messages on 401/429/503 or aborted/timeout paths.
// - Private, loopback, link-local, and IPv6 join URLs returned by external APIs are always rejected.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs.
import { describe, expect, it } from 'vitest';
import {
  GoogleMeetAdapter,
  MeetingPlatformError,
  TeamsMeetingPlatform,
  ZoomMeetingPlatform,
  safeProviderJoinUrl,
  type MeetingPlatformCredential,
} from '../../src/index.ts';

const SECRET_TOKEN = 'secret-oauth-access-token-do-not-leak';
const CRED: MeetingPlatformCredential = { accessToken: SECRET_TOKEN };

const refresher = {
  async refresh(secret: string) {
    return { secret, expiresAt: new Date('2027-01-01T00:00:00Z') };
  },
};

describe('MeetingConferenceAdapter security invariants (#13501)', () => {
  it('never leaks OAuth tokens into errors on 401, 429, 503, or aborted/timed-out requests', async () => {
    const echoErrorFetch = (status: number) => async (): Promise<Response> =>
      new Response(JSON.stringify({ error: `rejected token=${SECRET_TOKEN}` }), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    const expiredAdapters = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: echoErrorFetch(401) }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(401) }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(401) }),
    ];
    for (const adapter of expiredAdapters) {
      const err = await adapter.createInstantMeeting(CRED, { topic: 'Expired check' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('connection_expired');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }

    const unavailableAdapters = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: echoErrorFetch(429) }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(503) }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: echoErrorFetch(503) }),
    ];
    for (const adapter of unavailableAdapters) {
      const err = await adapter
        .scheduleMeeting(CRED, { topic: 'Rate limited', startsAt: '2027-06-15T09:00:00Z' })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('platform_unavailable');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }

    const abortingFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) {
        throw new DOMException(`aborted ${SECRET_TOKEN}`, 'AbortError');
      }
      throw new TypeError(`network timeout ${SECRET_TOKEN}`);
    };
    const ac = new AbortController();
    ac.abort();

    const timeoutAdapters = [
      new GoogleMeetAdapter({ refresher, app: { clientId: 'c', clientSecret: 's' }, fetch: abortingFetch }),
      new ZoomMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: abortingFetch }),
      new TeamsMeetingPlatform({ clientId: 'c', clientSecret: 's' }, { fetch: abortingFetch }),
    ];
    for (const adapter of timeoutAdapters) {
      const err = await adapter.createInstantMeeting(CRED, { topic: 'Timeout' }, ac.signal).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MeetingPlatformError);
      expect((err as MeetingPlatformError).code).toBe('platform_unavailable');
      expect(String(err)).not.toContain(SECRET_TOKEN);
    }
  });

  it('rejects private, loopback, link-local, and IPv6 join URLs returned by external conference APIs', () => {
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
