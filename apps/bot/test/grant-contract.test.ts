// SPDX-License-Identifier: AGPL-3.0-only
// The contract between the kernel's stream grant and the bot container (#7099): what `mintStreamGrant` (apps/kernel/src/zoom-rtms-grant.ts) writes is read by the container's own `parseGrant`, carries the meeting the
// exchange needs, and its token passes the exchange's format check, so the container can start and redeem it. The kernel's file is pure (node:crypto only), so it is imported as it is.
import { describe, expect, it } from 'vitest';
import { mintStreamGrant } from '../../kernel/src/zoom-rtms-grant.ts';
import { parseGrant } from '../src/grant.ts';
import { EXCHANGE_TOKEN_FORMAT, exchangeGrant } from '../src/sink.ts';

const NOW = Date.UTC(2026, 11, 7, 1, 0, 0);
const MEETING_ID = '0b9e3c34-6a52-4c1e-9d1f-2f6f1f2a7c11';
const SINK_TOKEN = 'k4Zr_9-Qm2LxT7vB0aYc3NpWdE8sUhJfGi5oRyAeKbM';
const SESSION_TOKEN = 'zQ1wX2eC3rV4tB5yN6uM7iK8oL9pA0sD1fG2hJ3kL4q';
const KERNEL_URL = new URL('http://ludy:8080');

const minted = (over: Partial<Parameters<typeof mintStreamGrant>[0]> = {}): string =>
  mintStreamGrant({
    serverUrls: ['wss://rtms-sg.zoom.us/signaling/abc'],
    meetingUuid: 'aBc/dEf+123==',
    streamId: 'stream-0001',
    meetingId: MEETING_ID,
    clientId: 'AbCdEf123',
    clientSecret: 'zoom-client-secret-for-the-test',
    sinkToken: SINK_TOKEN,
    nowMs: NOW,
    maxSeconds: 3600,
    ...over,
  });

describe('the grant the kernel mints, read by the bot container', () => {
  it('is accepted by parseGrant with the meeting the exchange needs, and its token has the shape the exchange accepts', () => {
    const grant = parseGrant(minted(), NOW, ['.zoom.us']);
    expect(grant.meetingId).toBe(MEETING_ID);
    expect(grant.sinkToken).toBe(SINK_TOKEN);
    expect(EXCHANGE_TOKEN_FORMAT.test(grant.sinkToken)).toBe(true);
    expect(grant.stream.meetingUuid).toBe('aBc/dEf+123==');
    expect(grant.stream.serverUrl).toBe('wss://rtms-sg.zoom.us/signaling/abc');
  });

  it('is redeemed at the exchange as the route reads it: the token and the meeting, and nothing else', async () => {
    const grant = parseGrant(minted(), NOW, ['.zoom.us']);
    const bodies: unknown[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ token: SESSION_TOKEN }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    expect(await exchangeGrant(grant, KERNEL_URL, fetchImpl)).toEqual({ ok: true, token: SESSION_TOKEN });
    expect(bodies).toEqual([{ grant: SINK_TOKEN, meetingId: MEETING_ID }]);
  });

  it('is never minted with a token or meeting the container or the exchange would refuse', () => {
    for (const sinkToken of ['short', 'T'.repeat(44), `${'T'.repeat(42)}=`]) expect(() => minted({ sinkToken }), sinkToken).toThrow();
    for (const meetingId of ['', 'not-a-uuid', 'aBc/dEf+123==']) expect(() => minted({ meetingId }), meetingId).toThrow();
  });
});
