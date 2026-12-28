// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub Slice 2 RPC orchestration tests (Epic #13354, Refs #13501):
// verifies typed MEETING_PROVIDER_NOT_CONNECTED / MEETING_PROVIDER_RECONNECT_REQUIRED errors,
// graceful manual fallback, external calls running strictly outside DB transactions with rollback
// cleanup, viewer role guard before any external call, Sandbox adapter wiring, and strict
// private/loopback/unsafe joinUrl validation.
import { describe, expect, it, vi } from 'vitest';
import { SandboxMeetingPlatform, type MeetingPlatformAdapter } from '@ludy/channel';
import { isPrivateOrLoopbackHost, safeMeetingHubHttpsUrl } from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { MeetingHubCreator } from '../src/meetings-hub-provider.ts';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID = '33333333-3333-4333-8333-333333333333';
const EVENT_ID = '44444444-4444-4444-8444-444444444444';
const MEETING_ID = '55555555-5555-4555-8555-555555555555';

const MEMBER_CTX: RpcContext = {
  orgSlug: 'acme',
  user: {
    userId: USER_ID,
    email: 'member@acme.test',
    name: 'Member',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

function makeFakeScheduleResult(overrides: Record<string, unknown> = {}) {
  return {
    calendarEvent: {
      id: EVENT_ID,
      kind: 'manual',
      startsAt: '2027-06-15T09:00:00.000Z',
      endsAt: '2027-06-15T10:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
      allDay: false,
      title: 'Sync',
      joinUrl: 'https://us05web.zoom.us/j/12345678901',
      syncExternal: false,
    },
    meetingId: MEETING_ID,
    meetingProvider: 'zoom',
    externalMeetingId: '12345678901',
    joinUrl: 'https://us05web.zoom.us/j/12345678901',
    joinService: 'zoom',
    autoAttachMinutes: true,
    conferencePending: false,
    fallbackMode: 'provider',
    outboundInvitesSent: false as const,
    ...overrides,
  };
}

function readRpcErrorCode(body: Record<string, unknown> | null): string | undefined {
  const jsonObj = body?.json as { code?: string; data?: { code?: string } } | undefined;
  if (typeof jsonObj?.code === 'string') return jsonObj.code;
  if (typeof jsonObj?.data?.code === 'string') return jsonObj.data.code;
  if (typeof body?.code === 'string') return body.code;
  const dataObj = body?.data as { code?: string } | undefined;
  return typeof dataObj?.code === 'string' ? dataObj.code : undefined;
}

function makeHarness(opts: {
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  connections?: Array<{ id: string; provider: string; status: string; canCreateMeetings?: boolean }>;
  calendarConnections?: Array<{ provider: string; status: string; writeBack?: boolean; canWriteBack?: boolean }>;
  creator?: MeetingHubCreator;
  meetingPlatforms?: Partial<Record<string, MeetingPlatformAdapter>>;
  executeImpl?: (name: string, input: unknown) => Promise<unknown>;
}) {
  const events: string[] = [];
  const executeFn = vi.fn(async (name: string, input: unknown) => {
    events.push(`execute:${name}`);
    if (opts.executeImpl) return opts.executeImpl(name, input);
    if (name === 'meetings.hub.start_instant') {
      const inp = input as Record<string, unknown>;
      return {
        calendarEvent: makeFakeScheduleResult().calendarEvent,
        meetingId: MEETING_ID,
        meetingProvider: inp.provider,
        externalMeetingId: inp.externalMeetingId ?? null,
        joinUrl: inp.joinUrl ?? null,
        joinService: inp.joinUrl ? 'zoom' : null,
        autoAttachMinutes: true,
        fallbackMode: inp.provider === 'manual' ? (inp.joinUrl ? 'manual_link' : 'ludy_card') : 'provider',
        outboundInvitesSent: false,
      };
    }
    if (name === 'meetings.hub.schedule') {
      const inp = input as Record<string, unknown>;
      return makeFakeScheduleResult({
        meetingProvider: inp.provider,
        externalMeetingId: inp.externalMeetingId ?? null,
        joinUrl: inp.joinUrl ?? null,
        conferencePending: Boolean(inp.requestCalendarConference && !inp.joinUrl),
        fallbackMode:
          inp.provider !== 'manual' && inp.joinUrl
            ? 'provider'
            : inp.requestCalendarConference
              ? 'calendar_conference'
              : inp.joinUrl
                ? 'manual_link'
                : 'ludy_card',
      });
    }
    throw new Error(`unexpected execute ${name}`);
  });

  const queryFn = vi.fn(async (name: string) => {
    if (name === 'kernel.meeting_platform.connections') {
      return opts.connections ?? [];
    }
    if (name === 'kernel.calendar.connections') {
      return opts.calendarConnections ?? [];
    }
    throw new Error(`unexpected query ${name}`);
  });

  const forUserFn = vi.fn(async () => [
    {
      orgId: ORG_ID,
      slug: 'acme',
      name: 'Acme',
      role: opts.role ?? 'member',
      kind: 'solo',
      plan: 'free',
    },
  ]);

  const runtime = {
    installed: (mod: string) => mod === 'meetings' || mod === 'calendar',
    appOn: async () => true,
    forUser: forUserFn,
    execute: executeFn,
    query: queryFn,
  } as unknown as Runtime;

  const channels = {
    broker: { id: 'test-vault', seal: vi.fn(), open: vi.fn() },
    meetingHubCreator: opts.creator,
    meetingPlatforms: opts.meetingPlatforms,
  } as unknown as RpcChannels;

  const handler = createRpcHandler(runtime, undefined, channels);

  async function callRpc(path: string, input: Record<string, unknown>) {
    const req = new Request(`https://api.example.test/api/rpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: MEMBER_CTX });
    if (!matched.matched) throw new Error(`RPC route not matched: ${path}`);
    const body = (await matched.response.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: matched.response.status, body };
  }

  return { callRpc, executeFn, queryFn, events };
}

describe('safeMeetingHubHttpsUrl and private/loopback host rejection (#13501)', () => {
  it('rejects localhost, private RFC1918, loopback, link-local, IPv6 literals, and internal suffixes', () => {
    const blockedHosts = [
      'localhost',
      'localhost.',
      'sub.localhost',
      '127.0.0.1',
      '127.1',
      '0177.0.0.1',
      '0x7f000001',
      '2130706433',
      '127.255.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.10',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '[::1]',
      '::1',
      '[::ffff:127.0.0.1]',
      'intranet',
      'printer.local',
      'metadata.google.internal',
      'router.home.arpa',
    ];
    for (const host of blockedHosts) {
      expect(isPrivateOrLoopbackHost(host), host).toBe(true);
    }

    const blockedUrls = [
      'https://localhost/room',
      'https://127.0.0.1/room',
      'https://10.0.0.1/room',
      'https://172.16.5.4/room',
      'https://192.168.0.1/room',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/room',
      'https://service.internal/meet',
      'http://meet.google.com/abc-defg-hij',
      'javascript:alert(1)',
      'data:text/html,hi',
      'https://user:pass@meet.google.com/abc-defg-hij',
      'https://meet.google.com:8443/abc-defg-hij',
    ];
    for (const url of blockedUrls) {
      expect(safeMeetingHubHttpsUrl(url), url).toBeNull();
    }

    expect(safeMeetingHubHttpsUrl('https://meet.google.com/abc-defg-hij')).toBe(
      'https://meet.google.com/abc-defg-hij',
    );
    expect(safeMeetingHubHttpsUrl('https://us05web.zoom.us/j/12345678901?pwd=abc')).toBe(
      'https://us05web.zoom.us/j/12345678901?pwd=abc',
    );
  });
});

describe('Meetings Hub Slice 2 RPC orchestration (#13501)', () => {
  it('returns typed MEETING_PROVIDER_NOT_CONNECTED (409) when member has not connected the requested provider', async () => {
    const creator: MeetingHubCreator = {
      create: vi.fn(),
      update: vi.fn(),
      cancel: vi.fn(),
    };
    const h = makeHarness({ connections: [], creator });
    const res = await h.callRpc('meetings/hub/startInstant', {
      title: 'Quick Zoom',
      provider: 'zoom',
    });
    expect(res.status).toBe(409);
    expect(readRpcErrorCode(res.body)).toBe('MEETING_PROVIDER_NOT_CONNECTED');
    expect(creator.create).not.toHaveBeenCalled();
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('returns typed MEETING_PROVIDER_RECONNECT_REQUIRED (409) when connection is expired or missing write scope', async () => {
    const creator: MeetingHubCreator = {
      create: vi.fn(),
      update: vi.fn(),
      cancel: vi.fn(),
    };

    // Expired connection (no connectionId passed)
    const expiredHarness = makeHarness({
      connections: [{ id: CONN_ID, provider: 'zoom', status: 'expired', canCreateMeetings: true }],
      creator,
    });
    const expRes = await expiredHarness.callRpc('meetings/hub/startInstant', {
      title: 'Expired Zoom',
      provider: 'zoom',
    });
    expect(expRes.status).toBe(409);
    expect(readRpcErrorCode(expRes.body)).toBe('MEETING_PROVIDER_RECONNECT_REQUIRED');

    // Active connection missing write scope
    const roHarness = makeHarness({
      connections: [{ id: CONN_ID, provider: 'google_meet', status: 'active', canCreateMeetings: false }],
      creator,
    });
    const roRes = await roHarness.callRpc('meetings/hub/startInstant', {
      title: 'RO Meet',
      provider: 'google_meet',
    });
    expect(roRes.status).toBe(409);
    expect(readRpcErrorCode(roRes.body)).toBe('MEETING_PROVIDER_RECONNECT_REQUIRED');
    expect(creator.create).not.toHaveBeenCalled();
  });

  it('falls back cleanly to manual Ludy card when allowManualFallback is true', async () => {
    const creator: MeetingHubCreator = {
      create: vi.fn(),
      update: vi.fn(),
      cancel: vi.fn(),
    };
    const h = makeHarness({ connections: [], creator });
    const res = await h.callRpc('meetings/hub/startInstant', {
      title: 'Zero setup fallback',
      provider: 'zoom',
      allowManualFallback: true,
    });
    expect(res.status).toBe(200);
    expect(creator.create).not.toHaveBeenCalled();
    expect(h.executeFn).toHaveBeenCalledWith(
      'meetings.hub.start_instant',
      expect.objectContaining({ provider: 'manual', joinUrl: null }),
      expect.anything(),
    );
  });

  it('calls external conference provider BEFORE Runtime.execute and rolls back via cancel when DB write fails', async () => {
    const order: string[] = [];
    const cancelSpy = vi.fn(async () => {
      order.push('provider:cancel');
      return { cancelled: true as const };
    });
    const creator: MeetingHubCreator = {
      create: vi.fn(async () => {
        order.push('provider:create');
        return {
          provider: 'zoom' as const,
          externalMeetingId: '99887766554',
          joinUrl: 'https://us05web.zoom.us/j/99887766554',
          call: { platform: 'zoom' as const, id: '99887766554' },
        };
      }),
      update: vi.fn(),
      cancel: cancelSpy,
    };
    const h = makeHarness({
      connections: [{ id: CONN_ID, provider: 'zoom', status: 'active', canCreateMeetings: true }],
      creator,
      executeImpl: async () => {
        order.push('db:execute_fail');
        throw new DomainError('CONFLICT', 409, 'Simulated DB write failure');
      },
    });

    const res = await h.callRpc('meetings/hub/startInstant', {
      title: 'Rollback test',
      provider: 'zoom',
    });
    expect(res.status).toBe(409);
    expect(order).toEqual(['provider:create', 'db:execute_fail', 'provider:cancel']);
    expect(cancelSpy).toHaveBeenCalledWith({
      orgId: ORG_ID,
      connectionId: CONN_ID,
      provider: 'zoom',
      externalMeetingId: '99887766554',
    });
  });

  it('refuses viewer role BEFORE making any external provider call', async () => {
    const creator: MeetingHubCreator = {
      create: vi.fn(),
      update: vi.fn(),
      cancel: vi.fn(),
    };
    const h = makeHarness({
      role: 'viewer',
      connections: [{ id: CONN_ID, provider: 'zoom', status: 'active', canCreateMeetings: true }],
      creator,
    });
    const res = await h.callRpc('meetings/hub/startInstant', {
      title: 'Viewer blocked',
      provider: 'zoom',
    });
    expect(res.status).toBe(403);
    expect(creator.create).not.toHaveBeenCalled();
    expect(h.executeFn).not.toHaveBeenCalled();
  });

  it('creates deterministic meeting links via Sandbox adapter with zero external calls', async () => {
    const sandbox = new SandboxMeetingPlatform();
    const h = makeHarness({
      meetingPlatforms: { sandbox },
    });
    const res = await h.callRpc('meetings/hub/startInstant', {
      title: 'Sandbox Instant',
      provider: 'sandbox',
    });
    expect(res.status).toBe(200);
    expect(sandbox.listCreated()).toHaveLength(1);
    expect(h.executeFn).toHaveBeenCalledWith(
      'meetings.hub.start_instant',
      expect.objectContaining({
        provider: 'sandbox',
        joinUrl: expect.stringMatching(/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/),
      }),
      expect.anything(),
    );
  });
});
