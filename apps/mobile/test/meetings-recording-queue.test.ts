// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMeetingRecordingQueueStore,
  expiredFailedRecordings,
  failedRecordingDaysLeft,
  FAILED_RECORDING_MAX_AGE_MS,
  MAX_RECORDING_QUEUE_ITEMS,
  MAX_RECORDING_SCOPES,
  queueHasRoomForRecording,
  waitingRecordingCount,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import { CONSENT_NOTICE_VERSION } from '../src/screens/meetings/recording-model.ts';
import { SERVER, memoryStore } from './helpers.ts';

const SCOPE_A: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'cong-ty-a',
  userId: 'user-a',
};

const SCOPE_B_ORG: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '22222222-2222-4222-8222-222222222222',
  orgSlug: 'cong-ty-b',
  userId: 'user-a',
};

const SCOPE_B_USER: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: SCOPE_A.orgId,
  orgSlug: SCOPE_A.orgSlug,
  userId: 'user-b',
};

function makeRecording(index: number, overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: `rec-${index}`,
    idempotencyKey: `idem-${index}`,
    title: `Họp tuần ${index} có dấu tiếng Việt`,
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: CONSENT_NOTICE_VERSION,
    consentConfirmed: true,
    filename: `meeting-${index}.m4a`,
    mimeType: 'audio/mp4',
    sizeBytes: 512_000,
    lengthSeconds: 120,
    uri: `file:///var/mobile/meeting-${index}.m4a`,
    status: 'queued',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    serverMeetingId: null,
    serverFileId: null,
    createdAt: 1_764_500_000_000 + index * 1000,
    updatedAt: 1_764_500_000_000 + index * 1000,
    ...overrides,
  };
}

describe('meeting recording persistent queue store', () => {
  it('persists recordings in Keychain-safe UTF-8 chunks and recovers interrupted uploading items on cold start', async () => {
    const kv = memoryStore();
    const store1 = createMeetingRecordingQueueStore(kv);

    const items = [
      makeRecording(1, { status: 'uploading' }),
      makeRecording(2),
      makeRecording(3),
    ];
    expect(await store1.save(SCOPE_A, items)).toBe(true);

    const encoder = new TextEncoder();
    for (const value of kv.data.values()) {
      expect(encoder.encode(value).length).toBeLessThanOrEqual(1650);
    }

    // Same process preserves live 'uploading'.
    expect((await store1.load(SCOPE_A))[0]?.status).toBe('uploading');

    // Cold start recovers 'uploading' -> 'queued' and persists the recovery.
    const store2 = createMeetingRecordingQueueStore(kv);
    const reloaded = await store2.load(SCOPE_A);
    expect(reloaded).toHaveLength(3);
    expect(reloaded[0]?.status).toBe('queued');
    expect(reloaded[1]?.title).toContain('tiếng Việt');
    expect((await store2.load(SCOPE_A))[0]?.status).toBe('queued');
  });

  it('strictly isolates scopes by (serverUrl, orgId, userId) and drops stale writes after clear/clearScope', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const startEpoch = store.epoch();

    await store.save(SCOPE_A, [makeRecording(1)], { expectedEpoch: startEpoch });
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    await store.save(SCOPE_B_USER, [makeRecording(3)]);
    store.putMemoryBytes(SCOPE_A, 'rec-1', new Uint8Array([1, 2, 3, 4]));
    store.putMemoryBytes(SCOPE_B_ORG, 'rec-2', new Uint8Array([5, 6, 7, 8]));

    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    expect((await store.load(SCOPE_B_USER)).map((i) => i.id)).toEqual(['rec-3']);
    expect(store.getMemoryBytes(SCOPE_A, 'rec-1')).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(store.getMemoryBytes(SCOPE_B_ORG, 'rec-1')).toBeNull();

    // Clearing Scope A keeps Scope B intact and bumps epoch.
    await store.clearScope(SCOPE_A);
    expect(store.epoch()).toBeGreaterThan(startEpoch);
    expect(await store.load(SCOPE_A)).toEqual([]);
    expect(store.getMemoryBytes(SCOPE_A, 'rec-1')).toBeNull();
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);

    // Stale write captured before clearEpoch must be rejected.
    expect(await store.save(SCOPE_A, [makeRecording(4)], { expectedEpoch: startEpoch })).toBe(false);
    expect(await store.load(SCOPE_A)).toEqual([]);

    // Full clear wipes all scopes and memory bytes.
    await store.clear();
    expect(kv.data.size).toBe(0);
    expect(store.getMemoryBytes(SCOPE_B_ORG, 'rec-2')).toBeNull();
  });

  it('drops corrupted or unconfirmed consent entries on load/save', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const badConsent = { ...makeRecording(1), consentConfirmed: false } as unknown as QueuedMeetingRecording;
    const badMethod = { ...makeRecording(2), consentMethod: 'platform_notice' } as unknown as QueuedMeetingRecording;
    const good = makeRecording(3);

    await store.save(SCOPE_A, [badConsent, badMethod, good]);
    const loaded = await store.load(SCOPE_A);
    expect(loaded.map((i) => i.id)).toEqual(['rec-3']);
  });

  it('lists scopes, supports markScopeForRecovery in-process, evicts oldest without dropping same-ms new slot, and cleans orphans on clear', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);

    await store.save(SCOPE_A, [makeRecording(1, { status: 'uploading' })]);
    expect((await store.listScopes()).map((s) => s.orgSlug)).toEqual(['cong-ty-a']);
    expect((await store.load(SCOPE_A))[0]?.status).toBe('uploading');

    store.markScopeForRecovery(SCOPE_A);
    expect((await store.load(SCOPE_A))[0]?.status).toBe('queued');

    // Pin Date.now to the exact same millisecond across all scope insertions.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_764_600_000_000);
    for (let i = 1; i <= MAX_RECORDING_SCOPES + 2; i += 1) {
      const scope: MeetingRecordingScope = {
        serverUrl: SERVER,
        orgId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        orgSlug: `org-${i}`,
        userId: 'user-same-ms',
      };
      expect(await store.save(scope, [makeRecording(i)])).toBe(true);
      expect((await store.load(scope)).map((r) => r.id)).toEqual([`rec-${i}`]);
    }
    nowSpy.mockRestore();

    const activeScopes = await store.listScopes();
    expect(activeScopes.length).toBeLessThanOrEqual(MAX_RECORDING_SCOPES);
    expect(activeScopes.some((s) => s.orgSlug === `org-${MAX_RECORDING_SCOPES + 2}`)).toBe(true);

    // Seed an orphan slot below nextSlotId AND an unbumped orphan stage at nextSlotId, and confirm clear() removes both.
    const manifestRaw = kv.data.get('ludy.meetings.recqueue.manifest.v1');
    const manifest = manifestRaw ? (JSON.parse(manifestRaw) as { nextSlotId: number }) : { nextSlotId: 11 };
    await kv.set('ludy.meetings.recqueue.slot.meta.v1.2', JSON.stringify({
      v: 1,
      slotId: 2,
      gen: 1,
      serverUrl: SERVER,
      orgId: SCOPE_B_ORG.orgId,
      orgSlug: SCOPE_B_ORG.orgSlug,
      userId: 'orphan',
      chunks: 1,
      updatedAt: 1_764_600_000_000,
    }));
    await kv.set('ludy.meetings.recqueue.slot.v1.2.1.0', '{"items":[]}');
    await kv.set(`ludy.meetings.recqueue.slot.stage.v1.${manifest.nextSlotId}`, JSON.stringify({
      v: 1,
      slotId: manifest.nextSlotId,
      gen: 1,
      chunks: 1,
    }));
    await kv.set(`ludy.meetings.recqueue.slot.v1.${manifest.nextSlotId}.1.0`, '{"items":[]}');

    await store.clear();
    expect(kv.data.size).toBe(0);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the recording queue limit counts only what still waits for its upload', () => {
  it('counts queued, uploading and failed entries, not uploaded ones', () => {
    const items = [
      makeRecording(1, { status: 'uploaded' }),
      makeRecording(2, { status: 'queued' }),
      makeRecording(3, { status: 'uploading' }),
      makeRecording(4, { status: 'failed' }),
      makeRecording(5, { status: 'uploaded' }),
    ];
    expect(waitingRecordingCount(items)).toBe(3);
    expect(queueHasRoomForRecording(items)).toBe(true);
  });

  it('has no room exactly when the limit of waiting entries is reached, however many uploaded ones sit beside them', () => {
    const waiting = Array.from({ length: MAX_RECORDING_QUEUE_ITEMS }, (_, i) => makeRecording(i + 1));
    expect(queueHasRoomForRecording(waiting)).toBe(false);
    expect(queueHasRoomForRecording(waiting.slice(1))).toBe(true);
    const uploaded = Array.from({ length: MAX_RECORDING_QUEUE_ITEMS }, (_, i) => makeRecording(i + 1, { status: 'uploaded' }));
    expect(queueHasRoomForRecording(uploaded)).toBe(true);
  });

  it('keeps every waiting entry and drops uploaded ones first, oldest first, when a stored list is over the limit', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const waiting = Array.from({ length: MAX_RECORDING_QUEUE_ITEMS - 1 }, (_, i) => makeRecording(i + 1));
    // The oldest entry is the waiting one: a cut by position alone would lose it.
    const items = [waiting[0] as QueuedMeetingRecording, makeRecording(100, { status: 'uploaded' }), makeRecording(101, { status: 'uploaded' }), ...waiting.slice(1)];
    expect(items.length).toBe(MAX_RECORDING_QUEUE_ITEMS + 1);
    expect(await store.save(SCOPE_A, items)).toBe(true);
    const loaded = await store.load(SCOPE_A);
    expect(loaded.length).toBe(MAX_RECORDING_QUEUE_ITEMS);
    expect(loaded.map((i) => i.id)).toContain('rec-1');
    expect(loaded.map((i) => i.id)).not.toContain('rec-100');
    expect(loaded.map((i) => i.id)).toContain('rec-101');
    expect(waitingRecordingCount(loaded)).toBe(waiting.length);
  });
});

const NOW = 1_764_700_000_000;
const DAY = 24 * 60 * 60 * 1000;

describe('a failed recording expires, and nothing else does by age', () => {
  it('expires only failed entries past seven days, counted from their last change', () => {
    const items = [
      makeRecording(1, { status: 'failed', updatedAt: NOW - 8 * DAY }),
      makeRecording(2, { status: 'failed', updatedAt: NOW - 6 * DAY }),
      makeRecording(3, { status: 'queued', updatedAt: NOW - 90 * DAY }),
      makeRecording(4, { status: 'uploading', updatedAt: NOW - 90 * DAY }),
      makeRecording(5, { status: 'uploaded', updatedAt: NOW - 90 * DAY }),
    ];
    expect(expiredFailedRecordings(items, NOW).map((i) => i.id)).toEqual(['rec-1']);
  });

  it('judges a failed entry whose time is unknown, or ahead of the clock, never', () => {
    const items = [
      makeRecording(1, { status: 'failed', updatedAt: 0, createdAt: 0 }),
      makeRecording(2, { status: 'failed', updatedAt: NOW + 3 * DAY, createdAt: NOW + 3 * DAY }),
    ];
    expect(expiredFailedRecordings(items, NOW)).toEqual([]);
  });

  it('falls back to the creation time when the last change is not recorded', () => {
    const old = makeRecording(1, { status: 'failed', updatedAt: 0, createdAt: NOW - 10 * DAY });
    expect(expiredFailedRecordings([old], NOW).map((i) => i.id)).toEqual(['rec-1']);
  });

  it('counts the whole days left for a failed entry, and none for any other', () => {
    expect(failedRecordingDaysLeft(makeRecording(1, { status: 'failed', updatedAt: NOW }), NOW)).toBe(7);
    expect(failedRecordingDaysLeft(makeRecording(1, { status: 'failed', updatedAt: NOW - 6 * DAY - DAY / 2 }), NOW)).toBe(1);
    expect(failedRecordingDaysLeft(makeRecording(1, { status: 'failed', updatedAt: NOW - FAILED_RECORDING_MAX_AGE_MS - 1 }), NOW)).toBe(0);
    expect(failedRecordingDaysLeft(makeRecording(1, { status: 'queued', updatedAt: NOW }), NOW)).toBeNull();
    expect(failedRecordingDaysLeft(makeRecording(1, { status: 'failed', updatedAt: 0, createdAt: 0 }), NOW)).toBeNull();
  });
});

describe('the entries that leave the queue by themselves are told to the app, so their files can go', () => {
  it('reports an entry cut by the limit, never a waiting one while an uploaded one can go', async () => {
    const dropped: string[] = [];
    const store = createMeetingRecordingQueueStore(memoryStore(), { onDropped: (items) => dropped.push(...items.map((i) => i.id)) });
    const items = [
      makeRecording(1),
      makeRecording(100, { status: 'uploaded' }),
      ...Array.from({ length: MAX_RECORDING_QUEUE_ITEMS - 1 }, (_, i) => makeRecording(i + 2)),
    ];
    expect(await store.save(SCOPE_A, items)).toBe(true);
    expect(dropped).toEqual(['rec-100']);
  });

  it('reports the entries of an account evicted by a ninth account', async () => {
    const dropped: string[] = [];
    const store = createMeetingRecordingQueueStore(memoryStore(), { onDropped: (items) => dropped.push(...items.map((i) => i.id)) });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_764_600_000_000);
    try {
      for (let i = 1; i <= MAX_RECORDING_SCOPES + 1; i += 1) {
        const scope: MeetingRecordingScope = {
          serverUrl: SERVER,
          orgId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          orgSlug: `org-${i}`,
          userId: 'user-same-ms',
        };
        expect(await store.save(scope, [makeRecording(i)])).toBe(true);
      }
    } finally {
      nowSpy.mockRestore();
    }
    expect(dropped).toEqual(['rec-1']);
  });

  it('keeps working when the callback throws', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), {
      onDropped: () => {
        throw new Error('callback failed');
      },
    });
    const items = [makeRecording(100, { status: 'uploaded' }), ...Array.from({ length: MAX_RECORDING_QUEUE_ITEMS }, (_, i) => makeRecording(i + 1))];
    expect(await store.save(SCOPE_A, items)).toBe(true);
    expect((await store.load(SCOPE_A)).length).toBe(MAX_RECORDING_QUEUE_ITEMS);
  });
});

describe('saving a scope never cuts that scope', () => {
  it('keeps the slot just saved when the manifest is cut for size, and never reports its entry as dropped', async () => {
    const dropped: string[] = [];
    const store = createMeetingRecordingQueueStore(memoryStore(), { onDropped: (items) => dropped.push(...items.map((i) => i.id)) });
    const scopeOf = (n: number, orgSlug = `org-${n}`): MeetingRecordingScope => ({
      serverUrl: SERVER,
      orgId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      orgSlug,
      userId: 'user-1',
    });
    for (const n of [1, 2, 3]) expect(await store.save(scopeOf(n), [makeRecording(n)])).toBe(true);

    // The oldest scope is saved again with a very long org slug: the manifest outgrows its size limit and is cut.
    expect(await store.save(scopeOf(1, 'x'.repeat(1800)), [makeRecording(100)])).toBe(true);
    expect((await store.load(scopeOf(1, 'x'.repeat(1800)))).map((i) => i.id)).toEqual(['rec-100']);
    expect(dropped).not.toContain('rec-100');
  });

  it('reads the whole queue for the sweep, and says when something could not be read', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    expect(await store.snapshot()).toEqual({ readable: true, scopes: [] });
    await store.save(SCOPE_A, [makeRecording(1)]);
    const ok = await store.snapshot();
    expect(ok.readable).toBe(true);
    expect(ok.scopes.map((entry) => entry.items.map((i) => i.id))).toEqual([['rec-1']]);
    kv.failGet = true;
    expect(await store.snapshot()).toEqual({ readable: false, scopes: [] });
  });
});
