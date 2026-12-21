// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createMeetingRecordingQueueStore,
  expiredFailedRecordings,
  UNREADABLE_HOLD_MS,
  UNREADABLE_OVERWRITE_AFTER_MS,
  failedRecordingDaysLeft,
  FAILED_RECORDING_MAX_AGE_MS,
  fileKeyOf,
  MAX_RECORDING_QUEUE_ITEMS,
  MAX_RECORDING_SCOPES,
  queueHasRoomForRecording,
  RecordingQueueUnreadableError,
  splitUtf8Chunks,
  waitingRecordingCount,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import { CONSENT_NOTICE_VERSION, MEETING_TITLE_MAX } from '../src/screens/meetings/recording-model.ts';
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
      expect(await store.save(scope, [makeRecording(i, { status: 'uploaded' })])).toBe(true);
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

describe('the create key of an entry', () => {
  it('keeps a UUID key (lower case), and reads any other value, or none, as no key', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE_A, [
      makeRecording(1, { createKey: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }),
      makeRecording(2, { createKey: 'not-a-uuid' }),
      makeRecording(3),
    ]);
    const loaded = await store.load(SCOPE_A);
    expect(loaded.map((i) => i.createKey)).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', null, null]);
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

  it('reports the uploaded entries of an account evicted by a ninth account', async () => {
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
        expect(await store.save(scope, [makeRecording(i, { status: 'uploaded' })])).toBe(true);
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

describe('saving a scope never cuts a scope that holds a recording not yet uploaded', () => {
  const NOW_ = 1_764_700_000_000;
  // Realistic scopes: a UUID user id and org id, a deployment address of real length. Eight of them make a manifest of more than 1600 bytes.
  const realScope = (n: number): MeetingRecordingScope => ({
    serverUrl: 'https://ludy-demo.example.com.vn',
    orgId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    orgSlug: `cong-ty-${n}`,
    userId: `1000000${n}-0000-4000-8000-000000000001`,
  });

  it('keeps all eight accounts, and reports nothing dropped, when the manifest grows past the old size cut', async () => {
    const kv = memoryStore();
    const dropped: string[] = [];
    const store = createMeetingRecordingQueueStore(kv, { onDropped: (items) => dropped.push(...items.map((i) => i.id)) });
    for (let n = 1; n <= MAX_RECORDING_SCOPES; n += 1) expect(await store.save(realScope(n), [makeRecording(n)])).toBe(true);

    expect(new TextEncoder().encode(kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '').length).toBeGreaterThan(1600);
    for (let n = 1; n <= MAX_RECORDING_SCOPES; n += 1) expect((await store.load(realScope(n))).map((i) => i.id)).toEqual([`rec-${n}`]);
    expect(dropped).toEqual([]);
  });

  it('holds a ninth account beside eight that all have recordings waiting, instead of dropping one of them', async () => {
    const dropped: string[] = [];
    const store = createMeetingRecordingQueueStore(memoryStore(), { onDropped: (items) => dropped.push(...items.map((i) => i.id)) });
    for (let n = 1; n <= MAX_RECORDING_SCOPES + 1; n += 1) expect(await store.save(realScope(n), [makeRecording(n)])).toBe(true);
    for (let n = 1; n <= MAX_RECORDING_SCOPES + 1; n += 1) expect((await store.load(realScope(n))).map((i) => i.id)).toEqual([`rec-${n}`]);
    expect(dropped).toEqual([]);
  });

  it('drops, to make room, the account with nothing unsent (only uploaded entries, or none), oldest first, and never the account being saved', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      for (let n = 1; n <= MAX_RECORDING_SCOPES; n += 1) {
        nowSpy.mockReturnValue(NOW_ + n * 1000);
        // Account 1 (the oldest) waits for an upload; account 2 holds only an uploaded entry.
        expect(await store.save(realScope(n), [makeRecording(n, { status: n === 2 ? 'uploaded' : 'queued' })])).toBe(true);
      }
      nowSpy.mockReturnValue(NOW_ + 100_000);
      expect(await store.save(realScope(9), [makeRecording(9)])).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
    expect((await store.load(realScope(1))).map((i) => i.id)).toEqual(['rec-1']);
    expect(await store.load(realScope(2))).toEqual([]);
    expect((await store.load(realScope(9))).map((i) => i.id)).toEqual(['rec-9']);
  });

  it('reads the whole queue for the sweep, and says when something could not be read', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    expect(await store.snapshot()).toEqual({ readable: true, scopes: [], names: [] });
    await store.save(SCOPE_A, [makeRecording(1)]);
    const ok = await store.snapshot();
    expect(ok.readable).toBe(true);
    expect(ok.scopes.map((entry) => entry.items.map((i) => i.id))).toEqual([['rec-1']]);
    kv.failGet = true;
    expect(await store.snapshot()).toEqual({ readable: false, scopes: [], names: [] });
  });
});

describe('what the store cannot read is neither empty nor overwritten at once', () => {
  const T0 = 1_764_700_000_000;

  it('keeps an invalid manifest for a day (a flaky read is not a lost queue), then rebuilds it, and keeps the sweep off for 30 days from the day it was found', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{not json');

    // The first save finds it unreadable: nothing is written over it.
    expect(await store.save(SCOPE_A, [makeRecording(1), makeRecording(2)])).toBe(false);
    expect(kv.data.get('ludy.meetings.recqueue.manifest.v1')).toBe('{not json');
    expect((await store.snapshot()).readable).toBe(false);

    // A day on, it is taken for lost and rebuilt; the sweep is still off.
    clock.t = T0 + UNREADABLE_OVERWRITE_AFTER_MS + 1000;
    expect(await store.save(SCOPE_A, [makeRecording(3)])).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-3']);
    expect((await store.snapshot()).readable).toBe(false);

    // Thirty days after it was last found, the sweep may judge again.
    clock.t = T0 + UNREADABLE_OVERWRITE_AFTER_MS + 1000 + UNREADABLE_HOLD_MS + 1000;
    expect((await store.snapshot()).readable).toBe(true);
  });

  it('does not write over a slot whose chunk is missing until it has stayed unreadable for a day', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    for (const key of kv.data.keys()) {
      if (key.startsWith('ludy.meetings.recqueue.slot.v1.')) kv.data.delete(key);
    }

    // It reads as no entries to a screen, but the next update does not write over it.
    expect(await store.load(SCOPE_A)).toEqual([]);
    const refused = await store.update(SCOPE_A, (current) => ({ items: [...current, makeRecording(2)], write: true, result: 'added' as const }));
    expect(refused.saved).toBe(false);
    expect((await store.snapshot()).readable).toBe(false);

    clock.t = T0 + UNREADABLE_OVERWRITE_AFTER_MS + 1000;
    const allowed = await store.update(SCOPE_A, (current) => ({ items: [...current, makeRecording(2)], write: true, result: 'added' as const }));
    expect(allowed.saved).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-2']);
    // The sweep stays off: the old entries may have named files.
    expect((await store.snapshot()).readable).toBe(false);
  });

  it('counts the days of a failed entry from the day this version first ran at the earliest', () => {
    const failed = makeRecording(1, { status: 'failed', updatedAt: T0 - 30 * 24 * 60 * 60 * 1000 });
    expect(failedRecordingDaysLeft(failed, T0)).toBe(0);
    expect(failedRecordingDaysLeft(failed, T0, T0)).toBe(7);
    expect(expiredFailedRecordings([failed], T0)).toHaveLength(1);
    expect(expiredFailedRecordings([failed], T0, T0)).toEqual([]);
    expect(expiredFailedRecordings([failed], T0 + 8 * 24 * 60 * 60 * 1000, T0)).toHaveLength(1);
  });

  it('keeps the first day this version ran, and the last sweep, in the store', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    expect(await store.sweepState(T0)).toEqual({ expiryEpoch: T0, lastSweepAt: null });
    expect(await store.sweepState(T0 + 5000)).toEqual({ expiryEpoch: T0, lastSweepAt: null });
    await store.recordSweep(T0 + 9000);
    expect(await store.sweepState(T0 + 10_000)).toEqual({ expiryEpoch: T0, lastSweepAt: T0 + 9000 });
  });
});

describe('the fail-closed rules hold in the cases a review found', () => {
  const T0 = 1_764_700_000_000;
  const DAY_ = 24 * 60 * 60 * 1000;

  it('gives a real corruption its own day of protection after a flaky read that healed days before', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    const good = kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '';

    // Day 0: one unreadable read (marked), then it heals.
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{flaky');
    expect(await store.load(SCOPE_A)).toEqual([]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', good);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);

    // Day 4: a real corruption. Its day of protection starts now, not at day 0.
    clock.t = T0 + 4 * DAY_;
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    expect(await store.save(SCOPE_A, [makeRecording(2)])).toBe(false);
    expect(kv.data.get('ludy.meetings.recqueue.manifest.v1')).toBe('{broken');
  });

  it('does not hand a rebuilt manifest the id of a slot that is still on the store', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    const slotMetaBefore = kv.data.get('ludy.meetings.recqueue.slot.meta.v1.1');
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    expect(await store.load(SCOPE_A)).toEqual([]);
    clock.t = T0 + DAY_ + 1000;

    expect(await store.save(SCOPE_B_ORG, [makeRecording(2)])).toBe(true);
    expect(kv.data.get('ludy.meetings.recqueue.slot.meta.v1.1')).toBe(slotMetaBefore);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    // The first account's slot is listed again by the rebuilt manifest: its entry is still there.
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
  });

  it('does not drop, to make room, a slot that holds an entry this version would reject (an entry another version wrote)', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const scopeOf = (n: number): MeetingRecordingScope => ({
      serverUrl: SERVER,
      orgId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
      orgSlug: `org-${n}`,
      userId: 'user-x',
    });
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      for (let n = 1; n <= MAX_RECORDING_SCOPES; n += 1) {
        nowSpy.mockReturnValue(1_764_700_000_000 + n * 1000);
        expect(await store.save(scopeOf(n), [makeRecording(n, { status: 'uploaded' })])).toBe(true);
      }
      // Slot 1 (the oldest) holds an uploaded entry, but one that this version cannot read (its consent flag is not true).
      for (const [key, value] of kv.data.entries()) {
        if (key.startsWith('ludy.meetings.recqueue.slot.v1.1.')) {
          const parsed = JSON.parse(value) as { items: { consentConfirmed: boolean }[] };
          for (const item of parsed.items) item.consentConfirmed = false;
          kv.data.set(key, JSON.stringify(parsed));
        }
      }
      nowSpy.mockReturnValue(1_764_700_000_000 + 100_000);
      expect(await store.save(scopeOf(9), [makeRecording(9)])).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
    // The next oldest all-uploaded slot (2) went, not slot 1.
    expect(kv.data.get('ludy.meetings.recqueue.slot.meta.v1.1')).toBeDefined();
    expect(await store.load(scopeOf(2))).toEqual([]);
  });

  it('wipes the manifest before the slots, so a wipe cut short never leaves a manifest that lists slots already gone', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    const removed: string[] = [];
    const remove = kv.remove.bind(kv);
    kv.remove = async (key: string) => {
      removed.push(key);
      await remove(key);
    };
    await store.clear();
    const manifestAt = removed.indexOf('ludy.meetings.recqueue.manifest.v1');
    const firstSlotAt = removed.findIndex((key) => key.startsWith('ludy.meetings.recqueue.slot.'));
    expect(manifestAt).toBeGreaterThanOrEqual(0);
    expect(firstSlotAt).toBeGreaterThan(manifestAt);
  });
});

describe('a manifest rebuilt after it went invalid keeps every slot that is still on the store (#5885)', () => {
  const T0 = 1_764_700_000_000;
  const DAY_ = 24 * 60 * 60 * 1000;

  it('lists the other accounts\' slots again from their metas, so none of their entries is forgotten', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    await store.save(SCOPE_B_USER, [makeRecording(3)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    expect(await store.load(SCOPE_A)).toEqual([]);

    // A day later the next save, by a fourth account, rebuilds the manifest from the slot metas.
    clock.t = T0 + DAY_ + 1000;
    const fourth: MeetingRecordingScope = { ...SCOPE_A, orgId: '33333333-3333-4333-8333-333333333333', orgSlug: 'cong-ty-d' };
    expect(await store.save(fourth, [makeRecording(4)])).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    expect((await store.load(SCOPE_B_USER)).map((i) => i.id)).toEqual(['rec-3']);
    expect((await store.load(fourth)).map((i) => i.id)).toEqual(['rec-4']);
    expect((await store.listScopes()).length).toBe(4);
  });

  it('rebuilds the account\'s own slot before the update reads it, so its entries are kept and the new one is added', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1), makeRecording(2)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    expect(await store.load(SCOPE_A)).toEqual([]);
    clock.t = T0 + DAY_ + 1000;
    const res = await store.update(SCOPE_A, (current) => ({ items: [...current, makeRecording(3)], write: true, result: 'added' as const }));
    expect(res.saved).toBe(true);
    expect(res.items.map((i) => i.id)).toEqual(['rec-1', 'rec-2', 'rec-3']);
  });

  it('gives each unreadable thing its own day of protection: a slot found unreadable two days after a manifest failure is not written over', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    const good = kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '';
    // Day 0: the manifest is found unreadable (marked), then it heals.
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{flaky');
    expect(await store.load(SCOPE_A)).toEqual([]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', good);

    // Day 2: a chunk of the second account's slot goes missing. Its day of protection starts now, not at day 0.
    clock.t = T0 + 2 * DAY_;
    for (const key of kv.data.keys()) {
      if (key.startsWith('ludy.meetings.recqueue.slot.v1.2.')) kv.data.delete(key);
    }
    const refused = await store.update(SCOPE_B_ORG, (current) => ({ items: [...current, makeRecording(9)], write: true, result: 'added' as const }));
    expect(refused.saved).toBe(false);
    clock.t = T0 + 3 * DAY_ + 1000;
    expect((await store.update(SCOPE_B_ORG, (current) => ({ items: [...current, makeRecording(9)], write: true, result: 'added' as const }))).saved).toBe(true);
  });

  it('lists the slots again when the manifest is missing, before anything is saved: the account\'s own old slot is found, not stranded, and its id is not handed out', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    expect((await store.snapshot()).readable).toBe(true);
    // The manifest goes missing (not invalid): the slot is still there, unlisted, and the sweep stands down.
    kv.data.delete('ludy.meetings.recqueue.manifest.v1');
    expect((await store.snapshot()).readable).toBe(false);

    const metaBefore = kv.data.get('ludy.meetings.recqueue.slot.meta.v1.1');
    expect(await store.save(SCOPE_B_ORG, [makeRecording(2)])).toBe(true);
    expect(kv.data.get('ludy.meetings.recqueue.slot.meta.v1.1')).toBe(metaBefore);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
    // The old slot is listed again, so nothing is outside the manifest any more.
    expect((await store.snapshot()).readable).toBe(true);

    // The same account saving after the manifest went missing finds its own slot: no second slot, no stranded entry.
    kv.data.delete('ludy.meetings.recqueue.manifest.v1');
    expect(await store.save(SCOPE_A, [makeRecording(1), makeRecording(5)])).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1', 'rec-5']);
    expect([...kv.data.keys()].filter((key) => key.startsWith('ludy.meetings.recqueue.slot.meta.v1.'))).toHaveLength(2);
  });

  it('keeps the account\'s entries when the manifest is missing and an update comes first: the old slot is listed again before the entries are read', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    kv.data.delete('ludy.meetings.recqueue.manifest.v1');

    const res = await store.update(SCOPE_A, (current) => ({ items: [...current, makeRecording(2)], write: true, result: 'added' as const }));
    expect(res.saved).toBe(true);
    expect(res.items.map((i) => i.id)).toEqual(['rec-1', 'rec-2']);
    expect([...kv.data.keys()].filter((key) => key.startsWith('ludy.meetings.recqueue.slot.meta.v1.'))).toHaveLength(1);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1', 'rec-2']);
  });

  it('rejects listScopes({ requireReadable }) on a manifest that cannot be read, and still reads it as no accounts without it (#9994)', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    await expect(store.listScopes({ requireReadable: true })).rejects.toBeInstanceOf(RecordingQueueUnreadableError);
    expect(await store.listScopes()).toEqual([]);
    expect(kv.data.get('ludy.meetings.recqueue.manifest.v1')).toBe('{broken');
  });

  it('signs one account out of a manifest that cannot be read without forgetting the others', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');

    await store.clearScope(SCOPE_A);
    expect((await store.listScopes()).map((s) => s.orgSlug)).toEqual(['cong-ty-b']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    expect(await store.load(SCOPE_A)).toEqual([]);
  });

  it('takes back a slot the manifest does not list when the sweep asks for the accounts, and removes a duplicate that holds nothing unsent', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    await store.save(SCOPE_B_ORG, [makeRecording(2, { status: 'uploaded' })]);
    // Slot 2 falls out of the manifest (a delete or a save cut short).
    const listed = JSON.parse(kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '') as { slots: { slotId: number }[] };
    kv.data.set('ludy.meetings.recqueue.manifest.v1', JSON.stringify({ ...listed, slots: listed.slots.filter((slot) => slot.slotId === 1) }));
    expect((await store.snapshot()).readable).toBe(false);

    expect((await store.listScopes()).map((s) => s.orgSlug)).toEqual(['cong-ty-a', 'cong-ty-b']);
    expect((await store.snapshot()).readable).toBe(true);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);

    // A second slot of account B (a copy of slot 2 under id 3, the next id the counter hands out): only uploaded entries, so it goes.
    const copyTo = (slotId: number): void => {
      for (const [key, value] of Array.from(kv.data.entries())) {
        if (key === 'ludy.meetings.recqueue.slot.meta.v1.2') kv.data.set(`ludy.meetings.recqueue.slot.meta.v1.${slotId}`, JSON.stringify({ ...JSON.parse(value), slotId }));
        else if (key.startsWith('ludy.meetings.recqueue.slot.v1.2.')) kv.data.set(key.replace('slot.v1.2.', `slot.v1.${slotId}.`), value);
      }
    };
    copyTo(3);
    expect((await store.snapshot()).readable).toBe(false);
    await store.listScopes();
    expect(kv.data.has('ludy.meetings.recqueue.slot.meta.v1.3')).toBe(false);
    expect((await store.snapshot()).readable).toBe(true);
  });

  it('leaves a duplicate slot that holds a recording still waiting, and keeps the sweep off while it is there', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    for (const [key, value] of Array.from(kv.data.entries())) {
      if (key === 'ludy.meetings.recqueue.slot.meta.v1.1') kv.data.set('ludy.meetings.recqueue.slot.meta.v1.2', JSON.stringify({ ...JSON.parse(value), slotId: 2 }));
      else if (key.startsWith('ludy.meetings.recqueue.slot.v1.1.')) kv.data.set(key.replace('slot.v1.1.', 'slot.v1.2.'), value);
    }
    await store.listScopes();
    expect(kv.data.has('ludy.meetings.recqueue.slot.meta.v1.2')).toBe(true);
    expect((await store.snapshot()).readable).toBe(false);
  });

  it('keeps every slot id within the range every scan looks through, however high the counter stands', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    const stored = JSON.parse(kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '') as { nextSlotId: number };
    kv.data.set('ludy.meetings.recqueue.manifest.v1', JSON.stringify({ ...stored, nextSlotId: 500 }));

    expect(await store.save(SCOPE_B_ORG, [makeRecording(2)])).toBe(true);
    const ids = [...kv.data.keys()].map((key) => /^ludy\.meetings\.recqueue\.slot\.meta\.v1\.(\d+)$/.exec(key)?.[1]).filter((id): id is string => id !== undefined).map(Number);
    expect(ids.sort((a, b) => a - b)).toEqual([1, 100]);

    // The manifest is lost: the rebuild finds both, the high one included.
    kv.data.delete('ludy.meetings.recqueue.manifest.v1');
    expect(await store.save(SCOPE_B_USER, [makeRecording(3)])).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
  });

  it('ends an unreadable episode with a healthy read: two flaky reads with healthy ones between them are not one long outage', async () => {
    const kv = memoryStore();
    const clock = { t: T0 };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);
    const good = kv.data.get('ludy.meetings.recqueue.manifest.v1') ?? '';

    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{flaky');
    expect(await store.load(SCOPE_A)).toEqual([]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', good);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);

    // A day and a half later it flakes again: the day of protection starts now, so nothing is rebuilt or written over.
    clock.t = T0 + 1.5 * DAY_;
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{flaky again');
    expect(await store.save(SCOPE_A, [makeRecording(2)])).toBe(false);
    expect(kv.data.get('ludy.meetings.recqueue.manifest.v1')).toBe('{flaky again');
  });

  it('wipes every slot on sign-out, those a lost manifest no longer lists included', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [makeRecording(1)]);
    await store.save(SCOPE_B_ORG, [makeRecording(2)]);
    kv.data.delete('ludy.meetings.recqueue.manifest.v1');
    await store.clear();
    expect([...kv.data.keys()].filter((key) => key.startsWith('ludy.meetings.recqueue.slot.'))).toEqual([]);
  });

  it('restarts the retention clock on request', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    expect((await store.sweepState(T0)).expiryEpoch).toBe(T0);
    await store.restartExpiry(T0 + 20 * DAY_);
    expect((await store.sweepState(T0 + 21 * DAY_)).expiryEpoch).toBe(T0 + 20 * DAY_);
  });

  it('persists pre-tagged projectId, partyId, and pendingNotes across cold starts and sanitizes invalid entries', async () => {
    const kv = memoryStore();
    const store1 = createMeetingRecordingQueueStore(kv);
    const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const partyId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const valid = makeRecording(1, {
      projectId,
      partyId,
      pendingNotes: [
        { elapsedSeconds: 5 },
        { elapsedSeconds: 42, text: 'Ghi chú có dấu tiếng Việt' },
      ],
    });
    const invalid = makeRecording(2, {
      projectId: 'not-a-uuid',
      partyId: '../bad',
      pendingNotes: [
        { elapsedSeconds: -5, text: 'invalid' },
        { elapsedSeconds: 10, text: '  hợp lệ  ' },
      ],
    });

    expect(await store1.save(SCOPE_A, [valid, invalid])).toBe(true);

    const store2 = createMeetingRecordingQueueStore(kv);
    const reloaded = await store2.load(SCOPE_A);
    expect(reloaded[0]?.projectId).toBe(projectId);
    expect(reloaded[0]?.partyId).toBe(partyId);
    expect(reloaded[0]?.pendingNotes).toEqual([
      { elapsedSeconds: 5 },
      { elapsedSeconds: 42, text: 'Ghi chú có dấu tiếng Việt' },
    ]);
    expect(reloaded[1]?.projectId).toBeUndefined();
    expect(reloaded[1]?.partyId).toBeUndefined();
    expect(reloaded[1]?.pendingNotes).toEqual([{ elapsedSeconds: 10, text: 'hợp lệ' }]);
  });

  it('persists summaryTemplate across cold starts and defaults legacy or invalid templates to general', async () => {
    const kv = memoryStore();
    const store1 = createMeetingRecordingQueueStore(kv);

    await store1.save(SCOPE_A, [
      makeRecording(1, { summaryTemplate: 'briefing' }),
      makeRecording(2, { summaryTemplate: 'customer' }),
      makeRecording(3, { summaryTemplate: 'supplier' }),
      makeRecording(4, { summaryTemplate: 'one_on_one' }),
      makeRecording(5),
      makeRecording(6, { summaryTemplate: 'invalid' as unknown as QueuedMeetingRecording['summaryTemplate'] }),
    ]);

    const store2 = createMeetingRecordingQueueStore(kv);
    const reloaded = await store2.load(SCOPE_A);
    expect(reloaded.map((item) => item.summaryTemplate)).toEqual([
      'briefing',
      'customer',
      'supplier',
      'one_on_one',
      'general',
      'general',
    ]);
  });
});

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return true;
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('recording queue hardening (#10776)', () => {
  it('fails closed on non-finite nowMs and non-finite/negative notBefore in expiry helpers', () => {
    const oldFailed = makeRecording(1, { status: 'failed', updatedAt: NOW - 10 * DAY, createdAt: NOW - 10 * DAY });
    const badUpdatedAt = makeRecording(2, { status: 'failed', updatedAt: Number.NaN, createdAt: NOW - 10 * DAY });
    const negativeUpdatedAt = makeRecording(3, { status: 'failed', updatedAt: -1000, createdAt: NOW - 10 * DAY });

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(failedRecordingDaysLeft(oldFailed, badNow)).toBeNull();
      expect(expiredFailedRecordings([oldFailed], badNow)).toEqual([]);
    }
    for (const badNotBefore of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      expect(failedRecordingDaysLeft(oldFailed, NOW, badNotBefore)).toBeNull();
      expect(expiredFailedRecordings([oldFailed], NOW, badNotBefore)).toEqual([]);
    }

    expect(failedRecordingDaysLeft(badUpdatedAt, NOW)).toBeNull();
    expect(failedRecordingDaysLeft(negativeUpdatedAt, NOW)).toBeNull();
    expect(expiredFailedRecordings([badUpdatedAt, negativeUpdatedAt], NOW)).toEqual([]);
    expect(expiredFailedRecordings(null as unknown as QueuedMeetingRecording[], NOW)).toEqual([]);
  });

  it('normalizes NFD/NFC Vietnamese filenames and strips unsafe Unicode in fileKeyOf', () => {
    const nfcName = 'Cuộc-họp-Tiếng-Việt.m4a'.normalize('NFC');
    const nfdName = 'Cuộc-họp-Tiếng-Việt.m4a'.normalize('NFD');
    expect(nfdName).not.toBe(nfcName);

    const nfcKey = fileKeyOf(`file:///var/mobile/ExpoAudio/${nfcName}`);
    const nfdKey = fileKeyOf(`file:///private/var/mobile/ExpoAudio/${nfdName}`);
    const encodedNfdKey = fileKeyOf(`file:///var/mobile/ExpoAudio/${encodeURIComponent(nfdName)}?v=1#top`);

    expect(nfdKey).toBe(nfcKey);
    expect(encodedNfdKey).toBe(nfcKey);
    expect(nfcKey).toBe('cuộc-họp-tiếng-việt.m4a'.normalize('NFC'));

    // Non-string inputs return empty string cleanly.
    expect(fileKeyOf(null as unknown as string)).toBe('');
    expect(fileKeyOf(undefined as unknown as string)).toBe('');
    expect(fileKeyOf(42 as unknown as string)).toBe('');

    // Strips control, bidi, invisible fillers, and lone surrogates.
    expect(fileKeyOf('file:///var/mobile/hop\u202e\u200b\u3164\u0000\ud800.m4a')).toBe('hop.m4a');
    // Invisible-only final segment never leaks the parent folder name.
    expect(fileKeyOf('file:///var/mobile/\u200b\u202e\ud800')).toBe('');
  });

  it('never splits UTF-16 surrogate pairs in splitUtf8Chunks and validates maxBytes', () => {
    const encoder = new TextEncoder();
    const sample = 'a😀b🎙🚀c😀😀dTiếng Việt🚀e';

    for (const limit of [1, 2, 3, 4, 5, 6, 7, 9, 12]) {
      const chunks = splitUtf8Chunks(sample, limit);
      expect(chunks.join('')).toBe(sample);
      const effectiveLimit = Math.max(4, Math.floor(limit));
      for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(hasLoneSurrogate(chunk)).toBe(false);
        expect(encoder.encode(chunk).length).toBeLessThanOrEqual(effectiveLimit);
      }
    }

    for (const badLimit of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const chunks = splitUtf8Chunks(sample, badLimit);
      expect(chunks.join('')).toBe(sample);
      for (const chunk of chunks) {
        expect(hasLoneSurrogate(chunk)).toBe(false);
      }
    }
  });

  it('round-trips emoji-heavy items across multiple Keychain chunks without splitting surrogate pairs', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const items = Array.from({ length: 6 }, (_, i) =>
      makeRecording(i + 1, {
        title: `Họp 🚀 quý ${i + 1} ${'🎙'.repeat(40)}`,
        filename: `cuoc-hop-${i + 1}-🎙.m4a`,
      }),
    );

    expect(await store.save(SCOPE_A, items)).toBe(true);
    const chunkKeys = [...kv.data.keys()].filter((key) => key.startsWith('ludy.meetings.recqueue.slot.v1.'));
    expect(chunkKeys.length).toBeGreaterThan(1);
    for (const key of chunkKeys) {
      const rawChunk = kv.data.get(key) ?? '';
      expect(hasLoneSurrogate(rawChunk)).toBe(false);
    }

    const reloaded = await createMeetingRecordingQueueStore(kv).load(SCOPE_A);
    expect(reloaded.map((item) => item.title)).toEqual(items.map((item) => item.title));
  });

  it('rejects fractional sizeBytes <= 1, negative timestamps, invisible titles, traversal filenames, and inherited prototype fields', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);

    const protoBacked = Object.create({
      id: 'rec-proto',
      idempotencyKey: 'idem-proto',
      title: 'Inherited title',
      consentConfirmed: true,
      consentMethod: 'told_at_start',
      mimeType: 'audio/mp4',
      sizeBytes: 2048,
    }) as QueuedMeetingRecording;

    const nfdTitle = 'Họp\n\u202e\u200b\ud800 tuần\tTiếng Việt'.normalize('NFD');
    const nfdFilename = 'Biên bản\u202e\u0000\ud800.m4a'.normalize('NFD');
    const boundaryTitle = `${'a'.repeat(MEETING_TITLE_MAX - 1)}🚀`;
    const boundaryFilename = `${'b'.repeat(199)}🎙`;

    const candidates: QueuedMeetingRecording[] = [
      protoBacked,
      [] as unknown as QueuedMeetingRecording,
      makeRecording(1, { sizeBytes: 0.5 }),
      makeRecording(2, { sizeBytes: 0.99 }),
      makeRecording(3, { title: '\u200b\u202e\u3164\ud800   ' }),
      makeRecording(4, {
        title: nfdTitle,
        filename: nfdFilename,
        sizeBytes: 1024.9,
        createdAt: -100,
        updatedAt: -200,
        nextRetryAt: -50,
      }),
      makeRecording(5, {
        title: boundaryTitle,
        filename: '../../etc/passwd',
      }),
      makeRecording(6, {
        filename: '..\\..\\secret.m4a',
      }),
      makeRecording(7, {
        filename: 'foo/../bar.m4a',
      }),
      makeRecording(8, {
        filename: '\u200b\u202e\u3164\ud800',
      }),
      makeRecording(9, {
        filename: '/var/mobile/Cuộc họp.m4a'.normalize('NFD'),
      }),
      makeRecording(10, {
        filename: boundaryFilename,
      }),
      makeRecording(11, {
        filename: 'foo/bar/.',
      }),
      makeRecording(12, {
        filename: '. ...',
      }),
    ];

    expect(await store.save(SCOPE_A, candidates)).toBe(true);
    const loaded = await createMeetingRecordingQueueStore(kv).load(SCOPE_A);
    expect(loaded.map((item) => item.id)).toEqual(['rec-4', 'rec-5', 'rec-6', 'rec-7', 'rec-8', 'rec-9', 'rec-10', 'rec-11', 'rec-12']);

    const item4 = loaded[0] as QueuedMeetingRecording;
    expect(item4.title).toBe('Họp tuần Tiếng Việt'.normalize('NFC'));
    expect(item4.filename).toBe('Biên bản.m4a'.normalize('NFC'));
    expect(item4.sizeBytes).toBe(1024);
    expect(item4.createdAt).toBe(0);
    expect(item4.updatedAt).toBe(0);
    expect(item4.nextRetryAt).toBeNull();

    const item5 = loaded[1] as QueuedMeetingRecording;
    expect(item5.title.length).toBeLessThanOrEqual(MEETING_TITLE_MAX);
    expect(hasLoneSurrogate(item5.title)).toBe(false);
    expect(item5.title).toBe('a'.repeat(MEETING_TITLE_MAX - 1));
    expect(item5.filename).toBe('ghi-am-cuoc-hop.m4a');

    expect(loaded[2]?.filename).toBe('ghi-am-cuoc-hop.m4a');
    expect(loaded[3]?.filename).toBe('ghi-am-cuoc-hop.m4a');
    expect(loaded[4]?.filename).toBe('ghi-am-cuoc-hop.m4a');
    expect(loaded[5]?.filename).toBe('Cuộc họp.m4a'.normalize('NFC'));

    const item10 = loaded[6] as QueuedMeetingRecording;
    expect(item10.filename.length).toBeLessThanOrEqual(200);
    expect(hasLoneSurrogate(item10.filename)).toBe(false);
    expect(item10.filename).toBe('b'.repeat(199));

    expect(loaded[7]?.filename).toBe('ghi-am-cuoc-hop.m4a');
    expect(loaded[8]?.filename).toBe('ghi-am-cuoc-hop.m4a');
  });

  it('rejects array-shaped persisted store payloads and negative metadata timestamps', async () => {
    const kv = memoryStore();
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '[]');
    kv.data.set('ludy.meetings.recqueue.orgs.v1', '[]');
    kv.data.set('ludy.meetings.recqueue.sweep.v1', '[]');
    const store = createMeetingRecordingQueueStore(kv);

    await expect(store.listScopes({ requireReadable: true })).rejects.toBeInstanceOf(RecordingQueueUnreadableError);
    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBeNull();
    expect(await store.sweepState(NOW)).toEqual({ expiryEpoch: NOW, lastSweepAt: null });

    // Negative slot updatedAt in manifest is treated as corrupted/unreadable.
    kv.data.set(
      'ludy.meetings.recqueue.manifest.v1',
      JSON.stringify({
        v: 1,
        nextSlotId: 2,
        slots: [{ slotId: 1, ...SCOPE_A, updatedAt: -1 }],
      }),
    );
    await expect(store.listScopes({ requireReadable: true })).rejects.toBeInstanceOf(RecordingQueueUnreadableError);
  });

  it('keeps state.unreadable prototype-safe against __proto__ and constructor keys in corrupted Keychain payloads', async () => {
    const kv = memoryStore();
    const clock = { t: NOW };
    const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
    await store.save(SCOPE_A, [makeRecording(1)]);

    kv.data.set(
      'ludy.meetings.recqueue.sweep.v1',
      '{"expiryEpoch":1764700000000,"lastSweepAt":-5,"unreadableAt":-10,"unreadable":{"__proto__":{"since":1,"at":1},"constructor":{"since":1,"at":1},"prototype":{"since":1,"at":1}}}',
    );
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');

    // First save records a fresh unreadable episode for 'manifest' without prototype interference.
    expect(await store.save(SCOPE_A, [makeRecording(2)])).toBe(false);
    expect(({} as Record<string, unknown>).since).toBeUndefined();

    const persistedSweep = kv.data.get('ludy.meetings.recqueue.sweep.v1') ?? '';
    expect(persistedSweep).not.toContain('__proto__');
    expect(persistedSweep).not.toContain('constructor');
    expect(persistedSweep).not.toContain('prototype');
    const parsedSweep = JSON.parse(persistedSweep) as { lastSweepAt: number | null; unreadable: Record<string, unknown> };
    expect(parsedSweep.lastSweepAt).toBeNull();
    expect(Object.keys(parsedSweep.unreadable)).toEqual(['manifest']);

    // After the full unreadable overwrite window, rebuild succeeds cleanly.
    clock.t = NOW + UNREADABLE_OVERWRITE_AFTER_MS + 1000;
    expect(await store.save(SCOPE_A, [makeRecording(2)])).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-2']);
  });
});

describe('recording queue Hermes regex safety and clearScope hardening (#11191)', () => {
  it('contains zero ES2018 Unicode property escapes, zero regex lookbehinds, and zero em dashes in recording-queue.ts', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'recording-queue.ts'),
      'utf8',
    );
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    for (const token of forbiddenTokens) {
      expect(src, `recording-queue.ts must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toContain('\u2014');
  });

  it('returns safely without bumping clearEpoch or poisoning concurrent scopes when clearScope receives an invalid scope', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);

    expect(await store.save(SCOPE_A, [makeRecording(1)])).toBe(true);
    const epochBefore = store.epoch();

    const invalidScopes: unknown[] = [
      null,
      undefined,
      'invalid',
      42,
      [],
      {},
      { serverUrl: '', orgId: SCOPE_A.orgId, userId: SCOPE_A.userId, orgSlug: SCOPE_A.orgSlug },
      { serverUrl: SCOPE_A.serverUrl, orgId: '', userId: SCOPE_A.userId, orgSlug: SCOPE_A.orgSlug },
      { serverUrl: SCOPE_A.serverUrl, orgId: SCOPE_A.orgId, userId: '', orgSlug: SCOPE_A.orgSlug },
      Object.create(SCOPE_A),
    ];

    for (const badScope of invalidScopes) {
      await expect(
        store.clearScope(badScope as Parameters<typeof store.clearScope>[0]),
      ).resolves.toBeUndefined();
      expect(store.epoch(), `epoch unchanged for ${String(badScope)}`).toBe(epochBefore);
    }

    // Valid concurrent write using the original epoch still succeeds and Scope A remains intact.
    expect(await store.save(SCOPE_B_ORG, [makeRecording(2)], { expectedEpoch: epochBefore })).toBe(true);
    expect((await store.load(SCOPE_A)).map((i) => i.id)).toEqual(['rec-1']);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);

    // Valid (serverUrl, orgId, userId) with empty or non-string orgSlug still wipes the slot (fail-closed on retention) while preserving verified orgs.
    await store.rememberVerifiedOrgId(SCOPE_A);
    await store.clearScope({
      serverUrl: SCOPE_A.serverUrl,
      orgId: SCOPE_A.orgId,
      userId: SCOPE_A.userId,
      orgSlug: '',
    });
    expect(store.epoch()).toBe(epochBefore + 1);
    expect(await store.load(SCOPE_A)).toEqual([]);
    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBe(
      SCOPE_A.orgId,
    );

    expect(await store.save(SCOPE_A, [makeRecording(3)])).toBe(true);
    await store.clearScope({
      serverUrl: SCOPE_A.serverUrl,
      orgId: SCOPE_A.orgId,
      userId: SCOPE_A.userId,
      orgSlug: 123 as unknown as string,
    });
    expect(store.epoch()).toBe(epochBefore + 2);
    expect(await store.load(SCOPE_A)).toEqual([]);
    expect(await store.resolveVerifiedOrgId(SCOPE_A.serverUrl, SCOPE_A.orgSlug, SCOPE_A.userId)).toBe(
      SCOPE_A.orgId,
    );

    // Valid scope without optional own orgSlug ignores any prototype-inherited orgSlug and clears its slot cleanly.
    expect(await store.save(SCOPE_A, [makeRecording(4)])).toBe(true);
    await store.rememberVerifiedOrgId(SCOPE_B_ORG);
    const inheritedSlugScope = Object.assign(
      Object.create({ orgSlug: SCOPE_B_ORG.orgSlug }) as { orgSlug?: string },
      {
        serverUrl: SCOPE_A.serverUrl,
        orgId: SCOPE_A.orgId,
        userId: SCOPE_A.userId,
      },
    );
    await store.clearScope(inheritedSlugScope);
    expect(store.epoch()).toBe(epochBefore + 3);
    expect(await store.load(SCOPE_A)).toEqual([]);
    expect((await store.load(SCOPE_B_ORG)).map((i) => i.id)).toEqual(['rec-2']);
    expect(await store.resolveVerifiedOrgId(SCOPE_B_ORG.serverUrl, SCOPE_B_ORG.orgSlug, SCOPE_B_ORG.userId)).toBe(
      SCOPE_B_ORG.orgId,
    );
  });

  it('strips extended BMP/supplementary Cf controls, variation selectors, and invisible fillers across persisted entries and fileKeyOf', async () => {
    const noise =
      '\u00AD\u034F\u0600\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u115F\u1160\u180B\u180E' +
      '\u200B\u200F\u202A\u202E\u2060\u206F\u2800\u3164\uFE00\uFE0F\uFEFF\uFFA0\uFFF9\uFFFB' +
      '\u{110BD}\u{110CD}\u{13430}\u{1343F}\u{1BCA0}\u{1BCA3}\u{1D173}\u{1D17A}\u{E0000}\u{E007F}\u{E0100}\u{E01EF}';

    expect(fileKeyOf(`file:///var/mobile/${noise}${'Cuộc-họp.m4a'.normalize('NFD')}`)).toBe(
      'cuộc-họp.m4a'.normalize('NFC'),
    );
    expect(fileKeyOf(`file:///var/mobile/${noise}`)).toBe('');

    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE_A, [
      makeRecording(1, { title: noise }),
      makeRecording(2, {
        title: `${noise}${'Họp giao ban'.normalize('NFD')}🎙`,
        filename: `${noise}${'Biên bản.m4a'.normalize('NFD')}`,
      }),
    ]);

    const reloaded = await createMeetingRecordingQueueStore(kv).load(SCOPE_A);
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.id).toBe('rec-2');
    expect(reloaded[0]?.title).toBe('Họp giao ban🎙');
    expect(reloaded[0]?.title).toBe(reloaded[0]?.title.normalize('NFC'));
    expect(reloaded[0]?.filename).toBe('Biên bản.m4a');
    expect(reloaded[0]?.filename).toBe(reloaded[0]?.filename.normalize('NFC'));
  });
});

