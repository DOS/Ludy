// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { LocalAudioFileEntry, LocalAudioFilePort } from '../src/platform/audio-recorder.ts';
import { CONSENT_NOTICE_VERSION } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from '../src/screens/meetings/recording-queue.ts';
import { createRecordingSweeper, ORPHAN_RECORDING_GRACE_MS } from '../src/screens/meetings/recording-sweep.ts';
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

  it('removes the entry even when the file cannot be deleted, and leaves the file to the orphan sweep', async () => {
    const kv = memoryStore();
    const { port } = fakePort([{ uri: uriOf(1), modifiedMs: NOW - 9 * DAY }], { failDelete: true });
    const { store, sweeper } = sweeperFor(kv, port);
    await store.save(SCOPE, [entry(1, { status: 'failed', updatedAt: NOW - 8 * DAY })]);
    const res = await sweeper.run();
    expect(res.expired).toBe(1);
    expect(res.orphansDeleted).toBe(0);
    expect(await store.load(SCOPE)).toEqual([]);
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
