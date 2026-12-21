// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import type { LocalAudioFileEntry, LocalAudioFilePort } from '../src/platform/audio-recorder.ts';
import { CONSENT_NOTICE_VERSION } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  FUTURE_SLACK_MS,
  type MeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type MeetingRecordingSweepState,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import {
  createDroppedFileCleaner,
  createRecordingSweeper,
  fileKeyOf,
  MIN_PLAUSIBLE_MODIFIED_MS,
  ORPHAN_RECORDING_GRACE_MS,
} from '../src/screens/meetings/recording-sweep.ts';
import { SERVER, memoryStore } from './helpers.ts';

const NOW = 1_764_700_000_000;
const DAY = 24 * 60 * 60 * 1000;
const OLD = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;
const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};

function uriOf(name: string): string {
  return `file:///var/mobile/Library/Caches/ExpoAudio/${name}`;
}

function entry(index: number, overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: `rec-${index}`,
    idempotencyKey: `idem-${index}`,
    title: `Meeting ${index}`,
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: CONSENT_NOTICE_VERSION,
    consentConfirmed: true,
    filename: `meeting-${index}.m4a`,
    mimeType: 'audio/mp4',
    sizeBytes: 512_000,
    lengthSeconds: 120,
    uri: uriOf(`meeting-${index}.m4a`),
    status: 'queued',
    attempts: 0,
    nextRetryAt: null,
    retryable: true,
    lastErrorCode: null,
    serverMeetingId: null,
    serverFileId: null,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    ...overrides,
  };
}

function fakePort(
  files: LocalAudioFileEntry[] | (() => Promise<LocalAudioFileEntry[]>),
  onDelete?: (uri: string) => Promise<void> | void,
): { port: LocalAudioFilePort; deleted: string[] } {
  const deleted: string[] = [];
  const port: LocalAudioFilePort = {
    async deleteFile(uri) {
      if (onDelete) await onDelete(uri);
      deleted.push(uri);
    },
    listFiles: typeof files === 'function' ? files : async () => files,
  };
  return { port, deleted };
}

describe('recording sweep clock and sweep-state hardening (#10717)', () => {
  it('skips safely when now() returns NaN, Infinity, -Infinity, zero, or implausible timestamps', async () => {
    const badTimes = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, MIN_PLAUSIBLE_MODIFIED_MS - 1];
    for (const badNow of badTimes) {
      const kv = memoryStore();
      const store = createMeetingRecordingQueueStore(kv, { now: () => NOW });
      await store.sweepState(NOW - 60 * DAY);
      await store.save(SCOPE, [
        entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
        entry(2),
      ]);
      const { port, deleted } = fakePort([
        { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
        { uri: uriOf('orphan.m4a'), modifiedMs: OLD },
      ]);
      const logs: string[] = [];
      const sweeper = createRecordingSweeper({
        store,
        port,
        isBusy: () => false,
        heldUris: () => [],
        now: () => badNow,
        log: (msg) => logs.push(msg),
      });

      const res = await sweeper.run();
      expect(res).toEqual({ skipped: true, expired: 0, orphansDeleted: 0 });
      expect(deleted).toEqual([]);
      expect((await store.load(SCOPE)).map((item) => item.id)).toEqual(['rec-1', 'rec-2']);
      expect(logs).toContain('recording sweep skipped: clock time is not plausible');
    }
  });

  it('treats corrupt expiryEpoch and corrupt lastSweepAt as untrusted, skips deletion, and restarts expiry', async () => {
    const corruptStates: MeetingRecordingSweepState[] = [
      { expiryEpoch: Number.NaN, lastSweepAt: NOW - DAY },
      { expiryEpoch: Number.POSITIVE_INFINITY, lastSweepAt: NOW - DAY },
      { expiryEpoch: MIN_PLAUSIBLE_MODIFIED_MS - 1, lastSweepAt: NOW - DAY },
      { expiryEpoch: NOW + FUTURE_SLACK_MS + 60_000, lastSweepAt: null },
      { expiryEpoch: NOW - 60 * DAY, lastSweepAt: Number.NaN },
      { expiryEpoch: NOW - 60 * DAY, lastSweepAt: Number.POSITIVE_INFINITY },
      { expiryEpoch: NOW - 60 * DAY, lastSweepAt: 1_700_000_000 },
    ];

    for (const badState of corruptStates) {
      const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
      await store.save(SCOPE, [
        entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
        entry(2),
      ]);
      const restartedWith: number[] = [];
      const wrappedStore: MeetingRecordingQueueStore = {
        ...store,
        sweepState: async () => badState,
        restartExpiry: async (at) => {
          restartedWith.push(at);
          await store.restartExpiry(at);
        },
      };
      const { port, deleted } = fakePort([
        { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
        { uri: uriOf('orphan.m4a'), modifiedMs: OLD },
      ]);
      const sweeper = createRecordingSweeper({
        store: wrappedStore,
        port,
        isBusy: () => false,
        heldUris: () => [],
        now: () => NOW,
      });

      const res = await sweeper.run();
      expect(res).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
      expect(deleted).toEqual([]);
      expect(restartedWith).toEqual([NOW]);
      expect((await store.load(SCOPE)).map((item) => item.id)).toEqual(['rec-1', 'rec-2']);
    }
  });

  it('treats backward clock jumps beyond FUTURE_SLACK_MS as untrusted and allows small backward skew within slack', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.recordSweep(NOW);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(2),
    ]);
    const { port, deleted } = fakePort([
      { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
      { uri: uriOf('orphan.m4a'), modifiedMs: OLD },
    ]);
    const logs: string[] = [];
    const clock = { t: NOW - FUTURE_SLACK_MS - 60_000 };
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => clock.t,
      log: (msg) => logs.push(msg),
    });

    const rolledBack = await sweeper.run();
    expect(rolledBack).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
    expect(logs).toContain('recording sweep: no entry expired after a backward clock jump');
    expect((await store.sweepState(clock.t)).expiryEpoch).toBe(clock.t);

    // A separate store with a small backward NTP adjustment inside FUTURE_SLACK_MS still sweeps normally.
    const smallSkewStore = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await smallSkewStore.sweepState(NOW - 60 * DAY);
    await smallSkewStore.recordSweep(NOW);
    await smallSkewStore.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }), entry(2)]);
    const smallPort = fakePort([
      { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
      { uri: uriOf('orphan-small.m4a'), modifiedMs: OLD },
    ]);
    const smallSkewSweeper = createRecordingSweeper({
      store: smallSkewStore,
      port: smallPort.port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW - Math.floor(FUTURE_SLACK_MS / 2),
    });
    const res = await smallSkewSweeper.run();
    expect(res).toEqual({ skipped: false, expired: 1, orphansDeleted: 1 });
    expect(smallPort.deleted).toEqual([uriOf('meeting-1.m4a'), uriOf('orphan-small.m4a')]);
  });

  it('reads now() once per sweep run for a consistent timestamp', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }), entry(2)]);
    const { port } = fakePort([
      { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
      { uri: uriOf('orphan.m4a'), modifiedMs: OLD },
    ]);
    let nowCalls = 0;
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => {
        nowCalls += 1;
        return NOW;
      },
    });
    const res = await sweeper.run();
    expect(res).toEqual({ skipped: false, expired: 1, orphansDeleted: 1 });
    expect(nowCalls).toBe(1);
  });
});

describe('recording sweep TOCTOU live-held and busy-state protection (#10717)', () => {
  it('never deletes an orphan that becomes held while snapshot() or an earlier deleteFile() is awaiting', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [entry(1)]);
    const held: string[] = [];
    const wrappedStore: MeetingRecordingQueueStore = {
      ...store,
      snapshot: async () => {
        const snap = await store.snapshot();
        // A recording becomes held while snapshot() was awaiting.
        held.push(uriOf('orphan-held-during-snapshot.m4a'));
        return snap;
      },
    };
    const { port, deleted } = fakePort(
      [
        { uri: uriOf('meeting-1.m4a'), modifiedMs: OLD },
        { uri: uriOf('orphan-first.m4a'), modifiedMs: OLD },
        { uri: uriOf('orphan-held-during-snapshot.m4a'), modifiedMs: OLD },
        { uri: uriOf('orphan-held-during-delete.m4a'), modifiedMs: OLD },
      ],
      async (uri) => {
        if (uri === uriOf('orphan-first.m4a')) {
          held.push(uriOf('orphan-held-during-delete.m4a'));
        }
      },
    );
    const sweeper = createRecordingSweeper({
      store: wrappedStore,
      port,
      isBusy: () => false,
      heldUris: () => held,
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf('orphan-first.m4a')]);
  });

  it('re-checks heldUris() and isBusy() before every deleteExpiredFiles removal', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(2, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(3, { status: 'failed', updatedAt: NOW - 10 * DAY }),
    ]);
    const held: string[] = [];
    let busy = false;
    const { port, deleted } = fakePort([], async (uri) => {
      if (uri === uriOf('meeting-1.m4a')) {
        held.push(uriOf('meeting-2.m4a'));
      }
    });
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => busy,
      heldUris: () => held,
      now: () => NOW,
    });

    const first = await sweeper.run();
    expect(first.expired).toBe(3);
    expect(deleted).toEqual([uriOf('meeting-1.m4a'), uriOf('meeting-3.m4a')]);

    // When isBusy() flips true during snapshot() inside deleteExpiredFiles, no file is deleted.
    const store2 = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store2.sweepState(NOW - 60 * DAY);
    await store2.save(SCOPE, [
      entry(10, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(11, { status: 'failed', updatedAt: NOW - 10 * DAY }),
    ]);
    busy = false;
    const wrappedStore2: MeetingRecordingQueueStore = {
      ...store2,
      snapshot: async () => {
        const snap = await store2.snapshot();
        busy = true;
        return snap;
      },
    };
    const port2 = fakePort([]);
    const sweeper2 = createRecordingSweeper({
      store: wrappedStore2,
      port: port2.port,
      isBusy: () => busy,
      heldUris: () => [],
      now: () => NOW,
    });
    const second = await sweeper2.run();
    expect(second.expired).toBe(2);
    expect(port2.deleted).toEqual([]);
  });
});

describe('iOS APFS NFD/NFC normalization and encoded path traversal hardening (#10717)', () => {
  it('matches NFD directory listings against NFC queue and held entries and never deletes them', async () => {
    const nfcName = 'Họp-sáng-nay.m4a'.normalize('NFC');
    const nfdName = nfcName.normalize('NFD');
    const nfcHeld = 'Ghi-âm-dự-phòng.m4a'.normalize('NFC');
    const nfdHeld = nfcHeld.normalize('NFD');
    expect(nfcName).not.toBe(nfdName);
    expect(nfcHeld).not.toBe(nfdHeld);

    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { filename: nfcName, uri: uriOf(nfcName) }),
    ]);
    const { port, deleted } = fakePort([
      { uri: uriOf(nfdName), modifiedMs: OLD },
      { uri: uriOf(encodeURIComponent(nfdName)), modifiedMs: OLD },
      { uri: uriOf(nfdHeld), modifiedMs: OLD },
      { uri: uriOf('real-orphan.m4a'), modifiedMs: OLD },
    ]);
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [uriOf(nfcHeld)],
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf('real-orphan.m4a')]);
    expect(fileKeyOf(uriOf(nfcName))).toBe(nfcName.toLowerCase());
  });

  it('preserves expired and dropped files when another entry or held URI matches across NFD/NFC forms', async () => {
    const nfcName = 'Biên-bản-họp.m4a'.normalize('NFC');
    const nfdName = nfcName.normalize('NFD');
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY, filename: nfdName, uri: uriOf(nfdName) }),
      entry(2, { status: 'queued', filename: nfcName, uri: `file:///another/container/${nfcName}` }),
    ]);
    const { port, deleted } = fakePort([]);
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });

    expect((await sweeper.run()).expired).toBe(1);
    expect(deleted).toEqual([]);

    // Same cross-normalization protection in createDroppedFileCleaner.
    let droppedSnapshotDone = false;
    const droppedDeleted: string[] = [];
    const clean = createDroppedFileCleaner({
      snapshot: async () => {
        const snap = await store.snapshot();
        droppedSnapshotDone = true;
        return snap;
      },
      deleteFile: async (uri) => void droppedDeleted.push(uri),
      heldUris: () => [uriOf('Họp-khác.m4a'.normalize('NFC'))],
    });
    clean([
      entry(3, { status: 'uploaded', uri: uriOf(nfdName) }),
      entry(4, { status: 'uploaded', uri: uriOf('Họp-khác.m4a'.normalize('NFD')) }),
    ]);
    await vi.waitFor(() => {
      expect(droppedSnapshotDone).toBe(true);
    });
    await Promise.resolve();
    expect(droppedDeleted).toEqual([]);
  });

  it('rejects percent-encoded path separators, traversal segments, authority spoofing, and control chars in parentFolderOf', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [entry(1)]);
    const { port, deleted } = fakePort([
      { uri: uriOf('meeting-1.m4a'), modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec%2F..%2Fother.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec%2f..%2fother.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec%5C..%5Cother.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec%5cother.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/%2e%2e/other.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec%00.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/rec\u0000.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/bad%ZZ.m4a', modifiedMs: OLD },
      { uri: 'file://ExpoAudio/spoofed.m4a', modifiedMs: OLD },
      { uri: uriOf('safe-orphan.m4a'), modifiedMs: OLD },
    ]);
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf('safe-orphan.m4a')]);
  });
});

describe('error isolation for onChanged, deleteMemoryBytes, and log (#10717)', () => {
  it('still records sweep, deletes expired files, and sweeps orphans when onChanged throws', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(2),
    ]);
    const { port, deleted } = fakePort([
      { uri: uriOf('meeting-2.m4a'), modifiedMs: OLD },
      { uri: uriOf('orphan.m4a'), modifiedMs: OLD },
    ]);
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      onChanged: () => {
        throw new Error('react listener crashed');
      },
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res).toEqual({ skipped: false, expired: 1, orphansDeleted: 1 });
    expect(deleted).toEqual([uriOf('meeting-1.m4a'), uriOf('orphan.m4a')]);
    expect((await store.sweepState(NOW)).lastSweepAt).toBe(NOW);
  });

  it('isolates per-item deleteMemoryBytes failures so remaining expired buffers are freed', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY }),
      entry(2, { status: 'failed', updatedAt: NOW - 10 * DAY }),
    ]);
    store.putMemoryBytes(SCOPE, 'rec-1', new Uint8Array([1, 2, 3]));
    store.putMemoryBytes(SCOPE, 'rec-2', new Uint8Array([4, 5, 6]));

    const deletedMemoryIds: string[] = [];
    const wrappedStore: MeetingRecordingQueueStore = {
      ...store,
      deleteMemoryBytes: (scope, itemId) => {
        deletedMemoryIds.push(itemId);
        if (itemId === 'rec-1') throw new Error('buffer release failed');
        store.deleteMemoryBytes(scope, itemId);
      },
    };
    const { port, deleted } = fakePort([]);
    const sweeper = createRecordingSweeper({
      store: wrappedStore,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res).toEqual({ skipped: false, expired: 2, orphansDeleted: 0 });
    expect(deletedMemoryIds).toEqual(['rec-1', 'rec-2']);
    expect(store.getMemoryBytes(SCOPE, 'rec-2')).toBeNull();
    expect(deleted).toEqual([uriOf('meeting-1.m4a'), uriOf('meeting-2.m4a')]);
  });

  it('never rejects run() even when log() throws in catch and skip paths', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    let shouldFail = true;
    const wrappedStore: MeetingRecordingQueueStore = {
      ...store,
      listScopes: async (options) => {
        if (shouldFail) throw new Error('unexpected store failure');
        return store.listScopes(options);
      },
    };
    const { port } = fakePort([]);
    const sweeper = createRecordingSweeper({
      store: wrappedStore,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
      log: () => {
        throw new Error('logger broken');
      },
    });

    await expect(sweeper.run()).resolves.toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
    // Verify running flag was released cleanly in finally.
    shouldFail = false;
    await expect(sweeper.run()).resolves.toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
  });

  it('fails closed when isBusy() throws and still announces already-expired entries', async () => {
    const other: MeetingRecordingScope = {
      ...SCOPE,
      orgId: '22222222-2222-4222-8222-222222222222',
      orgSlug: 'other-org',
    };
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY })]);
    await store.save(other, [entry(2, { status: 'failed', updatedAt: NOW - 10 * DAY })]);
    const { port, deleted } = fakePort([]);
    let busyCalls = 0;
    let changedCalls = 0;
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => {
        busyCalls += 1;
        if (busyCalls >= 3) throw new Error('busy check threw');
        return false;
      },
      heldUris: () => [],
      onChanged: () => {
        changedCalls += 1;
      },
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res).toEqual({ skipped: true, expired: 1, orphansDeleted: 0 });
    expect(changedCalls).toBe(1);
    expect(deleted).toEqual([]);
    expect((await store.load(other)).map((item) => item.id)).toEqual(['rec-2']);
  });
});

describe('createDroppedFileCleaner, deleteExpiredFiles, and malformed listFiles hardening (#10717)', () => {
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  };

  it('short-circuits createDroppedFileCleaner before snapshot() on empty or malformed input', async () => {
    let snapshotCalls = 0;
    const deleted: string[] = [];
    const clean = createDroppedFileCleaner({
      snapshot: async () => {
        snapshotCalls += 1;
        return { readable: true, scopes: [], names: [] };
      },
      deleteFile: async (uri) => void deleted.push(uri),
    });

    clean([]);
    clean(null as unknown as readonly QueuedMeetingRecording[]);
    clean(undefined as unknown as readonly QueuedMeetingRecording[]);
    clean([null as unknown as QueuedMeetingRecording, { uri: 42 } as unknown as QueuedMeetingRecording]);
    await flushMicrotasks();

    expect(snapshotCalls).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('deduplicates target URIs by normalized key and tolerates malformed items and heldUris in createDroppedFileCleaner', async () => {
    const nfcName = 'Họp-nhóm.m4a'.normalize('NFC');
    const nfdName = nfcName.normalize('NFD');
    const deleted: string[] = [];
    const clean = createDroppedFileCleaner({
      snapshot: async () => ({ readable: true, scopes: [], names: [] }),
      deleteFile: async (uri) => void deleted.push(uri),
      heldUris: () => [null as unknown as string, 123 as unknown as string, uriOf('held.m4a')],
    });

    clean([
      null as unknown as QueuedMeetingRecording,
      entry(1, { status: 'uploaded', uri: uriOf(nfcName) }),
      entry(2, { status: 'uploaded', uri: uriOf(nfdName) }),
      entry(3, { status: 'uploaded', uri: uriOf('held.m4a') }),
      entry(4, { status: 'uploaded', uri: uriOf('unique.m4a') }),
      entry(5, { status: 'uploaded', uri: uriOf('unique.m4a') }),
    ]);
    await vi.waitFor(() => {
      expect(deleted).toEqual([uriOf(nfcName), uriOf('unique.m4a')]);
    });

    // Also tolerates heldUris() returning null.
    const deleted2: string[] = [];
    const clean2 = createDroppedFileCleaner({
      snapshot: async () => ({ readable: true, scopes: [], names: [] }),
      deleteFile: async (uri) => void deleted2.push(uri),
      heldUris: () => null as unknown as readonly string[],
    });
    clean2([entry(6, { status: 'uploaded', uri: uriOf('single.m4a') })]);
    await vi.waitFor(() => {
      expect(deleted2).toEqual([uriOf('single.m4a')]);
    });
  });

  it('deduplicates expired URIs by normalized key in deleteExpiredFiles', async () => {
    const nfcName = 'Họp-cũ.m4a'.normalize('NFC');
    const nfdName = nfcName.normalize('NFD');
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 10 * DAY, filename: nfcName, uri: uriOf(nfcName) }),
      entry(2, { status: 'failed', updatedAt: NOW - 10 * DAY, filename: nfdName, uri: uriOf(nfdName) }),
    ]);
    const { port, deleted } = fakePort([]);
    const sweeper = createRecordingSweeper({
      store,
      port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });

    const res = await sweeper.run();
    expect(res.expired).toBe(2);
    expect(deleted).toEqual([uriOf(nfcName)]);
  });

  it('guards against non-array and malformed port.listFiles() entries', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore(), { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    await store.save(SCOPE, [entry(1)]);

    const nonArrayPort = fakePort(async () => null as unknown as LocalAudioFileEntry[]);
    const sweeper1 = createRecordingSweeper({
      store,
      port: nonArrayPort.port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });
    expect(await sweeper1.run()).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });

    const mixedPort = fakePort(async () => [
      null as unknown as LocalAudioFileEntry,
      undefined as unknown as LocalAudioFileEntry,
      { uri: 999 as unknown as string, modifiedMs: OLD },
      { uri: null as unknown as string, modifiedMs: OLD },
      { uri: uriOf('meeting-1.m4a'), modifiedMs: OLD },
      { uri: uriOf('valid-orphan.m4a'), modifiedMs: OLD },
    ]);
    const sweeper2 = createRecordingSweeper({
      store,
      port: mixedPort.port,
      isBusy: () => false,
      heldUris: () => [],
      now: () => NOW,
    });
    expect(await sweeper2.run()).toEqual({ skipped: false, expired: 0, orphansDeleted: 1 });
    expect(mixedPort.deleted).toEqual([uriOf('valid-orphan.m4a')]);
  });
});
