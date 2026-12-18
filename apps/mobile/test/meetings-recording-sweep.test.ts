// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  createExpoAudioFilePort,
  type ExpoDirectoryLike,
  type ExpoFileLike,
  type ExpoFileSystemModuleLike,
} from '../src/platform/audio-file-port.ts';
import type { LocalAudioFileEntry, LocalAudioFilePort } from '../src/platform/audio-recorder.ts';
import { CONSENT_NOTICE_VERSION } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import { createDroppedFileCleaner, createRecordingSweeper, fileKeyOf, MIN_PLAUSIBLE_MODIFIED_MS, ORPHAN_RECORDING_GRACE_MS } from '../src/screens/meetings/recording-sweep.ts';
import { SERVER, memoryStore } from './helpers.ts';

const NOW = 1_764_700_000_000;
const DAY = 24 * 60 * 60 * 1000;
const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};
const OLD = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;

function uriOf(index: number): string {
  return `file:///var/mobile/ExpoAudio/meeting-${index}.m4a`;
}

function entry(index: number, overrides: Partial<QueuedMeetingRecording> = {}): QueuedMeetingRecording {
  return {
    id: `rec-${index}`,
    idempotencyKey: `idem-${index}`,
    title: `Họp số ${index}`,
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: CONSENT_NOTICE_VERSION,
    consentConfirmed: true,
    filename: `meeting-${index}.m4a`,
    mimeType: 'audio/mp4',
    sizeBytes: 512_000,
    lengthSeconds: 120,
    uri: uriOf(index),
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

function fakePort(files: LocalAudioFileEntry[] | (() => Promise<LocalAudioFileEntry[]>), options: { withList?: boolean; failDelete?: boolean } = {}) {
  const deleted: string[] = [];
  const port: LocalAudioFilePort = {
    async deleteFile(uri) {
      if (options.failDelete) throw new Error('delete failed');
      deleted.push(uri);
    },
    ...(options.withList === false ? {} : { listFiles: typeof files === 'function' ? files : async () => files }),
  };
  return { port, deleted };
}

interface Rig {
  store: MeetingRecordingQueueStore;
  clock: { t: number };
  logs: string[];
  sweeper: ReturnType<typeof createRecordingSweeper>;
}

// The epoch of "this version first ran" is set far in the past unless a test says otherwise, so an entry is judged by its own time.
async function rig(
  kv: ReturnType<typeof memoryStore>,
  port: LocalAudioFilePort | undefined,
  extra: { busy?: () => boolean; held?: string[]; epoch?: number | null; wrapStore?: (store: MeetingRecordingQueueStore) => MeetingRecordingQueueStore } = {},
): Promise<Rig> {
  const clock = { t: NOW };
  const store = createMeetingRecordingQueueStore(kv, { now: () => clock.t });
  if (extra.epoch !== null) await store.sweepState(extra.epoch ?? NOW - 60 * DAY);
  const logs: string[] = [];
  const sweeper = createRecordingSweeper({
    store: extra.wrapStore ? extra.wrapStore(store) : store,
    port,
    isBusy: extra.busy ?? (() => false),
    heldUris: () => extra.held ?? [],
    now: () => clock.t,
    log: (message) => logs.push(message),
  });
  return { store, clock, logs, sweeper };
}

describe('the sweep of failed recordings', () => {
  it('removes a failed entry past seven days with its file, and keeps every other entry and file', async () => {
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [
      entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY }),
      entry(2, { status: 'failed', updatedAt: NOW - 6 * DAY }),
      entry(3, { status: 'queued', updatedAt: NOW - 90 * DAY, createdAt: NOW - 90 * DAY }),
      entry(4, { status: 'failed', updatedAt: 0, createdAt: 0 }),
      entry(5, { status: 'failed', updatedAt: NOW + 3 * DAY, createdAt: NOW + 3 * DAY }),
    ]);

    const res = await sweeper.run();
    expect(res).toEqual({ skipped: false, expired: 1, orphansDeleted: 0 });
    expect(deleted).toEqual([uriOf(1)]);
    expect((await store.load(SCOPE)).map((i) => i.id)).toEqual(['rec-2', 'rec-3', 'rec-4', 'rec-5']);
  });

  it('starts the seven days of an entry that had already failed at the first run of this version, not at its old time', async () => {
    const { port, deleted } = fakePort([]);
    const { store, sweeper, clock } = await rig(memoryStore(), port, { epoch: null });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 30 * DAY, createdAt: NOW - 30 * DAY })]);

    expect((await sweeper.run()).expired).toBe(0);
    clock.t = NOW + 6 * DAY;
    expect((await sweeper.run()).expired).toBe(0);
    expect(deleted).toEqual([]);
    clock.t = NOW + 8 * DAY;
    expect((await sweeper.run()).expired).toBe(1);
    expect(deleted).toEqual([uriOf(1)]);
  });

  it('keeps the file of an expired entry that a recording held in memory still names (#9994)', async () => {
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port, { held: [uriOf(1)] });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY }), entry(2, { status: 'failed', updatedAt: NOW - 9 * DAY })]);
    const res = await sweeper.run();
    expect(res.expired).toBe(2);
    expect(deleted).toEqual([uriOf(2)]);
  });

  it('records no run over a manifest it cannot read, so a later run still sees the long gap (#9994)', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([]);
    const { store, sweeper, clock, logs } = await rig(kv, port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).skipped).toBe(false);
    const lastSweepAt = (await store.sweepState(clock.t)).lastSweepAt;
    expect(lastSweepAt).toBe(NOW);

    const manifestKey = 'ludy.meetings.recqueue.manifest.v1';
    const manifest = kv.data.get(manifestKey) as string;
    kv.data.set(manifestKey, '{broken');
    clock.t = NOW + 8 * DAY;
    expect(await sweeper.run()).toEqual({ skipped: true, expired: 0, orphansDeleted: 0 });
    expect(logs).toContain('recording sweep skipped: the queue cannot be read');
    expect((await store.sweepState(clock.t)).lastSweepAt).toBe(NOW);

    // The manifest reads again: the gap since the last real run is longer than the retention, so nothing expires on this run.
    kv.data.set(manifestKey, manifest);
    await store.save(SCOPE, [entry(1), entry(2, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    clock.t = NOW + 8 * DAY + 1000;
    expect((await sweeper.run()).expired).toBe(0);
    expect(logs).toContain('recording sweep: no entry expired after a long gap');
    expect(deleted).toEqual([]);
  });

  it('expires nothing on a run that follows a gap longer than the seven days, and restarts the seven days from that run', async () => {
    const { port, deleted } = fakePort([]);
    const { store, sweeper, clock, logs } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    // The first run records its time (the entry is already past its days, so it goes now); a second entry is added for the run after the jump.
    expect((await sweeper.run()).expired).toBe(1);
    await store.save(SCOPE, [entry(2, { status: 'failed', updatedAt: NOW - 8 * DAY })]);

    clock.t = NOW + 20 * DAY;
    expect((await sweeper.run()).expired).toBe(0);
    expect(logs).toContain('recording sweep: no entry expired after a long gap');
    expect(deleted).toEqual([uriOf(1)]);
    // The clock may still be wrong: the next runs expire nothing either, until seven days after the run that saw the gap.
    clock.t = NOW + 20 * DAY + 3_600_000;
    expect((await sweeper.run()).expired).toBe(0);
    clock.t = NOW + 26 * DAY;
    expect((await sweeper.run()).expired).toBe(0);
    clock.t = NOW + 28 * DAY + 3_600_000;
    expect((await sweeper.run()).expired).toBe(1);
    expect(deleted).toEqual([uriOf(1), uriOf(2)]);
  });

  it('removes the entry even when the file cannot be deleted, and a later run deletes the file as an orphan', async () => {
    const options = { failDelete: true };
    const { port, deleted } = fakePort([{ uri: uriOf(1), modifiedMs: NOW - 9 * DAY }], options);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);

    const first = await sweeper.run();
    expect(first.expired).toBe(1);
    expect(first.orphansDeleted).toBe(0);
    expect(await store.load(SCOPE)).toEqual([]);
    expect(deleted).toEqual([]);

    options.failDelete = false;
    const second = await sweeper.run();
    expect(second).toEqual({ skipped: false, expired: 0, orphansDeleted: 1 });
    expect(deleted).toEqual([uriOf(1)]);
  });

  it('keeps the file of an expired entry while another entry still names the same file', async () => {
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY }), entry(2, { uri: uriOf(1) })]);
    expect((await sweeper.run()).expired).toBe(1);
    expect(deleted).toEqual([]);
  });

  it('still expires entries when the phone has no file port, touching no file', async () => {
    const { store, sweeper } = await rig(memoryStore(), undefined);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    expect(await sweeper.run()).toEqual({ skipped: false, expired: 1, orphansDeleted: 0 });
    expect(await store.load(SCOPE)).toEqual([]);
  });

  it('stops between accounts the moment a recording starts, leaving the next account untouched', async () => {
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const { port, deleted } = fakePort([]);
    let calls = 0;
    // The first two checks (the start of the run, the first account) say free, the third (the second account) says busy.
    const { store, sweeper } = await rig(memoryStore(), port, { busy: () => ++calls >= 3 });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    await store.save(other, [entry(2, { status: 'failed', updatedAt: NOW - 8 * DAY })]);

    const res = await sweeper.run();
    expect(res.skipped).toBe(true);
    expect(res.expired).toBe(1);
    expect(deleted).toEqual([uriOf(1)]);
    expect((await store.load(other)).map((i) => i.id)).toEqual(['rec-2']);
  });

  it('writes nothing when a sign-out or an account switch lands during the sweep (the epoch moved)', async () => {
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port, {
      // The epoch is read before the call: clearing another scope in between moves it, as a sign-out would, without touching this scope's entries.
      wrapStore: (inner) => ({
        ...inner,
        update: async (scope, updater, options) => {
          await inner.clearScope(other);
          return inner.update(scope, updater, options);
        },
      }),
    });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);

    const res = await sweeper.run();
    expect(res.expired).toBe(0);
    expect(deleted).toEqual([]);
    expect((await store.load(SCOPE)).map((i) => i.id)).toEqual(['rec-1']);
  });

  it('runs one sweep at a time: a second call while one is running does nothing', async () => {
    const { port } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    const [a, b] = await Promise.all([sweeper.run(), sweeper.run()]);
    expect([a.skipped, b.skipped].sort()).toEqual([false, true]);
  });
});

describe('the sweep of audio files no entry names', () => {
  it('deletes an unnamed recorder file past the grace period, and keeps named, held, young, unknown-time and future files', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: uriOf(90), modifiedMs: OLD },
      { uri: uriOf(91), modifiedMs: OLD },
      { uri: uriOf(92), modifiedMs: NOW - DAY },
      { uri: uriOf(93), modifiedMs: null },
      { uri: uriOf(94), modifiedMs: NOW + 5 * DAY },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port, { held: [uriOf(91)] });
    await store.save(SCOPE, [entry(1)]);

    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
  });

  it('keeps a young file whose modified time comes as seconds, and judges a plausible millisecond time as before (#5987)', async () => {
    const seconds = (ms: number) => Math.floor(ms / 1000);
    const { port, deleted } = fakePort([
      // The file the queue names must be in the listing, or the sweep judges nothing at all.
      { uri: uriOf(1), modifiedMs: OLD },
      // A file made yesterday that the platform reports in seconds (about 1.7e9): read as milliseconds it is a day in January 1970, and the grace period would go by the first-run day alone.
      { uri: uriOf(90), modifiedMs: seconds(NOW - DAY) },
      // Even a seconds value of an old file is never judged: its unit is not known.
      { uri: uriOf(91), modifiedMs: seconds(OLD) },
      // Zero, a small number and a negative one are garbage.
      { uri: uriOf(92), modifiedMs: 0 },
      { uri: uriOf(93), modifiedMs: 12_345 },
      { uri: uriOf(94), modifiedMs: -OLD },
      // Just below the bound is unknown; at the bound, and an ordinary old time in milliseconds, are judged.
      { uri: uriOf(95), modifiedMs: MIN_PLAUSIBLE_MODIFIED_MS - 1 },
      { uri: uriOf(96), modifiedMs: MIN_PLAUSIBLE_MODIFIED_MS },
      { uri: uriOf(97), modifiedMs: OLD },
    ]);
    // The first run of this version was long ago (the default of the rig), so only a file's own time can keep it.
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);

    const res = await sweeper.run();
    expect(deleted.sort()).toEqual([uriOf(96), uriOf(97)].sort());
    expect(res.orphansDeleted).toBe(2);
  });

  it('judges only files in the recorder\'s own folder: an old audio file in the cache root or in another folder is kept', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/old-cache-audio.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/Downloads/meeting-audio.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudioExtra/x.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/Audio/sub/nested.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/audio/lowercase.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/Audio/orphan.m4a', modifiedMs: OLD },
      { uri: 'file:///var/mobile/Library/Caches/ExpoAudio/orphan-2.m4a', modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(2);
    expect(deleted).toEqual(['file:///var/mobile/Library/Caches/Audio/orphan.m4a', 'file:///var/mobile/Library/Caches/ExpoAudio/orphan-2.m4a']);
  });

  it('judges only the recorder\'s audio files: a receipt photo or a data file is never touched', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: 'file:///var/mobile/receipt-1.jpg', modifiedMs: OLD },
      { uri: 'file:///var/mobile/state.json', modifiedMs: OLD },
      { uri: uriOf(90), modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
  });

  it('names the files of every account on the phone, not only the signed-in one', async () => {
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: uriOf(2), modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    await store.save(other, [entry(2)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('does nothing while a recording is made or sent', async () => {
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: OLD }]);
    const { store, sweeper } = await rig(memoryStore(), port, { busy: () => true });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    expect(await sweeper.run()).toEqual({ skipped: true, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
    expect((await store.load(SCOPE)).length).toBe(1);
  });

  it('judges nothing when the queue cannot be read, and says so', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: OLD }]);
    const { store, sweeper, logs } = await rig(kv, port);
    await store.save(SCOPE, [entry(1)]);
    kv.failGet = true;
    const res = await sweeper.run();
    expect(res).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
    expect(logs.length).toBe(1);
    kv.failGet = false;
    expect((await store.load(SCOPE)).length).toBe(1);
  });

  it('skips the orphan sweep when the port cannot list files', async () => {
    const { port, deleted } = fakePort([], { withList: false });
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect(await sweeper.run()).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
  });

  it('treats an entry saved while the files are being listed as named, never as an orphan', async () => {
    const kv = memoryStore();
    // The listing is slow: while it runs, the recording of the old file is saved (a held recording saved again).
    let saveDuringListing: () => Promise<void> = async () => undefined;
    const { port, deleted } = fakePort(async () => {
      await saveDuringListing();
      return [
        { uri: uriOf(1), modifiedMs: OLD },
        { uri: uriOf(90), modifiedMs: OLD },
      ];
    });
    const { store, sweeper } = await rig(kv, port);
    await store.save(SCOPE, [entry(1)]);
    saveDuringListing = async () => {
      await store.save(SCOPE, [entry(1), entry(90)]);
    };
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });
});

describe('the sweep does not judge files on the first run of this version, or after a jump of the clock', () => {
  it('deletes no file before seven days after the first run of this version, whatever the age of the file', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: NOW - 40 * DAY },
      { uri: uriOf(90), modifiedMs: NOW - 40 * DAY },
    ]);
    const { store, sweeper, clock } = await rig(memoryStore(), port, { epoch: null });
    await store.save(SCOPE, [entry(1)]);

    expect((await sweeper.run()).orphansDeleted).toBe(0);
    clock.t = NOW + 6 * DAY;
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
    clock.t = NOW + 8 * DAY;
    expect((await sweeper.run()).orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
  });

  it('preserves an orphan whose platform reported seconds even ten days after the first run', async () => {
    const cacheRoot = 'file:///var/mobile/Library/Caches';
    const expoAudioDir = `${cacheRoot}/ExpoAudio`;
    const stored = new Map<string, { lastModified?: number | null; modificationTime?: number | null }>([
      [`${expoAudioDir}/meeting-1.m4a`, { lastModified: NOW - DAY }],
      [`${expoAudioDir}/orphan-seconds-lm.m4a`, { lastModified: Math.floor((NOW - DAY) / 1000) }],
      [`${expoAudioDir}/orphan-seconds-mt.m4a`, { modificationTime: Math.floor((NOW - DAY) / 1000) }],
      [`${expoAudioDir}/orphan-valid-old.m4a`, { lastModified: NOW - 40 * DAY }],
    ]);
    const deleted: string[] = [];

    const toUri = (parts: unknown[]): string =>
      parts
        .map((part) => (typeof part === 'string' ? part : ((part as { uri?: string })?.uri ?? '')))
        .filter(Boolean)
        .map((seg, index) => (index === 0 ? seg.replace(/\/+$/, '') : seg.replace(/^\/+/, '')))
        .join('/');

    class MockFile implements ExpoFileLike {
      readonly uri: string;
      constructor(...uris: unknown[]) {
        this.uri = toUri(uris);
      }
      get exists(): boolean {
        return stored.has(this.uri);
      }
      get size(): number {
        return stored.has(this.uri) ? 4096 : 0;
      }
      get lastModified(): number | null {
        const meta = stored.get(this.uri);
        return meta && 'lastModified' in meta ? (meta.lastModified ?? null) : null;
      }
      get modificationTime(): number | null {
        const meta = stored.get(this.uri);
        return meta && 'modificationTime' in meta ? (meta.modificationTime ?? null) : null;
      }
      delete(): void {
        if (!stored.delete(this.uri)) throw new Error('missing');
        deleted.push(this.uri);
      }
    }

    class MockDirectory implements ExpoDirectoryLike {
      readonly uri: string;
      constructor(...uris: unknown[]) {
        this.uri = toUri(uris);
      }
      get exists(): boolean {
        return this.uri === cacheRoot || this.uri === expoAudioDir;
      }
      list(): (ExpoDirectoryLike | ExpoFileLike)[] {
        if (this.uri !== expoAudioDir) return [];
        return [...stored.keys()].map((uri) => new MockFile(uri));
      }
    }

    const mod: ExpoFileSystemModuleLike = {
      File: MockFile,
      Directory: MockDirectory,
      Paths: { cache: new MockDirectory(cacheRoot) },
    };

    const port = createExpoAudioFilePort({ loadModule: async () => mod });
    const { store, sweeper, clock } = await rig(memoryStore(), port, { epoch: null });
    await store.save(SCOPE, [entry(1, { uri: `${expoAudioDir}/meeting-1.m4a` })]);

    expect((await sweeper.run()).orphansDeleted).toBe(0);
    clock.t = NOW + 5 * DAY;
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    clock.t = NOW + 10 * DAY;
    expect((await sweeper.run()).orphansDeleted).toBe(1);
    expect(deleted).toEqual([`${expoAudioDir}/orphan-valid-old.m4a`]);
    expect(stored.has(`${expoAudioDir}/orphan-seconds-lm.m4a`)).toBe(true);
    expect(stored.has(`${expoAudioDir}/orphan-seconds-mt.m4a`)).toBe(true);
  });

  it('judges no file on a run that follows a gap longer than the retention, and none until seven days after it', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: NOW - 90 * DAY },
      { uri: uriOf(90), modifiedMs: NOW - 90 * DAY },
    ]);
    const { store, sweeper, clock } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(1);
    await store.save(SCOPE, [entry(1)]);

    clock.t = NOW + 20 * DAY;
    // Another unnamed file turns up; the run that sees the gap leaves it, and so do the next ones within the seven days.
    const second = fakePort([
      { uri: uriOf(1), modifiedMs: NOW - 90 * DAY },
      { uri: uriOf(91), modifiedMs: NOW - 90 * DAY },
    ]);
    const jumped = createRecordingSweeper({ store, port: second.port, isBusy: () => false, heldUris: () => [], now: () => clock.t });
    expect((await jumped.run()).orphansDeleted).toBe(0);
    clock.t = NOW + 20 * DAY + 3_600_000;
    expect((await jumped.run()).orphansDeleted).toBe(0);
    clock.t = NOW + 24 * DAY;
    expect((await jumped.run()).orphansDeleted).toBe(0);
    expect(second.deleted).toEqual([]);
    clock.t = NOW + 28 * DAY + 3_600_000;
    expect((await jumped.run()).orphansDeleted).toBe(1);
    expect(second.deleted).toEqual([uriOf(91)]);
    expect(deleted).toEqual([uriOf(90)]);
  });

  it('keeps the file of an expired entry that an entry of another account still names', async () => {
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    await store.save(other, [entry(2, { uri: 'file:///another/container/meeting-1.m4a' })]);
    expect((await sweeper.run()).expired).toBe(1);
    expect(deleted).toEqual([]);
  });

  it('does not take a query or a fragment for part of a file name', async () => {
    expect(fileKeyOf('file:///x/a.m4a?v=1')).toBe('a.m4a');
    expect(fileKeyOf('file:///x/a.m4a#t=5')).toBe('a.m4a');
    const { port, deleted } = fakePort([{ uri: 'file:///var/mobile/ExpoAudio/meeting-1.m4a', modifiedMs: OLD }, { uri: uriOf(90), modifiedMs: OLD }]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1, { uri: 'file:///var/mobile/ExpoAudio/meeting-1.m4a?cache=1' })]);
    expect((await sweeper.run()).orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
  });
});

describe('the sweep never judges a file it cannot be sure about', () => {
  it('judges no file when a queue slot cannot be read, even if the queue itself answers', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: uriOf(90), modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(kv, port);
    await store.save(SCOPE, [entry(1)]);
    // The chunk of the slot goes missing (a keystore that answers null): the entry reads as nothing, and its file must not be taken for an orphan.
    for (const key of kv.data.keys()) {
      if (key.startsWith('ludy.meetings.recqueue.slot.v1.')) kv.data.delete(key);
    }
    expect((await store.snapshot()).readable).toBe(false);
    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('judges no file when the manifest is there but invalid', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: OLD }]);
    const { store, sweeper } = await rig(kv, port);
    await store.save(SCOPE, [entry(1)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{not json');
    expect((await store.snapshot()).readable).toBe(false);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('judges nothing when the queue names no file at all and recording files are there', async () => {
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: OLD }]);
    const { sweeper, logs } = await rig(memoryStore(), port);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
    expect(logs).toEqual(['recording file sweep skipped: files are there and the queue names none']);
  });

  it('names a file by its name whatever path the platform lists it under (another app container, /private/var, localhost, percent-encoding)', async () => {
    const { port, deleted } = fakePort([
      { uri: 'file:///private/var/mobile/Containers/Data/Application/BBBB/Library/Caches/Audio/meeting-1.m4a', modifiedMs: OLD },
      { uri: 'file://localhost/var/mobile/meeting%2D2.m4a/', modifiedMs: OLD },
      { uri: uriOf(90), modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [
      entry(1, { uri: 'file:///var/mobile/Containers/Data/Application/AAAA/Library/Caches/Audio/meeting-1.m4a' }),
      entry(2),
    ]);
    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
    expect(fileKeyOf('file:///var/mobile/a%20b.m4a')).toBe('a b.m4a');
    expect(fileKeyOf(' /var/mobile/A.M4A/ ')).toBe('a.m4a');
    expect(fileKeyOf('C:\\audio\\x.m4a')).toBe('x.m4a');
  });

  it('judges nothing when the listing shows none of the files the queue is waiting to upload', async () => {
    const { port, deleted } = fakePort([{ uri: 'file:///another/folder/x.m4a', modifiedMs: OLD }]);
    const { store, sweeper, logs } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
    expect(logs).toEqual(['recording file sweep skipped: the listing names none of the queued files']);
  });

  it('never deletes a file that is not a safe local path', async () => {
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: 'file:///var/mobile/../../etc/x.m4a', modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(memoryStore(), port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('names the file of a stored entry validation would drop (an entry written as it was)', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: OLD },
      { uri: uriOf(2), modifiedMs: OLD },
    ]);
    const { store, sweeper } = await rig(kv, port);
    await store.save(SCOPE, [entry(1), entry(2)]);
    // An entry the reader would reject (the consent flag is not true) still names its file in the stored JSON.
    for (const [key, value] of kv.data.entries()) {
      if (key.startsWith('ludy.meetings.recqueue.slot.v1.')) {
        const parsed = JSON.parse(value) as { items: { id: string; consentConfirmed: boolean }[] };
        for (const item of parsed.items) if (item.id === 'rec-2') item.consentConfirmed = false;
        kv.data.set(key, JSON.stringify(parsed));
      }
    }
    expect((await store.load(SCOPE)).map((i) => i.id)).toEqual(['rec-1']);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('tells the screen when it removed an entry', async () => {
    const kv = memoryStore();
    let changed = 0;
    const store = createMeetingRecordingQueueStore(kv, { now: () => NOW });
    await store.sweepState(NOW - 60 * DAY);
    const sweeper = createRecordingSweeper({
      store,
      port: fakePort([]).port,
      isBusy: () => false,
      heldUris: () => [],
      onChanged: () => {
        changed += 1;
      },
      now: () => NOW,
    });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY }), entry(2)]);
    await sweeper.run();
    expect(changed).toBe(1);
    await sweeper.run();
    expect(changed).toBe(1);
  });
});

describe('the cleaner of the files of entries the queue dropped', () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

  it('deletes the file of a dropped entry nobody names, and keeps one that an entry of any account names', async () => {
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE, [entry(1)]);
    await store.save(other, [entry(2, { uri: 'file:///another/container/meeting-3.m4a' })]);
    const deleted: string[] = [];
    const clean = createDroppedFileCleaner({ snapshot: () => store.snapshot(), deleteFile: async (uri) => void deleted.push(uri) });

    clean([entry(3, { status: 'uploaded' }), entry(9, { status: 'uploaded' })]);
    await settle();
    // meeting-3 is named by the other account's entry (under another path); meeting-9 by none.
    expect(deleted).toEqual([uriOf(9)]);
  });

  it('refuses a file outside the app\'s own storage, skips a held recording\'s file, and stands down while a recording is made or sent (#9994)', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE, [entry(1)]);
    const deleted: string[] = [];
    let busy = false;
    const clean = createDroppedFileCleaner({
      snapshot: () => store.snapshot(),
      deleteFile: async (uri) => void deleted.push(uri),
      heldUris: () => [uriOf(8)],
      isBusy: () => busy,
    });
    clean([
      entry(7, { status: 'uploaded', uri: 'https://example.com/meeting-7.m4a' }),
      entry(8, { status: 'uploaded' }),
      entry(9, { status: 'uploaded' }),
    ]);
    await settle();
    expect(deleted).toEqual([uriOf(9)]);

    busy = true;
    clean([entry(10, { status: 'uploaded' })]);
    await settle();
    expect(deleted).toEqual([uriOf(9)]);
  });

  it('deletes nothing when the queue cannot be read to tell', async () => {
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    await store.save(SCOPE, [entry(1)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{broken');
    const deleted: string[] = [];
    const clean = createDroppedFileCleaner({ snapshot: () => store.snapshot(), deleteFile: async (uri) => void deleted.push(uri) });
    clean([entry(9, { status: 'uploaded' })]);
    await settle();
    expect(deleted).toEqual([]);
  });
});

