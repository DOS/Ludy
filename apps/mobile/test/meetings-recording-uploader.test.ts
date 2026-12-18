// SPDX-License-Identifier: AGPL-3.0-only
import type { LudyClient } from '@ludy/client';
import { describe, expect, it } from 'vitest';
import {
  createAudioRecorderPort,
  type ExpoAudioModuleLike,
} from '../src/platform/audio-recorder.ts';
import type { ReceiptBlobPort } from '../src/platform/media.ts';
import { clearCaptureConfigCache } from '../src/screens/capture/uploader.ts';
import { DIRECT_MEETING_UPLOAD_MAX_BYTES } from '../src/screens/meetings/recording-model.ts';
import {
  createMeetingRecordingQueueStore,
  MAX_RECORDING_QUEUE_ITEMS,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
  type RecordingQueueWriteOptions,
} from '../src/screens/meetings/recording-queue.ts';
import {
  createMeetingRecordingController,
  uploadMeetingRecordingToServer,
} from '../src/screens/meetings/recording-uploader.ts';
import { SERVER, jsonResponse, memoryStore, nodeCrypto, scriptedFetch } from './helpers.ts';

const SCOPE: MeetingRecordingScope = {
  serverUrl: SERVER,
  orgId: '11111111-1111-4111-8111-111111111111',
  orgSlug: 'acme-vn',
  userId: 'user-1',
};

const MEETING_ID = '00000000-0000-4000-8000-000000000701';
const FILE_ID = '00000000-0000-4000-8000-000000000801';
const AUDIO_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70]);

function fakeBlobPort(files: Record<string, Uint8Array> = {}): ReceiptBlobPort {
  return {
    async readBytes(uri) {
      const data = files[uri];
      if (!data) throw new Error('missing');
      return data;
    },
  };
}

describe('createAudioRecorderPort', () => {
  it('returns unavailable gracefully when native expo-audio module is not linked', async () => {
    const port = createAudioRecorderPort({ loadModule: async () => null });
    expect(await port.checkAvailability()).toBe(false);
    expect(await port.requestPermission()).toBe('unavailable');
    expect(await port.start({ enableBackgroundRecording: true })).toEqual({ ok: false, reason: 'unavailable' });
    expect(await port.getStatus()).toEqual({
      state: 'unavailable',
      durationMs: 0,
      canPause: false,
      backgroundEnabled: false,
    });
  });

  it('configures background / lock-screen recording and supports start, pause, resume, stop, and dispose', async () => {
    let nowMs = 1_000;
    const audioModes: unknown[] = [];
    const lockScreenCalls: unknown[] = [];
    let stopped = false;

    const fakeModule: ExpoAudioModuleLike = {
      async requestRecordingPermissionsAsync() {
        return { granted: true };
      },
      async setAudioModeAsync(mode) {
        audioModes.push(mode);
      },
      createAudioRecorder() {
        return {
          uri: 'file:///var/mobile/rec-1.m4a',
          async prepareToRecordAsync() {},
          record() {},
          pause() {},
          async stop() {
            stopped = true;
          },
          setActiveForLockScreen(active, meta) {
            lockScreenCalls.push({ active, meta });
          },
        };
      },
    };

    const port = createAudioRecorderPort({
      loadModule: async () => fakeModule,
      now: () => nowMs,
      probeSizeBytes: async () => 12_345,
    });

    expect(await port.checkAvailability()).toBe(true);
    expect(
      await port.start({
        enableBackgroundRecording: true,
        lockScreenTitle: 'Họp giao ban',
        lockScreenSubtitle: 'Acme VN',
      }),
    ).toEqual({ ok: true });

    expect(audioModes[0]).toMatchObject({ allowsRecording: true, shouldPlayInBackground: true });
    expect(lockScreenCalls[0]).toEqual({
      active: true,
      meta: { title: 'Họp giao ban', artist: 'Acme VN' },
    });

    nowMs += 10_000;
    expect((await port.getStatus()).durationMs).toBe(10_000);
    expect(await port.pause()).toEqual({ ok: true });
    expect((await port.getStatus()).state).toBe('paused');
    nowMs += 5_000; // Paused time should not accrue.
    expect((await port.getStatus()).durationMs).toBe(10_000);

    expect(await port.resume()).toEqual({ ok: true });
    nowMs += 2_000;
    const stopRes = await port.stop();
    expect(stopped).toBe(true);
    expect(stopRes).toEqual({
      ok: true,
      asset: {
        uri: 'file:///var/mobile/rec-1.m4a',
        filename: 'meeting-recording.m4a',
        mimeType: 'audio/mp4',
        sizeBytes: 12_345,
        durationMs: 12_000,
      },
    });
    expect(lockScreenCalls[1]).toEqual({ active: false, meta: undefined });
  });

  it('probes file size via LocalAudioFilePort or HEAD content-length without buffering, validates local URIs, and guards concurrent start vs dispose', async () => {
    const deleted: string[] = [];
    const headUrls: string[] = [];
    let aborted = false;

    const headPort = createAudioRecorderPort({
      loadModule: async () => ({
        async requestRecordingPermissionsAsync() {
          return { granted: true };
        },
        createAudioRecorder() {
          return {
            uri: 'file:///var/mobile/head-size.m4a',
            async prepareToRecordAsync() {},
            record() {},
            pause() {},
            async stop() {},
          };
        },
      }),
      filePort: {
        async deleteFile(uri) {
          deleted.push(uri);
        },
      },
      fetchFn: async (input, init) => {
        headUrls.push(`${init?.method ?? 'GET'}:${String(input)}`);
        return new Response(null, { status: 200, headers: { 'content-length': '98765' } });
      },
    });

    expect(await headPort.start({ enableBackgroundRecording: false })).toEqual({ ok: true });
    const stopHead = await headPort.stop();
    expect(stopHead).toMatchObject({ ok: true, asset: { sizeBytes: 98_765 } });
    expect(headUrls).toEqual(['HEAD:file:///var/mobile/head-size.m4a']);

    await headPort.deleteLocalFile('file:///var/mobile/head-size.m4a');
    await headPort.deleteLocalFile('file:///var/mobile/../escape.m4a');
    await headPort.deleteLocalFile('https://evil.example/a.m4a');
    expect(deleted).toEqual(['file:///var/mobile/head-size.m4a']);

    // Concurrent start + dispose cancels cleanly without leaving an active recording.
    let resolvePerm!: (res: { granted: boolean }) => void;
    let notifyEnteredPerm!: () => void;
    const enteredPerm = new Promise<void>((resolve) => {
      notifyEnteredPerm = resolve;
    });
    const raceDeleted: string[] = [];
    const racePort = createAudioRecorderPort({
      loadModule: async () => ({
        requestRecordingPermissionsAsync() {
          notifyEnteredPerm();
          return new Promise((resolve) => {
            resolvePerm = resolve;
          });
        },
        createAudioRecorder() {
          return {
            uri: 'file:///var/mobile/race.m4a',
            async prepareToRecordAsync() {},
            record() {},
            pause() {},
            async stop() {
              aborted = true;
            },
          };
        },
      }),
      filePort: {
        async deleteFile(uri) {
          raceDeleted.push(uri);
        },
      },
    });

    const startPromise = racePort.start({ enableBackgroundRecording: true });
    await enteredPerm;
    const disposePromise = racePort.dispose();
    resolvePerm({ granted: true });
    expect(await startPromise).toEqual({ ok: false, reason: 'error' });
    await disposePromise;
    expect(aborted).toBe(false);
    expect(raceDeleted).toEqual([]);
  });
});

describe('meeting recording uploader & offline drain controller', () => {
  it('queues offline with zero network calls, creates meeting once, retries media upload idempotently, and cleans up temp file', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_700_000_000;
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const deletedUris: string[] = [];
    let createCalls = 0;

    const { fn: fetchFn, calls } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [
        new TypeError('Network dropped'),
        jsonResponse(200, { fileId: FILE_ID }),
      ],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCalls += 1;
              return { meetingId: MEETING_ID };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async (uri) => {
        deletedUris.push(uri);
      },
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => nowMs,
    });

    const enqueued = await controller.enqueue(
      SCOPE,
      {
        title: 'Họp tổng kết',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'in_writing',
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/meeting-1.m4a',
          filename: 'meeting-1.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 65_000,
        },
      },
      { isOffline: true },
    );

    expect(enqueued.ok).toBe(true);
    expect(createCalls).toBe(0);
    expect(calls).toHaveLength(0);

    // Attempt 1 online: meetings.create succeeds (saved immediately), media upload fails transiently.
    const drain1 = await controller.drain(SCOPE);
    expect(drain1.uploadedCount).toBe(0);
    expect(createCalls).toBe(1);
    expect(drain1.items[0]?.status).toBe('queued');
    expect(drain1.items[0]?.serverMeetingId).toBe(MEETING_ID);

    // Attempt 2 after backoff: reuses serverMeetingId (no duplicate meetings.create), uploads media, deletes temp file.
    nowMs += 6_000;
    const drain2 = await controller.drain(SCOPE);
    expect(drain2.uploadedCount).toBe(1);
    expect(createCalls).toBe(1);
    expect(drain2.items[0]?.status).toBe('uploaded');
    expect(drain2.items[0]?.serverFileId).toBe(FILE_ID);
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-1.m4a']);
  });

  it('supports staged presigned meeting_audio upload for large files and stops permanently on CONSENT_METHOD_NOT_ALLOWED', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const bigBytes = new Uint8Array(DIRECT_MEETING_UPLOAD_MAX_BYTES + 16);

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'presigned', aiEnabled: false })],
      [`${SERVER}/api/files/uploads`]: [
        jsonResponse(200, {
          uploadId: 'upload-audio-1',
          url: 'https://s3.example.test/bucket',
          fields: { key: 'staging/audio-1' },
        }),
      ],
      'https://s3.example.test/bucket': [new Response(null, { status: 204 })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/big.m4a': bigBytes }),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp dài',
        language: 'vi',
        visibility: 'org',
        consentMethod: 'in_invite',
        consentConfirmed: true,
        consentPolicy: 'strict',
        role: 'owner',
        asset: {
          uri: 'file:///var/mobile/big.m4a',
          filename: 'big.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: bigBytes.byteLength,
          durationMs: 1_800_000,
        },
      },
      { autoDrain: false },
    );

    const drainRes = await controller.drain(SCOPE);
    expect(drainRes.uploadedCount).toBe(1);
    expect(drainRes.items[0]?.status).toBe('uploaded');

    // Permanent refusal on strict policy rejection from server.
    const kv2 = memoryStore();
    const store2 = createMeetingRecordingQueueStore(kv2);
    const strictController = createMeetingRecordingController({
      store: store2,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              throw Object.assign(new Error('Strict policy'), {
                code: 'CONSENT_METHOD_NOT_ALLOWED',
                status: 422,
              });
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/small.m4a': AUDIO_BYTES }),
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await strictController.enqueue(
      SCOPE,
      {
        title: 'Họp nhanh',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/small.m4a',
          filename: 'small.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 10_000,
        },
      },
      { autoDrain: false },
    );

    const failDrain = await strictController.drain(SCOPE);
    expect(failDrain.failedCount).toBe(1);
    expect(failDrain.items[0]?.status).toBe('failed');
    expect(failDrain.items[0]?.retryable).toBe(false);
    expect(failDrain.items[0]?.lastErrorCode).toBe('CONSENT_METHOD_NOT_ALLOWED');
  });

  it('pins orgSlug on createClient, aborts cleanly on mid-flight org-switch without leaking to new org, and recovers uploading items', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    let scopeActive = true;
    const clientCalls: Array<{ serverUrl: string; orgSlug: string; token: string }> = [];
    let releaseCreate!: () => void;
    let notifyEnteredCreate!: () => void;
    const enteredCreate = new Promise<void>((resolve) => {
      notifyEnteredCreate = resolve;
    });
    let mediaFetchCalls = 0;

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      isScopeActive: () => scopeActive,
      createClient: (serverUrl, orgSlug, token) => {
        clientCalls.push({ serverUrl, orgSlug, token });
        return {
          meetings: {
            create: async () => {
              notifyEnteredCreate();
              await new Promise<void>((resolve) => {
                releaseCreate = resolve;
              });
              return { meetingId: MEETING_ID };
            },
          },
        } as unknown as LudyClient;
      },
      blobPort: fakeBlobPort({ 'file:///var/mobile/org-switch.m4a': AUDIO_BYTES }),
      fetchFn: async () => {
        mediaFetchCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp đổi công ty',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'in_writing',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/org-switch.m4a',
          filename: 'org-switch.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 30_000,
        },
      },
      { autoDrain: false },
    );

    const drainPromise = controller.drain(SCOPE);
    await enteredCreate;
    expect(clientCalls).toEqual([{ serverUrl: SERVER, orgSlug: 'acme-vn', token: 'token-valid' }]);

    // User switches org while meetings.create is in flight.
    scopeActive = false;
    releaseCreate();

    const drainRes = await drainPromise;
    expect(drainRes.stoppedReason).toBe('stale-session');
    expect(mediaFetchCalls).toBe(0);

    // Switching back recovers 'uploading' -> 'queued' immediately (no stuck uploading item).
    scopeActive = true;
    const reloaded = await controller.load(SCOPE);
    expect(reloaded[0]?.status).toBe('queued');
    expect(reloaded[0]?.serverMeetingId).toBeNull();

    // Even if an item is left in 'uploading' status in-process, starting a single-flight drain recovers and uploads it.
    await store.save(SCOPE, [{ ...reloaded[0]!, status: 'uploading' }]);
    const recoveryController = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/org-switch.m4a': AUDIO_BYTES }),
      fetchFn: scriptedFetch({
        [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
        [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
      }).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_005_000,
    });
    const recoveredDrain = await recoveryController.drain(SCOPE);
    expect(recoveredDrain.uploadedCount).toBe(1);
    expect(recoveredDrain.items[0]?.status).toBe('uploaded');
  });

  it('streams file:// FormData without readBytes, treats 409 MEDIA_ALREADY_RECORDED as uploaded, and cleans local files on clearScope/clearAll', async () => {
    clearCaptureConfigCache();
    const kv = memoryStore();
    const store = createMeetingRecordingQueueStore(kv);
    const deletedUris: string[] = [];
    let readBytesCalls = 0;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [
        jsonResponse(409, { code: 'MEDIA_ALREADY_RECORDED', detail: 'Already uploaded' }),
      ],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
          },
        }) as unknown as LudyClient,
      blobPort: {
        async readBytes() {
          readBytesCalls += 1;
          return AUDIO_BYTES;
        },
      },
      deleteLocalFile: async (uri) => {
        deletedUris.push(uri);
      },
      streamLocalFileInFormData: true,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp stream file',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/stream-1.m4a',
          filename: 'stream-1.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 25_000,
        },
      },
      { autoDrain: false },
    );

    const drainRes = await controller.drain(SCOPE);
    expect(readBytesCalls).toBe(0);
    expect(drainRes.uploadedCount).toBe(1);
    expect(drainRes.items[0]?.status).toBe('uploaded');
    expect(drainRes.items[0]?.serverFileId).toBeNull();
    expect(deletedUris).toEqual(['file:///var/mobile/stream-1.m4a']);

    // Queue another item offline, verify autoDrain doesn't trigger offline, then verify clearScope & clearAll delete local files.
    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp xoá scope',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/clear-scope.m4a',
          filename: 'clear-scope.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true, autoDrain: true },
    );
    await controller.clearScope(SCOPE);
    expect(deletedUris).toContain('file:///var/mobile/clear-scope.m4a');

    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp xoá tất cả',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/clear-all.m4a',
          filename: 'clear-all.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 12_000,
        },
      },
      { isOffline: true },
    );
    await controller.clearAll();
    expect(deletedUris).toContain('file:///var/mobile/clear-all.m4a');
  });
});

function storedItem(index: number, status: QueuedMeetingRecording['status']): QueuedMeetingRecording {
  return {
    id: `rec-${index}`,
    idempotencyKey: `idem-${index}`,
    title: `Họp số ${index}`,
    language: 'vi',
    visibility: 'attendees',
    consentMethod: 'told_at_start',
    consentNoticeVersion: '1',
    consentConfirmed: true,
    filename: `meeting-${index}.m4a`,
    mimeType: 'audio/mp4',
    sizeBytes: 512_000,
    lengthSeconds: 120,
    uri: `file:///var/mobile/meeting-${index}.m4a`,
    status,
    attempts: 0,
    nextRetryAt: null,
    retryable: status !== 'uploaded',
    lastErrorCode: null,
    serverMeetingId: null,
    serverFileId: null,
    createdAt: 1_764_500_000_000 + index * 1000,
    updatedAt: 1_764_500_000_000 + index * 1000,
  };
}

function queueTestController(store: ReturnType<typeof createMeetingRecordingQueueStore>, deletedUris: string[]) {
  return createMeetingRecordingController({
    store,
    crypto: nodeCrypto,
    createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
    blobPort: fakeBlobPort(),
    deleteLocalFile: async (uri) => {
      deletedUris.push(uri);
    },
    fetchFn: scriptedFetch({}).fn,
    getAccessToken: async () => 'token-valid',
    now: () => 1_764_700_000_000,
  });
}

const NEW_RECORDING = {
  title: 'Họp thứ mười sáu',
  language: 'vi' as const,
  visibility: 'attendees' as const,
  consentMethod: 'told_at_start' as const,
  consentConfirmed: true as const,
  consentPolicy: 'standard' as const,
  role: 'member' as const,
  asset: {
    uri: 'file:///var/mobile/meeting-new.m4a',
    filename: 'meeting-new.m4a',
    mimeType: 'audio/mp4',
    sizeBytes: AUDIO_BYTES.byteLength,
    durationMs: 65_000,
  },
};

describe('the recording queue limit and the uploaded entries', () => {
  it('accepts a new recording when the queue is full of uploaded entries, dropping the oldest uploaded ones to make room', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const uploaded = Array.from({ length: MAX_RECORDING_QUEUE_ITEMS }, (_, i) => storedItem(i + 1, 'uploaded'));
    expect(await store.save(SCOPE, uploaded)).toBe(true);

    const controller = queueTestController(store, deletedUris);
    const res = await controller.enqueue(SCOPE, NEW_RECORDING, { autoDrain: false });
    expect(res.ok).toBe(true);

    const items = await store.load(SCOPE);
    expect(items.length).toBe(MAX_RECORDING_QUEUE_ITEMS);
    expect(items.map((i) => i.id)).not.toContain('rec-1');
    const newest = items[items.length - 1];
    expect(newest?.title).toBe('Họp thứ mười sáu');
    expect(newest?.status).toBe('queued');
    // The recording that was just made is never touched; only the dropped entry's own (already gone) file is asked to go.
    expect(deletedUris).not.toContain('file:///var/mobile/meeting-new.m4a');
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-1.m4a']);
  });

  it('drops the oldest uploaded entry, not the oldest entry, when the queue is full of a mix', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const mix = [
      storedItem(1, 'queued'),
      ...Array.from({ length: 5 }, (_, i) => storedItem(i + 2, 'uploaded')),
      ...Array.from({ length: MAX_RECORDING_QUEUE_ITEMS - 6 }, (_, i) => storedItem(i + 7, i % 2 === 0 ? 'queued' : 'failed')),
    ];
    expect(mix.length).toBe(MAX_RECORDING_QUEUE_ITEMS);
    expect(await store.save(SCOPE, mix)).toBe(true);

    const controller = queueTestController(store, deletedUris);
    expect((await controller.enqueue(SCOPE, NEW_RECORDING, { autoDrain: false })).ok).toBe(true);

    const ids = (await store.load(SCOPE)).map((i) => i.id);
    expect(ids.length).toBe(MAX_RECORDING_QUEUE_ITEMS);
    expect(ids).toContain('rec-1');
    expect(ids).not.toContain('rec-2');
    expect(ids).toContain('rec-3');
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-2.m4a']);
  });

  it('keeps recent uploaded entries while there is room, and refuses with queue_full only when every entry still waits, touching nothing', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const controller = queueTestController(store, deletedUris);

    const mixed = [storedItem(1, 'uploaded'), ...Array.from({ length: 3 }, (_, i) => storedItem(i + 2, 'queued'))];
    await store.save(SCOPE, mixed);
    expect((await controller.enqueue(SCOPE, NEW_RECORDING, { autoDrain: false })).ok).toBe(true);
    expect((await store.load(SCOPE)).map((i) => i.id)).toContain('rec-1');

    const waiting = Array.from({ length: MAX_RECORDING_QUEUE_ITEMS }, (_, i) => storedItem(i + 1, i % 2 === 0 ? 'queued' : 'failed'));
    await store.save(SCOPE, waiting);
    const refused = await controller.enqueue(SCOPE, NEW_RECORDING, { autoDrain: false });
    expect(refused).toEqual({ ok: false, reason: 'queue_full' });
    const after = await store.load(SCOPE);
    expect(after.map((i) => i.id)).toEqual(waiting.map((i) => i.id));
    expect(deletedUris).toEqual([]);
  });
});

const MEETING_ID_2 = '00000000-0000-4000-8000-000000000702';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('the create call carries its own key (#5866)', () => {
  function keyedController(store: ReturnType<typeof createMeetingRecordingQueueStore>, create: (input: Record<string, unknown>) => Promise<{ meetingId: string }>, fetchFn: typeof fetch, nowMs: () => number) {
    return createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: (input: Record<string, unknown>) => create(input) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES, 'file:///var/mobile/meeting-new.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: nowMs,
    });
  }

  it('gives a new entry a create key of its own, and sends the same key again when the answer was lost', async () => {
    clearCaptureConfigCache();
    const nowMs = 1_764_700_000_000;
    const store = createMeetingRecordingQueueStore(memoryStore());
    const sent: Record<string, unknown>[] = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    const controller = keyedController(
      store,
      async (input) => {
        sent.push(input);
        if (sent.length === 1) throw new TypeError('Network dropped');
        return { meetingId: MEETING_ID };
      },
      fetchFn,
      () => nowMs,
    );
    const queued = await controller.enqueue(SCOPE, { ...NEW_RECORDING, asset: { ...NEW_RECORDING.asset, uri: 'file:///var/mobile/meeting-1.m4a' } }, { autoDrain: false });
    expect(queued.ok).toBe(true);
    const item = (await store.load(SCOPE))[0] as QueuedMeetingRecording;
    expect(item.createKey).toMatch(UUID_RE);
    expect(item.createKey).not.toBe(item.idempotencyKey);

    const first = await controller.drain(SCOPE);
    expect(first.items[0]?.status).toBe('queued');
    expect(first.items[0]?.serverMeetingId).toBeNull();
    const second = await controller.drain(SCOPE, { force: true });
    expect(second.uploadedCount).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[0]?.idempotencyKey).toBe(item.createKey);
    expect(sent[1]?.idempotencyKey).toBe(item.createKey);
  });

  it('gives an entry saved before the key existed a key BEFORE its first create, keeps it in the queue, and sends the same key again when the answer was lost', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const sent: Record<string, unknown>[] = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    await store.save(SCOPE, [storedItem(1, 'queued')]);
    expect((await store.load(SCOPE))[0]?.createKey).toBeNull();
    let first = true;
    const controller = keyedController(
      store,
      async (input) => {
        sent.push(input);
        // The first answer is lost: the call reaches the server (it would have made the meeting) and the phone sees a network error.
        if (first) {
          first = false;
          throw Object.assign(new Error('network request failed'), { name: 'TypeError' });
        }
        return { meetingId: MEETING_ID };
      },
      fetchFn,
      () => 1_764_700_000_000,
    );
    const lost = await controller.drain(SCOPE);
    expect(lost.uploadedCount).toBe(0);
    const keyed = (await store.load(SCOPE))[0];
    expect(keyed?.createKey).toMatch(UUID_RE);
    expect(sent[0]?.idempotencyKey).toBe(keyed?.createKey);

    expect((await controller.drain(SCOPE, { force: true })).uploadedCount).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.idempotencyKey).toBe(keyed?.createKey);
  });

  it('fails an entry visibly when the server saw its create key with other details (422 IDEMPOTENCY_MISMATCH), not tried again by itself, and the member\'s retry sends a new key', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const sent: Record<string, unknown>[] = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    const firstKey = '11111111-1111-4111-8111-111111111111';
    await store.save(SCOPE, [{ ...storedItem(1, 'queued'), createKey: firstKey }]);
    let mismatched = true;
    const controller = keyedController(
      store,
      async (input) => {
        sent.push(input);
        if (mismatched) throw Object.assign(new Error('the key was used with other details'), { status: 422, code: 'IDEMPOTENCY_MISMATCH' });
        return { meetingId: MEETING_ID };
      },
      fetchFn,
      () => 1_764_700_000_000,
    );
    const failed = await controller.drain(SCOPE);
    expect(failed.items[0]).toMatchObject({ status: 'failed', lastErrorCode: 'IDEMPOTENCY_MISMATCH', retryable: true, createKey: firstKey });
    // Not tried again by itself.
    expect((await controller.drain(SCOPE)).uploadedCount).toBe(0);
    expect(sent).toHaveLength(1);

    mismatched = false;
    const retried = await controller.retryItem(SCOPE, 'rec-1', { isOffline: true });
    expect(retried[0]?.createKey).toMatch(UUID_RE);
    expect(retried[0]?.createKey).not.toBe(firstKey);
    expect((await controller.drain(SCOPE, { force: true })).uploadedCount).toBe(1);
    expect(sent[1]?.idempotencyKey).toBe(retried[0]?.createKey);
  });

  it('asks again, as a transient failure, when the first call with the key is still being handled (409 RETRY)', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const { fn: fetchFn } = scriptedFetch({ [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })] });
    await store.save(SCOPE, [{ ...storedItem(1, 'queued'), createKey: '11111111-1111-4111-8111-111111111111' }]);
    const controller = keyedController(
      store,
      async () => {
        throw Object.assign(new Error('still being handled'), { status: 409, code: 'RETRY' });
      },
      fetchFn,
      () => 1_764_700_000_000,
    );
    const res = await controller.drain(SCOPE);
    expect(res.items[0]?.status).toBe('queued');
    expect(res.items[0]?.attempts).toBe(1);
    expect(res.items[0]?.lastErrorCode).toBe('RETRY');
    expect(res.items[0]?.retryable).toBe(true);
  });

  it('fails an entry whose meeting is gone, retryable by the member, and makes a new meeting with a new key on that retry', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_700_000_000;
    const store = createMeetingRecordingQueueStore(memoryStore());
    const sent: Record<string, unknown>[] = [];
    const firstKey = '11111111-1111-4111-8111-111111111111';
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(404, { code: 'MEETING_NOT_FOUND', message: 'gone' })],
      [`${SERVER}/api/meetings/${MEETING_ID_2}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    await store.save(SCOPE, [{ ...storedItem(1, 'queued'), createKey: firstKey, serverMeetingId: MEETING_ID }]);
    const controller = keyedController(
      store,
      async (input) => {
        sent.push(input);
        return { meetingId: MEETING_ID_2 };
      },
      fetchFn,
      () => nowMs,
    );

    const failed = await controller.drain(SCOPE);
    expect(failed.items[0]?.status).toBe('failed');
    expect(failed.items[0]?.lastErrorCode).toBe('MEETING_NOT_FOUND');
    expect(failed.items[0]?.retryable).toBe(true);
    expect(sent).toHaveLength(0);

    nowMs += 1000;
    const retried = await controller.retryItem(SCOPE, 'rec-1', { isOffline: true });
    expect(retried[0]?.serverMeetingId).toBeNull();
    expect(retried[0]?.createKey).toMatch(UUID_RE);
    expect(retried[0]?.createKey).not.toBe(firstKey);

    const done = await controller.drain(SCOPE, { force: true });
    expect(done.uploadedCount).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.idempotencyKey).toBe(retried[0]?.createKey);
    expect(done.items[0]?.serverMeetingId).toBe(MEETING_ID_2);
  });
});

describe('clearing the uploaded entries', () => {
  it('deletes the audio file of every entry it removes, and no other', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    await store.save(SCOPE, [storedItem(1, 'uploaded'), storedItem(2, 'queued'), storedItem(3, 'uploaded'), storedItem(4, 'failed')]);
    const controller = queueTestController(store, deletedUris);

    const kept = await controller.clearCompleted(SCOPE);
    expect(kept.map((i) => i.id)).toEqual(['rec-2', 'rec-4']);
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-1.m4a', 'file:///var/mobile/meeting-3.m4a']);
  });

  it('keeps the audio file of a removed entry while another entry still names the same file', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    await store.save(SCOPE, [storedItem(1, 'queued'), { ...storedItem(2, 'failed'), uri: 'file:///other/place/meeting-1.m4a' }, storedItem(3, 'uploaded')]);
    const controller = queueTestController(store, deletedUris);

    // Entries 1 and 2 name one file (the same name under another path): removing one leaves the file to the other.
    await controller.removeItem(SCOPE, 'rec-1');
    expect(deletedUris).toEqual([]);
    await controller.removeItem(SCOPE, 'rec-2');
    expect(deletedUris).toEqual(['file:///other/place/meeting-1.m4a']);
  });

  it('deletes the audio file after an upload, but not while another entry still names the same file', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID }), jsonResponse(200, { fileId: FILE_ID })],
    });
    // Entry 1 is uploaded first and names a file that entry 2 (queued, another recording of the same name) names too.
    await store.save(SCOPE, [{ ...storedItem(1, 'queued'), serverMeetingId: MEETING_ID }, { ...storedItem(2, 'failed'), uri: 'file:///other/place/meeting-1.m4a' }]);
    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async (uri) => {
        deletedUris.push(uri);
      },
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const res = await controller.drain(SCOPE);
    expect(res.uploadedCount).toBe(1);
    // The other entry still names the same file name: the uploaded entry's file is kept.
    expect(deletedUris).toEqual([]);
  });

  it('keeps the audio file of a removed entry while an entry of another account names the same file', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    await store.save(SCOPE, [storedItem(1, 'queued')]);
    await store.save(other, [{ ...storedItem(2, 'failed'), uri: 'file:///another/container/meeting-1.m4a' }]);
    const controller = queueTestController(store, deletedUris);

    await controller.removeItem(SCOPE, 'rec-1');
    expect(deletedUris).toEqual([]);
    await controller.removeItem(other, 'rec-2');
    expect(deletedUris).toEqual(['file:///another/container/meeting-1.m4a']);
  });

  it('signing an account out deletes the files only that account named, never one an entry of another account still names', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    await store.save(SCOPE, [storedItem(1, 'queued'), storedItem(2, 'failed')]);
    await store.save(other, [{ ...storedItem(3, 'failed'), uri: 'file:///another/container/meeting-1.m4a' }]);
    const controller = queueTestController(store, deletedUris);

    await controller.clearScope(SCOPE);
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-2.m4a']);
    expect(await store.load(SCOPE)).toEqual([]);
    expect((await store.load(other)).map((i) => i.id)).toEqual(['rec-3']);
  });

  it('clears the uploaded entries with one look at the other accounts, keeping the file another account still names', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    await store.save(SCOPE, [storedItem(1, 'uploaded'), storedItem(3, 'uploaded'), storedItem(4, 'queued')]);
    await store.save(other, [{ ...storedItem(2, 'failed'), uri: 'file:///another/container/meeting-1.m4a' }]);
    let looks = 0;
    const snapshot = store.snapshot.bind(store);
    store.snapshot = () => {
      looks += 1;
      return snapshot();
    };
    const controller = queueTestController(store, deletedUris);

    await controller.clearCompleted(SCOPE);
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-3.m4a']);
    expect(looks).toBe(1);
  });

  it('prunes an uploaded entry to make room without deleting a file another account names', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const deletedUris: string[] = [];
    const other: MeetingRecordingScope = { ...SCOPE, orgId: '22222222-2222-4222-8222-222222222222', orgSlug: 'other-org' };
    const full = [storedItem(1, 'uploaded'), ...Array.from({ length: MAX_RECORDING_QUEUE_ITEMS - 1 }, (_, i) => storedItem(i + 2, 'queued'))];
    expect(await store.save(SCOPE, full)).toBe(true);
    await store.save(other, [{ ...storedItem(900, 'failed'), uri: 'file:///another/container/meeting-1.m4a' }]);
    const controller = queueTestController(store, deletedUris);

    expect((await controller.enqueue(SCOPE, NEW_RECORDING, { autoDrain: false })).ok).toBe(true);
    expect((await store.load(SCOPE)).map((i) => i.id)).not.toContain('rec-1');
    expect(deletedUris).toEqual([]);
  });

  it('reports a busy upload pass only while one runs', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE, [storedItem(1, 'queued')]);
    let release: (token: string | null) => void = () => undefined;
    const gate = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort(),
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: () => gate,
      now: () => 1_764_700_000_000,
    });
    expect(controller.isBusy()).toBe(false);
    const pass = controller.drain(SCOPE);
    expect(controller.isBusy()).toBe(true);
    release(null);
    await pass;
    expect(controller.isBusy()).toBe(false);
  });

  it('forwards projectId/partyId on create, falls back cleanly if a pre-tag target became unavailable, flushes notes idempotently, and clears notes on upload/delete', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_700_000_000;
    const store = createMeetingRecordingQueueStore(memoryStore());
    const projectId = '44444444-4444-4444-8444-444444444444';
    const partyId = '55555555-5555-4555-8555-555555555555';
    const createInputs: Array<Record<string, unknown>> = [];
    const noteInputs: Array<Record<string, unknown>> = [];
    let failSecondNoteOnce = true;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async (input: Record<string, unknown>) => {
              createInputs.push(input);
              if (input['projectId'] === projectId) {
                throw Object.assign(new Error('Project removed'), { code: 'LINK_TARGET_NOT_FOUND', status: 404 });
              }
              return { meetingId: MEETING_ID };
            },
            notesAppend: async (input: Record<string, unknown>) => {
              if (failSecondNoteOnce && input['elapsedSeconds'] === 45) {
                failSecondNoteOnce = false;
                throw new TypeError('Network dropped');
              }
              noteInputs.push(input);
              return { meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-01T08:05:00.000Z' };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => nowMs,
    });

    const enqueued = await controller.enqueue(
      SCOPE,
      {
        title: 'Họp có ghi chú',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        projectId,
        partyId,
        pendingNotes: [
          { elapsedSeconds: 12 },
          { elapsedSeconds: 45, text: 'Chốt điều khoản' },
        ],
        asset: {
          uri: 'file:///var/mobile/meeting-1.m4a',
          filename: 'meeting-1.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 65_000,
        },
      },
      { autoDrain: false },
    );
    expect(enqueued.ok).toBe(true);

    // First drain: create falls back to keeping valid partyId when projectId was stale; note 1 flushes, note 2 fails transiently.
    const drain1 = await controller.drain(SCOPE);
    expect(drain1.uploadedCount).toBe(0);
    expect(createInputs).toHaveLength(2);
    expect(createInputs[0]).toMatchObject({ projectId, partyId });
    expect(createInputs[1]).toMatchObject({ partyId });
    expect('projectId' in (createInputs[1] ?? {})).toBe(false);
    expect(drain1.items[0]?.serverMeetingId).toBe(MEETING_ID);
    expect(drain1.items[0]?.pendingNotes).toEqual([{ elapsedSeconds: 45, text: 'Chốt điều khoản' }]);

    // Second drain: skips already-flushed note 1, flushes note 2, uploads audio, and clears pendingNotes.
    nowMs += 6_000;
    const drain2 = await controller.drain(SCOPE);
    expect(drain2.uploadedCount).toBe(1);
    expect(noteInputs).toEqual([
      { meetingId: MEETING_ID, elapsedSeconds: 12 },
      { meetingId: MEETING_ID, elapsedSeconds: 45, text: 'Chốt điều khoản' },
    ]);
    expect(drain2.items[0]?.status).toBe('uploaded');
    expect(drain2.items[0]?.pendingNotes).toBeUndefined();

    // Deleting a queued item also discards its pendingNotes with the entry.
    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp sẽ xóa',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        pendingNotes: [{ elapsedSeconds: 5 }],
        asset: {
          uri: 'file:///var/mobile/meeting-1.m4a',
          filename: 'meeting-del.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 10_000,
        },
      },
      { isOffline: true },
    );
    const beforeDel = await store.load(SCOPE);
    const toDelete = beforeDel.find((i) => i.title === 'Họp sẽ xóa');
    expect(toDelete?.pendingNotes).toEqual([{ elapsedSeconds: 5 }]);
    await controller.removeItem(SCOPE, toDelete!.id);
    expect((await store.load(SCOPE)).some((i) => i.id === toDelete?.id)).toBe(false);
  });

  it('continues uploading audio if notesAppend hits NOTES_TOO_LONG instead of dropping the recording', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });
    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async () => {
              throw Object.assign(new Error('Notes too long'), { code: 'NOTES_TOO_LONG', status: 422 });
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await controller.enqueue(
      SCOPE,
      {
        title: 'Họp ghi chú dài',
        language: 'vi',
        visibility: 'attendees',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        pendingNotes: [{ elapsedSeconds: 10, text: 'Ghi chú' }],
        asset: {
          uri: 'file:///var/mobile/meeting-1.m4a',
          filename: 'meeting-long.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 20_000,
        },
      },
      { autoDrain: false },
    );

    const res = await controller.drain(SCOPE);
    expect(res.uploadedCount).toBe(1);
    expect(res.items[0]?.status).toBe('uploaded');
    expect(res.items[0]?.pendingNotes).toBeUndefined();
  });

  it('preserves pendingNotes without silently uploading or wiping notes when notesAppend is unavailable on pre-created item', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    let mediaCalls = 0;
    await store.save(SCOPE, [
      {
        ...storedItem(1, 'queued'),
        serverMeetingId: MEETING_ID,
        pendingNotes: [{ elapsedSeconds: 30, text: 'Lưu lại ghi chú này' }],
      },
    ]);

    const missingFnController = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      fetchFn: async () => {
        mediaCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const missingRes = await missingFnController.drain(SCOPE);
    expect(missingRes.uploadedCount).toBe(0);
    expect(missingRes.failedCount).toBe(1);
    expect(mediaCalls).toBe(0);
    expect(missingRes.items[0]?.status).toBe('failed');
    expect(missingRes.items[0]?.retryable).toBe(true);
    expect(missingRes.items[0]?.lastErrorCode).toBe('NOTES_APPEND_UNAVAILABLE');
    expect(missingRes.items[0]?.pendingNotes).toEqual([{ elapsedSeconds: 30, text: 'Lưu lại ghi chú này' }]);

    // When notesAppend throws 404 COMMAND_NOT_FOUND on an older server, notes remain preserved on the initial failure,
    // and an explicit retry drops the unavailable pendingNotes so audio upload succeeds without looping forever.
    await store.save(SCOPE, [
      {
        ...storedItem(2, 'queued'),
        serverMeetingId: MEETING_ID,
        pendingNotes: [{ elapsedSeconds: 42 }],
      },
    ]);
    const commandNotFoundController = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async () => {
              throw Object.assign(new Error('Command not found'), { code: 'COMMAND_NOT_FOUND', status: 404 });
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES }),
      fetchFn: async (input) => {
        if (String(input).endsWith('/api/config')) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        mediaCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const commandNotFoundRes = await commandNotFoundController.drain(SCOPE);
    expect(commandNotFoundRes.failedCount).toBe(1);
    expect(mediaCalls).toBe(0);
    expect(commandNotFoundRes.items[0]?.lastErrorCode).toBe('NOTES_APPEND_UNAVAILABLE');
    expect(commandNotFoundRes.items[0]?.retryable).toBe(true);
    expect(commandNotFoundRes.items[0]?.pendingNotes).toEqual([{ elapsedSeconds: 42 }]);

    // Genuine 404 NOT_FOUND on notesAppend is NOT masked as NOTES_APPEND_UNAVAILABLE.
    await store.save(SCOPE, [
      {
        ...storedItem(3, 'queued'),
        serverMeetingId: MEETING_ID,
        pendingNotes: [{ elapsedSeconds: 55 }],
      },
    ]);
    const notFoundController = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async () => {
              throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', status: 404 });
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-3.m4a': AUDIO_BYTES }),
      fetchFn: async () => {
        mediaCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const notFoundRes = await notFoundController.drain(SCOPE);
    expect(notFoundRes.failedCount).toBe(1);
    expect(mediaCalls).toBe(0);
    expect(notFoundRes.items[0]?.lastErrorCode).toBe('NOT_FOUND');
    expect(notFoundRes.items[0]?.retryable).toBe(false);
    expect(notFoundRes.items[0]?.pendingNotes).toEqual([{ elapsedSeconds: 55 }]);
  });

  it('forwards summaryTemplate from queued item on meetings.create and falls back to general for legacy queued entries', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const createInputs: Array<Record<string, unknown>> = [];

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [
        jsonResponse(200, { fileId: FILE_ID }),
        jsonResponse(200, { fileId: FILE_ID }),
      ],
    });

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async (input: Record<string, unknown>) => {
              createInputs.push(input);
              return { meetingId: MEETING_ID };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES,
      }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    // Legacy item already persisted without `summaryTemplate`:
    await store.save(SCOPE, [storedItem(1, 'queued')]);

    // Newly enqueued item with explicit `one_on_one` template:
    const enq = await controller.enqueue(
      SCOPE,
      {
        title: 'Họp 1:1 quý 4',
        language: 'vi',
        visibility: 'attendees',
        summaryTemplate: 'one_on_one',
        consentMethod: 'told_at_start',
        consentConfirmed: true,
        consentPolicy: 'standard',
        role: 'member',
        asset: {
          uri: 'file:///var/mobile/meeting-2.m4a',
          filename: 'meeting-2.m4a',
          mimeType: 'audio/mp4',
          sizeBytes: AUDIO_BYTES.byteLength,
          durationMs: 20_000,
        },
      },
      { autoDrain: false },
    );
    expect(enq.ok).toBe(true);

    const drained = await controller.drain(SCOPE);
    expect(drained.uploadedCount).toBe(2);
    expect(createInputs.map((c) => c['summaryTemplate'])).toEqual(['general', 'one_on_one']);
  });
});

describe('retryAllFailed batch queue recovery (#9900)', () => {
  it('re-queues only retryable failed items in the active scope, resets meeting-gone/key-mismatch keys, and skips permanent/uploaded/other-org items', async () => {
    clearCaptureConfigCache();
    let nowMs = 1_764_700_000_000;
    const store = createMeetingRecordingQueueStore(memoryStore());
    const otherScope: MeetingRecordingScope = {
      ...SCOPE,
      orgId: '22222222-2222-4222-8222-222222222222',
      orgSlug: 'other-org',
    };
    const oldKeyGone = '11111111-1111-4111-8111-111111111111';
    const oldKeyMismatch = '22222222-2222-4222-8222-222222222222';
    const createdKeys: Array<unknown> = [];
    let createdCount = 0;

    const { fn: fetchFn } = scriptedFetch({
      [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
      [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
      [`${SERVER}/api/meetings/${MEETING_ID_2}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
    });

    await store.save(SCOPE, [
      {
        ...storedItem(1, 'failed'),
        retryable: true,
        attempts: 5,
        lastErrorCode: 'MEETING_NOT_FOUND',
        serverMeetingId: MEETING_ID,
        serverFileId: FILE_ID,
        createKey: oldKeyGone,
      },
      {
        ...storedItem(2, 'failed'),
        retryable: true,
        attempts: 3,
        lastErrorCode: 'IDEMPOTENCY_MISMATCH',
        serverMeetingId: null,
        createKey: oldKeyMismatch,
      },
      {
        ...storedItem(3, 'failed'),
        retryable: false,
        attempts: 1,
        lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED',
      },
      {
        ...storedItem(4, 'uploaded'),
        retryable: false,
        serverMeetingId: MEETING_ID,
      },
    ]);
    await store.save(otherScope, [
      {
        ...storedItem(9, 'failed'),
        retryable: true,
        attempts: 4,
        lastErrorCode: 'NETWORK_ERROR',
      },
    ]);

    let notifications = 0;
    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async (input: Record<string, unknown>) => {
              createdKeys.push(input['idempotencyKey']);
              createdCount += 1;
              return { meetingId: createdCount === 1 ? MEETING_ID : MEETING_ID_2 };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES,
      }),
      deleteLocalFile: async () => undefined,
      fetchFn,
      getAccessToken: async () => 'token-valid',
      now: () => nowMs,
    });
    const unsub = controller.subscribe(() => {
      notifications += 1;
    });

    // Offline retryAllFailed updates storage atomically without network calls.
    nowMs += 5_000;
    const offlineRes = await controller.retryAllFailed(SCOPE, { isOffline: true });
    expect(offlineRes.retriedCount).toBe(2);
    expect(notifications).toBe(1);
    expect(createdCount).toBe(0);

    const item1 = offlineRes.items.find((i) => i.id === 'rec-1');
    const item2 = offlineRes.items.find((i) => i.id === 'rec-2');
    const item3 = offlineRes.items.find((i) => i.id === 'rec-3');
    const item4 = offlineRes.items.find((i) => i.id === 'rec-4');

    expect(item1).toMatchObject({
      status: 'queued',
      attempts: 0,
      nextRetryAt: null,
      lastErrorCode: null,
      serverMeetingId: null,
      serverFileId: null,
    });
    expect(item1?.createKey).toMatch(UUID_RE);
    expect(item1?.createKey).not.toBe(oldKeyGone);

    expect(item2).toMatchObject({
      status: 'queued',
      attempts: 0,
      nextRetryAt: null,
      lastErrorCode: null,
    });
    expect(item2?.createKey).toMatch(UUID_RE);
    expect(item2?.createKey).not.toBe(oldKeyMismatch);

    // Permanent failure and uploaded row remain untouched.
    expect(item3).toMatchObject({ status: 'failed', retryable: false, lastErrorCode: 'CONSENT_METHOD_NOT_ALLOWED' });
    expect(item4).toMatchObject({ status: 'uploaded', serverMeetingId: MEETING_ID });

    // Other org scope remains untouched.
    const otherItems = await store.load(otherScope);
    expect(otherItems[0]).toMatchObject({ id: 'rec-9', status: 'failed', attempts: 4, lastErrorCode: 'NETWORK_ERROR' });

    // Drain uploads both re-queued items using their fresh create keys.
    const drained = await controller.drain(SCOPE, { force: true });
    expect(drained.uploadedCount).toBe(2);
    expect(createdKeys).toEqual([item1?.createKey, item2?.createKey]);

    // No retryable failed items left -> no-op with retriedCount 0.
    const noopRes = await controller.retryAllFailed(SCOPE);
    expect(noopRes.retriedCount).toBe(0);
    unsub();
  });

  it('aborts retryAllFailed cleanly without writing or draining when session scope is inactive', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    let active = false;
    let createCalls = 0;

    await store.save(SCOPE, [
      { ...storedItem(1, 'failed'), retryable: true, lastErrorCode: 'NETWORK_ERROR' },
      { ...storedItem(2, 'failed'), retryable: true, lastErrorCode: 'NETWORK_ERROR' },
    ]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      isScopeActive: () => active,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCalls += 1;
              return { meetingId: MEETING_ID };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort(),
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const staleRes = await controller.retryAllFailed(SCOPE);
    expect(staleRes.retriedCount).toBe(0);
    expect(createCalls).toBe(0);
    const storedAfter = await store.load(SCOPE);
    expect(storedAfter.every((i) => i.status === 'failed')).toBe(true);

    // Once active again, retryAllFailed re-queues both items.
    active = true;
    const okRes = await controller.retryAllFailed(SCOPE, { isReadOnly: true });
    expect(okRes.retriedCount).toBe(2);
    expect(createCalls).toBe(0);
    expect(okRes.items.every((i) => i.status === 'queued')).toBe(true);
  });
});

describe('offline uploader permanent errors, stale-session guards, and safe retryItem (#9970)', () => {
  it('classifies LOCAL_FILE_MISSING from appendAudioFormFile() as permanent in both direct and staged upload paths without transient retries', async () => {
    clearCaptureConfigCache();
    let mediaFetchCalls = 0;

    // Direct upload path: streamLocalFileInFormData is enabled, then item.uri becomes missing before appendAudioFormFile().
    const directItem: QueuedMeetingRecording = {
      ...storedItem(1, 'queued'),
      serverMeetingId: MEETING_ID,
      sizeBytes: AUDIO_BYTES.byteLength,
      uri: 'file:///var/mobile/direct-missing.m4a',
    };
    const directOutcome = await uploadMeetingRecordingToServer(
      {
        createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
        fetchFn: async () => {
          mediaFetchCalls += 1;
          return jsonResponse(200, { fileId: FILE_ID });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort(),
        streamLocalFileInFormData: true,
        now: () => 1_764_700_000_000,
        getServerConfig: async () => {
          directItem.uri = null;
          return { uploads: 'direct', aiEnabled: false };
        },
      },
      {
        scope: SCOPE,
        item: directItem,
        memoryBytes: null,
      },
    );
    expect(directOutcome).toEqual({
      ok: false,
      kind: 'permanent',
      code: 'LOCAL_FILE_MISSING',
      retryAfterSeconds: null,
    });
    expect(mediaFetchCalls).toBe(0);

    // Staged upload path: grant succeeds, then item.uri becomes missing before bucket FormData appendAudioFormFile().
    const stagedItem: QueuedMeetingRecording = {
      ...storedItem(2, 'queued'),
      serverMeetingId: MEETING_ID,
      sizeBytes: DIRECT_MEETING_UPLOAD_MAX_BYTES + 64,
      uri: 'file:///var/mobile/staged-missing.m4a',
    };
    const stagedUrls: string[] = [];
    const stagedOutcome = await uploadMeetingRecordingToServer(
      {
        createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
        fetchFn: async (input) => {
          const url = String(input);
          stagedUrls.push(url);
          if (url === `${SERVER}/api/files/uploads`) {
            stagedItem.uri = null;
            return jsonResponse(200, {
              uploadId: 'upload-missing-1',
              url: 'https://s3.example.test/bucket',
              fields: { key: 'staging/missing-1' },
            });
          }
          return new Response(null, { status: 204 });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort(),
        streamLocalFileInFormData: true,
        now: () => 1_764_700_000_000,
        getServerConfig: async () => ({ uploads: 'presigned', aiEnabled: false }),
      },
      {
        scope: SCOPE,
        item: stagedItem,
        memoryBytes: null,
      },
    );
    expect(stagedOutcome).toEqual({
      ok: false,
      kind: 'permanent',
      code: 'LOCAL_FILE_MISSING',
      retryAfterSeconds: null,
    });
    expect(stagedUrls).toEqual([`${SERVER}/api/files/uploads`]);

    // Controller drain stops permanently on LOCAL_FILE_MISSING (no transient UNEXPECTED_ERROR retry loop).
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE, [
      {
        ...storedItem(3, 'queued'),
        serverMeetingId: MEETING_ID,
        uri: null,
      },
    ]);
    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort(),
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const drained = await controller.drain(SCOPE);
    expect(drained.failedCount).toBe(1);
    expect(drained.items[0]).toMatchObject({
      status: 'failed',
      retryable: false,
      attempts: 1,
      lastErrorCode: 'LOCAL_FILE_MISSING',
    });
  });

  it('re-checks isActive after getServerConfig, before retryWithStaged, before completeRes, and before onMediaUploaded', async () => {
    clearCaptureConfigCache();
    const baseClient = () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient;

    // 1) Stale right after getServerConfig(): zero media or grant calls.
    let active1 = true;
    const urls1: string[] = [];
    let onMediaUploaded1 = 0;
    const res1 = await uploadMeetingRecordingToServer(
      {
        createClient: baseClient,
        fetchFn: async (input) => {
          urls1.push(String(input));
          return jsonResponse(200, { fileId: FILE_ID });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
        getServerConfig: async () => {
          active1 = false;
          return { uploads: 'direct', aiEnabled: false };
        },
      },
      {
        scope: SCOPE,
        item: { ...storedItem(1, 'queued'), serverMeetingId: MEETING_ID },
        memoryBytes: null,
        isActive: () => active1,
        onMediaUploaded: async () => {
          onMediaUploaded1 += 1;
        },
      },
    );
    expect(res1).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
    expect(urls1).toEqual([]);
    expect(onMediaUploaded1).toBe(0);

    // 2) Stale after 413 STAGED_UPLOAD_REQUIRED before retryWithStaged -> uploadStagedAudio.
    let active2 = true;
    const urls2: string[] = [];
    let onMediaUploaded2 = 0;
    const res2 = await uploadMeetingRecordingToServer(
      {
        createClient: baseClient,
        fetchFn: async (input) => {
          const url = String(input);
          urls2.push(url);
          if (url === `${SERVER}/api/meetings/${MEETING_ID}/media`) {
            active2 = false;
            return jsonResponse(413, { code: 'STAGED_UPLOAD_REQUIRED', detail: 'Use staged upload' });
          }
          return jsonResponse(200, { fileId: FILE_ID });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
        getServerConfig: async () => ({ uploads: 'direct', aiEnabled: false }),
      },
      {
        scope: SCOPE,
        item: { ...storedItem(1, 'queued'), serverMeetingId: MEETING_ID },
        memoryBytes: null,
        isActive: () => active2,
        onMediaUploaded: async () => {
          onMediaUploaded2 += 1;
        },
      },
    );
    expect(res2).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
    expect(urls2).toEqual([`${SERVER}/api/meetings/${MEETING_ID}/media`]);
    expect(onMediaUploaded2).toBe(0);

    // 3) Stale mid-staged-upload after S3 bucket upload, before completeRes.
    let active3 = true;
    const urls3: string[] = [];
    let onMediaUploaded3 = 0;
    const bigBytes = new Uint8Array(DIRECT_MEETING_UPLOAD_MAX_BYTES + 16);
    const res3 = await uploadMeetingRecordingToServer(
      {
        createClient: baseClient,
        fetchFn: async (input) => {
          const url = String(input);
          urls3.push(url);
          if (url === `${SERVER}/api/files/uploads`) {
            return jsonResponse(200, {
              uploadId: 'upload-stale-3',
              url: 'https://s3.example.test/bucket',
              fields: { key: 'staging/stale-3' },
            });
          }
          if (url === 'https://s3.example.test/bucket') {
            active3 = false;
            return new Response(null, { status: 204 });
          }
          return jsonResponse(200, { fileId: FILE_ID });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/big.m4a': bigBytes }),
        now: () => 1_764_700_000_000,
        getServerConfig: async () => ({ uploads: 'presigned', aiEnabled: false }),
      },
      {
        scope: SCOPE,
        item: {
          ...storedItem(3, 'queued'),
          serverMeetingId: MEETING_ID,
          uri: 'file:///var/mobile/big.m4a',
          sizeBytes: bigBytes.byteLength,
        },
        memoryBytes: null,
        isActive: () => active3,
        onMediaUploaded: async () => {
          onMediaUploaded3 += 1;
        },
      },
    );
    expect(res3).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
    expect(urls3).toEqual([`${SERVER}/api/files/uploads`, 'https://s3.example.test/bucket']);
    expect(onMediaUploaded3).toBe(0);

    // 4) Stale right after completeRes succeeds, before onMediaUploaded callback runs.
    let active4 = true;
    let onMediaUploaded4 = 0;
    const res4 = await uploadMeetingRecordingToServer(
      {
        createClient: baseClient,
        fetchFn: async (input) => {
          const url = String(input);
          if (url === `${SERVER}/api/files/uploads`) {
            return jsonResponse(200, {
              uploadId: 'upload-stale-4',
              url: 'https://s3.example.test/bucket',
              fields: { key: 'staging/stale-4' },
            });
          }
          if (url === 'https://s3.example.test/bucket') {
            return new Response(null, { status: 204 });
          }
          active4 = false;
          return jsonResponse(200, { fileId: FILE_ID });
        },
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/big.m4a': bigBytes }),
        now: () => 1_764_700_000_000,
        getServerConfig: async () => ({ uploads: 'presigned', aiEnabled: false }),
      },
      {
        scope: SCOPE,
        item: {
          ...storedItem(4, 'queued'),
          serverMeetingId: MEETING_ID,
          uri: 'file:///var/mobile/big.m4a',
          sizeBytes: bigBytes.byteLength,
        },
        memoryBytes: null,
        isActive: () => active4,
        onMediaUploaded: async () => {
          onMediaUploaded4 += 1;
        },
      },
    );
    expect(res4).toEqual({ ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null });
    expect(onMediaUploaded4).toBe(0);
  });

  it('does not trigger drain() in retryItem() when res.saved is false (inactive session, missing item, or already uploaded)', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    let active = false;
    let tokenCalls = 0;
    let createCalls = 0;
    let notifications = 0;

    await store.save(SCOPE, [
      { ...storedItem(1, 'failed'), retryable: true, lastErrorCode: 'NETWORK_ERROR' },
      { ...storedItem(2, 'uploaded'), serverMeetingId: MEETING_ID, serverFileId: FILE_ID },
      { ...storedItem(3, 'queued'), nextRetryAt: 1_764_800_000_000 },
    ]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      isScopeActive: () => active,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCalls += 1;
              return { meetingId: MEETING_ID };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-3.m4a': AUDIO_BYTES,
      }),
      fetchFn: scriptedFetch({
        [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
        [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [
          jsonResponse(200, { fileId: FILE_ID }),
          jsonResponse(200, { fileId: FILE_ID }),
        ],
      }).fn,
      getAccessToken: async () => {
        tokenCalls += 1;
        return 'token-valid';
      },
      now: () => 1_764_700_000_000,
    });
    const unsub = controller.subscribe(() => {
      notifications += 1;
    });

    // Case 1: inactive session -> res.saved is false, drain() must NOT run.
    await controller.retryItem(SCOPE, 'rec-1');
    expect(controller.isBusy()).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(notifications).toBe(0);
    expect(tokenCalls).toBe(0);
    expect(createCalls).toBe(0);
    expect(controller.isBusy()).toBe(false);

    // Case 2: active session, but item is missing or already uploaded -> res.saved is false, drain() must NOT force-drain rec-3.
    active = true;
    await controller.retryItem(SCOPE, 'rec-does-not-exist');
    expect(controller.isBusy()).toBe(false);
    await controller.retryItem(SCOPE, 'rec-2');
    expect(controller.isBusy()).toBe(false);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(notifications).toBe(0);
    expect(tokenCalls).toBe(0);
    expect(createCalls).toBe(0);
    expect(controller.isBusy()).toBe(false);

    // Case 3: active session on a failed item -> res.saved is true, emit() fires and drain() starts.
    await controller.retryItem(SCOPE, 'rec-1');
    expect(notifications).toBeGreaterThanOrEqual(1);
    expect(controller.isBusy()).toBe(true);
    await controller.drain(SCOPE);
    expect(tokenCalls).toBeGreaterThanOrEqual(1);
    expect(createCalls).toBeGreaterThanOrEqual(1);

    unsub();
  });
});

describe('recording uploader retry passes, clearAll ordering, notesAppend classification, and checkpoint isolation (#9995)', () => {
  it('re-attempts a transiently failed item immediately on forced retry during active drain, while skipping it on non-forced redrain', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const MEETING_ID_3 = '00000000-0000-4000-8000-000000000703';
    const mediaAttempts: Record<string, number> = {};
    let releaseItem2!: () => void;
    let notifyEnteredItem2!: () => void;
    const enteredItem2 = new Promise<void>((resolve) => {
      notifyEnteredItem2 = resolve;
    });

    await store.save(SCOPE, [
      { ...storedItem(1, 'queued'), serverMeetingId: MEETING_ID },
      { ...storedItem(2, 'queued'), serverMeetingId: MEETING_ID_2 },
    ]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID_3 }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-3.m4a': AUDIO_BYTES,
      }),
      deleteLocalFile: async () => undefined,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID}/media`) {
          const count = (mediaAttempts[MEETING_ID] ?? 0) + 1;
          mediaAttempts[MEETING_ID] = count;
          if (count === 1) {
            throw new TypeError('Transient network drop');
          }
          return jsonResponse(200, { fileId: FILE_ID });
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID_2}/media`) {
          mediaAttempts[MEETING_ID_2] = (mediaAttempts[MEETING_ID_2] ?? 0) + 1;
          notifyEnteredItem2();
          await new Promise<void>((resolve) => {
            releaseItem2 = resolve;
          });
          return jsonResponse(200, { fileId: FILE_ID });
        }
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const activeDrain = controller.drain(SCOPE);
    await enteredItem2;

    // rec-1 failed transiently in pass 0 (status='queued', nextRetryAt in the future, in attemptedIds).
    // User explicitly retries rec-1 while rec-2 is still uploading.
    await controller.retryItem(SCOPE, 'rec-1');
    releaseItem2();

    const drainRes = await activeDrain;
    expect(drainRes.stoppedReason).toBe('completed');
    expect(drainRes.uploadedCount).toBe(2);
    expect(mediaAttempts[MEETING_ID]).toBe(2);
    expect(mediaAttempts[MEETING_ID_2]).toBe(1);
    expect(drainRes.items.every((i) => i.status === 'uploaded')).toBe(true);

    // Non-forced redrain during active drain does NOT redundantly re-attempt a transiently failed item still in backoff.
    const store2 = createMeetingRecordingQueueStore(memoryStore());
    const attempts2: Record<string, number> = {};
    let releaseSecond!: () => void;
    let notifySecond!: () => void;
    const enteredSecond = new Promise<void>((resolve) => {
      notifySecond = resolve;
    });
    await store2.save(SCOPE, [
      { ...storedItem(1, 'queued'), serverMeetingId: MEETING_ID },
      { ...storedItem(2, 'queued'), serverMeetingId: MEETING_ID_2 },
    ]);
    const controller2 = createMeetingRecordingController({
      store: store2,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID_3 }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-3.m4a': AUDIO_BYTES,
      }),
      deleteLocalFile: async () => undefined,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID}/media`) {
          attempts2[MEETING_ID] = (attempts2[MEETING_ID] ?? 0) + 1;
          throw new TypeError('Still offline');
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID_2}/media`) {
          attempts2[MEETING_ID_2] = (attempts2[MEETING_ID_2] ?? 0) + 1;
          notifySecond();
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          return jsonResponse(200, { fileId: FILE_ID });
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID_3}/media`) {
          attempts2[MEETING_ID_3] = (attempts2[MEETING_ID_3] ?? 0) + 1;
          return jsonResponse(200, { fileId: FILE_ID });
        }
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const drain2 = controller2.drain(SCOPE);
    await enteredSecond;
    // Queue a new item (non-forced autoDrain) while pass 0 is active.
    await controller2.enqueue(
      SCOPE,
      {
        ...NEW_RECORDING,
        asset: { ...NEW_RECORDING.asset, uri: 'file:///var/mobile/meeting-3.m4a' },
      },
      { autoDrain: true },
    );
    releaseSecond();
    const drain2Res = await drain2;
    expect(drain2Res.uploadedCount).toBe(2);
    expect(attempts2[MEETING_ID]).toBe(1);
    expect(attempts2[MEETING_ID_2]).toBe(1);
    expect(attempts2[MEETING_ID_3]).toBe(1);
  });

  it('preserves pendingRedrain queued during pass 3 and chains a follow-up drain via .then()', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    const meetingIds = [
      '00000000-0000-4000-8000-000000000711',
      '00000000-0000-4000-8000-000000000712',
      '00000000-0000-4000-8000-000000000713',
      '00000000-0000-4000-8000-000000000714',
    ] as const;
    const uploadedOrder: string[] = [];

    const releaseCallbacks: Array<() => void> = [];
    const notifyCallbacks: Array<() => void> = [];
    const enteredPromises: Array<Promise<void>> = [];
    const holdPromises: Array<Promise<void>> = [];
    for (let i = 0; i < 3; i += 1) {
      let notify!: () => void;
      let release!: () => void;
      enteredPromises.push(
        new Promise<void>((resolve) => {
          notify = resolve;
        }),
      );
      holdPromises.push(
        new Promise<void>((resolve) => {
          release = resolve;
        }),
      );
      notifyCallbacks.push(notify);
      releaseCallbacks.push(release);
    }

    await store.save(SCOPE, [{ ...storedItem(1, 'queued'), serverMeetingId: meetingIds[0] }]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: meetingIds[0] }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({
        'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-3.m4a': AUDIO_BYTES,
        'file:///var/mobile/meeting-4.m4a': AUDIO_BYTES,
      }),
      deleteLocalFile: async () => undefined,
      fetchFn: async (input) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        const idx = meetingIds.findIndex((id) => url === `${SERVER}/api/meetings/${id}/media`);
        if (idx >= 0) {
          const meetingId = meetingIds[idx];
          if (meetingId) uploadedOrder.push(meetingId);
          if (idx < 3) {
            notifyCallbacks[idx]?.();
            await holdPromises[idx];
          }
          return jsonResponse(200, { fileId: FILE_ID });
        }
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    // Pass 1 (index 0): rec-1 starts uploading.
    const initialDrain = controller.drain(SCOPE);
    await enteredPromises[0];
    // Queue rec-2 during pass 1 -> triggers pass 2 inside drainInternal.
    await store.update(SCOPE, (cur) => ({
      items: [...cur, { ...storedItem(2, 'queued'), serverMeetingId: meetingIds[1] }],
      write: true,
      result: undefined,
    }));
    const redrain2 = controller.drain(SCOPE);
    releaseCallbacks[0]?.();

    // Pass 2 (index 1): rec-2 starts uploading.
    await enteredPromises[1];
    // Queue rec-3 during pass 2 -> triggers pass 3 (MAX_DRAIN_PASSES) inside drainInternal.
    await store.update(SCOPE, (cur) => ({
      items: [...cur, { ...storedItem(3, 'queued'), serverMeetingId: meetingIds[2] }],
      write: true,
      result: undefined,
    }));
    const redrain3 = controller.drain(SCOPE);
    releaseCallbacks[1]?.();

    // Pass 3 (index 2): rec-3 starts uploading.
    await enteredPromises[2];
    // Queue rec-4 during pass 3 -> exceeds MAX_DRAIN_PASSES, MUST stay in pendingRedrain and chain via .then().
    await store.update(SCOPE, (cur) => ({
      items: [...cur, { ...storedItem(4, 'queued'), serverMeetingId: meetingIds[3] }],
      write: true,
      result: undefined,
    }));
    const redrain4 = controller.drain(SCOPE, { force: true });
    releaseCallbacks[2]?.();

    const [res1, res2, res3, res4] = await Promise.all([initialDrain, redrain2, redrain3, redrain4]);
    expect(res1.stoppedReason).toBe('completed');
    expect(res2.stoppedReason).toBe('completed');
    expect(res3.stoppedReason).toBe('completed');
    expect(res4.stoppedReason).toBe('completed');
    expect(uploadedOrder).toEqual([...meetingIds]);
    const finalItems = await store.load(SCOPE);
    expect(finalItems).toHaveLength(4);
    expect(finalItems.every((i) => i.status === 'uploaded')).toBe(true);
  });

  it('clearAll() resolves store.clear() before deleting local files, and skips file deletion if store.clear() rejects', async () => {
    const store = createMeetingRecordingQueueStore(memoryStore());
    const otherScope: MeetingRecordingScope = {
      ...SCOPE,
      orgId: '22222222-2222-4222-8222-222222222222',
      orgSlug: 'other-org',
    };
    await store.save(SCOPE, [storedItem(1, 'queued')]);
    await store.save(otherScope, [storedItem(2, 'failed')]);

    const events: string[] = [];
    const origClear = store.clear.bind(store);
    const epochBeforeClear = store.epoch();
    let epochSeenByDelete: number | null = null;
    store.clear = async () => {
      await origClear();
      events.push('store.clear');
    };

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort(),
      deleteLocalFile: async (uri) => {
        epochSeenByDelete = store.epoch();
        events.push(`delete:${uri}`);
      },
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    await controller.clearAll();
    expect(events[0]).toBe('store.clear');
    expect(events.slice(1).sort()).toEqual([
      'delete:file:///var/mobile/meeting-1.m4a',
      'delete:file:///var/mobile/meeting-2.m4a',
    ]);
    expect(epochSeenByDelete).toBeGreaterThan(epochBeforeClear);

    // If store.clear() rejects, local audio files must NOT be deleted and listeners must NOT fire.
    const storeFail = createMeetingRecordingQueueStore(memoryStore());
    await storeFail.save(SCOPE, [storedItem(3, 'queued')]);
    storeFail.clear = async () => {
      throw new Error('Keychain locked');
    };
    const deletedOnFailure: string[] = [];
    let emitted = 0;
    const failController = createMeetingRecordingController({
      store: storeFail,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort(),
      deleteLocalFile: async (uri) => {
        deletedOnFailure.push(uri);
      },
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const unsub = failController.subscribe(() => {
      emitted += 1;
    });

    await expect(failController.clearAll()).rejects.toThrow('Keychain locked');
    expect(deletedOnFailure).toEqual([]);
    expect(emitted).toBe(0);
    expect(await storeFail.load(SCOPE)).toHaveLength(1);
    unsub();
  });

  it('breaks NOTES_APPEND_UNAVAILABLE retry loop on explicit retry for COMMAND_NOT_FOUND, without masking NOT_FOUND or MEETING_NOT_FOUND', async () => {
    clearCaptureConfigCache();
    const store = createMeetingRecordingQueueStore(memoryStore());
    let mediaCalls = 0;
    let notesAppendCalls = 0;

    await store.save(SCOPE, [
      {
        ...storedItem(1, 'queued'),
        serverMeetingId: MEETING_ID,
        pendingNotes: [{ elapsedSeconds: 15, text: 'Ghi chú khi server cũ' }],
      },
    ]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async () => {
              notesAppendCalls += 1;
              throw Object.assign(new Error('Unknown command'), { code: 'COMMAND_NOT_FOUND', status: 404 });
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn: async (input) => {
        if (String(input).endsWith('/api/config')) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: true });
        }
        mediaCalls += 1;
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    // Initial drain fails visibly with NOTES_APPEND_UNAVAILABLE while preserving notes.
    const first = await controller.drain(SCOPE);
    expect(first.failedCount).toBe(1);
    expect(mediaCalls).toBe(0);
    expect(notesAppendCalls).toBe(1);
    expect(first.items[0]).toMatchObject({
      status: 'failed',
      retryable: true,
      lastErrorCode: 'NOTES_APPEND_UNAVAILABLE',
      pendingNotes: [{ elapsedSeconds: 15, text: 'Ghi chú khi server cũ' }],
    });

    // Explicit retry skips the unavailable notesAppend step so audio upload succeeds without looping forever,
    // while keeping pendingNotes + notesFlushSkipped intact so user notes are never silently lost.
    const retried = await controller.retryItem(SCOPE, 'rec-1', { isOffline: true });
    expect(retried[0]?.status).toBe('queued');
    expect(retried[0]?.notesFlushSkipped).toBe(true);
    expect(retried[0]?.pendingNotes).toEqual([{ elapsedSeconds: 15, text: 'Ghi chú khi server cũ' }]);

    const second = await controller.drain(SCOPE, { force: true });
    expect(second.uploadedCount).toBe(1);
    expect(mediaCalls).toBe(1);
    expect(notesAppendCalls).toBe(1);
    expect(second.items[0]?.status).toBe('uploaded');
    expect(second.items[0]?.serverFileId).toBe(FILE_ID);
    expect(second.items[0]?.notesFlushSkipped).toBe(true);
    expect(second.items[0]?.pendingNotes).toEqual([{ elapsedSeconds: 15, text: 'Ghi chú khi server cũ' }]);

    // Genuine MEETING_NOT_FOUND on notesAppend triggers startOver on retry while preserving pendingNotes.
    const storeMissing = createMeetingRecordingQueueStore(memoryStore());
    let createdCount = 0;
    let appendedOnNewMeeting = 0;
    await storeMissing.save(SCOPE, [
      {
        ...storedItem(2, 'queued'),
        serverMeetingId: MEETING_ID,
        createKey: '11111111-1111-4111-8111-111111111111',
        pendingNotes: [{ elapsedSeconds: 20, text: 'Giữ lại ghi chú' }],
      },
    ]);
    const missingController = createMeetingRecordingController({
      store: storeMissing,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createdCount += 1;
              return { meetingId: MEETING_ID_2 };
            },
            notesAppend: async (payload: Record<string, unknown>) => {
              if (payload['meetingId'] === MEETING_ID) {
                throw Object.assign(new Error('Meeting deleted'), { code: 'MEETING_NOT_FOUND', status: 404 });
              }
              appendedOnNewMeeting += 1;
              return { meetingId: MEETING_ID_2, saved: true as const, updatedAt: '2026-12-01T08:00:00.000Z' };
            },
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES }),
      deleteLocalFile: async () => undefined,
      fetchFn: scriptedFetch({
        [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
        [`${SERVER}/api/meetings/${MEETING_ID_2}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
      }).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const missingDrain = await missingController.drain(SCOPE);
    expect(missingDrain.items[0]).toMatchObject({
      status: 'failed',
      retryable: true,
      lastErrorCode: 'MEETING_NOT_FOUND',
      pendingNotes: [{ elapsedSeconds: 20, text: 'Giữ lại ghi chú' }],
    });
    const retriedMissing = await missingController.retryItem(SCOPE, 'rec-2', { isOffline: true });
    expect(retriedMissing[0]?.serverMeetingId).toBeNull();
    expect(retriedMissing[0]?.pendingNotes).toEqual([{ elapsedSeconds: 20, text: 'Giữ lại ghi chú' }]);
    const recoveredMissing = await missingController.drain(SCOPE, { force: true });
    expect(recoveredMissing.uploadedCount).toBe(1);
    expect(createdCount).toBe(1);
    expect(appendedOnNewMeeting).toBe(1);
  });

  it('isolates local persistence callback errors from RPC classification so succeeded RPCs are never marked permanent REFUSED', async () => {
    clearCaptureConfigCache();
    const AGENDA_ID = '33333333-3333-4333-8333-333333333333';
    let createCalls = 0;
    const appendedNotes: Array<Record<string, unknown>> = [];
    let linkCalls = 0;

    // Direct uploadMeetingRecordingToServer test: every local persistence callback rejects, yet RPCs succeed cleanly.
    const directOutcome = await uploadMeetingRecordingToServer(
      {
        createClient: () =>
          ({
            meetings: {
              create: async () => {
                createCalls += 1;
                return { meetingId: MEETING_ID };
              },
              notesAppend: async (payload: Record<string, unknown>) => {
                appendedNotes.push(payload);
                return { meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-01T08:00:00.000Z' };
              },
              agenda: {
                link: async () => {
                  linkCalls += 1;
                  return { linked: true };
                },
              },
            },
          }) as unknown as LudyClient,
        fetchFn: scriptedFetch({
          [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
          [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [jsonResponse(200, { fileId: FILE_ID })],
        }).fn,
        getAccessToken: async () => 'token-valid',
        blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-1.m4a': AUDIO_BYTES }),
        now: () => 1_764_700_000_000,
      },
      {
        scope: SCOPE,
        item: {
          ...storedItem(1, 'queued'),
          agendaId: AGENDA_ID,
          pendingNotes: [
            { elapsedSeconds: 5, text: 'Ghi chú 1' },
            { elapsedSeconds: 18, text: 'Ghi chú 2' },
          ],
        },
        memoryBytes: null,
        onMeetingCreated: async () => {
          throw new Error('Keychain write glitch on create');
        },
        onPendingNoteFlushed: async () => {
          throw new Error('Keychain write glitch on note');
        },
        onMediaUploaded: async () => {
          throw new Error('Keychain write glitch on media');
        },
        onAgendaLinked: async () => {
          throw new Error('Keychain write glitch on agenda');
        },
      },
    );

    expect(directOutcome).toEqual({ ok: true, meetingId: MEETING_ID, fileId: FILE_ID });
    expect(createCalls).toBe(1);
    expect(appendedNotes).toEqual([
      { meetingId: MEETING_ID, elapsedSeconds: 5, text: 'Ghi chú 1' },
      { meetingId: MEETING_ID, elapsedSeconds: 18, text: 'Ghi chú 2' },
    ]);
    expect(linkCalls).toBe(1);

    // Controller drain test: store.update throws during onMeetingCreated and onPendingNoteFlushed checkpoints,
    // followed by a transient media failure -> item stays queued/retryable (never permanent REFUSED).
    const store = createMeetingRecordingQueueStore(memoryStore());
    await store.save(SCOPE, [
      {
        ...storedItem(2, 'queued'),
        pendingNotes: [{ elapsedSeconds: 10, text: 'Ghi chú quan trọng' }],
      },
    ]);
    const origUpdate = store.update;
    let updateCallIndex = 0;
    store.update = async <R = void>(
      scope: MeetingRecordingScope,
      updater: (current: QueuedMeetingRecording[]) => { items: QueuedMeetingRecording[]; write: boolean; result: R },
      opts?: RecordingQueueWriteOptions,
    ) => {
      updateCallIndex += 1;
      // Call 1: mark uploading; Call 2: onMeetingCreated; Call 3: onPendingNoteFlushed; Call 4: applyRes.
      if (updateCallIndex === 2 || updateCallIndex === 3) {
        throw new Error('Transient local keystore I/O error');
      }
      return origUpdate<R>(scope, updater, opts);
    };

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => ({ meetingId: MEETING_ID }),
            notesAppend: async () => ({ meetingId: MEETING_ID, saved: true as const, updatedAt: '2026-12-01T08:00:00.000Z' }),
          },
        }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES }),
      fetchFn: scriptedFetch({
        [`${SERVER}/api/config`]: [jsonResponse(200, { uploads: 'direct', aiEnabled: true })],
        [`${SERVER}/api/meetings/${MEETING_ID}/media`]: [new TypeError('Temporary network drop')],
      }).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    const drainRes = await controller.drain(SCOPE);
    expect(drainRes.failedCount).toBe(0);
    expect(drainRes.items[0]).toMatchObject({
      status: 'queued',
      retryable: true,
      lastErrorCode: 'NETWORK_ERROR',
    });
    expect(drainRes.items[0]?.lastErrorCode).not.toBe('REFUSED');
  });

  it('persists mediaUploaded after 409 MEDIA_ALREADY_RECORDED (fileId: null) so linkAgenda retry skips re-reading and re-uploading audio', async () => {
    clearCaptureConfigCache();
    const AGENDA_ID = '33333333-3333-4333-8333-333333333333';
    const store = createMeetingRecordingQueueStore(memoryStore());
    let readBytesCalls = 0;
    let createCalls = 0;
    let mediaCalls = 0;
    let linkAttempt = 0;
    const linkPayloads: Array<Record<string, unknown>> = [];
    const deletedUris: string[] = [];

    await store.save(SCOPE, [
      {
        ...storedItem(1, 'queued'),
        agendaId: AGENDA_ID,
      },
    ]);

    const controller = createMeetingRecordingController({
      store,
      crypto: nodeCrypto,
      createClient: () =>
        ({
          meetings: {
            create: async () => {
              createCalls += 1;
              return { meetingId: MEETING_ID };
            },
            agenda: {
              link: async (payload: Record<string, unknown>) => {
                linkAttempt += 1;
                if (linkAttempt === 1) {
                  throw Object.assign(new Error('Temporarily unavailable'), { code: 'SERVICE_UNAVAILABLE', status: 503 });
                }
                linkPayloads.push(payload);
                return payload;
              },
            },
          },
        }) as unknown as LudyClient,
      blobPort: {
        async readBytes() {
          readBytesCalls += 1;
          return AUDIO_BYTES;
        },
      },
      deleteLocalFile: async (uri) => {
        deletedUris.push(uri);
      },
      fetchFn: async (input) => {
        const url = String(input);
        if (url === `${SERVER}/api/config`) {
          return jsonResponse(200, { uploads: 'direct', aiEnabled: false });
        }
        if (url === `${SERVER}/api/meetings/${MEETING_ID}/media`) {
          mediaCalls += 1;
          return jsonResponse(409, { code: 'MEDIA_ALREADY_RECORDED', detail: 'Already uploaded' });
        }
        return jsonResponse(200, { fileId: FILE_ID });
      },
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });

    // Pass 1: meetings.create -> 409 MEDIA_ALREADY_RECORDED (fileId: null) -> linkAgenda 503 transient failure.
    const drain1 = await controller.drain(SCOPE);
    expect(drain1.uploadedCount).toBe(0);
    expect(createCalls).toBe(1);
    expect(readBytesCalls).toBe(1);
    expect(mediaCalls).toBe(1);
    expect(drain1.items[0]).toMatchObject({
      status: 'queued',
      serverMeetingId: MEETING_ID,
      serverFileId: null,
      mediaUploaded: true,
      agendaId: AGENDA_ID,
    });

    // Pass 2 (forced retry): skips meetings.create, skips readBytes, skips /media upload, calls ONLY linkAgenda.
    const drain2 = await controller.drain(SCOPE, { force: true });
    expect(drain2.uploadedCount).toBe(1);
    expect(createCalls).toBe(1);
    expect(readBytesCalls).toBe(1);
    expect(mediaCalls).toBe(1);
    expect(linkPayloads).toEqual([{ agendaId: AGENDA_ID, meetingId: MEETING_ID }]);
    expect(drain2.items[0]).toMatchObject({
      status: 'uploaded',
      serverMeetingId: MEETING_ID,
      serverFileId: null,
    });
    expect(drain2.items[0]?.mediaUploaded).toBeUndefined();
    expect(drain2.items[0]?.agendaId).toBeUndefined();
    expect(deletedUris).toEqual(['file:///var/mobile/meeting-1.m4a']);

    // If linkAgenda returns MEETING_NOT_FOUND after 409 MEDIA_ALREADY_RECORDED, retryItem clears mediaUploaded so the fresh meeting uploads audio.
    const storeGone = createMeetingRecordingQueueStore(memoryStore());
    await storeGone.save(SCOPE, [
      {
        ...storedItem(2, 'failed'),
        status: 'failed',
        retryable: true,
        lastErrorCode: 'MEETING_NOT_FOUND',
        serverMeetingId: MEETING_ID,
        serverFileId: null,
        mediaUploaded: true,
        agendaId: AGENDA_ID,
      },
    ]);
    const goneController = createMeetingRecordingController({
      store: storeGone,
      crypto: nodeCrypto,
      createClient: () => ({ meetings: { create: async () => ({ meetingId: MEETING_ID_2 }) } }) as unknown as LudyClient,
      blobPort: fakeBlobPort({ 'file:///var/mobile/meeting-2.m4a': AUDIO_BYTES }),
      fetchFn: scriptedFetch({}).fn,
      getAccessToken: async () => 'token-valid',
      now: () => 1_764_700_000_000,
    });
    const resetItems = await goneController.retryItem(SCOPE, 'rec-2', { isOffline: true });
    expect(resetItems[0]?.serverMeetingId).toBeNull();
    expect(resetItems[0]?.serverFileId).toBeNull();
    expect(resetItems[0]?.mediaUploaded).toBeUndefined();
  });
});
