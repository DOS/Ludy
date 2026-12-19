// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for extension API transport resilience: MIME codec stripping, Retry-After & abortable backoff,
// presigned grant/response validation, and bounded default request/upload timeouts (#9971).
import { describe, expect, it, vi } from 'vitest';
import {
  clampNonNegativeInt,
  createClient,
  LudyError,
  parseRetryAfterMs,
  readExchangeCodeResponse,
  readMeResponse,
} from '../src/api.ts';

const MEETING_ID = '11111111-1111-4111-8111-111111111111';

describe('parseRetryAfterMs (#9971)', () => {
  it('parses delta-seconds and clamps to 60 seconds', () => {
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs('5')).toBe(5_000);
    expect(parseRetryAfterMs(' 12 ')).toBe(12_000);
    expect(parseRetryAfterMs('1.5')).toBe(1_500);
    expect(parseRetryAfterMs('60')).toBe(60_000);
    expect(parseRetryAfterMs('120')).toBe(60_000);
    expect(parseRetryAfterMs('999999')).toBe(60_000);
  });

  it('parses HTTP-date relative to now and clamps to [0, 60s]', () => {
    const now = Date.parse('Fri, 18 Dec 2026 18:00:00 GMT');
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 18:00:07 GMT', now)).toBe(7_000);
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 18:05:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfterMs('Fri, 18 Dec 2026 17:59:30 GMT', now)).toBe(0);
  });

  it('returns undefined for missing or malformed Retry-After headers', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('   ')).toBeUndefined();
    expect(parseRetryAfterMs('-5')).toBeUndefined();
    expect(parseRetryAfterMs('foo 1')).toBeUndefined();
    expect(parseRetryAfterMs('not-a-date')).toBeUndefined();
  });
});

describe('direct uploadMedia MIME codec stripping (#9971)', () => {
  it('strips codec parameters and lowercases valid audio/video MIME types', async () => {
    const seenTypes: Array<string | null> = [];
    const fetchImpl = vi.fn(async (_input: string, init?: RequestInit) => {
      seenTypes.push(new Headers(init?.headers).get('content-type'));
      return Response.json({ fileId: 'file-1' });
    });
    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);

    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'audio',
      file: new File(['a'], 'a.webm', { type: 'audio/webm;codecs=opus' }),
      lengthSeconds: 10,
      uploads: 'direct',
    });
    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'video',
      file: new File(['v'], 'v.webm', { type: 'video/webm;codecs=vp8,opus' }),
      lengthSeconds: 20,
      uploads: 'direct',
    });
    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'video',
      file: new File(['v'], 'v.mp4', { type: 'VIDEO/MP4; codecs="avc1.42E01E, mp4a.40.2"' }),
      lengthSeconds: 30,
      uploads: 'direct',
    });
    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'audio',
      file: new File(['x'], 'bad.html', { type: 'text/html; charset=utf-8' }),
      lengthSeconds: 5,
      uploads: 'direct',
    });
    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'audio',
      file: new File(['x'], 'empty.bin', { type: '' }),
      lengthSeconds: 5,
      uploads: 'direct',
    });

    expect(seenTypes).toEqual([
      'audio/webm',
      'video/webm',
      'video/mp4',
      'application/octet-stream',
      'application/octet-stream',
    ]);
  });
});

describe('Retry-After, abortable retryWhileBusy, and presigned grant/upload validation (#9971)', () => {
  it('populates LudyError.retryAfterMs from Retry-After header and honors delta-seconds over backoff', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: 'RATE_LIMITED', message: 'Slow down' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '5' },
        });
      }
      return Response.json({ json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-18T18:00:00.000Z' } });
    });

    // Also verify Retry-After is exposed on LudyError when retries are not involved.
    const singleClient = createClient('https://api.ludy.vn', 'crx_tok', async () =>
      new Response(JSON.stringify({ code: 'RATE_LIMITED', message: 'Slow down' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '90' },
      }),
    );
    await expect(singleClient.me()).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      status: 429,
      retryAfterMs: 60_000,
    });

    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);
    vi.useFakeTimers();
    try {
      const pending = client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 30 });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;
      expect(res).toEqual({ meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-18T18:00:00.000Z' });
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('honors HTTP-date Retry-After on presigned grant 429/503 retries and clamps at 60s', async () => {
    const baseTime = Date.parse('Fri, 18 Dec 2026 18:00:00 GMT');
    let grantCalls = 0;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string) => {
      urls.push(input);
      if (input.endsWith('/api/files/uploads')) {
        grantCalls += 1;
        if (grantCalls === 1) {
          return new Response(JSON.stringify({ code: 'RATE_LIMITED', message: 'Wait' }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': 'Fri, 18 Dec 2026 18:00:04 GMT' },
          });
        }
        if (grantCalls === 2) {
          return new Response(JSON.stringify({ code: 'UNAVAILABLE', message: 'Busy' }), {
            status: 503,
            headers: { 'content-type': 'application/json', 'retry-after': 'Fri, 18 Dec 2026 18:05:00 GMT' },
          });
        }
        return Response.json({ uploadId: 'u-1', url: 'https://bucket.example/upload', fields: { key: 'k' } });
      }
      if (input === 'https://bucket.example/upload') {
        return new Response(null, { status: 204 });
      }
      return Response.json({ fileId: 'file-presigned-1' });
    });

    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(baseTime);
      const pending = client.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['abc'], 'a.webm', { type: 'audio/webm;codecs=opus' }),
        lengthSeconds: 12,
        uploads: 'presigned',
      });
      await vi.advanceTimersByTimeAsync(3_999);
      expect(grantCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(grantCalls).toBe(2);
      // Second Retry-After is 5 minutes in the future -> clamped to 60s.
      await vi.advanceTimersByTimeAsync(59_999);
      expect(grantCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      const uploaded = await pending;
      expect(uploaded).toEqual({ fileId: 'file-presigned-1' });
      expect(grantCalls).toBe(3);
      expect(urls).toEqual([
        'https://api.ludy.vn/api/files/uploads',
        'https://api.ludy.vn/api/files/uploads',
        'https://api.ludy.vn/api/files/uploads',
        'https://bucket.example/upload',
        `https://api.ludy.vn/api/meetings/${MEETING_ID}/media`,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts retryWhileBusy promptly during backoff sleep and skips fetch if already aborted', async () => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return new Response(JSON.stringify({ code: 'RATE_LIMITED', message: 'Busy' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      });
    });

    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);

    // Pre-aborted signal must not even invoke fetch.
    const preAborted = new AbortController();
    preAborted.abort(new Error('already-cancelled'));
    await expect(
      client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 5 }, { signal: preAborted.signal }),
    ).rejects.toThrow('already-cancelled');
    expect(calls).toBe(0);

    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const pending = client.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 5,
        uploads: 'direct',
        signal: controller.signal,
      });
      // Let attempt 1 resolve its 429 and enter the 30s sleep.
      await vi.advanceTimersByTimeAsync(100);
      expect(calls).toBe(1);

      const abortErr = new Error('user-cancelled');
      const expectation = expect(pending).rejects.toBe(abortErr);
      controller.abort(abortErr);
      await expectation;
      // Advancing timers must not trigger any follow-up retry.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['non-JSON body', () => new Response('<html>oops</html>', { status: 200 })],
    ['missing uploadId', () => Response.json({ url: 'https://bucket.example/stage', fields: { key: 'k' } })],
    ['blank uploadId', () => Response.json({ uploadId: '  ', url: 'https://bucket.example/stage', fields: {} })],
    ['missing url', () => Response.json({ uploadId: 'u1', fields: {} })],
    ['unparseable url', () => Response.json({ uploadId: 'u1', url: 'not-a-url', fields: {} })],
    ['null fields', () => Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: null })],
    ['array fields', () => Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: ['k'] })],
    ['non-string field value', () => Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 123 } })],
  ])('rejects malformed presigned grant (%s) with BAD_RESPONSE 502 without calling storage', async (_label, makeGrantResponse) => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (input: string) => {
      urls.push(input);
      return makeGrantResponse();
    });
    const client = createClient('https://api.ludy.vn', 'crx_tok', fetchImpl);
    await expect(
      client.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      }),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });
    expect(urls).toEqual(['https://api.ludy.vn/api/files/uploads']);
  });

  it('rejects malformed Uploaded payloads (missing/invalid fileId) with BAD_RESPONSE 502 on both direct and presigned uploads', async () => {
    const directMissing = createClient('https://api.ludy.vn', 'crx_tok', async () => Response.json({}));
    await expect(
      directMissing.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'direct',
      }),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

    const directNonJson = createClient('https://api.ludy.vn', 'crx_tok', async () => new Response('not-json', { status: 200 }));
    await expect(
      directNonJson.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'direct',
      }),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

    const presignedBadDone = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) {
        return Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 'k' } });
      }
      if (input === 'https://bucket.example/stage') {
        return new Response(null, { status: 204 });
      }
      return Response.json({ fileId: '' });
    });
    await expect(
      presignedBadDone.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'video',
        file: new File(['v'], 'v.webm', { type: 'video/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      }),
    ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });
  });
});

describe('bounded default request and upload timeouts (#9971)', () => {
  const hangingFetch = (_input: string, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) {
        reject(signal.reason ?? new Error('aborted'));
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    });

  it('aborts hung standard API calls with the default request timeout', async () => {
    const client = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { requestTimeoutMs: 25 });
    await expect(client.me()).rejects.toThrow();
  });

  it('composes caller signal with default timeout (caller abort or timeout whichever fires first)', async () => {
    const client = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { requestTimeoutMs: 30 });

    // Caller never aborts -> default timeout fires.
    const neverAbort = new AbortController();
    await expect(client.me({ signal: neverAbort.signal })).rejects.toThrow();

    // Caller aborts before default timeout -> caller reason fires.
    const slowTimeoutClient = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { requestTimeoutMs: 10_000 });
    const caller = new AbortController();
    const pending = slowTimeoutClient.me({ signal: caller.signal });
    const reason = new Error('caller-stopped');
    const expectation = expect(pending).rejects.toBe(reason);
    caller.abort(reason);
    await expectation;
  });

  it('aborts hung direct and presigned S3 uploads cleanly with uploadTimeoutMs', async () => {
    const directClient = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { uploadTimeoutMs: 25 });
    await expect(
      directClient.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'direct',
      }),
    ).rejects.toThrow();

    const presignedClient = createClient(
      'https://api.ludy.vn',
      'crx_tok',
      (input, init) => {
        if (input.endsWith('/api/files/uploads')) {
          return Promise.resolve(Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 'k' } }));
        }
        return hangingFetch(input, init);
      },
      { requestTimeoutMs: 5_000, uploadTimeoutMs: 25 },
    );
    const err = await presignedClient
      .uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      })
      .catch((caught: unknown) => caught);
    expect(err).toBeDefined();
    // Timeout on S3 upload aborts cleanly rather than being swallowed into STORAGE_UPLOAD_FAILED.
    expect(err).not.toBeInstanceOf(LudyError);

    // Presigned completion (/api/meetings/:id/media) uses uploadTimeoutMs (not requestTimeoutMs) because the kernel seals and probes the staged file.
    const slowFinalizeClient = createClient(
      'https://api.ludy.vn',
      'crx_tok',
      (input, init) => {
        if (input.endsWith('/api/files/uploads')) {
          return Promise.resolve(Response.json({ uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 'k' } }));
        }
        if (input === 'https://bucket.example/stage') {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(Response.json({ fileId: 'file-sealed-1' })), 40);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(init.signal?.reason ?? new Error('aborted'));
            },
            { once: true },
          );
        });
      },
      { requestTimeoutMs: 15, uploadTimeoutMs: 250 },
    );
    await expect(
      slowFinalizeClient.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      }),
    ).resolves.toEqual({ fileId: 'file-sealed-1' });
  });

  it('falls back cleanly when AbortSignal.any is unavailable', async () => {
    const origAnyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
    try {
      const client = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { requestTimeoutMs: 25 });
      const caller = new AbortController();
      await expect(client.me({ signal: caller.signal })).rejects.toMatchObject({ name: 'TimeoutError' });

      const slowClient = createClient('https://api.ludy.vn', 'crx_tok', hangingFetch, { requestTimeoutMs: 10_000 });
      const caller2 = new AbortController();
      const pending = slowClient.me({ signal: caller2.signal });
      const custom = new Error('fallback-caller-abort');
      const expectation = expect(pending).rejects.toBe(custom);
      caller2.abort(custom);
      await expectation;
    } finally {
      if (origAnyDescriptor) {
        Object.defineProperty(AbortSignal, 'any', origAnyDescriptor);
      } else {
        delete (AbortSignal as { any?: unknown }).any;
      }
    }
  });
});

describe('presigned storage retry and non-JSON 200 normalization (#10032)', () => {
  const grantBody = { uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 'k' } };
  const upload = (client: ReturnType<typeof createClient>) =>
    client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'audio',
      file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
      lengthSeconds: 10,
      uploads: 'presigned',
    });

  it('retries a transient storage 503 with a fresh form and then succeeds', async () => {
    let stageCalls = 0;
    const bodies: unknown[] = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (input, init) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      if (input === 'https://bucket.example/stage') {
        stageCalls += 1;
        bodies.push(init?.body);
        return stageCalls === 1 ? new Response(null, { status: 503, headers: { 'retry-after': '2' } }) : new Response(null, { status: 204 });
      }
      return Response.json({ fileId: 'file-1' });
    });
    vi.useFakeTimers();
    try {
      const pending = upload(client);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(stageCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual({ fileId: 'file-1' });
      expect(stageCalls).toBe(2);
      expect(bodies[0]).not.toBe(bodies[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a storage network error once and then succeeds', async () => {
    let stageCalls = 0;
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      if (input === 'https://bucket.example/stage') {
        stageCalls += 1;
        if (stageCalls === 1) throw new TypeError('network down');
        return new Response(null, { status: 204 });
      }
      return Response.json({ fileId: 'file-2' });
    });
    vi.useFakeTimers();
    try {
      const pending = upload(client);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toEqual({ fileId: 'file-2' });
      expect(stageCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a permanent storage 403', async () => {
    let stageCalls = 0;
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      stageCalls += 1;
      return new Response(null, { status: 403 });
    });
    await expect(upload(client)).rejects.toMatchObject({ code: 'STORAGE_UPLOAD_FAILED', status: 403 });
    expect(stageCalls).toBe(1);
  });

  it('gives up with STORAGE_UPLOAD_FAILED after the bounded retries on a persistent 500', async () => {
    let stageCalls = 0;
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      stageCalls += 1;
      return new Response(null, { status: 500 });
    });
    vi.useFakeTimers();
    try {
      const pending = upload(client).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ code: 'STORAGE_UPLOAD_FAILED', status: 500 });
      expect(stageCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turns a captive-portal HTML 200 into BAD_RESPONSE on the client methods', async () => {
    const html = async () => new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    const client = createClient('https://api.ludy.vn', 'crx_tok', html);
    const bad = { code: 'BAD_RESPONSE', status: 502 };
    await expect(client.config()).rejects.toMatchObject(bad);
    await expect(client.exchangeCode('c', 'v')).rejects.toMatchObject(bad);
    await expect(client.me()).rejects.toMatchObject(bad);
    await expect(client.agendaNext()).rejects.toMatchObject(bad);
    await expect(client.agendaPrep()).rejects.toMatchObject(bad);
    await expect(client.clipNote({ title: 't' })).rejects.toMatchObject(bad);
    await expect(client.quickCaptureTodo({ title: 't' })).rejects.toMatchObject(bad);
    await expect(client.createMeeting({ title: 't', keepVideo: false, consentMethod: 'verbal', liveNotes: false } as never)).rejects.toMatchObject(bad);
    await expect(client.captureHeartbeat({ meetingId: MEETING_ID })).rejects.toMatchObject(bad);
  });
});

describe('exchangeCode and me runtime validation (#10165)', () => {
  it('accepts valid exchangeCode payloads with or without tokenId and copies scopes', async () => {
    const rawScopes = ['meetings', 'notes'];
    const withTokenId = readExchangeCodeResponse({
      token: 'crx_tok_1',
      tokenId: 'tok-1',
      orgId: 'org-1',
      scopes: rawScopes,
      expiresAt: '2027-01-01T00:00:00.000Z',
      extraIgnored: true,
    });
    expect(withTokenId).toEqual({
      token: 'crx_tok_1',
      tokenId: 'tok-1',
      orgId: 'org-1',
      scopes: ['meetings', 'notes'],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(withTokenId.scopes).not.toBe(rawScopes);

    const withoutTokenId = readExchangeCodeResponse({
      token: 'crx_tok_2',
      orgId: 'org-2',
      scopes: [],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect(withoutTokenId).toEqual({
      token: 'crx_tok_2',
      orgId: 'org-2',
      scopes: [],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    expect('tokenId' in withoutTokenId).toBe(false);

    const client = createClient('https://api.ludy.vn', null, async () =>
      Response.json({
        token: 'crx_tok_3',
        tokenId: 'tok-3',
        orgId: 'org-3',
        scopes: ['meetings'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    await expect(client.exchangeCode('code-1', 'verifier-1')).resolves.toEqual({
      token: 'crx_tok_3',
      tokenId: 'tok-3',
      orgId: 'org-3',
      scopes: ['meetings'],
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
  });

  it.each([
    ['captive-portal empty object', {}],
    ['null body', null],
    ['array body', []],
    ['missing token', { orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['blank token', { token: '   ', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['missing orgId', { token: 'crx_1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['blank orgId', { token: 'crx_1', orgId: ' ', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['missing expiresAt', { token: 'crx_1', orgId: 'org-1', scopes: ['meetings'] }],
    ['blank expiresAt', { token: 'crx_1', orgId: 'org-1', scopes: ['meetings'], expiresAt: '  ' }],
    ['blank tokenId', { token: 'crx_1', tokenId: ' ', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['non-string tokenId', { token: 'crx_1', tokenId: 42, orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['non-array scopes', { token: 'crx_1', orgId: 'org-1', scopes: 'meetings', expiresAt: '2027-01-01T00:00:00Z' }],
    ['non-string scope entry', { token: 'crx_1', orgId: 'org-1', scopes: ['meetings', 123], expiresAt: '2027-01-01T00:00:00Z' }],
    ['blank scope entry', { token: 'crx_1', orgId: 'org-1', scopes: ['meetings', '  '], expiresAt: '2027-01-01T00:00:00Z' }],
  ])('rejects malformed exchangeCode payload (%s) with BAD_RESPONSE 502', async (_label, payload) => {
    expect(() => readExchangeCodeResponse(payload)).toThrow(LudyError);
    const client = createClient('https://api.ludy.vn', null, async () => Response.json(payload));
    await expect(client.exchangeCode('code-1', 'verifier-1')).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });
  });

  it('accepts valid me payloads, preserves optional orgName, and prevents prototype pollution on features', async () => {
    const parsedWithOrgName = readMeResponse({
      tokenId: 'tok-1',
      orgId: 'org-1',
      orgName: 'Công ty A',
      scopes: ['meetings', 'agenda'],
      expiresAt: '2027-01-01T00:00:00.000Z',
      features: { meetings: true, agenda: false },
    });
    expect(parsedWithOrgName).toEqual({
      tokenId: 'tok-1',
      orgId: 'org-1',
      orgName: 'Công ty A',
      scopes: ['meetings', 'agenda'],
      expiresAt: '2027-01-01T00:00:00.000Z',
      features: { meetings: true, agenda: false },
    });

    const parsedNullOrgName = readMeResponse({
      tokenId: 'tok-2',
      orgId: 'org-2',
      orgName: null,
      scopes: [],
      expiresAt: '2027-01-01T00:00:00.000Z',
      features: {},
    });
    expect(parsedNullOrgName.orgName).toBeNull();

    const parsedOmittedOrgName = readMeResponse(
      JSON.parse(
        '{"tokenId":"tok-3","orgId":"org-3","scopes":["meetings"],"expiresAt":"2027-01-01T00:00:00.000Z","features":{"meetings":true,"__proto__":false}}',
      ),
    );
    expect('orgName' in parsedOmittedOrgName).toBe(false);
    expect(Object.getPrototypeOf(parsedOmittedOrgName.features)).toBe(Object.prototype);
    expect(Object.hasOwn(parsedOmittedOrgName.features, '__proto__')).toBe(true);
    expect(parsedOmittedOrgName.features.meetings).toBe(true);
  });

  it.each([
    ['captive-portal empty object', {}],
    ['missing tokenId', { orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['blank tokenId', { tokenId: ' ', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['missing orgId', { tokenId: 'tok-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['blank orgId', { tokenId: 'tok-1', orgId: '', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['missing expiresAt', { tokenId: 'tok-1', orgId: 'org-1', scopes: ['meetings'], features: {} }],
    ['non-string orgName', { tokenId: 'tok-1', orgId: 'org-1', orgName: 123, scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['missing scopes', { tokenId: 'tok-1', orgId: 'org-1', expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['non-array scopes', { tokenId: 'tok-1', orgId: 'org-1', scopes: 'meetings', expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['non-string scope entry', { tokenId: 'tok-1', orgId: 'org-1', scopes: [null], expiresAt: '2027-01-01T00:00:00Z', features: {} }],
    ['missing features', { tokenId: 'tok-1', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z' }],
    ['null features', { tokenId: 'tok-1', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: null }],
    ['array features', { tokenId: 'tok-1', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: ['meetings'] }],
    ['non-boolean feature value', { tokenId: 'tok-1', orgId: 'org-1', scopes: ['meetings'], expiresAt: '2027-01-01T00:00:00Z', features: { meetings: 'yes' } }],
  ])('rejects malformed me payload (%s) with BAD_RESPONSE 502', async (_label, payload) => {
    expect(() => readMeResponse(payload)).toThrow(LudyError);
    const client = createClient('https://api.ludy.vn', 'crx_tok', async () => Response.json(payload));
    await expect(client.me()).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });
  });
});

describe('numeric clamping, storage body cleanup, and appendMeetingNote checks (#10165)', () => {
  it('clamps NaN, non-finite, negative, and fractional values via clampNonNegativeInt', () => {
    expect(clampNonNegativeInt(Number.NaN)).toBe(0);
    expect(clampNonNegativeInt(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampNonNegativeInt(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(clampNonNegativeInt(-5)).toBe(0);
    expect(clampNonNegativeInt(-0)).toBe(0);
    expect(clampNonNegativeInt(0)).toBe(0);
    expect(clampNonNegativeInt(12.9)).toBe(12);
    expect(clampNonNegativeInt(100_000, 86_400)).toBe(86_400);
    expect(clampNonNegativeInt(Number.NaN, 86_400)).toBe(0);
    expect(clampNonNegativeInt(Number.POSITIVE_INFINITY, 86_400)).toBe(0);
  });

  it('guards NaN, non-finite, and negative numbers in appendMeetingNote, sendLiveChunk, recordingStopped, and uploadMedia', async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (url, init) => {
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      requests.push({ url, body: parsedBody });
      if (url.endsWith('/api/rpc/meetings/notesAppend')) {
        return Response.json({ json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T00:00:00.000Z' } });
      }
      if (url.endsWith('/api/files/uploads')) {
        return Response.json({ uploadId: 'u-1', url: 'https://bucket.example/stage', fields: { key: 'k' } });
      }
      if (url === 'https://bucket.example/stage') {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/media')) {
        return Response.json({ fileId: 'file-1' });
      }
      return Response.json({ ok: true });
    });

    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: Number.NaN });
    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: Number.POSITIVE_INFINITY });
    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: -10 });
    await client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 99_999 });
    expect(requests.slice(0, 4).map((r) => (r.body as { json: { elapsedSeconds: number } }).json.elapsedSeconds)).toEqual([
      0,
      0,
      0,
      86_400,
    ]);

    await client.sendLiveChunk({
      meetingId: MEETING_ID,
      seq: Number.NaN,
      lengthSeconds: -3.5,
      blob: new Blob(['a'], { type: 'audio/webm' }),
    });
    await client.sendLiveChunk({
      meetingId: MEETING_ID,
      seq: -2,
      lengthSeconds: Number.POSITIVE_INFINITY,
      blob: new Blob(['a'], { type: 'audio/webm' }),
    });
    const chunkUrl1 = new URL(requests[4]!.url);
    const chunkUrl2 = new URL(requests[5]!.url);
    expect(chunkUrl1.searchParams.get('seq')).toBe('0');
    expect(chunkUrl1.searchParams.get('lengthSeconds')).toBe('0');
    expect(chunkUrl2.searchParams.get('seq')).toBe('0');
    expect(chunkUrl2.searchParams.get('lengthSeconds')).toBe('0');

    await client.recordingStopped({ meetingId: MEETING_ID, lengthSeconds: Number.NaN });
    await client.recordingStopped({ meetingId: MEETING_ID, lengthSeconds: -7 });
    await client.recordingStopped({ meetingId: MEETING_ID, lengthSeconds: 18.9 });
    await client.recordingStopped({ meetingId: MEETING_ID });
    expect((requests[6]!.body as { json: Record<string, unknown> }).json.lengthSeconds).toBe(0);
    expect((requests[7]!.body as { json: Record<string, unknown> }).json.lengthSeconds).toBe(0);
    expect((requests[8]!.body as { json: Record<string, unknown> }).json.lengthSeconds).toBe(18);
    expect('lengthSeconds' in (requests[9]!.body as { json: Record<string, unknown> }).json).toBe(false);

    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'audio',
      file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
      lengthSeconds: Number.NaN,
      uploads: 'direct',
    });
    expect(new URL(requests[10]!.url).searchParams.get('lengthSeconds')).toBe('0');

    await client.uploadMedia({
      meetingId: MEETING_ID,
      kind: 'video',
      file: new File(['v'], 'v.webm', { type: 'video/webm' }),
      lengthSeconds: Number.NEGATIVE_INFINITY,
      uploads: 'presigned',
    });
    expect((requests[13]!.body as { lengthSeconds: number }).lengthSeconds).toBe(0);
  });

  it('cancels failed storage response body streams on permanent 403 and on final retry exhaustion', async () => {
    const grantBody = { uploadId: 'u1', url: 'https://bucket.example/stage', fields: { key: 'k' } };
    const makeResponseWithCancelSpy = (status: number) => {
      const cancel = vi.fn(async () => undefined);
      const res = new Response('error body', { status });
      Object.defineProperty(res, 'body', {
        value: { cancel },
        configurable: true,
      });
      return { res, cancel };
    };

    const permanent403 = makeResponseWithCancelSpy(403);
    const client403 = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      return permanent403.res;
    });
    await expect(
      client403.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      }),
    ).rejects.toMatchObject({ code: 'STORAGE_UPLOAD_FAILED', status: 403 });
    expect(permanent403.cancel).toHaveBeenCalledTimes(1);

    const cancels500: Array<ReturnType<typeof vi.fn>> = [];
    const client500 = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      const built = makeResponseWithCancelSpy(500);
      cancels500.push(built.cancel);
      return built.res;
    });
    vi.useFakeTimers();
    try {
      const pending = client500
        .uploadMedia({
          meetingId: MEETING_ID,
          kind: 'audio',
          file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
          lengthSeconds: 10,
          uploads: 'presigned',
        })
        .catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await pending).toMatchObject({ code: 'STORAGE_UPLOAD_FAILED', status: 500 });
      expect(cancels500).toHaveLength(3);
      for (const spy of cancels500) expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }

    const ok200 = makeResponseWithCancelSpy(200);
    const clientOk = createClient('https://api.ludy.vn', 'crx_tok', async (input) => {
      if (input.endsWith('/api/files/uploads')) return Response.json(grantBody);
      if (input === 'https://bucket.example/stage') return ok200.res;
      return Response.json({ fileId: 'file-ok' });
    });
    await expect(
      clientOk.uploadMedia({
        meetingId: MEETING_ID,
        kind: 'audio',
        file: new File(['a'], 'a.webm', { type: 'audio/webm' }),
        lengthSeconds: 10,
        uploads: 'presigned',
      }),
    ).resolves.toEqual({ fileId: 'file-ok' });
    expect(ok200.cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['mismatched meetingId', { json: { meetingId: '22222222-2222-4222-8222-222222222222', saved: true, updatedAt: '2026-12-19T00:00:00Z' } }],
    ['empty updatedAt', { json: { meetingId: MEETING_ID, saved: true, updatedAt: '' } }],
    ['whitespace updatedAt', { json: { meetingId: MEETING_ID, saved: true, updatedAt: '   ' } }],
    ['missing json envelope', { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T00:00:00Z' }],
    ['array json envelope', { json: [] }],
  ])('rejects appendMeetingNote response with %s as BAD_RESPONSE 502', async (_label, payload) => {
    const client = createClient('https://api.ludy.vn', 'crx_tok', async () => Response.json(payload));
    await expect(client.appendMeetingNote({ meetingId: MEETING_ID, elapsedSeconds: 15 })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 502,
    });
  });
});
