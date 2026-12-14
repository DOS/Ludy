// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted-route tests for Meetings .docx transcript extraction HTTP endpoints (#7688, Slice 1 Part B).
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  TRANSCRIPT_EXTRACT_MAX_BYTES,
  type TranscriptExtractErrorCode,
  type TranscriptExtractStoredResult,
} from '@ludy/kernel-contract';
import {
  BlobNotFoundError,
  DomainError,
  contentGeneration,
  sha256Hex,
  tmpKey,
  type BlobStore,
  type Runtime,
} from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import {
  MEETINGS_TRANSCRIPT_EXTRACT_PER_MINUTE,
  classifyTranscriptUpload,
  getMeetingTranscriptExtractRuntimeStats,
  handleMeetingTranscriptExtractPoll,
  handleMeetingTranscriptExtractUpload,
} from '../src/meeting-transcript-extract-http.ts';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF_MIME = 'application/pdf';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);
const OLE2_BYTES = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

const BASE_ENV = {
  DATABASE_URL: 'postgres://localhost/x',
  AUTH_JWT_SECRET: 'x'.repeat(32),
  AUTH_ISSUER: 'ludy-auth',
  WEB_DIST: '/nonexistent',
};

function makeUser(userId = randomUUID(), extra: Partial<AuthUser> = {}): AuthUser {
  return {
    userId,
    email: 'member@example.vn',
    name: 'Member',
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
    ...extra,
  };
}

function makeUploadRequest(
  bytes: Uint8Array = ZIP_BYTES,
  filename = 'bien-ban.docx',
  mime: string = DOCX_MIME,
): Request {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), filename);
  return new Request('http://localhost/api/meetings/transcript-extract', {
    method: 'POST',
    body: form,
  });
}

function makeMemoryStore(): BlobStore & { blobs: Map<string, Uint8Array>; putCalls: string[]; getCalls: string[] } {
  const blobs = new Map<string, Uint8Array>();
  const putCalls: string[] = [];
  const getCalls: string[] = [];
  return {
    blobs,
    putCalls,
    getCalls,
    async put(key, bytes) {
      putCalls.push(key);
      blobs.set(key, new Uint8Array(bytes));
      return contentGeneration(sha256Hex(bytes));
    },
    async get(key) {
      getCalls.push(key);
      const found = blobs.get(key);
      if (!found) throw new BlobNotFoundError(key);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

describe('classifyTranscriptUpload (#7688)', () => {
  it('accepts valid ZIP-magic .docx uploads with allowed MIME types', () => {
    for (const mime of ['', 'application/octet-stream', 'application/zip', 'application/x-zip-compressed', DOCX_MIME]) {
      expect(classifyTranscriptUpload(ZIP_BYTES, 'Biên bản họp.docx', mime)).toEqual({
        kind: 'docx',
        contentType: DOCX_MIME,
      });
    }
  });

  it('accepts valid %PDF-magic .pdf uploads with allowed MIME types', () => {
    for (const mime of ['', 'application/octet-stream', PDF_MIME]) {
      expect(classifyTranscriptUpload(PDF_BYTES, 'Biên bản họp.pdf', mime)).toEqual({
        kind: 'pdf',
        contentType: PDF_MIME,
      });
    }
  });

  it('refuses .docm, .dotm, macroEnabled MIME, OLE2 .doc, empty, oversized, and mismatches without echoing raw filename', () => {
    const secretName = 'CONFIDENTIAL_SALARY_2026';
    const check = (bytes: Uint8Array, name: string, mime: string, expectedCode: TranscriptExtractErrorCode, expectedStatus: number) => {
      let caught: unknown;
      try {
        classifyTranscriptUpload(bytes, name, mime);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      const de = caught as DomainError;
      expect(de.code).toBe(expectedCode);
      expect(de.status).toBe(expectedStatus);
      expect(de.message).not.toContain(secretName);
    };

    check(new Uint8Array(0), `${secretName}.docx`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_NO_FILE', 400);
    check(new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1), `${secretName}.docx`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_TOO_LARGE', 413);
    const overPdf = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 1);
    overPdf.set(PDF_BYTES);
    check(overPdf, `${secretName}.pdf`, PDF_MIME, 'TRANSCRIPT_EXTRACT_TOO_LARGE', 413);
    check(ZIP_BYTES, `${secretName}.docm`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', 422);
    check(ZIP_BYTES, `${secretName}.dotm`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', 422);
    check(ZIP_BYTES, `${secretName}.docx`, 'application/vnd.ms-word.document.macroEnabled.12', 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', 422);
    check(OLE2_BYTES, `${secretName}.doc`, 'application/msword', 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', 422);
    check(OLE2_BYTES, `${secretName}.docx`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_MACRO_OR_OLD', 422);
    check(PDF_BYTES, `${secretName}.docx`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(ZIP_BYTES, `${secretName}.pdf`, PDF_MIME, 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(PDF_BYTES, `${secretName}.pdf`, 'text/html', 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(new TextEncoder().encode('plain text'), `${secretName}.pdf`, PDF_MIME, 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(new TextEncoder().encode('plain text'), `${secretName}.docx`, DOCX_MIME, 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(ZIP_BYTES, `${secretName}.txt`, 'text/plain', 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
    check(ZIP_BYTES, `${secretName}.docx`, 'text/html', 'TRANSCRIPT_EXTRACT_UNSUPPORTED', 415);
  });
});

describe('handleMeetingTranscriptExtractUpload and Poll (#7688)', () => {
  it('authorizes BEFORE reading body, spending rate-limit budget, or writing BlobStore', async () => {
    const store = makeMemoryStore();
    const calls: string[] = [];
    const runtime = {
      query: vi.fn(async (name: string) => {
        calls.push(`query:${name}`);
        if (name === 'meetings.transcript_extract.authorize') {
          throw new DomainError('FORBIDDEN', 403, 'Không đủ quyền');
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string) => {
        calls.push(`execute:${name}`);
        return {};
      }),
    } as unknown as Runtime;

    let chunksRead = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunksRead += 1;
          controller.enqueue(ZIP_BYTES);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const req = new Request('http://localhost/api/meetings/transcript-extract', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=---test' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });

    await expect(
      handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        req,
        waitMs: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(calls).toEqual(['query:meetings.transcript_extract.authorize']);
    expect(chunksRead).toBe(0);
    expect(req.bodyUsed).toBe(false);
    expect(store.putCalls).toEqual([]);
    expect(getMeetingTranscriptExtractRuntimeStats(runtime)).toBeNull();
  });

  it('refuses extension tokens on both upload and poll', async () => {
    const store = makeMemoryStore();
    const runtime = { query: vi.fn(), execute: vi.fn() } as unknown as Runtime;
    const extUser: AuthUser = {
      ...makeUser(randomUUID()),
      extension: {
        tokenId: randomUUID(),
        orgId: randomUUID(),
        userId: randomUUID(),
        scopes: ['meetings'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    };

    await expect(
      handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: extUser,
        orgId: randomUUID(),
        req: makeUploadRequest(),
        waitMs: 0,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      handleMeetingTranscriptExtractPoll({
        runtime,
        store,
        user: extUser,
        orgId: randomUUID(),
        jobId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(runtime.query).not.toHaveBeenCalled();
  });

  it('enforces per-member rate limit independently per user', async () => {
    const store = makeMemoryStore();
    const runtime = {
      query: vi.fn(async (name: string) => {
        if (name === 'meetings.transcript_extract.authorize') return { ok: true };
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async () => ({})),
    } as unknown as Runtime;

    const orgId = randomUUID();
    const alice = makeUser();
    const bob = makeUser();

    for (let i = 0; i < MEETINGS_TRANSCRIPT_EXTRACT_PER_MINUTE; i += 1) {
      const res = await handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: alice,
        orgId,
        req: makeUploadRequest(),
        waitMs: 0,
      });
      expect(res.status).toBe('pending');
    }

    let retryAfter: number | null = null;
    await expect(
      handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: alice,
        orgId,
        req: makeUploadRequest(),
        waitMs: 0,
        onRateLimited: (seconds) => {
          retryAfter = seconds;
        },
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    // Another member in the same org still has a full bucket.
    const bobRes = await handleMeetingTranscriptExtractUpload({
      runtime,
      store,
      user: bob,
      orgId,
      req: makeUploadRequest(),
      waitMs: 0,
    });
    expect(bobRes.status).toBe('pending');
  });

  it('refuses oversized Content-Length before reading body or touching BlobStore', async () => {
    const store = makeMemoryStore();
    const runtime = {
      query: vi.fn(async () => ({ ok: true })),
      execute: vi.fn(async () => ({})),
    } as unknown as Runtime;

    const req = new Request('http://localhost/api/meetings/transcript-extract', {
      method: 'POST',
      headers: {
        'content-type': 'multipart/form-data; boundary=---test',
        'content-length': String(TRANSCRIPT_EXTRACT_MAX_BYTES + 256 * 1024),
      },
      body: 'ignored',
    });

    await expect(
      handleMeetingTranscriptExtractUpload({
        runtime,
        store,
        user: makeUser(),
        orgId: randomUUID(),
        req,
        waitMs: 0,
      }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_TOO_LARGE', status: 413 });
    expect(store.putCalls).toEqual([]);
  });

  describe('stale wire headers on the rebuilt body (#7809 item 2)', () => {
    async function multipartBody(
      bytes: Uint8Array,
    ): Promise<{ body: Uint8Array<ArrayBuffer>; contentType: string }> {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: DOCX_MIME }), 'bien-ban.docx');
      const probe = new Request('http://localhost/x', { method: 'POST', body: form });
      return {
        body: new Uint8Array(await probe.arrayBuffer()),
        contentType: probe.headers.get('content-type') ?? '',
      };
    }

    function stubRuntime(sizes: number[]): Runtime {
      return {
        query: vi.fn(async () => ({ ok: true })),
        execute: vi.fn(async (name: string, input: { sizeBytes?: number }) => {
          if (name === 'meetings.transcript_extract.request') sizes.push(input.sizeBytes ?? -1);
          return {};
        }),
      } as unknown as Runtime;
    }

    it.each([
      ['a content-length shorter than the body', { 'content-length': '10' }],
      ['a content-length longer than the body', { 'content-length': '5000' }],
      ['a transfer-encoding header beside a content-length', { 'content-length': '7', 'transfer-encoding': 'chunked' }],
      ['a foreign host header', { host: 'attacker.invalid', 'content-length': '3' }],
    ])('parses the same file when the request carries %s', async (_label, extra) => {
      const store = makeMemoryStore();
      const sizes: number[] = [];
      const { body, contentType } = await multipartBody(ZIP_BYTES);
      const req = new Request('http://localhost/api/meetings/transcript-extract', {
        method: 'POST',
        headers: { 'content-type': contentType, ...extra },
        body,
      });
      // The header must really be there, or the test proves nothing.
      expect(req.headers.get('content-length') ?? req.headers.get('transfer-encoding')).not.toBeNull();

      const res = await handleMeetingTranscriptExtractUpload({
        runtime: stubRuntime(sizes),
        store,
        user: makeUser(),
        orgId: randomUUID(),
        req,
        waitMs: 0,
      });
      expect(res.status).toBe('pending');
      expect(sizes).toEqual([ZIP_BYTES.byteLength]);
      expect([...store.blobs.values()]).toEqual([ZIP_BYTES]);
    });

    it('still refuses an oversized body when content-length lies small (the stream read is the cap)', async () => {
      const store = makeMemoryStore();
      const big = new Uint8Array(TRANSCRIPT_EXTRACT_MAX_BYTES + 256 * 1024);
      big.set(ZIP_BYTES);
      const { body, contentType } = await multipartBody(big);
      const req = new Request('http://localhost/api/meetings/transcript-extract', {
        method: 'POST',
        headers: { 'content-type': contentType, 'content-length': '10' },
        body,
      });
      await expect(
        handleMeetingTranscriptExtractUpload({
          runtime: stubRuntime([]),
          store,
          user: makeUser(),
          orgId: randomUUID(),
          req,
          waitMs: 0,
        }),
      ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_TOO_LARGE', status: 413 });
      expect(store.putCalls).toEqual([]);
    });
  });

  it('happy path: POST stages blob and queues request, then GET verifies sha256 and returns extracted text without exposing storage key', async () => {
    const store = makeMemoryStore();
    const orgId = randomUUID();
    const user = makeUser();
    const expectedInputSha = sha256Hex(ZIP_BYTES);
    const expectedInputKey = tmpKey(orgId, expectedInputSha);

    let capturedJobId = '';
    let resultSha256: string | null = null;
    let resultKey: string | null = null;

    const runtime = {
      query: vi.fn(async (name: string, input: { jobId?: string }) => {
        if (name === 'meetings.transcript_extract.authorize') return { ok: true };
        if (name === 'meetings.transcript_extract.status') {
          if (input.jobId !== capturedJobId) {
            throw new DomainError('TRANSCRIPT_EXTRACT_NOT_FOUND', 404, 'Not found');
          }
          if (!resultSha256) {
            return { jobId: capturedJobId, status: 'pending', resultSha256: null, resultKey: null, errorCode: null };
          }
          return { jobId: capturedJobId, status: 'ready', resultSha256, resultKey, errorCode: null };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async (name: string, input: { jobId: string; kind: string; sizeBytes: number; sha256: string }) => {
        if (name === 'kernel.file.upload.admit') {
          return { counted: true };
        }
        if (name === 'meetings.transcript_extract.request') {
          capturedJobId = input.jobId;
          expect(input.kind).toBe('docx');
          expect(input.sizeBytes).toBe(ZIP_BYTES.byteLength);
          expect(input.sha256).toBe(expectedInputSha);
          return { jobId: input.jobId, storageKey: expectedInputKey };
        }
        throw new Error(`unexpected command: ${name}`);
      }),
    } as unknown as Runtime;

    const uploaded = await handleMeetingTranscriptExtractUpload({
      runtime,
      store,
      user,
      orgId,
      req: makeUploadRequest(),
      waitMs: 0,
    });
    expect(uploaded).toEqual({ status: 'pending', jobId: capturedJobId });
    expect(store.putCalls).toEqual([expectedInputKey]);

    // While worker has not completed yet, poll returns pending.
    const pendingRes = await handleMeetingTranscriptExtractPoll({
      runtime,
      store,
      user,
      orgId,
      jobId: capturedJobId,
    });
    expect(pendingRes).toEqual({ status: 'pending', jobId: capturedJobId });

    // Worker completes and stores result JSON under tmp/<orgId>/<resultSha256>.
    const stored: TranscriptExtractStoredResult = {
      ok: true,
      jobId: capturedJobId,
      kind: 'docx',
      text: 'Lan: Xin chào mọi người\nMinh: Bắt đầu cuộc họp',
      chars: 46,
      lines: 2,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(stored));
    resultSha256 = sha256Hex(encoded);
    resultKey = tmpKey(orgId, resultSha256);
    await store.put(resultKey, encoded, 'application/json');

    const readyRes = await handleMeetingTranscriptExtractPoll({
      runtime,
      store,
      user,
      orgId,
      jobId: capturedJobId,
    });
    expect(readyRes).toEqual({
      status: 'ready',
      jobId: capturedJobId,
      kind: 'docx',
      text: stored.text,
      chars: 46,
      lines: 2,
    });
    expect(JSON.stringify(readyRes)).not.toContain('tmp/');

    // Tampered blob fails sha256 verification cleanly with TRANSCRIPT_EXTRACT_FAILED.
    store.blobs.set(resultKey, new TextEncoder().encode('{"tampered":true}'));
    await expect(
      handleMeetingTranscriptExtractPoll({ runtime, store, user, orgId, jobId: capturedJobId }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_FAILED', status: 422 });
  });

  it('returns 404 on GET for invalid jobId or non-requester and maps failed job to closed errorCode', async () => {
    const store = makeMemoryStore();
    const orgId = randomUUID();
    const requester = makeUser();
    const otherMember = makeUser();
    const jobId = randomUUID();

    const runtime = {
      query: vi.fn(async (name: string, _input: unknown, opts: { actor: { userId: string } }) => {
        if (name === 'meetings.transcript_extract.status') {
          if (opts.actor.userId !== requester.userId) {
            throw new DomainError('TRANSCRIPT_EXTRACT_NOT_FOUND', 404, 'Not found');
          }
          return {
            jobId,
            status: 'failed',
            resultSha256: null,
            resultKey: null,
            errorCode: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG',
          };
        }
        throw new Error(`unexpected query: ${name}`);
      }),
    } as unknown as Runtime;

    await expect(
      handleMeetingTranscriptExtractPoll({ runtime, store, user: requester, orgId, jobId: 'not-a-uuid' }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });

    await expect(
      handleMeetingTranscriptExtractPoll({ runtime, store, user: otherMember, orgId, jobId }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_NOT_FOUND', status: 404 });

    await expect(
      handleMeetingTranscriptExtractPoll({ runtime, store, user: requester, orgId, jobId }),
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_EXTRACT_TEXT_TOO_LONG', status: 422 });
  });

  it('forwards optional pages for ready PDF results and maps PDF error codes cleanly', async () => {
    const store = makeMemoryStore();
    const orgId = randomUUID();
    const user = makeUser();
    const jobId = randomUUID();
    const stored: TranscriptExtractStoredResult = {
      ok: true,
      jobId,
      kind: 'pdf',
      text: 'Lan: Xin chào từ tệp PDF\nMinh: Đồng ý',
      chars: 37,
      lines: 2,
      pages: 3,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(stored));
    const resultSha256 = sha256Hex(encoded);
    const resultKey = tmpKey(orgId, resultSha256);
    await store.put(resultKey, encoded, 'application/json');

    let statusResult: {
      jobId: string;
      status: 'ready' | 'failed';
      resultSha256: string | null;
      resultKey: string | null;
      errorCode: TranscriptExtractErrorCode | null;
    } = { jobId, status: 'ready', resultSha256, resultKey, errorCode: null };

    const runtime = {
      query: vi.fn(async () => statusResult),
    } as unknown as Runtime;

    const ready = await handleMeetingTranscriptExtractPoll({ runtime, store, user, orgId, jobId });
    expect(ready).toEqual({
      status: 'ready',
      jobId,
      kind: 'pdf',
      text: stored.text,
      chars: 37,
      lines: 2,
      pages: 3,
    });

    for (const code of ['TRANSCRIPT_EXTRACT_PDF_PASSWORD', 'TRANSCRIPT_EXTRACT_PDF_NO_TEXT', 'TRANSCRIPT_EXTRACT_PDF_TOO_MANY_PAGES'] as const) {
      statusResult = { jobId, status: 'failed', resultSha256: null, resultKey: null, errorCode: code };
      await expect(handleMeetingTranscriptExtractPoll({ runtime, store, user, orgId, jobId })).rejects.toMatchObject({
        code,
        status: 422,
      });
    }
  });
});

describe('mounted /api/meetings/transcript-extract routes in createHttpApp (#7688)', () => {
  const orgId = randomUUID();
  const user = makeUser();

  function buildApp(options: { meetingsOn: boolean }) {
    const store = makeMemoryStore();
    const runtime = {
      installed: (mod: string) => mod === 'meetings',
      modules: () => ['kernel', 'meetings'],
      appOn: async (_org: string, mod: string) => (mod === 'meetings' ? options.meetingsOn : true),
      forUser: async () => [{ orgId, slug: 'acme', name: 'Acme', role: 'member' }],
      query: vi.fn(async (name: string) => {
        if (name === 'kernel.org.by_slug') return { id: orgId, slug: 'acme' };
        if (name === 'kernel.org.membership') return { role: 'member', orgId };
        if (name === 'meetings.transcript_extract.authorize') return { ok: true };
        if (name === 'meetings.transcript_extract.status') {
          throw new DomainError('TRANSCRIPT_EXTRACT_NOT_FOUND', 404, 'Not found');
        }
        throw new Error(`unexpected query: ${name}`);
      }),
      execute: vi.fn(async () => ({})),
    } as unknown as Runtime;

    const app = createHttpApp({
      config: loadConfig(BASE_ENV),
      runtime,
      store,
      aiEnabled: false,
      rateLimiter: null,
      meetingsTranscriptExtractWaitMs: 0,
      authenticate: async (header) => {
        if (header === 'Bearer member') return user;
        throw new DomainError('UNAUTHENTICATED', 401, 'Unauthorized');
      },
      pool: {} as pg.Pool,
    });
    return { app, runtime, store };
  }

  it('requires authentication and gates on Meetings app-on (ADR-0053)', async () => {
    const { app: offApp } = buildApp({ meetingsOn: false });
    const unauth = await offApp.request('/api/meetings/transcript-extract', { method: 'POST', body: new FormData() });
    expect(unauth.status).toBe(401);

    const headers = { authorization: 'Bearer member', 'x-ludy-org': 'acme' };
    const offPost = await offApp.request('/api/meetings/transcript-extract', {
      method: 'POST',
      headers,
      body: new FormData(),
    });
    expect(offPost.status).toBe(404);
    expect(await offPost.json()).toMatchObject({ code: 'NOT_FOUND' });

    const offGet = await offApp.request(`/api/meetings/transcript-extract/${randomUUID()}`, {
      method: 'GET',
      headers,
    });
    expect(offGet.status).toBe(404);
    expect(await offGet.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('returns 202 pending with private no-store header on mounted POST when Meetings is on', async () => {
    const { app } = buildApp({ meetingsOn: true });
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(ZIP_BYTES)], { type: DOCX_MIME }), 'hop.docx');
    const res = await app.request('/api/meetings/transcript-extract', {
      method: 'POST',
      headers: { authorization: 'Bearer member', 'x-ludy-org': 'acme' },
      body: form,
    });
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = (await res.json()) as { status: string; jobId: string };
    expect(body.status).toBe('pending');
    expect(body.jobId).toMatch(/^[0-9a-f-]{36}$/i);
  });
});
