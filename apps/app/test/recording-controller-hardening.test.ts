// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for recording-controller.ts and recording-indicator.ts (#11113):
// abortStart microtask mic leak after prepareCapture resolves ready, fault-isolated recording-indicator
// subscriber notifications, dead-track start detection, guarded MediaRecorder.isTypeSupported,
// and bounded IndexedDB pending drain in onStopped().
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureDeps, CaptureRecorder, CaptureResult, CaptureStream, ChunkStore, RecordingMeta } from '@ludy/meeting-recorder';

const api = vi.hoisted(() => ({
  create: vi.fn(async (..._args: unknown[]) => ({ meetingId: 'm1' })),
  heartbeat: vi.fn(async (..._args: unknown[]) => ({ open: true })),
  linkAdd: vi.fn(async (..._args: unknown[]) => ({})),
  agendaLink: vi.fn(async (..._args: unknown[]) => ({})),
  upload: vi.fn(async (..._args: unknown[]) => undefined),
  sendLiveChunk: vi.fn(async (..._args: unknown[]) => ({ ok: true })),
  invalidate: vi.fn(async () => undefined),
}));

const hooks = vi.hoisted(() => ({
  onPrepareReady: null as null | (() => void),
}));

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...actual,
    prepareCapture: async <S extends CaptureStream, R extends CaptureRecorder>(deps: CaptureDeps<S, R>): Promise<CaptureResult<S, R>> => {
      const result = await actual.prepareCapture(deps);
      if (result.status === 'ready') hooks.onPrepareReady?.();
      return result;
    },
  };
});

vi.mock('../src/lib/api.ts', () => ({
  orpc: {
    meetings: {
      key: () => ['meetings'],
      consentPolicy: { key: () => ['meetings', 'consentPolicy'] },
      create: { call: api.create },
      captureHeartbeat: { call: api.heartbeat },
      links: { add: { call: api.linkAdd } },
      agenda: { link: { call: api.agendaLink } },
    },
  },
  queryClient: { invalidateQueries: api.invalidate },
  errorMessage: (e: unknown) => String(e),
  uploadMeetingMedia: api.upload,
  sendLiveChunk: api.sendLiveChunk,
}));

const toasts = vi.hoisted(() => [] as Array<{ message: string; tone: string }>);
vi.mock('../src/lib/toast.ts', () => ({ toast: (message: string, tone: string) => void toasts.push({ message, tone }) }));

const {
  getRecorderSnapshot,
  isOwnRecording,
  resetRecorderForTests,
  setRecorderNavigator,
  setRecorderTranslator,
  startRecording,
  stop,
  stopAndSave,
  subscribeRecorder,
} = await import('../src/lib/recording-controller.ts');

const { getLocalRecording, setLocalRecording, subscribeLocalRecording } = await import('../src/lib/recording-indicator.ts');

function memoryStore(): ChunkStore {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  return {
    put: (m) => Promise.resolve(void metas.set(m.id, m)),
    append: (id, seq, chunk) => Promise.resolve(void chunks.set(id, Object.assign([...(chunks.get(id) ?? [])], { [seq]: chunk }))),
    list: (scope) => Promise.resolve([...metas.values()].filter((m) => m.scope === scope)),
    chunks: (id) => Promise.resolve(chunks.get(id) ?? []),
    remove: (id) => Promise.resolve(void (metas.delete(id), chunks.delete(id))),
  };
}

class FakeRecorder {
  static last: FakeRecorder | null = null;
  static instances: FakeRecorder[] = [];
  static startCount = 0;
  static lastOptions: MediaRecorderOptions | undefined = undefined;
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  static isTypeSupported = () => true;
  constructor(_stream: unknown, options?: MediaRecorderOptions) {
    FakeRecorder.last = this;
    FakeRecorder.instances.push(this);
    FakeRecorder.lastOptions = options;
  }
  start() {
    FakeRecorder.startCount += 1;
    this.state = 'recording';
  }
  pause() {
    this.state = 'paused';
  }
  resume() {
    this.state = 'recording';
  }
  requestData() {}
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['audio']) });
    queueMicrotask(() => this.onstop?.());
  }
}

interface FakeTrack extends EventTarget {
  readyState: 'live' | 'ended';
  stopped: boolean;
  stop(): void;
}

function makeTrack(readyState: 'live' | 'ended' = 'live', throwOnStop = false): FakeTrack {
  return Object.assign(new EventTarget(), {
    readyState,
    stopped: false,
    stop() {
      this.stopped = true;
      if (throwOnStop) throw new Error('track stop failed');
    },
  });
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const settle = async () => {
  await vi.advanceTimersByTimeAsync(0);
  await flush();
};

const windowEvents = new EventTarget();

const input = (store: ChunkStore, withVideo = false) => ({
  store,
  scope: 'acme:u1',
  slug: 'acme',
  title: 'Hop nhom',
  language: 'vi' as const,
  visibility: 'attendees' as const,
  summaryTemplate: 'general' as const,
  withVideo,
  liveNotes: false,
  consentMethod: 'in_invite' as const,
  prefill: {},
});

let defaultTrack: FakeTrack;

beforeEach(() => {
  vi.useFakeTimers();
  defaultTrack = makeTrack('live');
  vi.stubGlobal('window', Object.assign(windowEvents, { location: { pathname: '/acme/meetings/record' } }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => ({
        getTracks: () => [defaultTrack],
        getAudioTracks: () => [defaultTrack],
      }),
    },
  });
  FakeRecorder.last = null;
  FakeRecorder.instances = [];
  FakeRecorder.startCount = 0;
  FakeRecorder.lastOptions = undefined;
  hooks.onPrepareReady = null;
  toasts.length = 0;
  api.upload.mockClear();
  api.sendLiveChunk.mockClear();
  api.heartbeat.mockClear();
  api.heartbeat.mockClear();
  api.linkAdd.mockClear();
  api.agendaLink.mockClear();
  api.invalidate.mockClear();
  api.create.mockClear();
});

afterEach(() => {
  hooks.onPrepareReady = null;
  resetRecorderForTests();
  setLocalRecording(null);
  setRecorderNavigator(null);
  setRecorderTranslator((key) => key);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('recording-controller & recording-indicator hardening (#11113)', () => {
  describe('abortStart microtask race after prepareCapture resolves ready', () => {
    it('releases all tracks and wakeLock, frees capture, removes empty IDB record, transitions to idle, and never calls recorder.start', async () => {
      const store = memoryStore();
      const createdIds: string[] = [];
      const trackedStore: ChunkStore = {
        ...store,
        put: async (meta) => {
          createdIds.push(meta.id);
          return store.put(meta);
        },
      };
      const track1 = makeTrack('live', true);
      const track2 = makeTrack('live');
      const lock = { released: false, release: vi.fn(async () => void (lock.released = true)) };
      vi.stubGlobal('navigator', {
        wakeLock: { request: async () => lock },
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [track1, track2],
            getAudioTracks: () => [track1],
          }),
        },
      });

      let leaving: Promise<void> | null = null;
      hooks.onPrepareReady = () => {
        leaving = stopAndSave({ quiet: true });
      };

      await startRecording(input(trackedStore));
      expect(leaving).not.toBeNull();
      // stopAndSave resolves immediately without waiting for the 60s SAVE_WAIT_MS timeout.
      await expect(leaving).resolves.toBeUndefined();

      expect(FakeRecorder.startCount).toBe(0);
      expect(track1.stopped).toBe(true);
      expect(track2.stopped).toBe(true);
      expect(lock.released).toBe(true);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });
      expect(createdIds).toHaveLength(1);
      expect(await store.list('acme:u1')).toHaveLength(0);
      expect(isOwnRecording(createdIds[0]!)).toBe(false);
      expect(getRecorderSnapshot()).toMatchObject({ phase: 'idle', slug: null, meetingId: null, stream: null, context: null, error: null });
      expect(getLocalRecording()).toBeNull();

      // Cached meeting state and quiet flag were cleared: a fresh start creates a new meeting and announces on stop.
      hooks.onPrepareReady = null;
      const freshTrack = makeTrack('live');
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [freshTrack],
            getAudioTracks: () => [freshTrack],
          }),
        },
      });
      await startRecording(input(store));
      expect(api.create).toHaveBeenCalledTimes(2);
      expect(FakeRecorder.startCount).toBe(1);
      stop();
      await settle();
      expect(toasts.at(-1)?.tone).toBe('success');
      expect(getRecorderSnapshot().phase).toBe('idle');
    });

    it('still returns to idle and resolves stopAndSave when store.remove rejects during abortStart cleanup', async () => {
      const base = memoryStore();
      const failingRemoveStore: ChunkStore = {
        ...base,
        remove: vi.fn(async () => Promise.reject(new Error('idb locked'))),
      };
      const track = makeTrack('live');
      const lock = { released: false, release: vi.fn(async () => Promise.reject(new Error('wakeLock release failed'))) };
      vi.stubGlobal('navigator', {
        wakeLock: { request: async () => lock },
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [track],
            getAudioTracks: () => [track],
          }),
        },
      });

      let leaving: Promise<void> | null = null;
      hooks.onPrepareReady = () => {
        leaving = stopAndSave({ quiet: true });
      };

      await startRecording(input(failingRemoveStore));
      await expect(leaving).resolves.toBeUndefined();
      expect(FakeRecorder.startCount).toBe(0);
      expect(track.stopped).toBe(true);
      expect(lock.release).toHaveBeenCalledTimes(1);
      expect(getRecorderSnapshot().phase).toBe('idle');
    });
  });

  describe('fault-isolated recording-indicator.ts notifications', () => {
    it('snapshots listeners, isolates throwing subscribers, and validates typeof listener === "function"', () => {
      const seen: string[] = [];
      let offSecond: () => void = () => undefined;

      const offInvalidNull = subscribeLocalRecording(null as unknown as () => void);
      const offInvalidObj = subscribeLocalRecording({} as unknown as () => void);
      expect(() => offInvalidNull()).not.toThrow();
      expect(() => offInvalidObj()).not.toThrow();

      const offThrowing = subscribeLocalRecording(() => {
        seen.push('bad');
        throw new Error('broken chip subscriber');
      });
      const offUnsubscriber = subscribeLocalRecording(() => {
        seen.push('unsubscriber');
        offSecond();
        // A listener added mid-broadcast must not fire in the current snapshot pass.
        const offLate = subscribeLocalRecording(() => {
          seen.push('late');
        });
        cleanupLate = offLate;
      });
      let cleanupLate: () => void = () => undefined;
      offSecond = subscribeLocalRecording(() => {
        seen.push('removed-mid-flight');
      });
      const offSurvivor = subscribeLocalRecording(() => {
        seen.push(`survivor:${getLocalRecording()?.meetingId ?? 'null'}`);
      });

      try {
        expect(() =>
          setLocalRecording({
            meetingId: 'm-ind',
            title: 'Hop',
            paused: false,
            elapsedMs: () => 1000,
          }),
        ).not.toThrow();
        expect(seen).toEqual(['bad', 'unsubscriber', 'survivor:m-ind']);
        // On the next notification, the late subscriber fires.
        setLocalRecording(null);
        expect(seen).toContain('late');
        expect(seen).toContain('survivor:null');
        expect(seen).not.toContain('removed-mid-flight');
      } finally {
        offThrowing();
        offUnsubscriber();
        offSecond();
        offSurvivor();
        cleanupLate();
      }
    });

    it('keeps syncSideEffects() timers and beforeunload listeners intact even when an indicator subscriber throws', async () => {
      const offBad = subscribeLocalRecording(() => {
        throw new Error('indicator UI crash');
      });
      const askedBeforeUnload = () => {
        const event = new Event('beforeunload', { cancelable: true });
        windowEvents.dispatchEvent(event);
        return event.defaultPrevented;
      };
      try {
        expect(askedBeforeUnload()).toBe(false);
        await startRecording(input(memoryStore()));
        expect(getRecorderSnapshot().phase).toBe('recording');
        // syncSideEffects() must still have registered beforeunload after setLocalRecording().
        expect(askedBeforeUnload()).toBe(true);
        stop();
        await settle();
        expect(getRecorderSnapshot().phase).toBe('idle');
        // syncSideEffects() must still have removed beforeunload after setLocalRecording(null).
        expect(askedBeforeUnload()).toBe(false);
      } finally {
        offBad();
      }
    });

    it('ignores non-function subscribers passed to subscribeRecorder', async () => {
      const offInvalid = subscribeRecorder(undefined as unknown as () => void);
      expect(() => offInvalid()).not.toThrow();
      await startRecording(input(memoryStore()));
      expect(getRecorderSnapshot().phase).toBe('recording');
    });
  });

  describe('dead-track start detection', () => {
    it('detects all tracks already ended before recorder.start(), cleans up, and stops with stopReason.mic_lost', async () => {
      const store = memoryStore();
      const createdIds: string[] = [];
      const trackedStore: ChunkStore = {
        ...store,
        put: async (meta) => {
          createdIds.push(meta.id);
          return store.put(meta);
        },
      };
      const deadAudio = makeTrack('ended');
      const deadVideo = makeTrack('ended');
      const lock = { released: false, release: vi.fn(async () => void (lock.released = true)) };
      vi.stubGlobal('navigator', {
        wakeLock: { request: async () => lock },
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [deadAudio, deadVideo],
            getAudioTracks: () => [deadAudio],
          }),
        },
      });

      await startRecording(input(trackedStore, true));

      expect(FakeRecorder.startCount).toBe(0);
      expect(deadAudio.stopped).toBe(true);
      expect(deadVideo.stopped).toBe(true);
      expect(lock.released).toBe(true);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenLastCalledWith({ meetingId: 'm1', end: true });
      expect(api.upload).not.toHaveBeenCalled();
      expect(createdIds).toHaveLength(1);
      expect(await store.list('acme:u1')).toHaveLength(0);
      expect(isOwnRecording(createdIds[0]!)).toBe(false);
      expect(getRecorderSnapshot()).toMatchObject({
        phase: 'idle',
        slug: null,
        meetingId: null,
        stream: null,
        context: null,
        error: 'stopReason.mic_lost',
      });
      expect(getLocalRecording()).toBeNull();

      // A retry with a live track creates a fresh capture and starts cleanly.
      const liveAudio = makeTrack('live');
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [liveAudio],
            getAudioTracks: () => [liveAudio],
          }),
        },
      });
      await startRecording(input(store, false));
      expect(api.create).toHaveBeenCalledTimes(2);
      expect(FakeRecorder.startCount).toBe(1);
      expect(getRecorderSnapshot().phase).toBe('recording');
    });

    it('proceeds normally when at least one track is still live at start time', async () => {
      const liveAudio = makeTrack('live');
      const endedVideo = makeTrack('ended');
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [liveAudio, endedVideo],
            getAudioTracks: () => [liveAudio],
          }),
        },
      });

      await startRecording(input(memoryStore(), true));
      expect(FakeRecorder.startCount).toBe(1);
      expect(getRecorderSnapshot().phase).toBe('recording');
      expect(getRecorderSnapshot().error).toBeNull();
    });
  });

  describe('guarded MediaRecorder.isTypeSupported', () => {
    it('starts cleanly when MediaRecorder.isTypeSupported is missing', async () => {
      class NoIsTypeSupportedRecorder extends FakeRecorder {
        static override isTypeSupported = undefined as unknown as () => boolean;
      }
      vi.stubGlobal('MediaRecorder', NoIsTypeSupportedRecorder);

      await startRecording(input(memoryStore()));
      expect(FakeRecorder.startCount).toBe(1);
      expect(FakeRecorder.lastOptions).toEqual({ audioBitsPerSecond: 64_000 });
      expect(getRecorderSnapshot().phase).toBe('recording');

      stop();
      await settle();
      expect(api.upload).toHaveBeenCalledTimes(1);
      expect(getRecorderSnapshot().phase).toBe('idle');
    });

    it('starts cleanly when MediaRecorder.isTypeSupported throws synchronously', async () => {
      class ThrowingIsTypeSupportedRecorder extends FakeRecorder {
        override mimeType = '';
        static override isTypeSupported = () => {
          throw new Error('codec probe unavailable');
        };
      }
      vi.stubGlobal('MediaRecorder', ThrowingIsTypeSupportedRecorder);

      const store = memoryStore();
      await startRecording(input(store, true));
      expect(FakeRecorder.startCount).toBe(1);
      expect(FakeRecorder.lastOptions).toEqual({ audioBitsPerSecond: 64_000, videoBitsPerSecond: 1_500_000 });
      expect(getRecorderSnapshot().phase).toBe('recording');
      const saved = await store.list('acme:u1');
      expect(saved[0]?.mimeType).toBe('video/webm');

      stop();
      await settle();
      expect(api.upload).toHaveBeenCalledTimes(1);
      expect(getRecorderSnapshot().phase).toBe('idle');
    });
  });

  describe('bounded onStopped() IndexedDB drain', () => {
    it('times out a wedged IndexedDB chunk write so devices are released and saved chunks upload instead of trapping in uploading', async () => {
      const base = memoryStore();
      let appendCalls = 0;
      const wedgedStore: ChunkStore = {
        ...base,
        append: (id, seq, chunk) => {
          appendCalls += 1;
          if (appendCalls === 1) return base.append(id, seq, chunk);
          // Second chunk write hangs forever (wedged IDB transaction).
          return new Promise<void>(() => undefined);
        },
      };
      const lock = { released: false, release: vi.fn(async () => void (lock.released = true)) };
      vi.stubGlobal('navigator', {
        wakeLock: { request: async () => lock },
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [defaultTrack],
            getAudioTracks: () => [defaultTrack],
          }),
        },
      });

      await startRecording(input(wedgedStore));
      const recorder = FakeRecorder.last!;
      // First chunk persists cleanly.
      recorder.ondataavailable?.({ data: new Blob(['saved-chunk']) });
      await flush();
      // Second chunk wedges the IDB queue forever.
      recorder.ondataavailable?.({ data: new Blob(['wedged-chunk']) });
      await flush();

      stop();
      await settle();
      // Still draining before the finite timeout expires.
      expect(getRecorderSnapshot().phase).toBe('uploading');
      expect(api.upload).not.toHaveBeenCalled();

      // Advance past the bounded drain timeout (10s).
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();

      expect(defaultTrack.stopped).toBe(true);
      expect(lock.released).toBe(true);
      expect(api.upload).toHaveBeenCalledTimes(1);
      const uploadedFile = api.upload.mock.calls[0]?.[2] as File;
      expect(await uploadedFile.text()).toBe('saved-chunk');
      expect(toasts.at(-1)).toEqual({ message: 'record.uploadedPartial', tone: 'success' });
      expect(getRecorderSnapshot().phase).toBe('idle');
    });

    it('does not hang on markStopped("unknown") after a wedged drain on unexpected recorder error', async () => {
      const base = memoryStore();
      let appendCalls = 0;
      const wedgedStore: ChunkStore = {
        ...base,
        append: (id, seq, chunk) => {
          appendCalls += 1;
          if (appendCalls === 1) return base.append(id, seq, chunk);
          return new Promise<void>(() => undefined);
        },
      };

      await startRecording(input(wedgedStore));
      const recorder = FakeRecorder.last!;
      recorder.ondataavailable?.({ data: new Blob(['first']) });
      await flush();
      recorder.ondataavailable?.({ data: new Blob(['stuck']) });
      await flush();

      // Unexpected browser error (markStopped was never called by stop()).
      recorder.onerror?.(new Event('error'));
      await settle();
      expect(api.upload).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      await flush();

      expect(defaultTrack.stopped).toBe(true);
      expect(api.upload).toHaveBeenCalledTimes(1);
      expect(api.upload.mock.calls[0]?.[4]).toBe('unknown');
      expect(getRecorderSnapshot().phase).toBe('idle');
    });

    it('cleans up any resurrected tail-only IDB entry when a slow write settles after partial upload succeeded', async () => {
      const base = memoryStore();
      const createdIds: string[] = [];
      let appendCalls = 0;
      let removeCount = 0;
      let releaseSlowWrite: () => void = () => undefined;
      let resolveLateRemove: () => void = () => undefined;
      const lateRemoveDone = new Promise<void>((resolve) => {
        resolveLateRemove = resolve;
      });
      const slowStore: ChunkStore = {
        ...base,
        put: async (meta) => {
          if (!createdIds.includes(meta.id)) createdIds.push(meta.id);
          return base.put(meta);
        },
        append: async (id, seq, chunk) => {
          appendCalls += 1;
          if (appendCalls === 1) return base.append(id, seq, chunk);
          if (appendCalls === 2) {
            await new Promise<void>((resolve) => {
              releaseSlowWrite = resolve;
            });
          }
          return base.append(id, seq, chunk);
        },
        remove: async (id) => {
          await base.remove(id);
          removeCount += 1;
          if (removeCount >= 2) resolveLateRemove();
        },
      };

      await startRecording(input(slowStore));
      const recorder = FakeRecorder.last!;
      recorder.ondataavailable?.({ data: new Blob(['header-and-chunk-0']) });
      await flush();
      recorder.ondataavailable?.({ data: new Blob(['slow-chunk-1']) });
      await flush();

      stop();
      await settle();
      await vi.advanceTimersByTimeAsync(10_000);
      await flush();

      expect(api.upload).toHaveBeenCalledTimes(1);
      expect(getRecorderSnapshot().phase).toBe('idle');
      expect(removeCount).toBe(1);

      // Now the slow write finally resolves after uploadRecording already removed the entry.
      releaseSlowWrite();
      await lateRemoveDone;
      await flush();

      expect(removeCount).toBe(2);
      expect(createdIds).toHaveLength(1);
      expect(await base.list('acme:u1')).toHaveLength(0);
      expect(await base.chunks(createdIds[0]!)).toHaveLength(0);
      expect(isOwnRecording(createdIds[0]!)).toBe(false);
    });

    it('stopAndSave({ quiet: true, localOnly: true }) detaches beforeunload immediately, abandons live capture without authenticated network writes, and keeps chunks locally (#13315)', async () => {
      vi.stubGlobal(
        'MediaStream',
        class FakeMediaStream {
          readonly tracks: unknown[];
          constructor(tracks: unknown[] = []) {
            this.tracks = tracks;
          }
          getAudioTracks() {
            return this.tracks;
          }
          getTracks() {
            return this.tracks;
          }
        },
      );
      const base = memoryStore();
      let releaseFinalWrite: () => void = () => undefined;
      let appendCount = 0;
      const delayedStore: ChunkStore = {
        ...base,
        append: async (id, seq, chunk) => {
          appendCount += 1;
          if (appendCount === 2) {
            await new Promise<void>((resolve) => {
              releaseFinalWrite = resolve;
            });
          }
          return base.append(id, seq, chunk);
        },
      };

      await startRecording({ ...input(delayedStore), liveNotes: true });
      api.heartbeat.mockClear();
      api.sendLiveChunk.mockClear();
      api.upload.mockClear();

      // Both the main recorder and live-capture recorder were created.
      expect(FakeRecorder.instances.length).toBeGreaterThanOrEqual(2);
      const mainRecorder = FakeRecorder.instances[0]!;

      // While actively recording, beforeunload guard IS attached.
      const activeUnload = new Event('beforeunload', { cancelable: true });
      windowEvents.dispatchEvent(activeUnload);
      expect(activeUnload.defaultPrevented).toBe(true);

      mainRecorder.ondataavailable?.({ data: new Blob(['chunk-0']) });
      await flush();

      // Cross-tab account switch calls stopAndSave({ quiet: true, localOnly: true }):
      // beforeunload MUST be detached synchronously even while final IDB chunk write is still pending.
      const saveDone = stopAndSave({ quiet: true, localOnly: true });
      const switchUnload = new Event('beforeunload', { cancelable: true });
      windowEvents.dispatchEvent(switchUnload);
      expect(switchUnload.defaultPrevented).toBe(false);

      // Let FakeRecorder.stop() enqueue the final chunk write into delayedStore.append (appendCount === 2),
      // verify beforeunload stays detached while onStopped() is draining it, then release the write.
      await flush();
      expect(appendCount).toBe(2);
      const pendingUnload = new Event('beforeunload', { cancelable: true });
      windowEvents.dispatchEvent(pendingUnload);
      expect(pendingUnload.defaultPrevented).toBe(false);

      releaseFinalWrite();
      await settle();
      await saveDone;

      expect(getRecorderSnapshot().phase).toBe('idle');
      expect(api.heartbeat).not.toHaveBeenCalled();
      expect(api.sendLiveChunk).not.toHaveBeenCalled();
      expect(api.upload).not.toHaveBeenCalled();
      const saved = await base.list('acme:u1');
      expect(saved).toHaveLength(1);
      expect((await base.chunks(saved[0]!.id)).length).toBeGreaterThanOrEqual(2);
    });
  });
});
