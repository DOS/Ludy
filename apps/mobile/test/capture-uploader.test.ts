// SPDX-License-Identifier: AGPL-3.0-only
import type { LudyClient } from '@ludy/client';
import { describe, expect, it } from 'vitest';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import {
  MAX_AUTO_RETRY_ATTEMPTS,
  createCaptureQueueStore,
  type CaptureScope,
} from '../src/screens/capture/queue.ts';
import {
  clearCaptureConfigCache,
  createCaptureQueueController,
  isSafePresignedUrl,
} from '../src/screens/capture/uploader.ts';
import { DIRECT_RECEIPT_UPLOAD_MAX_BYTES } from '../src/screens/capture/validation.ts';
import { SERVER, jsonResponse, memoryStore, nodeCrypto, scriptedFetch } from './helpers.ts';

const SCOPE: CaptureScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

function fakeBlobPort(files: Record<string, Uint8Array> = {}): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = files[uri];
      if (!data) throw new Error('missing');
      return data;
    },
  };
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return found ? found[1] : null;
  }
  const map = headers as Record<string, string>;
  const key = Object.keys(map).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? (map[key] ?? null) : null;
}

describe('receipt capture uploader and idempotent drain controller', () => {
  it('queues offline with zero network calls, then drains online with stable idempotency key across retries', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_600_000_000;
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const { fn: fetchFn, calls } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [
        // Attempt 1: mobile data drops mid-request
        new TypeError('Network request failed'),
        // Attempt 2: server temporarily busy (503 with Retry-After)
        new Response(JSON.stringify({ code: 'UPLOAD_BUSY', detail: 'Máy chủ đang bận' }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '7' },
        }),
        // Attempt 3: succeeds (e.g. server also returns duplicate=false or duplicate=true idempotently)
        jsonResponse(200, { files: [{ fileId: 'file-receipt-01', duplicate: false }] }),
      ],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => nowMs,
    });

    // 1. Capture while offline -> persisted immediately, zero network calls.
    const enqueued = await controller.enqueue(
      SCOPE,
      {
        asset: {
          uri: 'file:///tmp/receipt-1.jpg',
          bytes: JPEG_BYTES,
          filename: 'receipt-1.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
        note: 'Tiếp khách',
        amountHint: '250.000',
      },
      { isOffline: true },
    );
    expect(enqueued.ok).toBe(true);
    if (!enqueued.ok) return;
    const initialIdemKey = enqueued.item.idempotencyKey;
    expect(enqueued.item.status).toBe('queued');
    expect(calls).toHaveLength(0);

    // Re-enqueuing the exact same receipt bytes deduplicates locally without creating a duplicate item.
    const dupEnqueue = await controller.enqueue(
      SCOPE,
      {
        asset: {
          uri: 'file:///tmp/receipt-1-copy.jpg',
          bytes: JPEG_BYTES,
          filename: 'receipt-1-copy.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { isOffline: true },
    );
    expect(dupEnqueue.ok).toBe(true);
    if (dupEnqueue.ok) {
      expect(dupEnqueue.deduplicated).toBe(true);
      expect(dupEnqueue.items).toHaveLength(1);
    }

    // 2. Come online -> Attempt 1 fails with network error; item stays queued with backoff and SAME idempotency key.
    const drain1 = await controller.drain(SCOPE);
    expect(drain1.uploadedCount).toBe(0);
    expect(drain1.items[0]?.status).toBe('queued');
    expect(drain1.items[0]?.attempts).toBe(1);
    expect(drain1.items[0]?.idempotencyKey).toBe(initialIdemKey);
    expect(drain1.items[0]?.nextRetryAt).toBe(nowMs + 5_000);

    // Calling drain before backoff expires does NOT hammer the network.
    nowMs += 2_000;
    const skipped = await controller.drain(SCOPE);
    expect(skipped.uploadedCount).toBe(0);
    expect(calls.filter((c) => c.url === `${SERVER}/api/files`)).toHaveLength(1);

    // 3. After backoff -> Attempt 2 gets 503 with Retry-After: 7s.
    nowMs += 4_000;
    const drain2 = await controller.drain(SCOPE);
    expect(drain2.items[0]?.status).toBe('queued');
    expect(drain2.items[0]?.attempts).toBe(2);
    expect(drain2.items[0]?.nextRetryAt).toBe(nowMs + 7_000);
    expect(drain2.items[0]?.idempotencyKey).toBe(initialIdemKey);

    // 4. After Retry-After -> Attempt 3 succeeds!
    nowMs += 7_000;
    const drain3 = await controller.drain(SCOPE);
    expect(drain3.uploadedCount).toBe(1);
    expect(drain3.items[0]?.status).toBe('uploaded');
    expect(drain3.items[0]?.serverFileId).toBe('file-receipt-01');
    expect(drain3.items[0]?.extractionStatus).toBe('processing');
    expect(drain3.items[0]?.idempotencyKey).toBe(initialIdemKey);

    // Verify all 3 upload attempts sent the exact same X-Idempotency-Key, auth bearer, and x-ludy-org header.
    const uploadCalls = calls.filter((c) => c.url === `${SERVER}/api/files`);
    expect(uploadCalls).toHaveLength(3);
    for (const call of uploadCalls) {
      expect(headerValue(call.init.headers, 'x-idempotency-key')).toBe(initialIdemKey);
      expect(headerValue(call.init.headers, 'authorization')).toBe('Bearer token-valid');
      expect(headerValue(call.init.headers, 'x-ludy-org')).toBe(SCOPE.orgSlug);
    }

    // Memory bytes were released after successful upload.
    expect(store.getMemoryBytes(SCOPE, enqueued.item.id)).toBeNull();
  });

  it('bounds automatic retries, allows manual retry with identical idempotency key, and handles duplicate server answers', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_600_000_000;
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const { fn: fetchFn, calls } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [
        new TypeError('offline 1'),
        new TypeError('offline 2'),
        new TypeError('offline 3'),
        new TypeError('offline 4'),
        new TypeError('offline 5'),
        // Manual retry succeeds with duplicate=true (server already received earlier bytes on dropped connection)
        jsonResponse(200, { files: [{ fileId: 'file-existing-99', duplicate: true }] }),
      ],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => nowMs,
    });

    const enq = await controller.enqueue(
      SCOPE,
      {
        asset: {
          uri: 'file:///tmp/flaky.jpg',
          bytes: JPEG_BYTES,
          filename: 'flaky.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { isOffline: true },
    );
    expect(enq.ok).toBe(true);
    if (!enq.ok) return;
    const stableKey = enq.item.idempotencyKey;

    for (let i = 0; i < MAX_AUTO_RETRY_ATTEMPTS; i += 1) {
      await controller.drain(SCOPE, { force: true });
      nowMs += 60_000;
    }

    const afterExhaust = await controller.load(SCOPE);
    expect(afterExhaust[0]?.status).toBe('failed');
    expect(afterExhaust[0]?.retryable).toBe(true);
    expect(afterExhaust[0]?.attempts).toBe(MAX_AUTO_RETRY_ATTEMPTS);

    // Manual retry resets attempts and sends the EXACT SAME idempotency key.
    const retried = await controller.retryItem(SCOPE, enq.item.id);
    expect(retried[0]?.status).toBe('uploaded');
    expect(retried[0]?.serverFileId).toBe('file-existing-99');
    expect(retried[0]?.serverDuplicate).toBe(true);
    expect(retried[0]?.idempotencyKey).toBe(stableKey);

    const uploadCalls = calls.filter((c) => c.url === `${SERVER}/api/files`);
    expect(uploadCalls).toHaveLength(MAX_AUTO_RETRY_ATTEMPTS + 1);
    expect(new Set(uploadCalls.map((c) => headerValue(c.init.headers, 'x-idempotency-key')))).toEqual(
      new Set([stableKey]),
    );
  });

  it('uses staged presigned upload for large receipts (> 4 MB) without sending auth headers to S3', async () => {
    clearCaptureConfigCache();
    const bigBytes = new Uint8Array(DIRECT_RECEIPT_UPLOAD_MAX_BYTES + 1024);
    bigBytes.set(JPEG_BYTES, 0);

    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const bucketUrl = 'https://bucket.example.test/presigned-post';

    const { fn: fetchFn, calls } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'presigned', aiEnabled: true })],
      [`${SERVER}/api/files/uploads`]: [
        jsonResponse(200, {
          uploadId: 'up-123',
          url: bucketUrl,
          fields: { key: 'staging/org/up-123', policy: 'abc' },
          expiresAt: '2026-12-01T00:00:00Z',
          maxBytes: 25 * 1024 * 1024,
        }),
      ],
      [bucketUrl]: [new Response(null, { status: 204 })],
      [`${SERVER}/api/files/uploads/up-123/complete`]: [
        jsonResponse(200, { fileId: 'file-staged-77', duplicate: false }),
      ],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort({ 'file:///tmp/big.jpg': bigBytes }),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
    });

    const res = await controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/big.jpg',
        bytes: null,
        filename: 'big.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: bigBytes.byteLength,
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.item.status).toBe('uploaded');
    expect(res.item.serverFileId).toBe('file-staged-77');

    // Verify S3 bucket request received NO Authorization or x-ludy-org headers and credentials: omit.
    const bucketCall = calls.find((c) => c.url === bucketUrl);
    expect(bucketCall).toBeDefined();
    expect(headerValue(bucketCall?.init.headers, 'authorization')).toBeNull();
    expect(headerValue(bucketCall?.init.headers, 'x-ludy-org')).toBeNull();
    expect(bucketCall?.init.credentials).toBe('omit');
  });

  it('marks permanent 4xx refusals failed immediately and reports 401 auth errors to session', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const kernelErrors: unknown[] = [];

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [
        jsonResponse(403, { code: 'FORBIDDEN', detail: 'Vai trò chỉ xem không tải được chứng từ' }),
        jsonResponse(401, { code: 'UNAUTHORIZED', detail: 'Token expired' }),
      ],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
      onKernelError: (err) => kernelErrors.push(err),
    });

    const item1 = await controller.enqueue(
      SCOPE,
      {
        asset: {
          uri: 'file:///tmp/one.jpg',
          bytes: JPEG_BYTES,
          filename: 'one.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: JPEG_BYTES.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(item1.ok).toBe(true);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const item2 = await controller.enqueue(
      SCOPE,
      {
        asset: {
          uri: 'file:///tmp/two.png',
          bytes: pngBytes,
          filename: 'two.png',
          mimeType: 'image/png',
          sizeBytes: pngBytes.byteLength,
        },
      },
      { autoDrain: false },
    );
    expect(item2.ok).toBe(true);

    // Note: enqueue prepends newest items, so item2 runs first (403 -> permanent failed), then item1 runs (401 -> auth stop).
    const drained = await controller.drain(SCOPE);
    expect(drained.stoppedReason).toBe('auth');
    expect(kernelErrors).toHaveLength(1);
    const loaded = await controller.load(SCOPE);
    expect(loaded.find((i) => i.filename === 'two.png')?.status).toBe('failed');
    expect(loaded.find((i) => i.filename === 'two.png')?.retryable).toBe(false);
    // 401 item stays queued (not discarded) until user signs back in or clears.
    expect(loaded.find((i) => i.filename === 'one.jpg')?.status).toBe('queued');
  });

  it('refreshes Finance coworker Ly extraction status via read-only files.batch', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [jsonResponse(200, { files: [{ fileId: 'file-ly-1', duplicate: false }] })],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
    });

    await controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/ly.jpg',
        bytes: JPEG_BYTES,
        filename: 'ly.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      },
    });

    const fakeClient = {
      files: {
        batch: async ({ ids }: { ids: string[] }) => {
          expect(ids).toEqual(['file-ly-1']);
          return [
            {
              id: 'file-ly-1',
              filename: 'ly.jpg',
              contentType: 'image/jpeg',
              status: 'proposed',
              error: null,
              statement: null,
              proposalId: 'prop-99',
              proposalStatus: 'pending',
              voided: false,
              version: 1,
              canReextract: false,
              createdAt: '2026-11-30T10:00:00Z',
              entries: null,
              entryCount: null,
              entriesTruncated: false,
            },
          ];
        },
      },
    } as unknown as LudyClient;

    const refreshed = await controller.refreshExtractionStatuses(SCOPE, fakeClient);
    expect(refreshed[0]?.extractionStatus).toBe('proposed');
    expect(refreshed[0]?.proposalId).toBe('prop-99');
    expect(refreshed[0]?.proposalStatus).toBe('pending');
    expect(refreshed[0]?.lastErrorMessage).toBeNull();
  });

  it('drains a concurrently enqueued receipt via follow-up pass without losing updates', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);

    let releaseFirstUpload!: () => void;
    const firstUploadStarted = new Promise<void>((resolve) => {
      releaseFirstUpload = resolve;
    });
    let allowFirstUploadToFinish!: () => void;
    const firstUploadGate = new Promise<void>((resolve) => {
      allowFirstUploadToFinish = resolve;
    });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x09]);
    let uploadCallCount = 0;

    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${SERVER}/api/config`) {
        return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
      }
      if (url === `${SERVER}/api/files`) {
        uploadCallCount += 1;
        if (uploadCallCount === 1) {
          releaseFirstUpload();
          await firstUploadGate;
          return jsonResponse(200, { files: [{ fileId: 'file-first', duplicate: false }] });
        }
        return jsonResponse(200, { files: [{ fileId: 'file-second', duplicate: false }] });
      }
      throw new Error(`unexpected url ${url}`);
    }) as typeof fetch;

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
    });

    const p1 = controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/first.jpg',
        bytes: JPEG_BYTES,
        filename: 'first.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      },
    });
    await firstUploadStarted;

    // While first upload is actively in flight, verify status is 'uploading' and enqueue a second receipt.
    const midFlight = await controller.load(SCOPE);
    expect(midFlight[0]?.status).toBe('uploading');

    const p2 = controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/second.png',
        bytes: pngBytes,
        filename: 'second.png',
        mimeType: 'image/png',
        sizeBytes: pngBytes.byteLength,
      },
    });

    allowFirstUploadToFinish();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.ok).toBe(true);
    expect(res2.ok).toBe(true);

    const finalItems = await controller.load(SCOPE);
    expect(finalItems).toHaveLength(2);
    expect(finalItems.every((i) => i.status === 'uploaded')).toBe(true);
    expect(new Set(finalItems.map((i) => i.serverFileId))).toEqual(new Set(['file-first', 'file-second']));
  });

  it('restricts presigned upload targets to https unless the server origin itself is local http', () => {
    expect(isSafePresignedUrl('https://bucket.example.test/upload', 'https://api.example.test')).toBe(true);
    expect(isSafePresignedUrl('http://127.0.0.1:9000/upload', 'https://api.example.test')).toBe(false);
    expect(isSafePresignedUrl('http://localhost:9000/upload', 'https://api.example.test')).toBe(false);
    expect(isSafePresignedUrl('http://[::1]:9000/upload', 'https://api.example.test')).toBe(false);
    expect(isSafePresignedUrl('http://127.0.0.1:9000/upload', 'http://127.0.0.1:3000')).toBe(true);
    expect(isSafePresignedUrl('http://[::1]:9000/upload', 'http://localhost:3000')).toBe(true);
    expect(isSafePresignedUrl('https://user:pass@bucket.example.test/upload', 'https://api.example.test')).toBe(false);
  });

  it('revives a failed receipt in place when re-captured with identical bytes and preserves items on stale-session drain/poll', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    let scopeActive = true;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [
        jsonResponse(403, { code: 'FORBIDDEN', detail: 'Vai trò chỉ xem không tải được chứng từ' }),
        jsonResponse(200, { files: [{ fileId: 'file-revived-1', duplicate: false }] }),
      ],
    });

    const controller = createCaptureQueueController({
      store,
      crypto: nodeCrypto,
      blobPort: fakeBlobPort(),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
      isScopeActive: () => scopeActive,
    });

    const first = await controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/retry-same.jpg',
        bytes: JPEG_BYTES,
        filename: 'retry-same.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      },
      note: 'Lần 1',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.item.status).toBe('failed');
    const originalId = first.item.id;
    const originalKey = first.item.idempotencyKey;

    // Re-capturing the exact same photo revives the failed item in place (single row, same idempotencyKey).
    const second = await controller.enqueue(SCOPE, {
      asset: {
        uri: 'file:///tmp/retry-same.jpg',
        bytes: JPEG_BYTES,
        filename: 'retry-same.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: JPEG_BYTES.byteLength,
      },
      note: 'Lần 2',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.items).toHaveLength(1);
    expect(second.item.id).toBe(originalId);
    expect(second.item.idempotencyKey).toBe(originalKey);
    expect(second.item.status).toBe('uploaded');
    expect(second.item.note).toBe('Lần 2');
    expect(second.item.serverFileId).toBe('file-revived-1');

    // If session becomes stale mid-poll, refreshExtractionStatuses preserves current items instead of wiping them to [].
    const fakeClient = {
      files: {
        batch: async () => {
          scopeActive = false;
          return [];
        },
      },
    } as unknown as LudyClient;
    const afterStalePoll = await controller.refreshExtractionStatuses(SCOPE, fakeClient);
    expect(afterStalePoll).toHaveLength(1);
    expect(afterStalePoll[0]?.serverFileId).toBe('file-revived-1');
  });

  it('finalizes an in-flight upload on phone lock / org switch instead of stranding it in uploading (success and transient error)', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_600_000_000;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x05]);

    // Case A: scope becomes inactive mid-upload (phone lock / org switch without clear()) and the upload succeeds.
    {
      const kv = memoryStore();
      const store = createCaptureQueueStore(kv);
      let scopeActive = true;
      let uploadCalls = 0;

      const fetchFn = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        if (url === `${SERVER}/api/files`) {
          uploadCalls += 1;
          if (uploadCalls === 1) {
            // Simulate phone lock / org switch while the first HTTP upload is in flight.
            scopeActive = false;
            return jsonResponse(200, { files: [{ fileId: 'file-locked-ok-1', duplicate: false }] });
          }
          return jsonResponse(200, { files: [{ fileId: 'file-after-unlock-2', duplicate: false }] });
        }
        throw new Error(`unexpected url ${url}`);
      }) as typeof fetch;

      const controller = createCaptureQueueController({
        store,
        crypto: nodeCrypto,
        blobPort: fakeBlobPort(),
        fetchFn,
        getAccessToken: async () => 'token-valid',
        now: () => nowMs,
        isScopeActive: () => scopeActive,
      });

      const first = await controller.enqueue(
        SCOPE,
        {
          asset: {
            uri: 'file:///tmp/lock-1.jpg',
            bytes: JPEG_BYTES,
            filename: 'lock-1.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: JPEG_BYTES.byteLength,
          },
        },
        { autoDrain: false },
      );
      const second = await controller.enqueue(
        SCOPE,
        {
          asset: {
            uri: 'file:///tmp/lock-2.png',
            bytes: pngBytes,
            filename: 'lock-2.png',
            mimeType: 'image/png',
            sizeBytes: pngBytes.byteLength,
          },
        },
        { autoDrain: false },
      );
      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;

      const drain1 = await controller.drain(SCOPE);
      expect(drain1.stoppedReason).toBe('stale-session');
      expect(uploadCalls).toBe(1);

      // Unlock / switch back to this org: first item (second enqueued, prepended) is finalized as 'uploaded'
      // (never stranded in 'uploading'), its memory bytes were released, and the remaining item stays 'queued'.
      scopeActive = true;
      const persisted = await controller.load(SCOPE);
      const itemA = persisted.find((i) => i.id === second.item.id);
      const itemB = persisted.find((i) => i.id === first.item.id);
      expect(itemA?.status).toBe('uploaded');
      expect(itemA?.serverFileId).toBe('file-locked-ok-1');
      expect(store.getMemoryBytes(SCOPE, second.item.id)).toBeNull();
      expect(itemB?.status).toBe('queued');

      const drain2 = await controller.drain(SCOPE);
      expect(drain2.uploadedCount).toBe(1);
      expect(drain2.items.every((i) => i.status === 'uploaded')).toBe(true);
    }

    // Case B: scope becomes inactive mid-upload and the upload hits a transient network error.
    {
      const kv = memoryStore();
      const store = createCaptureQueueStore(kv);
      let scopeActive = true;
      const seenKeys: string[] = [];
      let attempt = 0;

      const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        if (url === `${SERVER}/api/files`) {
          const idem = headerValue(init?.headers, 'x-idempotency-key');
          if (idem) seenKeys.push(idem);
          attempt += 1;
          if (attempt === 1) {
            scopeActive = false;
            throw new TypeError('Network request failed');
          }
          return jsonResponse(200, { files: [{ fileId: 'file-retried-after-unlock', duplicate: false }] });
        }
        throw new Error(`unexpected url ${url}`);
      }) as typeof fetch;

      const controller = createCaptureQueueController({
        store,
        crypto: nodeCrypto,
        blobPort: fakeBlobPort(),
        fetchFn,
        getAccessToken: async () => 'token-valid',
        now: () => nowMs,
        isScopeActive: () => scopeActive,
      });

      const enq = await controller.enqueue(
        SCOPE,
        {
          asset: {
            uri: 'file:///tmp/lock-err.jpg',
            bytes: JPEG_BYTES,
            filename: 'lock-err.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: JPEG_BYTES.byteLength,
          },
        },
        { autoDrain: false },
      );
      expect(enq.ok).toBe(true);
      if (!enq.ok) return;

      const drain1 = await controller.drain(SCOPE);
      expect(drain1.stoppedReason).toBe('stale-session');

      // Unlock / switch back: item was cleanly reverted to 'queued' (never stranded in 'uploading').
      scopeActive = true;
      const afterError = await controller.load(SCOPE);
      expect(afterError[0]?.status).toBe('queued');
      expect(afterError[0]?.attempts).toBe(1);

      nowMs += 10_000;
      const drain2 = await controller.drain(SCOPE);
      expect(drain2.uploadedCount).toBe(1);
      expect(drain2.items[0]?.status).toBe('uploaded');
      expect(drain2.items[0]?.serverFileId).toBe('file-retried-after-unlock');
      expect(seenKeys).toEqual([enq.item.idempotencyKey, enq.item.idempotencyKey]);
    }
  });
});
