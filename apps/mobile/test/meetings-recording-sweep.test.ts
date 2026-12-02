// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { LocalAudioFileEntry, LocalAudioFilePort } from '../src/platform/audio-recorder.ts';
import { CONSENT_NOTICE_VERSION } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import { createRecordingSweeper, fileKeyOf, ORPHAN_RECORDING_GRACE_MS } from '../src/screens/meetings/recording-sweep.ts';
import { SERVER, memoryStore } from './helpers.ts';

const NOW = 1_764_700_000_000;
const DAY = 24 * 60 * 60 * 1000;
const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};

function uriOf(index: number): string {
  return `file:///var/mobile/meeting-${index}.m4a`;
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

function fakePort(files: LocalAudioFileEntry[], options: { withList?: boolean; failDelete?: boolean } = {}) {
  const deleted: string[] = [];
  const port: LocalAudioFilePort = {
    async deleteFile(uri) {
      if (options.failDelete) throw new Error('delete failed');
      deleted.push(uri);
    },
    ...(options.withList === false ? {} : { listFiles: async () => files }),
  };
  return { port, deleted };
}

function sweeperFor(
  kv: ReturnType<typeof memoryStore>,
  port: LocalAudioFilePort | undefined,
  extra: { busy?: boolean; held?: string[]; logs?: string[] } = {},
) {
  const store = createMeetingRecordingQueueStore(kv);
  const sweeper = createRecordingSweeper({
    store,
    port,
    isBusy: () => extra.busy === true,
    heldUris: () => extra.held ?? [],
    now: () => NOW,
    log: (message) => extra.logs?.push(message),
  });
  return { store, sweeper };
}

describe('the sweep of failed recordings', () => {
  it('removes a failed entry past seven days with its file, and keeps every other entry and file', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([]);
    const { store, sweeper } = sweeperFor(kv, port);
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

  it('removes the entry even when the file cannot be deleted, and a later run deletes the file as an orphan', async () => {
    const kv = memoryStore();
    const options = { failDelete: true };
    const { port, deleted } = fakePort([{ uri: uriOf(1), modifiedMs: NOW - 9 * DAY }], options);
    const { store, sweeper } = sweeperFor(kv, port);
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

  it('still expires entries when the phone has no file port, touching no file', async () => {
    const kv = memoryStore();
    const { store, sweeper } = sweeperFor(kv, undefined);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    expect(await sweeper.run()).toEqual({ skipped: false, expired: 1, orphansDeleted: 0 });
    expect(await store.load(SCOPE)).toEqual([]);
  });
});

describe('the sweep of audio files no entry names', () => {
  it('deletes an unnamed file past the grace period, and keeps named, held, young, unknown-time and future files', async () => {
    const kv = memoryStore();
    const old = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: old },
      { uri: uriOf(90), modifiedMs: old },
      { uri: uriOf(91), modifiedMs: old },
      { uri: uriOf(92), modifiedMs: NOW - DAY },
      { uri: uriOf(93), modifiedMs: null },
      { uri: uriOf(94), modifiedMs: NOW + 5 * DAY },
    ]);
    const { store, sweeper } = sweeperFor(kv, port, { held: [uriOf(91)] });
    await store.save(SCOPE, [entry(1)]);

    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
  });

  it('names the files of every account on the phone, not only the signed-in one', async () => {
    const kv = memoryStore();
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const old = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: old },
      { uri: uriOf(2), modifiedMs: old },
    ]);
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1)]);
    await store.save(other, [entry(2)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('does nothing while a recording is made or sent', async () => {
    const kv = memoryStore();
    const old = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: old }]);
    const { store, sweeper } = sweeperFor(kv, port, { busy: true });
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    expect(await sweeper.run()).toEqual({ skipped: true, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
    expect((await store.load(SCOPE)).length).toBe(1);
  });

  it('judges nothing when the queue cannot be read, and says so', async () => {
    const kv = memoryStore();
    const logs: string[] = [];
    const old = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: old }]);
    const { store, sweeper } = sweeperFor(kv, port, { logs });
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
    const kv = memoryStore();
    const { port, deleted } = fakePort([], { withList: false });
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1)]);
    expect(await sweeper.run()).toEqual({ skipped: false, expired: 0, orphansDeleted: 0 });
    expect(deleted).toEqual([]);
  });
});

describe('the sweep never judges a file it cannot be sure about', () => {
  const old = NOW - ORPHAN_RECORDING_GRACE_MS - DAY;

  it('judges no file when a queue slot cannot be read, even if the queue itself answers', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: old },
      { uri: uriOf(90), modifiedMs: old },
    ]);
    const { store, sweeper } = sweeperFor(kv, port);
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
    const { port, deleted } = fakePort([{ uri: uriOf(90), modifiedMs: old }]);
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1)]);
    kv.data.set('ludy.meetings.recqueue.manifest.v1', '{not json');
    expect((await store.snapshot()).readable).toBe(false);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('names a file by its path whatever form the platform lists it in', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([
      { uri: '/var/mobile/meeting-1.m4a', modifiedMs: old },
      { uri: 'file:///var/mobile/meeting%2D2.m4a/', modifiedMs: old },
      { uri: uriOf(90), modifiedMs: old },
    ]);
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1), entry(2)]);
    const res = await sweeper.run();
    expect(res.orphansDeleted).toBe(1);
    expect(deleted).toEqual([uriOf(90)]);
    expect(fileKeyOf('file:///var/mobile/a%20b.m4a')).toBe('/var/mobile/a b.m4a');
    expect(fileKeyOf(' /var/mobile/a.m4a/ ')).toBe('/var/mobile/a.m4a');
  });

  it('judges nothing when the listing shows none of the files the queue is waiting to upload', async () => {
    const kv = memoryStore();
    const logs: string[] = [];
    const { port, deleted } = fakePort([{ uri: 'file:///another/folder/x.m4a', modifiedMs: old }]);
    const { store, sweeper } = sweeperFor(kv, port, { logs });
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
    expect(logs).toEqual(['recording file sweep skipped: the listing names none of the queued files']);
  });

  it('never deletes a file that is not a safe local path', async () => {
    const kv = memoryStore();
    const { port, deleted } = fakePort([
      { uri: uriOf(1), modifiedMs: old },
      { uri: 'file:///var/mobile/../../etc/passwd', modifiedMs: old },
    ]);
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1)]);
    expect((await sweeper.run()).orphansDeleted).toBe(0);
    expect(deleted).toEqual([]);
  });

  it('tells the screen when it removed an entry', async () => {
    const kv = memoryStore();
    let changed = 0;
    const store = createMeetingRecordingQueueStore(kv);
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

