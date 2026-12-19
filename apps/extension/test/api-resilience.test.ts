// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for extension API transport resilience: MIME codec stripping, Retry-After & abortable backoff,
// presigned grant/response validation, and bounded default request/upload timeouts (#9971).
import { describe, expect, it, vi } from 'vitest';
import { createClient, LudyError, parseRetryAfterMs } from '../src/api.ts';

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
