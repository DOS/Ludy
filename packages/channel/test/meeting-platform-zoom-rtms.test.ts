// SPDX-License-Identifier: AGPL-3.0-only
// The REST start of Zoom's real-time media stream (ADR-0052 L4b, #6084), against a stub transport: the one request that is made, its host and headers, the numeric meeting number, the short codes of every refusal,
// and that neither the token nor the meeting number ever reaches an error. Nothing reaches a network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MeetingPlatformError, ZOOM_RTMS_API_HOST, ZOOM_RTMS_SCOPE, ZoomRtmsClient, type ZoomRtmsRequest } from '../src/index.ts';
import type { Fetch } from '../src/oauth.ts';

const TOKEN = 'zoom-access-token-SECRET-1';
const REQUEST: ZoomRtmsRequest = { accessToken: TOKEN, meetingNumber: '81234567890', action: 'start', clientId: 'AbCdEf0123456789' };

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
}
function transport(answer: { status: number } | Error) {
  const calls: Call[] = [];
  const fetchImpl: Fetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: init?.body as string | undefined, redirect: init?.redirect });
    if (answer instanceof Error) throw answer;
    return new Response(answer.status === 204 ? null : '{}', { status: answer.status });
  };
  return { fetchImpl, calls };
}

let networkCalls = 0;
beforeEach(() => {
  networkCalls = 0;
  vi.stubGlobal('fetch', () => {
    networkCalls += 1;
    throw new Error('a Zoom RTMS test reached the network');
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(networkCalls).toBe(0);
});

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MeetingPlatformError);
    // Neither the token nor the meeting number is in a code, a message or a stack.
    const text = `${(error as Error).message}\n${(error as Error).stack ?? ''}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(REQUEST.meetingNumber);
    return (error as MeetingPlatformError).code;
  }
  throw new Error('expected a refusal');
};

describe('ZoomRtmsClient', () => {
  it('makes one PATCH to the live meeting\'s rtms_app status on api.zoom.us, with the member\'s token and the app\'s client id, and follows no redirect', async () => {
    const t = transport({ status: 202 });
    await new ZoomRtmsClient({ fetch: t.fetchImpl }).setStatus(REQUEST);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toMatchObject({
      url: `https://${ZOOM_RTMS_API_HOST}/v2/live_meetings/81234567890/rtms_app/status`,
      method: 'PATCH',
      redirect: 'manual',
      body: JSON.stringify({ action: 'start', settings: { client_id: 'AbCdEf0123456789' } }),
    });
    expect(t.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(ZOOM_RTMS_SCOPE).toBe('meeting:update:participant_rtms_app_status');
  });

  it('stops a stream with the same call', async () => {
    const t = transport({ status: 204 });
    await new ZoomRtmsClient({ fetch: t.fetchImpl }).setStatus({ ...REQUEST, action: 'stop' });
    expect(JSON.parse(t.calls[0]?.body ?? '{}')).toMatchObject({ action: 'stop' });
  });

  it('takes 200, 202 and 204 as taken, and every other status as a short code', async () => {
    for (const status of [200, 202, 204]) await new ZoomRtmsClient({ fetch: transport({ status }).fetchImpl }).setStatus(REQUEST);
    const code = (status: number) => codeOf(new ZoomRtmsClient({ fetch: transport({ status }).fetchImpl }).setStatus(REQUEST));
    expect(await code(401)).toBe('connection_expired');
    expect(await code(429)).toBe('platform_unavailable');
    expect(await code(500)).toBe('platform_unavailable');
    expect(await code(503)).toBe('platform_unavailable');
    for (const status of [400, 403, 404, 409, 302]) expect(await code(status), String(status)).toBe('platform_refused');
  });

  it('turns a network failure into platform_unavailable without its cause', async () => {
    const failing = transport(new Error(`connect ECONNREFUSED api.zoom.us for ${REQUEST.meetingNumber} with ${TOKEN}`));
    expect(await codeOf(new ZoomRtmsClient({ fetch: failing.fetchImpl }).setStatus(REQUEST))).toBe('platform_unavailable');
  });

  it('gives up on a Zoom that never answers: the request is aborted after the timeout and ends as platform_unavailable', async () => {
    let signalSeen: AbortSignal | undefined;
    // A transport that honours the abort signal, as fetch does, and otherwise never answers.
    const hanging: Fetch = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        signalSeen = init?.signal ?? undefined;
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const started = Date.now();
    expect(await codeOf(new ZoomRtmsClient({ fetch: hanging, timeoutMs: 30 }).setStatus(REQUEST))).toBe('platform_unavailable');
    expect(signalSeen?.aborted).toBe(true);
    // It returned because of the timeout, not because something else ended it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('refuses a meeting that is not a numeric meeting number, an empty token or an empty client id, before any request', async () => {
    const t = transport({ status: 200 });
    const client = new ZoomRtmsClient({ fetch: t.fetchImpl });
    for (const meetingNumber of ['', 'abc', '12345678', '123456789012', '81234567890/../x', '8123456789?x=1']) {
      expect(await codeOf(client.setStatus({ ...REQUEST, meetingNumber })), meetingNumber).toBe('platform_refused');
    }
    expect(await codeOf(client.setStatus({ ...REQUEST, accessToken: '' }))).toBe('platform_refused');
    expect(await codeOf(client.setStatus({ ...REQUEST, clientId: '' }))).toBe('platform_refused');
    expect(t.calls).toEqual([]);
  });
});
