// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  BASE_RETRY_BACKOFF_MS,
  MAX_RETRY_BACKOFF_MS,
  computeRetryBackoffMs,
  createCaptureQueueStore,
  deriveCaptureIdempotencyKey,
  type CaptureScope,
  type QueuedReceiptItem,
} from '../src/screens/capture/queue.ts';
import {
  clearCaptureConfigCache,
  createCaptureQueueController,
} from '../src/screens/capture/uploader.ts';
import { SERVER, jsonResponse, memoryStore, nodeCrypto, scriptedFetch } from './helpers.ts';

const SCOPE_A: CaptureScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'cong-ty-a',
  userId: 'user-a',
};

const SCOPE_B_ORG: CaptureScope = {
  serverUrl: SERVER,
  orgId: '22222222-2222-4222-8222-222222222222',
  orgSlug: 'cong-ty-b',
  userId: 'user-a',
};

const SCOPE_B_USER: CaptureScope = {
  serverUrl: SERVER,
  orgId: SCOPE_A.orgId,
  orgSlug: SCOPE_A.orgSlug,
  userId: 'user-b',
};

const SCOPE_OTHER_SERVER: CaptureScope = {
  serverUrl: 'https://other.example.test',
  orgId: SCOPE_A.orgId,
  orgSlug: SCOPE_A.orgSlug,
  userId: SCOPE_A.userId,
};

function makeItem(index: number, overrides: Partial<QueuedReceiptItem> = {}): QueuedReceiptItem {
  return {
    id: `item-${index}`,
    idempotencyKey: `idem-${index}`,
    contentSha256: null,
    filename: `hoa-don-${index}.jpg`,
    mimeType: 'image/jpeg',
    sizeBytes: 245_000,
    uri: `file:///var/mobile/hoa-don-${index}.jpg`,
    note: `Chứng từ số ${index} ghi chú tiếng Việt đầy đủ dấu`,
    amountHint: '350000',
    legalEntityId: null,
    status: 'queued',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    lastErrorMessage: null,
    serverFileId: null,
    serverDuplicate: false,
    extractionStatus: null,
    proposalId: null,
    proposalStatus: null,
    createdAt: 1_764_500_000_000 + index * 1000,
    updatedAt: 1_764_500_000_000 + index * 1000,
    ...overrides,
  };
}

describe('capture persistent queue store', () => {
  it('persists items across restarts in Keychain-safe UTF-8 chunks and recovers interrupted uploading items', async () => {
    const kv = memoryStore();
    const store1 = createCaptureQueueStore(kv);

    const items = [
      makeItem(1, { status: 'uploading' }),
      ...Array.from({ length: 12 }, (_, idx) => makeItem(idx + 2)),
    ];
    const saved = await store1.save(SCOPE_A, items);
    expect(saved).toBe(true);

    // Every persisted chunk stays within Keychain byte limits.
    const encoder = new TextEncoder();
    for (const value of kv.data.values()) {
      expect(encoder.encode(value).length).toBeLessThanOrEqual(1650);
    }

    // Live same-instance load preserves 'uploading' while a drain is actively running.
    const liveLoaded = await store1.load(SCOPE_A);
    expect(liveLoaded[0]?.status).toBe('uploading');

    // Cold restart with a brand new store instance over the same KeyValue backend.
    const store2 = createCaptureQueueStore(kv);
    const reloaded1 = await store2.load(SCOPE_A);
    expect(reloaded1).toHaveLength(13);
    // Interrupted 'uploading' item is automatically recovered to 'queued' on cold start and persisted.
    expect(reloaded1[0]?.id).toBe('item-1');
    expect(reloaded1[0]?.status).toBe('queued');
    expect(reloaded1[0]?.idempotencyKey).toBe('idem-1');
    expect(reloaded1[1]?.note).toContain('tiếng Việt');

    // Second load on the same store instance must still see 'queued' (proving recovery was persisted to SecureStore).
    const reloaded2 = await store2.load(SCOPE_A);
    expect(reloaded2[0]?.id).toBe('item-1');
    expect(reloaded2[0]?.status).toBe('queued');

    // Draining via controller after cold start uploads the recovered item instead of stranding it.
    clearCaptureConfigCache();
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const singleKv = memoryStore();
    const crashedStore = createCaptureQueueStore(singleKv);
    await crashedStore.save(SCOPE_A, [makeItem(1, { status: 'uploading', uri: 'file:///var/mobile/hoa-don-1.jpg' })]);

    const restartStore = createCaptureQueueStore(singleKv);
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/files`]: [jsonResponse(200, { files: [{ fileId: 'file-recovered-1', duplicate: false }] })],
    });
    const controller = createCaptureQueueController({
      store: restartStore,
      crypto: nodeCrypto,
      blobPort: {
        readBytes: async () => jpegBytes,
      },
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_600_000_000,
    });

    const firstLoad = await controller.load(SCOPE_A);
    expect(firstLoad[0]?.status).toBe('queued');
    const drained = await controller.drain(SCOPE_A);
    expect(drained.uploadedCount).toBe(1);
    expect(drained.items[0]?.status).toBe('uploaded');
    expect(drained.items[0]?.serverFileId).toBe('file-recovered-1');
  });

  it('keeps manifest and verified org entries within Keychain byte limits across MAX_SCOPES', async () => {
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);

    for (let i = 0; i < 12; i += 1) {
      const scope: CaptureScope = {
        serverUrl: `https://company-${i}-very-long-hostname.example.test`,
        orgId: `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`,
        orgSlug: `cong-ty-thu-nghiem-so-${i}`,
        userId: `user-identifier-${String(i).padStart(8, '0')}`,
      };
      await store.rememberVerifiedOrgId(scope);
      await store.save(scope, [makeItem(i + 1)]);
    }

    const encoder = new TextEncoder();
    for (const value of kv.data.values()) {
      expect(encoder.encode(value).length).toBeLessThanOrEqual(1650);
    }

    await store.clear();
    expect(kv.data.size).toBe(0);
  });

  it('enforces strict (serverUrl, orgId, userId) tenancy isolation across orgs, users, and servers', async () => {
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);

    await store.save(SCOPE_A, [makeItem(1, { note: 'Secret Org A' })]);
    await store.save(SCOPE_B_ORG, [makeItem(2, { note: 'Secret Org B' })]);
    store.putMemoryBytes(SCOPE_A, 'item-1', new Uint8Array([0xff, 0xd8, 0xff]));

    expect((await store.load(SCOPE_A)).map((i) => i.note)).toEqual(['Secret Org A']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.note)).toEqual(['Secret Org B']);
    expect(await store.load(SCOPE_B_USER)).toEqual([]);
    expect(await store.load(SCOPE_OTHER_SERVER)).toEqual([]);

    // In-memory bytes are strictly scope-isolated too.
    expect(store.getMemoryBytes(SCOPE_A, 'item-1')).not.toBeNull();
    expect(store.getMemoryBytes(SCOPE_B_ORG, 'item-1')).toBeNull();
    expect(store.getMemoryBytes(SCOPE_B_USER, 'item-1')).toBeNull();
    expect(store.getMemoryBytes(SCOPE_OTHER_SERVER, 'item-1')).toBeNull();
  });

  it('wipes all scopes, chunks, manifest, verified org mappings, and in-memory bytes cleanly on sign-out', async () => {
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);

    await store.rememberVerifiedOrgId(SCOPE_A);
    await store.save(SCOPE_A, [makeItem(1), makeItem(2)]);
    await store.save(SCOPE_B_ORG, [makeItem(3)]);
    store.putMemoryBytes(SCOPE_A, 'item-1', new Uint8Array([0xff, 0xd8, 0xff]));

    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBe(SCOPE_A.orgId);
    expect(kv.data.size).toBeGreaterThan(0);

    await store.clear();

    expect(kv.data.size).toBe(0);
    expect(await store.load(SCOPE_A)).toEqual([]);
    expect(await store.load(SCOPE_B_ORG)).toEqual([]);
    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBeNull();
    expect(store.getMemoryBytes(SCOPE_A, 'item-1')).toBeNull();
  });

  it('discards stale writes racing with clear() via epoch guard', async () => {
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);
    const oldEpoch = store.epoch();

    await store.clear();
    const saved = await store.save(SCOPE_A, [makeItem(1)], { expectedEpoch: oldEpoch });
    expect(saved).toBe(false);
    expect(kv.data.size).toBe(0);
  });

  it('clears a single revoked tenant scope without disturbing other scopes', async () => {
    const kv = memoryStore();
    const store = createCaptureQueueStore(kv);

    await store.save(SCOPE_A, [makeItem(1)]);
    await store.save(SCOPE_B_ORG, [makeItem(2)]);
    store.putMemoryBytes(SCOPE_A, 'item-1', new Uint8Array([1, 2, 3]));
    store.putMemoryBytes(SCOPE_B_ORG, 'item-2', new Uint8Array([4, 5, 6]));

    await store.clearScope(SCOPE_A);

    expect(await store.load(SCOPE_A)).toEqual([]);
    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBeNull();
    expect(store.getMemoryBytes(SCOPE_A, 'item-1')).toBeNull();
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['item-2']);
    expect(await store.resolveVerifiedOrgId(SCOPE_B_ORG.serverUrl, SCOPE_B_ORG.orgSlug, SCOPE_B_ORG.userId)).toBe(
      SCOPE_B_ORG.orgId,
    );
    expect(store.getMemoryBytes(SCOPE_B_ORG, 'item-2')).not.toBeNull();
  });

  it('derives deterministic idempotency keys per (orgId, bytes) and bounded exponential backoff', async () => {
    const receiptBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x11, 0x22, 0x33]);
    const k1 = await deriveCaptureIdempotencyKey(nodeCrypto, SCOPE_A.orgId, receiptBytes);
    const k2 = await deriveCaptureIdempotencyKey(nodeCrypto, SCOPE_A.orgId, receiptBytes);
    const kOtherOrg = await deriveCaptureIdempotencyKey(nodeCrypto, SCOPE_B_ORG.orgId, receiptBytes);

    expect(k1.idempotencyKey).toBe(k2.idempotencyKey);
    expect(k1.contentSha256).toBe(k2.contentSha256);
    expect(k1.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(k1.idempotencyKey).not.toBe(kOtherOrg.idempotencyKey);

    expect(computeRetryBackoffMs(1)).toBe(BASE_RETRY_BACKOFF_MS);
    expect(computeRetryBackoffMs(2)).toBe(BASE_RETRY_BACKOFF_MS * 2);
    expect(computeRetryBackoffMs(3)).toBe(BASE_RETRY_BACKOFF_MS * 4);
    expect(computeRetryBackoffMs(10)).toBe(MAX_RETRY_BACKOFF_MS);
    expect(computeRetryBackoffMs(1, 12)).toBe(12_000);
    expect(computeRetryBackoffMs(1, 9999)).toBe(MAX_RETRY_BACKOFF_MS);
  });
});
