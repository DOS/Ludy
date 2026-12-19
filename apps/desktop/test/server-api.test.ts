// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Desktop server-api hardening (#10374): upload grant/finalize validation,
// transient upload retries, live-chunk buffer wiping, finite numeric and retry bounds,
// unread response body cancellation, notification caps/dedup, and surrogate-safe truncation.
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/exchange.ts';
import {
  DesktopApiError,
  MAX_DESKTOP_NOTIFICATIONS,
  appendMeetingNote,
  clipDesktopNote,
  createDesktopMeeting,
  fetchDesktopMe,
  fetchPublicConfig,
  quickCaptureDesktopTodo,
  readCaptureSuggestion,
  readDesktopNotifications,
  readLinkTargets,
  sendDesktopLiveChunk,
  sendDesktopRecordingStopped,
  uploadDesktopMedia,
} from '../src/server-api.ts';

const LUDY_URL = 'https://ludy.example.vn';
const TOKEN = `crx_${'a'.repeat(43)}`;
const MEETING_ID = '11111111-1111-4111-8111-111111111111';
const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
const STORAGE_URL = 'https://storage.example.vn/upload';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function rawResponse(status: number, body: string, contentType = 'application/json'): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

function trackedStreamResponse(status: number, text = 'unread-body'): { response: Response; wasCancelled: () => boolean } {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, { status }),
    wasCancelled: () => cancelled,
  };
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('upload grant, finalize/direct fileId, and create-ID runtime validation (#10374)', () => {
  it('rejects malformed presigned grants with non-retryable BAD_RESPONSE on the first attempt', async () => {
    const malformedGrantResponses: Array<{ label: string; make: () => Response }> = [
      { label: 'html instead of json', make: () => rawResponse(200, '<html>captive portal</html>', 'text/html') },
      { label: 'null body', make: () => jsonResponse(200, null) },
      { label: 'array body', make: () => jsonResponse(200, []) },
      { label: 'missing uploadId', make: () => jsonResponse(200, { url: STORAGE_URL, fields: {} }) },
      { label: 'blank uploadId', make: () => jsonResponse(200, { uploadId: '   ', url: STORAGE_URL, fields: {} }) },
      { label: 'missing url', make: () => jsonResponse(200, { uploadId: 'u1', fields: {} }) },
      { label: 'invalid url syntax', make: () => jsonResponse(200, { uploadId: 'u1', url: 'not-a-url', fields: {} }) },
      { label: 'array fields', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: [] }) },
      { label: 'null fields', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: null }) },
      { label: 'non-string field value', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { key: 123 } }) },
      { label: 'proto field key', make: () => rawResponse(200, `{"uploadId":"u1","url":"${STORAGE_URL}","fields":{"__proto__":"evil"}}`) },
      { label: 'constructor field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { constructor: 'evil' } }) },
      { label: 'prototype field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { prototype: 'evil' } }) },
      { label: 'reserved file field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { file: 'spoof' } }) },
      { label: 'reserved uppercase FILE key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { FILE: 'spoof' } }) },
      { label: 'blank field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { '  ': 'val' } }) },
      { label: 'padded field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { ' file ': 'spoof' } }) },
      { label: 'crlf field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { 'bad\r\nkey': 'val' } }) },
      { label: 'ascii control field key', make: () => jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { 'bad\u0007key': 'val' } }) },
      {
        label: 'too many fields',
        make: () => {
          const fields: Record<string, string> = {};
          for (let i = 0; i < 65; i += 1) fields[`k${i}`] = 'v';
          return jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields });
        },
      },
    ];

    for (const testCase of malformedGrantResponses) {
      let calls = 0;
      const err = await uploadDesktopMedia(
        async () => {
          calls += 1;
          return testCase.make();
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ).catch((e: unknown) => e);

      expect(err, testCase.label).toBeInstanceOf(DesktopApiError);
      expect((err as DesktopApiError).code, testCase.label).toBe('BAD_RESPONSE');
      expect((err as DesktopApiError).status, testCase.label).toBe(502);
      expect(calls, testCase.label).toBe(1);
    }
  });

  it('rejects malformed finalize and direct fileId responses with non-retryable BAD_RESPONSE', async () => {
    const badFinalBodies: Array<() => Response> = [
      () => rawResponse(200, 'not-json', 'text/plain'),
      () => jsonResponse(200, {}),
      () => jsonResponse(200, { fileId: '' }),
      () => jsonResponse(200, { fileId: '   ' }),
      () => jsonResponse(200, { fileId: 42 }),
      () => jsonResponse(200, null),
      () => jsonResponse(200, ['file-1']),
    ];

    for (const makeBad of badFinalBodies) {
      let finCalls = 0;
      const presignedErr = await uploadDesktopMedia(
        async (url) => {
          const u = String(url);
          if (u.endsWith('/api/files/uploads')) {
            return jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: { key: 'k' } });
          }
          if (u === STORAGE_URL) {
            return new Response(null, { status: 204 });
          }
          finCalls += 1;
          return makeBad();
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ).catch((e: unknown) => e);

      expect(presignedErr).toBeInstanceOf(DesktopApiError);
      expect((presignedErr as DesktopApiError).code).toBe('BAD_RESPONSE');
      expect((presignedErr as DesktopApiError).status).toBe(502);
      expect(finCalls).toBe(1);

      let directCalls = 0;
      const directErr = await uploadDesktopMedia(
        async () => {
          directCalls += 1;
          return makeBad();
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'direct' },
        { sleep: async () => undefined, maxRetries: 3 },
      ).catch((e: unknown) => e);

      expect(directErr).toBeInstanceOf(DesktopApiError);
      expect((directErr as DesktopApiError).code).toBe('BAD_RESPONSE');
      expect((directErr as DesktopApiError).status).toBe(502);
      expect(directCalls).toBe(1);
    }
  });

  it('rejects empty or whitespace-only IDs in createDesktopMeeting, clipDesktopNote, quickCaptureDesktopTodo, and appendMeetingNote', async () => {
    const meetingInput = {
      title: 'Weekly sync',
      consentMethod: 'in_call_chat' as const,
      consentNoticeVersion: 'v1',
      liveNotes: false,
    };

    for (const badId of ['', '   ', null, 123]) {
      await expect(
        createDesktopMeeting(async () => jsonResponse(200, { json: { meetingId: badId } }), LUDY_URL, TOKEN, meetingInput),
      ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

      await expect(
        clipDesktopNote(async () => jsonResponse(200, { json: { noteId: badId } }), LUDY_URL, TOKEN, { title: 'Note', body: 'Body', tags: [] }),
      ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

      await expect(
        quickCaptureDesktopTodo(async () => jsonResponse(200, { json: { todoId: badId } }), LUDY_URL, TOKEN, {
          title: 'Todo',
          details: '',
          dueOn: null,
          dueTime: null,
        }),
      ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });

      await expect(
        appendMeetingNote(
          async () => jsonResponse(200, { json: { meetingId: badId, saved: true, updatedAt: '2026-12-19T10:00:00.000Z' } }),
          LUDY_URL,
          TOKEN,
          { meetingId: MEETING_ID, elapsedSeconds: 10 },
        ),
      ).rejects.toMatchObject({ code: 'BAD_RESPONSE', status: 502 });
    }

    expect(
      await createDesktopMeeting(async () => jsonResponse(200, { json: { meetingId: '  mtg-trimmed  ' } }), LUDY_URL, TOKEN, meetingInput),
    ).toEqual({ meetingId: 'mtg-trimmed' });
    expect(
      await clipDesktopNote(async () => jsonResponse(200, { json: { noteId: '  note-trimmed  ' } }), LUDY_URL, TOKEN, { title: 'T', body: 'B', tags: [] }),
    ).toEqual({ noteId: 'note-trimmed' });
    expect(
      await quickCaptureDesktopTodo(async () => jsonResponse(200, { json: { todoId: '  todo-trimmed  ' } }), LUDY_URL, TOKEN, {
        title: 'T',
        details: '',
        dueOn: null,
        dueTime: null,
      }),
    ).toEqual({ todoId: 'todo-trimmed' });
  });
});

describe('transient retry support on presigned finalize & direct upload and retry bounds (#10374)', () => {
  it('retries transient network, 502, and 504 errors on presigned finalize while skipping 4xx and aborted signals', async () => {
    let finCalls = 0;
    const res = await uploadDesktopMedia(
      async (url) => {
        const u = String(url);
        if (u.endsWith('/api/files/uploads')) {
          return jsonResponse(200, { uploadId: 'u-fin', url: STORAGE_URL, fields: { key: 'k' } });
        }
        if (u === STORAGE_URL) {
          return new Response(null, { status: 204 });
        }
        finCalls += 1;
        if (finCalls === 1) throw new TypeError('connection reset');
        if (finCalls === 2) return jsonResponse(502, { code: 'BAD_GATEWAY' });
        if (finCalls === 3) return jsonResponse(504, { code: 'GATEWAY_TIMEOUT' });
        return jsonResponse(200, { fileId: '  file-fin-ok  ' });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 12, uploads: 'presigned' },
      { sleep: async () => undefined, maxRetries: 4 },
    );

    expect(res).toEqual({ fileId: 'file-fin-ok' });
    expect(finCalls).toBe(4);

    // Permanent 422, 429 UPLOAD_LIMIT_REACHED, 500, and TimeoutError on finalize are never retried.
    let permFinCalls = 0;
    await expect(
      uploadDesktopMedia(
        async (url) => {
          const u = String(url);
          if (u.endsWith('/api/files/uploads')) {
            return jsonResponse(200, { uploadId: 'u-perm', url: STORAGE_URL, fields: {} });
          }
          if (u === STORAGE_URL) return new Response(null, { status: 204 });
          permFinCalls += 1;
          return jsonResponse(422, { code: 'INVALID_AUDIO', message: 'bad audio' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_AUDIO', status: 422 });
    expect(permFinCalls).toBe(1);

    let limitFinCalls = 0;
    await expect(
      uploadDesktopMedia(
        async (url) => {
          const u = String(url);
          if (u.endsWith('/api/files/uploads')) {
            return jsonResponse(200, { uploadId: 'u-limit', url: STORAGE_URL, fields: {} });
          }
          if (u === STORAGE_URL) return new Response(null, { status: 204 });
          limitFinCalls += 1;
          return jsonResponse(429, { code: 'UPLOAD_LIMIT_REACHED', message: 'daily limit' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });
    expect(limitFinCalls).toBe(1);

    let err500FinCalls = 0;
    await expect(
      uploadDesktopMedia(
        async (url) => {
          const u = String(url);
          if (u.endsWith('/api/files/uploads')) {
            return jsonResponse(200, { uploadId: 'u-500', url: STORAGE_URL, fields: {} });
          }
          if (u === STORAGE_URL) return new Response(null, { status: 204 });
          err500FinCalls += 1;
          return jsonResponse(500, { code: 'INTERNAL_ERROR', message: 'boom' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    expect(err500FinCalls).toBe(1);
  });

  it('retries transient network, 502, and 504 errors on direct upload while skipping 4xx and aborted signals', async () => {
    let directCalls = 0;
    const ok = await uploadDesktopMedia(
      async () => {
        directCalls += 1;
        if (directCalls === 1) throw new TypeError('socket hang up');
        if (directCalls === 2) return jsonResponse(502, { code: 'BAD_GATEWAY' });
        if (directCalls === 3) return jsonResponse(504, { code: 'GATEWAY_TIMEOUT' });
        return jsonResponse(200, { fileId: 'file-direct-ok' });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, bytes: new Uint8Array([9, 8, 7]), mimeType: 'audio/ogg;codecs=opus', lengthSeconds: 30, uploads: 'direct' },
      { sleep: async () => undefined, maxRetries: 4 },
    );

    expect(ok).toEqual({ fileId: 'file-direct-ok' });
    expect(directCalls).toBe(4);

    // Permanent 403, 429 UPLOAD_LIMIT_REACHED, 500, and TimeoutError on direct upload are never retried.
    let permCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          permCalls += 1;
          return jsonResponse(403, { code: 'FORBIDDEN' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(permCalls).toBe(1);

    let timeoutCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          timeoutCalls += 1;
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toThrow();
    expect(timeoutCalls).toBe(1);

    let direct500Calls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          direct500Calls += 1;
          return jsonResponse(500, { code: 'INTERNAL_ERROR' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    expect(direct500Calls).toBe(1);

    let syntaxErrCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          syntaxErrCalls += 1;
          throw new SyntaxError('Unexpected token');
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toBeInstanceOf(SyntaxError);
    expect(syntaxErrCalls).toBe(1);

    // Aborting mid-attempt stops retries immediately.
    const ac = new AbortController();
    let abortCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          abortCalls += 1;
          ac.abort(new DOMException('Cancelled', 'AbortError'));
          return jsonResponse(503, { code: 'BUSY' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        { signal: ac.signal, sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toThrow();
    expect(abortCalls).toBe(1);
  });

  it('clamps non-finite, negative, and huge maxRetries and caps per-attempt backoff delay', async () => {
    for (const badMaxRetries of [Number.NaN, -5, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      let calls = 0;
      await expect(
        uploadDesktopMedia(
          async () => {
            calls += 1;
            return jsonResponse(503, { code: 'BUSY' });
          },
          LUDY_URL,
          TOKEN,
          { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
          { sleep: async () => undefined, maxRetries: badMaxRetries },
        ),
      ).rejects.toMatchObject({ code: 'BUSY', status: 503 });
      expect(calls).toBe(1);
    }

    const recordedDelays: number[] = [];
    let hugeCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          hugeCalls += 1;
          return jsonResponse(503, { code: 'BUSY' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'direct' },
        {
          maxRetries: 100,
          sleep: async (ms) => {
            recordedDelays.push(ms);
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'BUSY', status: 503 });

    // Clamped to MAX_UPLOAD_RETRIES = 10 (11 total attempts, 10 sleep intervals) and capped at 60_000 ms.
    expect(hugeCalls).toBe(11);
    expect(recordedDelays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000]);
  });
});

describe('live-chunk heap buffer wipe and finite numeric clamping (#10374)', () => {
  it('always zeroes the copied bodyBytes buffer in sendDesktopLiveChunk on success, HTTP error, and network throw', async () => {
    const source = new Uint8Array([11, 22, 33, 44, 55]);

    // Success path
    let capturedSuccess: Uint8Array | null = null;
    await sendDesktopLiveChunk(
      async (_url, init) => {
        capturedSuccess = init?.body as Uint8Array;
        expect(Array.from(capturedSuccess)).toEqual([11, 22, 33, 44, 55]);
        return new Response(null, { status: 204 });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, seq: 0, lengthSeconds: 15, bytes: source, mimeType: 'audio/webm;codecs=opus' },
    );
    expect(capturedSuccess).not.toBeNull();
    expect(Array.from(capturedSuccess!)).toEqual([0, 0, 0, 0, 0]);
    expect(Array.from(source)).toEqual([11, 22, 33, 44, 55]);

    // HTTP failure path
    let capturedHttpErr: Uint8Array | null = null;
    await expect(
      sendDesktopLiveChunk(
        async (_url, init) => {
          capturedHttpErr = init?.body as Uint8Array;
          return jsonResponse(500, { code: 'INTERNAL_ERROR' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, seq: 1, lengthSeconds: 15, bytes: source, mimeType: 'audio/webm' },
      ),
    ).rejects.toBeInstanceOf(DesktopApiError);
    expect(Array.from(capturedHttpErr!)).toEqual([0, 0, 0, 0, 0]);

    // Network throw path
    let capturedThrow: Uint8Array | null = null;
    await expect(
      sendDesktopLiveChunk(
        async (_url, init) => {
          capturedThrow = init?.body as Uint8Array;
          throw new TypeError('offline');
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, seq: 2, lengthSeconds: 15, bytes: source, mimeType: 'audio/webm' },
      ),
    ).rejects.toThrow('offline');
    expect(Array.from(capturedThrow!)).toEqual([0, 0, 0, 0, 0]);
  });

  it('clamps non-finite, negative, and fractional elapsedSeconds, lengthSeconds, and seq to valid non-negative integers', async () => {
    // appendMeetingNote elapsedSeconds
    const noteElapsed: number[] = [];
    const noteFetch: FetchLike = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { json: { elapsedSeconds: number } };
      noteElapsed.push(parsed.json.elapsedSeconds);
      return jsonResponse(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-19T10:00:00.000Z' } });
    };
    for (const raw of [Number.NaN, -12, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, 42.9, 100_000]) {
      await appendMeetingNote(noteFetch, LUDY_URL, TOKEN, { meetingId: MEETING_ID, elapsedSeconds: raw });
    }
    expect(noteElapsed).toEqual([0, 0, 0, 0, 42, 86_400]);

    // sendDesktopLiveChunk seq (non-negative int) & lengthSeconds (positive int in [1, 120])
    const chunkQueries: string[] = [];
    await sendDesktopLiveChunk(
      async (url) => {
        chunkQueries.push(new URL(String(url)).search);
        return new Response(null, { status: 204 });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, seq: Number.NaN, lengthSeconds: -10, bytes: new Uint8Array([1]), mimeType: 'audio/webm' },
    );
    await sendDesktopLiveChunk(
      async (url) => {
        chunkQueries.push(new URL(String(url)).search);
        return new Response(null, { status: 204 });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, seq: 3.9, lengthSeconds: Number.POSITIVE_INFINITY, bytes: new Uint8Array([1]), mimeType: 'audio/webm' },
    );
    await sendDesktopLiveChunk(
      async (url) => {
        chunkQueries.push(new URL(String(url)).search);
        return new Response(null, { status: 204 });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, seq: 4, lengthSeconds: 999, bytes: new Uint8Array([1]), mimeType: 'audio/webm' },
    );
    expect(chunkQueries).toEqual(['?seq=0&lengthSeconds=1', '?seq=3&lengthSeconds=1', '?seq=4&lengthSeconds=120']);

    // sendDesktopRecordingStopped lengthSeconds ([0, 86_400])
    const stoppedLengths: number[] = [];
    for (const rawLen of [Number.NaN, -5, 100_000]) {
      await sendDesktopRecordingStopped(
        async (_url, init) => {
          const parsed = JSON.parse(String(init?.body)) as { json: { lengthSeconds: number } };
          stoppedLengths.push(parsed.json.lengthSeconds);
          return new Response(null, { status: 204 });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, reason: 'user', lengthSeconds: rawLen },
      );
    }
    expect(stoppedLengths).toEqual([0, 0, 86_400]);

    // uploadDesktopMedia lengthSeconds (positive int in [1, 86_400] for presigned finalize + direct query)
    const finLengths: number[] = [];
    for (const rawLen of [Number.NaN, 0, 100_000]) {
      await uploadDesktopMedia(
        async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/files/uploads')) return jsonResponse(200, { uploadId: 'u1', url: STORAGE_URL, fields: {} });
          if (u === STORAGE_URL) return new Response(null, { status: 204 });
          const parsed = JSON.parse(String(init?.body)) as { lengthSeconds: number };
          finLengths.push(parsed.lengthSeconds);
          return jsonResponse(200, { fileId: 'f1' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: rawLen, uploads: 'presigned' },
        { sleep: async () => undefined },
      );
    }
    expect(finLengths).toEqual([1, 1, 86_400]);

    const directQueries: string[] = [];
    for (const rawLen of [-25.4, 12.9, 100_000]) {
      await uploadDesktopMedia(
        async (url) => {
          directQueries.push(new URL(String(url)).search);
          return jsonResponse(200, { fileId: 'f2' });
        },
        LUDY_URL,
        TOKEN,
        { meetingId: MEETING_ID, bytes: new Uint8Array([1]), mimeType: 'audio/webm', lengthSeconds: rawLen, uploads: 'direct' },
        { sleep: async () => undefined },
      );
    }
    expect(directQueries).toEqual([
      '?kind=audio&lengthSeconds=1',
      '?kind=audio&lengthSeconds=12',
      '?kind=audio&lengthSeconds=86400',
    ]);
  });
});

describe('unread Response.body stream cancellation (#10374)', () => {
  it('cancels unread response streams in fetchPublicConfig, fetchDesktopMe, sendDesktopLiveChunk, sendDesktopRecordingStopped, and presigned storage uploads', async () => {
    const cfgTracked = trackedStreamResponse(503);
    const cfg = await fetchPublicConfig(async () => cfgTracked.response, LUDY_URL);
    expect(cfg.meetingsDesktopCapture).toBe(false);
    expect(cfgTracked.wasCancelled()).toBe(true);

    const me401 = trackedStreamResponse(401);
    expect(await fetchDesktopMe(async () => me401.response, LUDY_URL, TOKEN)).toEqual({ status: 'revoked' });
    expect(me401.wasCancelled()).toBe(true);

    const me500 = trackedStreamResponse(500);
    expect(await fetchDesktopMe(async () => me500.response, LUDY_URL, TOKEN)).toEqual({ status: 'unreachable' });
    expect(me500.wasCancelled()).toBe(true);

    const liveOk = trackedStreamResponse(200);
    await sendDesktopLiveChunk(async () => liveOk.response, LUDY_URL, TOKEN, {
      meetingId: MEETING_ID,
      seq: 0,
      lengthSeconds: 15,
      bytes: new Uint8Array([1, 2]),
      mimeType: 'audio/webm',
    });
    expect(liveOk.wasCancelled()).toBe(true);

    const stoppedOk = trackedStreamResponse(200);
    await sendDesktopRecordingStopped(async () => stoppedOk.response, LUDY_URL, TOKEN, {
      meetingId: MEETING_ID,
      reason: 'user',
      lengthSeconds: 20,
    });
    expect(stoppedOk.wasCancelled()).toBe(true);

    const storageFail = trackedStreamResponse(502);
    const storageOk = trackedStreamResponse(200);
    let storageAttempt = 0;
    const uploaded = await uploadDesktopMedia(
      async (url) => {
        const u = String(url);
        if (u.endsWith('/api/files/uploads')) return jsonResponse(200, { uploadId: 'u-stream', url: STORAGE_URL, fields: { key: 'k' } });
        if (u === STORAGE_URL) {
          storageAttempt += 1;
          return storageAttempt === 1 ? storageFail.response : storageOk.response;
        }
        return jsonResponse(200, { fileId: 'file-stream' });
      },
      LUDY_URL,
      TOKEN,
      { meetingId: MEETING_ID, bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 15, uploads: 'presigned' },
      { sleep: async () => undefined, maxRetries: 2 },
    );
    expect(uploaded).toEqual({ fileId: 'file-stream' });
    expect(storageFail.wasCancelled()).toBe(true);
    expect(storageOk.wasCancelled()).toBe(true);
  });
});

describe('readDesktopNotifications bounds/dedup and surrogate-safe truncation (#10374)', () => {
  it('caps readDesktopNotifications, rejects empty or oversized ids/kinds, deduplicates by id, and bounds subject fields', () => {
    const validTs = '2026-12-19T00:00:00.000Z';
    const parsed = readDesktopNotifications({
      json: {
        items: [
          { id: '', kind: 'meetings.summary_ready', subjectType: 'meeting', subjectId: MEETING_ID, createdAt: validTs, read: false },
          { id: '   ', kind: 'meetings.summary_ready', subjectType: 'meeting', subjectId: MEETING_ID, createdAt: validTs, read: false },
          { id: 'n-blank-kind', kind: '   ', subjectType: null, subjectId: null, createdAt: validTs, read: false },
          { id: 'n-huge-id-' + 'x'.repeat(130), kind: 'meetings.summary_ready', subjectType: null, subjectId: null, createdAt: validTs, read: false },
          { id: 'n-huge-kind', kind: 'k'.repeat(130), subjectType: null, subjectId: null, createdAt: validTs, read: false },
          {
            id: '  n-1  ',
            kind: '  meetings.summary_ready  ',
            subjectType: '  meeting  ',
            subjectId: `  ${MEETING_ID}  `,
            createdAt: validTs,
            read: false,
          },
          // Duplicate id (after trimming) must be ignored in favor of the first entry.
          {
            id: 'n-1',
            kind: 'meetings.weekly',
            subjectType: 'other',
            subjectId: null,
            createdAt: validTs,
            read: true,
          },
          // Oversized subjectType and subjectId fail closed to null.
          {
            id: 'n-bounded',
            kind: 'meetings.summary_ready',
            subjectType: 't'.repeat(100),
            subjectId: 's'.repeat(200),
            createdAt: validTs,
            read: false,
          },
        ],
      },
    });

    expect(parsed).toEqual([
      {
        id: 'n-1',
        kind: 'meetings.summary_ready',
        subjectType: 'meeting',
        subjectId: MEETING_ID,
        createdAt: validTs,
        read: false,
      },
      {
        id: 'n-bounded',
        kind: 'meetings.summary_ready',
        subjectType: null,
        subjectId: null,
        createdAt: validTs,
        read: false,
      },
    ]);

    const hugeFeed = Array.from({ length: MAX_DESKTOP_NOTIFICATIONS + 150 }, (_, i) => ({
      id: `notif-${i}`,
      kind: 'meetings.summary_ready',
      subjectType: 'meeting',
      subjectId: MEETING_ID,
      createdAt: validTs,
      read: false,
    }));
    const capped = readDesktopNotifications({ json: { items: hugeFeed } });
    expect(capped).toHaveLength(MAX_DESKTOP_NOTIFICATIONS);
    expect(capped[0]?.id).toBe('notif-0');
    expect(capped[MAX_DESKTOP_NOTIFICATIONS - 1]?.id).toBe(`notif-${MAX_DESKTOP_NOTIFICATIONS - 1}`);
  });

  it('deduplicates readCaptureSuggestion events by id and truncates titles/hosts/link targets without splitting UTF-16 surrogates', () => {
    const emojiTitle = `${'a'.repeat(199)}😀tail`;
    const emojiHost = `${'h'.repeat(99)}😀tail`;
    const suggestion = readCaptureSuggestion({
      json: {
        enabled: true,
        events: [
          { id: 'ev-1', title: emojiTitle, startsAt: '2026-12-19T09:00:00.000Z', endsAt: '2026-12-19T10:00:00.000Z', joinHost: emojiHost },
          { id: 'ev-1', title: 'Duplicate ignored', startsAt: '2026-12-19T09:00:00.000Z', endsAt: '2026-12-19T10:00:00.000Z', joinHost: null },
          { id: 'ev-2', title: 'Second event', startsAt: '2026-12-19T10:00:00.000Z', endsAt: '2026-12-19T11:00:00.000Z', joinHost: null },
        ],
        suggestedId: 'ev-1',
      },
    });

    expect(suggestion).not.toBeNull();
    expect(suggestion?.events.map((e) => e.id)).toEqual(['ev-1', 'ev-2']);
    expect(suggestion?.events[0]?.title).toBe(`${'a'.repeat(199)}😀`);
    expect(hasLoneSurrogate(suggestion?.events[0]?.title ?? '')).toBe(false);
    expect(suggestion?.events[0]?.joinHost).toBe(`${'h'.repeat(99)}😀`);
    expect(hasLoneSurrogate(suggestion?.events[0]?.joinHost ?? '')).toBe(false);

    // Whitespace-only event id is rejected.
    expect(
      readCaptureSuggestion({
        json: {
          enabled: true,
          events: [{ id: '   ', title: 'Blank', startsAt: '2026-12-19T09:00:00.000Z', endsAt: '2026-12-19T10:00:00.000Z', joinHost: null }],
          suggestedId: null,
        },
      }),
    ).toBeNull();

    // readLinkTargets truncates astral characters without splitting UTF-16 surrogates.
    const targets = readLinkTargets({
      json: {
        projects: [{ id: PROJECT_ID, name: `  ${'p'.repeat(199)}🚀extra  ` }],
        parties: [],
      },
    });
    expect(targets).not.toBeNull();
    expect(targets?.projects[0]?.name).toBe(`${'p'.repeat(199)}🚀`);
    expect(hasLoneSurrogate(targets?.projects[0]?.name ?? '')).toBe(false);
  });
});
