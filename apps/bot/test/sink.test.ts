// SPDX-License-Identifier: AGPL-3.0-only
// HTTP sink tests for crove-bot (L4b-4, #6082): grant exchange, chunk uploads, status mapping, zero secret leakage, and end-to-end stream delivery through FakeRtms.
import { describe, expect, it } from 'vitest';
import { parseKernelUrl, type BotGrant } from '../src/grant.ts';
import { runSession } from '../src/session.ts';
import { CHUNK_TIMEOUT_MS, EXCHANGE_TIMEOUT_MS, EXCHANGE_TOKEN_FORMAT, RETRY_AFTER_CAP_MS, createHttpSink, createSink, exchangeGrant, retryAfterMs } from '../src/sink.ts';
import { FakeRtms, ManualClock, audioMessage, grantOf, second, settle } from './fake-rtms.ts';

const MEETING_ID = '11111111-2222-4333-8444-555555555555';
const GRANT_SECRET = 'A'.repeat(43);
const BEARER_SECRET = 'B'.repeat(43);
const KERNEL_URL = parseKernelUrl('http://ludy:8080') as URL;

interface RecordedCall {
  url: string;
  init: RequestInit;
  bodyBytes: Uint8Array;
}

function makeGrant(over: Partial<BotGrant> = {}): BotGrant {
  return grantOf(1_800_000_000_000, {
    sinkToken: GRANT_SECRET,
    meetingId: MEETING_ID,
    ...over,
  });
}

function mockFetch(handler: (call: RecordedCall, index: number) => Promise<Response> | Response) {
  const calls: RecordedCall[] = [];
  const impl: typeof fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let bodyBytes = new Uint8Array(0);
    if (typeof init.body === 'string') {
      bodyBytes = new Uint8Array(Buffer.from(init.body, 'utf8'));
    } else if (init.body instanceof Uint8Array) {
      bodyBytes = Uint8Array.from(init.body);
    }
    const call: RecordedCall = { url, init, bodyBytes };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { calls, fetch: impl };
}

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('exchangeGrant', () => {
  it('validates format constants', () => {
    expect(CHUNK_TIMEOUT_MS).toBeLessThan(15_000);
    expect(EXCHANGE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(EXCHANGE_TOKEN_FORMAT.test(GRANT_SECRET)).toBe(true);
    expect(EXCHANGE_TOKEN_FORMAT.test('too-short')).toBe(false);
  });

  it('refuses locally without calling fetch when meetingId is missing or sinkToken does not match token format', async () => {
    const noMeeting = mockFetch(() => jsonResponse(200, { token: BEARER_SECRET }));
    const grantWithoutMeeting = grantOf(1_800_000_000_000, { sinkToken: GRANT_SECRET });
    expect(await exchangeGrant(grantWithoutMeeting, KERNEL_URL, noMeeting.fetch)).toEqual({ ok: false, reason: 'GRANT_REFUSED' });
    expect(noMeeting.calls).toHaveLength(0);

    const badToken = mockFetch(() => jsonResponse(200, { token: BEARER_SECRET }));
    expect(await exchangeGrant(makeGrant({ sinkToken: 'bad-token' }), KERNEL_URL, badToken.fetch)).toEqual({ ok: false, reason: 'GRANT_REFUSED' });
    expect(badToken.calls).toHaveLength(0);
  });

  it('posts once with redirect error, JSON grant and meetingId, and returns the bearer token on 200', async () => {
    const prefixedUrl = parseKernelUrl('https://kernel.example.test/v1/') as URL;
    const mock = mockFetch(() => jsonResponse(200, { token: BEARER_SECRET, sessionId: 'sess-1', meetingId: MEETING_ID }));
    const result = await exchangeGrant(makeGrant(), prefixedUrl, mock.fetch);
    expect(result).toEqual({ ok: true, token: BEARER_SECRET });
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0];
    expect(call?.url).toBe('https://kernel.example.test/v1/api/bot/exchange');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('error');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.init.headers).toEqual({ 'content-type': 'application/json' });
    expect(JSON.parse(Buffer.from(call?.bodyBytes ?? new Uint8Array()).toString('utf8'))).toEqual({
      grant: GRANT_SECRET,
      meetingId: MEETING_ID,
    });
  });

  it('maps 401, 403 and 404 to GRANT_REFUSED without retrying', async () => {
    for (const status of [401, 403, 404]) {
      const mock = mockFetch(() => jsonResponse(status, { code: 'UNAUTHENTICATED', message: `secret-${GRANT_SECRET}` }));
      expect(await exchangeGrant(makeGrant(), KERNEL_URL, mock.fetch)).toEqual({ ok: false, reason: 'GRANT_REFUSED' });
      expect(mock.calls).toHaveLength(1);
    }
  });

  it('maps 429, 5xx, bad token shapes, invalid JSON and fetch failures to SINK_FAILED without retrying', async () => {
    const cases: Array<() => Response> = [
      () => jsonResponse(429, { code: 'RATE_LIMITED' }),
      () => jsonResponse(500, { code: 'INTERNAL' }),
      () => jsonResponse(503, { code: 'UNAVAILABLE' }),
      () => new Response('not json', { status: 200 }),
      () => jsonResponse(200, { token: 'short' }),
      () => jsonResponse(200, { token: 123 }),
      () => jsonResponse(200, null),
    ];
    for (const makeRes of cases) {
      const mock = mockFetch(() => makeRes());
      expect(await exchangeGrant(makeGrant(), KERNEL_URL, mock.fetch)).toEqual({ ok: false, reason: 'SINK_FAILED' });
      expect(mock.calls).toHaveLength(1);
    }

    const throwing = mockFetch(() => {
      throw new Error(`network failure ${KERNEL_URL.toString()} ${GRANT_SECRET}`);
    });
    expect(await exchangeGrant(makeGrant(), KERNEL_URL, throwing.fetch)).toEqual({ ok: false, reason: 'SINK_FAILED' });
    expect(throwing.calls).toHaveLength(1);

    const aborted = mockFetch(() => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    expect(await exchangeGrant(makeGrant(), KERNEL_URL, aborted.fetch)).toEqual({ ok: false, reason: 'SINK_FAILED' });
    expect(aborted.calls).toHaveLength(1);
  });
});

describe('createHttpSink and createSink', () => {
  it('returns null from createSink when kernelUrl is null and creates a working ChunkSink otherwise', async () => {
    expect(createSink(null, BEARER_SECRET)).toBeNull();
    const mock = mockFetch(() => jsonResponse(200, { duplicate: false }));
    const sink = createSink(KERNEL_URL, BEARER_SECRET, mock.fetch);
    expect(sink).not.toBeNull();
    expect(await sink?.send({ seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3]), startedAtMs: 0 }, 0)).toBe('stored');
  });

  it('posts exact slice bytes with Bearer token, audio/wav, Content-Length and redirect error', async () => {
    const mock = mockFetch(() => jsonResponse(200, { meetingId: MEETING_ID, seq: 2, duplicate: false }));
    const sink = createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch });
    const backing = new Uint8Array([99, 10, 20, 30, 40, 88]);
    const slice = backing.subarray(1, 5);
    expect(await sink.send({ seq: 2, lengthSeconds: 15, bytes: slice, startedAtMs: 0 }, 2500)).toBe('stored');
    expect(mock.calls).toHaveLength(1);
    const call = mock.calls[0];
    expect(call?.url).toBe('http://ludy:8080/api/bot/chunk?seq=2&lengthSeconds=15&startedAgoMs=2500');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('error');
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(call?.init.headers).toEqual({
      authorization: `Bearer ${BEARER_SECRET}`,
      'content-type': 'audio/wav',
      'content-length': '4',
    });
    expect(Buffer.isBuffer(call?.init.body)).toBe(true);
    expect([...(call?.bodyBytes ?? [])]).toEqual([10, 20, 30, 40]);
  });

  it('maps 200 duplicate/stored/malformed responses accurately', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    const dupMock = mockFetch(() => jsonResponse(200, { duplicate: true }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: dupMock.fetch }).send(piece, 0)).toBe('duplicate');

    const badShape = mockFetch(() => jsonResponse(200, { ok: true }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: badShape.fetch }).send(piece, 0)).toBe('retry');

    const badJson = mockFetch(() => new Response('not-json', { status: 200 }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: badJson.fetch }).send(piece, 0)).toBe('retry');
  });

  it('maps client refusal statuses to refused', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    for (const status of [401, 403, 404, 410, 413, 422]) {
      const mock = mockFetch(() => jsonResponse(status, { code: 'REFUSED' }));
      const sink = createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch });
      expect(await sink.send(piece, 0), `status ${status}`).toBe('refused');
    }
  });

  it('maps 409 BOT_NOTICE_PENDING and BOT_PIECE_BEFORE_NOTICE to notice (the session drops the audio, it is not sent again) and all other 409 responses to refused', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    const pending = mockFetch(() => jsonResponse(409, { code: 'BOT_NOTICE_PENDING' }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: pending.fetch }).send(piece, 0)).toBe('notice');
    const before = mockFetch(() => jsonResponse(409, { code: 'BOT_PIECE_BEFORE_NOTICE' }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: before.fetch }).send(piece, 0)).toBe('notice');

    for (const body of [{ code: 'LIVE_CLOSED' }, { code: 'CONSENT_MISSING' }, { code: 'MEDIA_RETENTION_PASSED' }, null]) {
      const closed = mockFetch(() => jsonResponse(409, body));
      expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: closed.fetch }).send(piece, 0)).toBe('refused');
    }

    const malformed409 = mockFetch(() => new Response('bad json', { status: 409 }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: malformed409.fetch }).send(piece, 0)).toBe('refused');
  });

  it('maps a 400 to its own answer, rejected, which is not a refused grant (#7100)', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    const mock = mockFetch(() => jsonResponse(400, { code: 'BAD_REQUEST' }));
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch }).send(piece, 0)).toBe('rejected');
  });

  it('reads retry-after in seconds, up to a cap, only on a 429 or a 503, and falls back to the backoff for any other form (#7100)', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    const answerTo = async (status: number, header: string | null) => {
      const mock = mockFetch(() => new Response('{}', { status, headers: header === null ? {} : { 'retry-after': header } }));
      return createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch }).send(piece, 0);
    };
    expect(await answerTo(429, '7')).toEqual({ answer: 'retry', afterMs: 7_000 });
    expect(await answerTo(503, '0')).toEqual({ answer: 'retry', afterMs: 0 });
    // Longer than the cap is read as the cap.
    expect(await answerTo(503, '999999')).toEqual({ answer: 'retry', afterMs: RETRY_AFTER_CAP_MS });
    // No header, a date, a negative or a fractional number, text: the plain retry.
    for (const header of [null, 'Wed, 21 Oct 2026 07:28:00 GMT', '-1', '1.5', 'soon', '', '1234567']) expect(await answerTo(429, header), String(header)).toBe('retry');
    // Another status ignores the header.
    expect(await answerTo(500, '7')).toBe('retry');
    expect(retryAfterMs(' 3 ')).toBe(3_000);
  });

  it('maps 429, 5xx, network errors and timeouts to retry', async () => {
    const piece = { seq: 0, lengthSeconds: 15, bytes: new Uint8Array([1, 2, 3, 4]), startedAtMs: 0 };
    for (const status of [429, 500, 502, 503]) {
      const mock = mockFetch(() => jsonResponse(status, { code: 'TRANSIENT' }));
      expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch }).send(piece, 0)).toBe('retry');
    }

    const throws = mockFetch(() => {
      throw new Error(`failed ${BEARER_SECRET}`);
    });
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: throws.fetch }).send(piece, 0)).toBe('retry');

    const timedOut = mockFetch(() => {
      throw new DOMException('timeout', 'TimeoutError');
    });
    expect(await createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: timedOut.fetch }).send(piece, 0)).toBe('retry');
  });
});

describe('runSession with createHttpSink', () => {
  it('drops the piece the kernel refuses with BOT_NOTICE_PENDING (it is not sent again) and delivers the audio after it, as the first piece again, on STREAM_ENDED over HTTP', async () => {
    const clock = new ManualClock();
    const server = new FakeRtms();
    const mock = mockFetch((_call, index) => {
      if (index === 0) return jsonResponse(409, { code: 'BOT_NOTICE_PENDING' });
      return jsonResponse(200, { duplicate: false });
    });
    const sink = createHttpSink({ kernelUrl: KERNEL_URL, token: BEARER_SECRET, fetchImpl: mock.fetch });
    const promise = runSession(makeGrant(), {
      connect: server.connect,
      sink,
      allowedHosts: ['.zoom.us'],
      clock,
    });
    await settle();

    for (let i = 0; i < 20; i += 1) {
      server.last('media').deliver(audioMessage(second(i)));
    }
    await settle();
    await clock.advance(1000);

    server.last('signaling').deliver({ msg_type: 9, state: 5, stop_reason: 0 });
    const result = await promise;

    // Seconds 0 to 14 were refused and dropped; seconds 15 to 19 are the last short piece, and since nothing was kept before it, it is piece 0.
    expect(result).toMatchObject({ reason: 'STREAM_ENDED', piecesStored: 1, framesDropped: 0, bytesReceived: 20 * 32_000 });
    expect(mock.calls.map((c) => c.url)).toEqual([
      'http://ludy:8080/api/bot/chunk?seq=0&lengthSeconds=15&startedAgoMs=2000',
      'http://ludy:8080/api/bot/chunk?seq=0&lengthSeconds=5&startedAgoMs=3000',
    ]);
    for (const call of mock.calls) {
      expect(call.init.headers).toMatchObject({
        authorization: `Bearer ${BEARER_SECRET}`,
        'content-type': 'audio/wav',
      });
      expect(Buffer.from(call.bodyBytes.subarray(0, 4)).toString()).toBe('RIFF');
      expect(Buffer.from(call.bodyBytes.subarray(8, 12)).toString()).toBe('WAVE');
    }
    expect(mock.calls[0]?.bodyBytes.byteLength).toBe(44 + 15 * 32_000);
    expect(mock.calls[0]?.bodyBytes[44]).toBe(0);
    expect(mock.calls[1]?.bodyBytes.byteLength).toBe(44 + 5 * 32_000);
    expect(mock.calls[1]?.bodyBytes[44]).toBe(15);
  });
});
