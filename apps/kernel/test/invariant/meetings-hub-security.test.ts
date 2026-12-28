// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant tests for Meetings Hub Slice 2 (Epic #13354, Refs #13501):
// verifies strict SSRF / private / loopback / unsafe joinUrl rejection and fail-closed
// viewer authorization BEFORE any external conference provider call.
import { describe, expect, it, vi } from 'vitest';
import { isPrivateOrLoopbackHost, safeMeetingHubHttpsUrl } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import type { MeetingHubCreator } from '../../src/meetings-hub-provider.ts';
import { createRpcHandler, type RpcChannels, type RpcContext } from '../../src/rpc.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const CONN_ID = '33333333-3333-4333-8333-333333333333';

const VIEWER_CTX: RpcContext = {
  orgSlug: 'acme',
  user: {
    userId: USER_ID,
    email: 'viewer@example.com',
    name: 'Viewer',
    aal: 'aal1',
    sessionId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    mfaAt: null,
  },
};

describe('Meetings Hub security invariants (#13501)', () => {
  it('rejects localhost, private RFC1918, loopback, non-standard IPv4, link-local, IPv6, RFC2544/5737, and unsafe schemes', () => {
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
      'https://127.1/room',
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

  it('refuses viewer role BEFORE making any external conference provider call', async () => {
    const creator: MeetingHubCreator = {
      create: vi.fn(),
      update: vi.fn(),
      cancel: vi.fn(),
    };
    const executeFn = vi.fn();
    const queryFn = vi.fn(async (name: string) => {
      if (name === 'kernel.meeting_platform.connections') {
        return [{ id: CONN_ID, provider: 'zoom', status: 'active', canCreateMeetings: true }];
      }
      return [];
    });
    const runtime = {
      installed: (mod: string) => mod === 'meetings' || mod === 'calendar',
      appOn: async () => true,
      forUser: vi.fn(async () => [
        { orgId: ORG_ID, slug: 'acme', name: 'Acme', role: 'viewer', kind: 'solo', plan: 'free' },
      ]),
      execute: executeFn,
      query: queryFn,
    } as unknown as Runtime;
    const channels = {
      broker: { id: 'test-vault', seal: vi.fn(), open: vi.fn() },
      meetingHubCreator: creator,
    } as unknown as RpcChannels;

    const handler = createRpcHandler(runtime, undefined, channels);
    const req = new Request('https://api.example.test/api/rpc/meetings/hub/startInstant', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { title: 'Viewer blocked', provider: 'zoom' } }),
    });
    const matched = await handler.handle(req, { prefix: '/api/rpc', context: VIEWER_CTX });
    expect(matched.matched).toBe(true);
    expect(matched.matched ? matched.response.status : 0).toBe(403);
    expect(creator.create).not.toHaveBeenCalled();
    expect(executeFn).not.toHaveBeenCalled();
  });
});
