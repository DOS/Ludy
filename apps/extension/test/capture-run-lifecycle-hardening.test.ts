// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11070: capture-run tenant orgId validation, unified title normalization,
// single finite startedAt timestamp, stop/pause/resume serialization, runtime stopReason validation,
// AudioNode disconnect cleanup, startup bufferedChunks cap, cleanupFailedStart pendingWrites drain,
// heartbeat overlap guard, and uploadSaved/stop error sanitization and metadata ID validation.
import type { ChunkStore, LiveCapture, RecordingMeta, RecordingStopReason } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../src/api.ts';
import { reportEnded, startCapture, uploadSaved, type CaptureParams } from '../src/capture-run.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

interface TrackedTrack {
  enabled: boolean;
  readyState: 'live' | 'ended';
  stop: ReturnType<typeof vi.fn<() => void>>;
  addEventListener: ReturnType<typeof vi.fn<(type: string, listener: () => void) => void>>;
  removeEventListener: ReturnType<typeof vi.fn<(type: string, listener: () => void) => void>>;
  end: () => void;
}

function makeTrackedTrack(): TrackedTrack {
  const listeners = new Map<string, Array<() => void>>();
  const track: TrackedTrack = {
    enabled: true,
    readyState: 'live',
    stop: vi.fn<() => void>(),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((fn) => fn !== listener),
      );
    }),
    end() {
      track.readyState = 'ended';
      for (const listener of (listeners.get('ended') ?? []).slice()) listener();
    },
  };
  return track;
}

class FakeStream {
  audioTracks: TrackedTrack[];
  videoTracks: TrackedTrack[];

  constructor(audioTracks: TrackedTrack[] = [makeTrackedTrack()], videoTracks: TrackedTrack[] = []) {
    this.audioTracks = audioTracks;
    this.videoTracks = videoTracks;
  }

  getTracks = (): TrackedTrack[] => [...this.audioTracks, ...this.videoTracks];
  getAudioTracks = (): TrackedTrack[] => this.audioTracks;
  getVideoTracks = (): TrackedTrack[] => this.videoTracks;
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported: (type: string) => boolean = () => true;
  static nextMimeOnStart: string | null = null;
  static emitOnDataHandlerAssign: Blob | null = null;
  static throwOnStart = false;

  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  finalChunkText: string | null = 'final-chunk';
  pauseCalls = 0;
  resumeCalls = 0;
  stopCalls = 0;
  private dataHandler: ((event: { data: Blob }) => void) | null = null;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor() {
    FakeRecorder.instances.push(this);
  }

  get ondataavailable(): ((event: { data: Blob }) => void) | null {
    return this.dataHandler;
  }

  set ondataavailable(handler: ((event: { data: Blob }) => void) | null) {
    this.dataHandler = handler;
    if (handler && FakeRecorder.emitOnDataHandlerAssign) {
      const blob = FakeRecorder.emitOnDataHandlerAssign;
      FakeRecorder.emitOnDataHandlerAssign = null;
      handler({ data: blob });
    }
  }

  start(): void {
    if (FakeRecorder.throwOnStart) {
      throw new Error('recorder start failed');
    }
    this.state = 'recording';
    if (FakeRecorder.nextMimeOnStart) {
      this.mimeType = FakeRecorder.nextMimeOnStart;
    }
  }

  pause(): void {
    this.pauseCalls += 1;
    this.state = 'paused';
  }

  resume(): void {
    this.resumeCalls += 1;
    this.state = 'recording';
  }

  stop(): void {
    this.stopCalls += 1;
    this.state = 'inactive';
    queueMicrotask(() => {
      if (this.finalChunkText !== null) {
        this.emitChunk(this.finalChunkText);
      }
      this.emit('stop');
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((fn) => fn !== listener),
    );
  }

  emitChunk(text: string): void {
    const event = { data: new Blob([text], { type: this.mimeType || 'audio/webm' }) };
    this.dataHandler?.(event);
    this.emit('dataavailable', event);
  }

  emitBlob(blob: Blob): void {
    const event = { data: blob };
    this.dataHandler?.(event);
    this.emit('dataavailable', event);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of (this.listeners.get(type) ?? []).slice()) listener(event);
  }
}

function memoryStore(): {
  store: ChunkStore;
  metas: Map<string, RecordingMeta>;
  chunks: Map<string, Blob[]>;
  listCalls: Array<string | undefined>;
  putHistory: RecordingMeta[];
} {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  const listCalls: Array<string | undefined> = [];
  const putHistory: RecordingMeta[] = [];
  return {
    metas,
    chunks,
    listCalls,
    putHistory,
    store: {
      put: async (meta) => {
        putHistory.push({ ...meta });
        metas.set(meta.id, { ...meta });
      },
      append: async (id, seq, chunk) => {
        const list = chunks.get(id) ?? [];
        list[seq] = chunk;
        chunks.set(id, list);
      },
      list: async (scope) => {
        listCalls.push(scope);
        return [...metas.values()];
      },
      chunks: async (id) => chunks.get(id) ?? [],
      remove: async (id) => {
        metas.delete(id);
        chunks.delete(id);
      },
    },
  };
}

function baseParams(overrides: Partial<CaptureParams> = {}): CaptureParams {
  return {
    address: 'https://api.ludy.vn',
    token: 'crx_test',
    orgId: 'org-1',
    uploads: 'direct',
    title: 'Weekly Sync',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    keepVideo: false,
    liveNotes: false,
    streamId: 'stream-1',
    ...overrides,
  };
}

function makeClient(meetingId: string) {
  const createdTitles: string[] = [];
  const heartbeatCalls: Array<{ meetingId: string; end?: boolean }> = [];
  const stoppedCalls: Array<{ meetingId: string; reason?: string; lengthSeconds: number }> = [];
  const uploaded: Array<{
    meetingId: string;
    lengthSeconds: number;
    stopReason?: RecordingStopReason;
    size: number;
  }> = [];

  const client = {
    createMeeting: vi.fn(async (input: { title: string }) => {
      createdTitles.push(input.title);
      return { meetingId };
    }),
    captureHeartbeat: vi.fn(async (input: { meetingId: string; end?: boolean }) => {
      heartbeatCalls.push(input);
      return { open: true };
    }),
    sendLiveChunk: vi.fn(async () => undefined),
    uploadMedia: vi.fn(
      async (input: { meetingId: string; lengthSeconds: number; stopReason?: RecordingStopReason; file: File }) => {
        uploaded.push({
          meetingId: input.meetingId,
          lengthSeconds: input.lengthSeconds,
          ...(input.stopReason ? { stopReason: input.stopReason } : {}),
          size: input.file.size,
        });
        return { fileId: 'file-1' };
      },
    ),
    recordingStopped: vi.fn(async (input: { meetingId: string; reason?: string; lengthSeconds: number }) => {
      stoppedCalls.push(input);
    }),
  };

  return { client, createdTitles, heartbeatCalls, stoppedCalls, uploaded };
}

function stubDefaultAudioContext(
  opts: {
    onDisconnect?: (label: string) => void;
    onClose?: () => void;
    throwOnFirstDisconnect?: boolean;
    omitDisconnect?: boolean;
  } = {},
): void {
  let sourceIndex = 0;
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => {
        const idx = sourceIndex;
        sourceIndex += 1;
        const label = idx === 0 ? 'tab-source' : 'mic-source';
        if (opts.omitDisconnect) {
          return { connect: () => undefined };
        }
        return {
          connect: () => undefined,
          disconnect: () => {
            opts.onDisconnect?.(label);
            if (idx === 0 && opts.throwOnFirstDisconnect) {
              throw new Error('disconnect failed');
            }
          },
        };
      };
      close = async () => {
        opts.onClose?.();
      };
    },
  );
}

afterEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.isTypeSupported = () => true;
  FakeRecorder.nextMimeOnStart = null;
  FakeRecorder.emitOnDataHandlerAssign = null;
  FakeRecorder.throwOnStart = false;
  vi.doUnmock('@ludy/meeting-recorder');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('capture-run tenant orgId validation, title normalization, and single finite startedAt (#11070)', () => {
  it('rejects missing, blank, whitespace, or control-char orgId with setup without touching store or client', async () => {
    const invalidOrgIds: unknown[] = [
      '',
      '   ',
      '\t\r\n',
      '\u200B\u202E',
      'org-1\n',
      '\uFEFForg-1',
      'org 1',
      'org\n1',
      'org\u00001',
      undefined,
      null,
      123,
    ];
    for (const badOrgId of invalidOrgIds) {
      const store = {
        list: vi.fn(async () => []),
        put: vi.fn(async () => undefined),
        append: vi.fn(async () => undefined),
        chunks: vi.fn(async () => []),
        remove: vi.fn(async () => undefined),
      } satisfies ChunkStore;
      const clientFactory = vi.fn();
      const getTabStream = vi.fn();
      const getMicStream = vi.fn();

      const res = await startCapture(baseParams({ orgId: badOrgId as string }), {
        store,
        client: clientFactory,
        getTabStream,
        getMicStream,
        now: () => 1_000_000,
      });

      expect(res, String(badOrgId)).toEqual({ ok: false, reason: 'setup' });
      expect(store.list).not.toHaveBeenCalled();
      expect(store.put).not.toHaveBeenCalled();
      expect(clientFactory).not.toHaveBeenCalled();
      expect(getTabStream).not.toHaveBeenCalled();
      expect(getMicStream).not.toHaveBeenCalled();
    }
  });

  it('passes identical trimmed orgId, sanitized single-line title, and single finite startedAt across server, beginRecording, syncWriterMimeType, and running', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();
    FakeRecorder.nextMimeOnStart = 'audio/ogg;codecs=opus';

    const { store, listCalls, putHistory, metas } = memoryStore();
    const { client, createdTitles } = makeClient('mtg-title-startedAt');
    let clockReads = 0;
    const timestamps = [5_000_000, 5_000_750, 5_001_500, 5_002_000];
    const res = await startCapture(
      baseParams({
        orgId: '  org-tenant-42  ',
        title: '  Họp\r\n\t\u202Etuần\u0007   Q4  ',
      }),
      {
        store,
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => null,
        now: () => {
          const val = timestamps[Math.min(clockReads, timestamps.length - 1)]!;
          clockReads += 1;
          return val;
        },
      },
    );

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    expect(listCalls).toEqual(['org-tenant-42']);
    expect(createdTitles).toEqual(['Họp tuần Q4']);
    // Both initial beginRecording and syncWriterMimeType receive identical sanitized title, trimmed scope, and single startedAt.
    expect(putHistory.length).toBeGreaterThanOrEqual(2);
    for (const entry of putHistory) {
      expect(entry.scope).toBe('org-tenant-42');
      expect(entry.title).toBe('Họp tuần Q4');
      expect(entry.startedAt).toBe(5_000_000);
    }
    expect(res.running.startedAt).toBe(5_000_000);
    const currentMeta = [...metas.values()][0];
    expect(currentMeta?.startedAt).toBe(res.running.startedAt);
    expect(currentMeta?.mimeType).toBe('audio/ogg;codecs=opus');

    await res.running.stop();
  });

  it('rejects control/bidi-only titles before opening devices or store', async () => {
    const store = {
      list: vi.fn(async () => []),
      put: vi.fn(async () => undefined),
      append: vi.fn(async () => undefined),
      chunks: vi.fn(async () => []),
      remove: vi.fn(async () => undefined),
    } satisfies ChunkStore;
    const res = await startCapture(baseParams({ title: '  \u202E\u0007\r\n\t\u200B  ' }), {
      store,
      client: vi.fn(),
      getTabStream: vi.fn(),
      getMicStream: vi.fn(),
      now: () => 1_000_000,
    });
    expect(res).toEqual({ ok: false, reason: 'title' });
    expect(store.list).not.toHaveBeenCalled();
  });

  it('falls back to a finite wall-clock timestamp when deps.now() returns NaN, non-finite, negative, or throws', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const brokenClocks: Array<() => number> = [
      () => Number.NaN,
      () => Number.POSITIVE_INFINITY,
      () => Number.NEGATIVE_INFINITY,
      () => -500,
      () => {
        throw new Error('clock failure');
      },
    ];

    for (const badNow of brokenClocks) {
      FakeRecorder.instances = [];
      const { store, metas } = memoryStore();
      const { client } = makeClient('mtg-finite-fallback');
      const res = await startCapture(baseParams(), {
        store,
        client: () => client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => null,
        now: badNow,
      });

      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error('expected startCapture to succeed with fallback clock');
      const meta = [...metas.values()][0];
      expect(Number.isFinite(res.running.startedAt)).toBe(true);
      expect(res.running.startedAt).toBeGreaterThanOrEqual(0);
      expect(meta?.startedAt).toBe(res.running.startedAt);
      const elapsed = res.running.elapsedMs();
      expect(Number.isFinite(elapsed)).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(0);

      await res.running.stop();
    }
  });
});

describe('capture-run stop() serialization against pause/resume and runtime stopReason validation (#11070)', () => {
  it('waits for in-flight pause activeWriter.touch() and prevents queued resume() from resuming recorder, mic, live, or clock', async () => {
    vi.resetModules();
    const events: string[] = [];
    const livePause = vi.fn(() => {
      events.push('live.pause');
    });
    const liveResume = vi.fn(() => {
      events.push('live.resume');
    });
    const liveHalt = vi.fn(async () => {
      events.push('live.halt');
    });
    const fakeLive: LiveCapture = {
      pause: livePause,
      resume: liveResume,
      halt: liveHalt,
      stopAndFinish: async () => undefined,
      abandon: () => undefined,
      status: () => ({ sent: 0, dropped: 0, stopped: true }),
      deliveryStatus: () => ({ sent: 0, dropped: 0, stopped: true, pushed: 0, hasPieceZero: false, allDelivered: false, lastSeq: -1 }),
    };

    vi.doMock('@ludy/meeting-recorder', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@ludy/meeting-recorder')>();
      return {
        ...actual,
        startLiveCapture: () => fakeLive,
      };
    });

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { startCapture: isolatedStartCapture } = await import('../src/capture-run.ts');
    const { store } = memoryStore();
    const pauseTouchStarted = createDeferred<void>();
    const releasePauseTouch = createDeferred<void>();
    let markStoppedSawTouchSettled = false;
    let pauseTouchSettled = false;

    const gatedStore: ChunkStore = {
      ...store,
      put: async (meta) => {
        if (meta.elapsedMs === 10_000 && meta.stopped === undefined) {
          events.push('pause.touch.start');
          pauseTouchStarted.resolve();
          await releasePauseTouch.promise;
          await store.put(meta);
          pauseTouchSettled = true;
          events.push('pause.touch.end');
          return;
        }
        if (meta.stopped !== undefined && !events.includes('stop.markStopped')) {
          events.push('stop.markStopped');
          markStoppedSawTouchSettled = pauseTouchSettled;
        }
        await store.put(meta);
      },
    };

    const micTrack = makeTrackedTrack();
    let nowMs = 2_000_000;
    const { client, uploaded } = makeClient('mtg-serialize-stop-pause-resume');
    const res = await isolatedStartCapture(baseParams({ liveNotes: true }), {
      store: gatedStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');
    const rec = FakeRecorder.instances[0]!;

    nowMs += 10_000;
    const pausePromise = res.running.pause!();
    await pauseTouchStarted.promise;

    // Queue resume() while pause() is still awaiting activeWriter.touch().
    nowMs += 60_000;
    const resumePromise = res.running.resume!();
    // Call stop() before pause() settles.
    const stopPromise = res.running.stop();
    await flushMicrotasks();

    // stop() must not have called markStopped, live.halt, or recorder.stop yet while pause touch is pending.
    expect(events).toEqual(['live.pause', 'pause.touch.start']);
    expect(rec.stopCalls).toBe(0);
    expect(rec.resumeCalls).toBe(0);
    expect(micTrack.enabled).toBe(false);

    releasePauseTouch.resolve();
    const [pauseRes, resumeRes, stopRes] = await Promise.all([pausePromise, resumePromise, stopPromise]);

    expect(pauseRes).toEqual({ paused: false, elapsedMs: 10_000 });
    expect(resumeRes).toEqual({ paused: false, elapsedMs: 10_000, resumedAt: nowMs });
    expect(stopRes).toEqual({ uploaded: true, meetingId: 'mtg-serialize-stop-pause-resume' });

    expect(markStoppedSawTouchSettled).toBe(true);
    expect(events).toEqual(['live.pause', 'pause.touch.start', 'pause.touch.end', 'stop.markStopped', 'live.halt']);
    expect(rec.resumeCalls).toBe(0);
    expect(liveResume).not.toHaveBeenCalled();
    expect(micTrack.enabled).toBe(false);
    // Elapsed duration stayed frozen at 10s (not 70s) because queued resume() did not run after stop().
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.lengthSeconds).toBe(10);
  });

  it('validates runtime stopReason values before markStopped, coercing invalid values to unknown', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    // Case 1: valid RecordingStopReason preserved.
    const storeValid = memoryStore();
    const clientValid = makeClient('mtg-stop-reason-valid');
    const resValid = await startCapture(baseParams(), {
      store: storeValid.store,
      client: () => clientValid.client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 3_000_000,
    });
    expect(resValid.ok).toBe(true);
    if (!resValid.ok) throw new Error('expected startCapture to succeed');
    expect(await resValid.running.stop('tab_closed')).toEqual({ uploaded: true, meetingId: 'mtg-stop-reason-valid' });
    expect(storeValid.putHistory.some((m) => m.stopped === 'tab_closed')).toBe(true);
    expect(clientValid.uploaded[0]?.stopReason).toBe('tab_closed');

    // Case 2: invalid runtime stopReason values coerce to 'unknown' (never 'user' or raw bogus strings).
    const invalidReasons: unknown[] = ['bogus_reason', '', null, 42, '__proto__', 'user'];
    for (const badReason of invalidReasons) {
      FakeRecorder.instances = [];
      const storeBad = memoryStore();
      const clientBad = makeClient('mtg-stop-reason-bad');
      const resBad = await startCapture(baseParams(), {
        store: storeBad.store,
        client: () => clientBad.client as unknown as Client,
        getTabStream: async () => new FakeStream() as unknown as MediaStream,
        getMicStream: async () => null,
        now: () => 3_000_000,
      });
      expect(resBad.ok).toBe(true);
      if (!resBad.ok) throw new Error('expected startCapture to succeed');
      const stopped = await resBad.running.stop(badReason as RecordingStopReason);
      expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-stop-reason-bad' });
      expect(storeBad.putHistory.some((m) => m.stopped === 'unknown'), String(badReason)).toBe(true);
      expect(clientBad.uploaded[0]?.stopReason).toBe('unknown');
    }
  });
});

describe('capture-run resource, storage, and heartbeat hardening (#11070)', () => {
  it('disconnects created tab and mic MediaStreamAudioSourceNodes before closing AudioContext and isolates throwing disconnects', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);

    const order: string[] = [];
    stubDefaultAudioContext({
      onDisconnect: (label) => order.push(`disconnect:${label}`),
      onClose: () => order.push('context.close'),
      throwOnFirstDisconnect: true,
    });

    const { store } = memoryStore();
    const { client } = makeClient('mtg-audio-disconnect');
    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream() as unknown as MediaStream,
      now: () => 4_000_000,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');
    await res.running.stop();

    expect(order).toEqual(['disconnect:tab-source', 'disconnect:mic-source', 'context.close']);
  });

  it('caps bufferedChunks during syncingMime and aborts startup with storage_full cleanup', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();
    FakeRecorder.nextMimeOnStart = 'audio/ogg;codecs=opus';

    const { store, metas, chunks } = memoryStore();
    const syncStarted = createDeferred<void>();
    const releaseSync = createDeferred<void>();
    let putCalls = 0;

    const slowSyncStore: ChunkStore = {
      ...store,
      put: async (meta) => {
        putCalls += 1;
        if (putCalls === 2) {
          syncStarted.resolve();
          await releaseSync.promise;
        }
        await store.put(meta);
      },
    };

    const { client, stoppedCalls } = makeClient('mtg-buffered-cap');
    const startPromise = startCapture(baseParams(), {
      store: slowSyncStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 5_000_000,
    });

    await syncStarted.promise;
    const rec = FakeRecorder.instances[0]!;
    // Emit 33 chunks (above 32-chunk startup buffer cap) while syncingMime is still pending.
    for (let i = 0; i < 33; i += 1) {
      rec.emitChunk(`startup-chunk-${i}`);
    }

    releaseSync.resolve();
    const result = await startPromise;

    expect(result).toEqual({ ok: false, reason: 'setup' });
    expect(metas.size).toBe(0);
    expect(chunks.size).toBe(0);
    expect(stoppedCalls).toEqual([{ meetingId: 'mtg-buffered-cap', reason: 'storage_full', lengthSeconds: 0 }]);

    // Byte-limit branch: a single oversized startup chunk exceeding 16 MiB also triggers storage_full cleanup.
    FakeRecorder.instances = [];
    const byteStore = memoryStore();
    const byteSyncStarted = createDeferred<void>();
    const byteReleaseSync = createDeferred<void>();
    let bytePutCalls = 0;
    const slowByteStore: ChunkStore = {
      ...byteStore.store,
      put: async (meta) => {
        bytePutCalls += 1;
        if (bytePutCalls === 2) {
          byteSyncStarted.resolve();
          await byteReleaseSync.promise;
        }
        await byteStore.store.put(meta);
      },
    };
    const byteClient = makeClient('mtg-buffered-bytes-cap');
    const byteStartPromise = startCapture(baseParams(), {
      store: slowByteStore,
      client: () => byteClient.client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 5_000_000,
    });

    await byteSyncStarted.promise;
    const byteRec = FakeRecorder.instances[0]!;
    const oversizedBlob = new Blob(['x'], { type: 'audio/webm' });
    Object.defineProperty(oversizedBlob, 'size', { value: 17 * 1024 * 1024 });
    byteRec.emitBlob(oversizedBlob);
    // Subsequent chunks while syncingMime is still pending must be ignored once storage_full latched.
    byteRec.emitChunk('post-overflow-chunk');

    byteReleaseSync.resolve();
    expect(await byteStartPromise).toEqual({ ok: false, reason: 'setup' });
    expect(byteStore.metas.size).toBe(0);
    expect(byteStore.chunks.size).toBe(0);
    expect(byteClient.stoppedCalls).toEqual([{ meetingId: 'mtg-buffered-bytes-cap', reason: 'storage_full', lengthSeconds: 0 }]);
  });

  it('awaits in-flight pendingWrites inside cleanupFailedStart before calling deps.store.remove()', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();
    FakeRecorder.emitOnDataHandlerAssign = new Blob(['early-startup-chunk'], { type: 'audio/webm' });
    FakeRecorder.throwOnStart = true;

    const { store, metas, chunks } = memoryStore();
    const appendStarted = createDeferred<void>();
    const releaseAppend = createDeferred<void>();
    let appendCompleted = false;
    let removeSawAppendCompleted = false;

    const slowAppendStore: ChunkStore = {
      ...store,
      append: async (id, seq, chunk) => {
        appendStarted.resolve();
        await releaseAppend.promise;
        await store.append(id, seq, chunk);
        appendCompleted = true;
      },
      remove: async (id) => {
        removeSawAppendCompleted = appendCompleted;
        await store.remove(id);
      },
    };

    const { client } = makeClient('mtg-cleanup-pending-writes');
    const startPromise = startCapture(baseParams(), {
      store: slowAppendStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 6_000_000,
    });

    await appendStarted.promise;
    await flushMicrotasks();
    // remove() must not have run while append is still in flight.
    expect(removeSawAppendCompleted).toBe(false);

    releaseAppend.resolve();
    const result = await startPromise;

    expect(result).toEqual({ ok: false, reason: 'setup' });
    expect(removeSawAppendCompleted).toBe(true);
    expect(metas.size).toBe(0);
    expect(chunks.size).toBe(0);
  });

  it('skips overlapping heartbeat ticks while a previous heartbeat request is still in flight and recovers afterward', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const firstBeat = createDeferred<{ open: boolean }>();
    let nonEndBeats = 0;
    const { store } = memoryStore();
    const { client } = makeClient('mtg-heartbeat-overlap');
    client.captureHeartbeat.mockImplementation(async (input: { meetingId: string; end?: boolean }) => {
      if (input.end) return { open: true };
      nonEndBeats += 1;
      if (nonEndBeats === 1) {
        return firstBeat.promise;
      }
      return { open: true };
    });

    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 7_000_000,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    // Advance 90s (3 ticks at 30s, 60s, 90s) while beat #1 is stalled: only 1 request may be in flight.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(nonEndBeats).toBe(1);

    // Once beat #1 resolves, the next 30s tick sends beat #2.
    firstBeat.resolve({ open: true });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(nonEndBeats).toBe(2);

    await res.running.stop();
  });
});

describe('capture-run uploadSaved/stop error sanitization and metadata ID validation (#11070)', () => {
  const validMeta = (overrides: Partial<RecordingMeta> = {}): RecordingMeta => ({
    id: 'rec-valid-1',
    scope: 'org-1',
    meetingId: 'mtg-valid-1',
    title: 'Weekly Sync',
    kind: 'audio',
    mimeType: 'audio/webm',
    startedAt: 1_700_000_000_000,
    elapsedMs: 12_000,
    chunkCount: 1,
    updatedAt: 1_700_000_012_000,
    stopped: 'user',
    ...overrides,
  });

  it('sanitizes empty, control/bidi-polluted, and overly long errors in uploadSaved() and stop()', async () => {
    const { store } = memoryStore();
    const meta = validMeta();
    await store.put(meta);
    await store.append(meta.id, 0, new Blob(['audio-data'], { type: 'audio/webm' }));

    // Empty / whitespace / control-only error falls back to default message.
    const clientEmpty = makeClient(meta.meetingId);
    clientEmpty.client.uploadMedia.mockRejectedValueOnce(new Error('   \r\n\t\u202E\u0007  '));
    expect(await uploadSaved({ store }, clientEmpty.client as unknown as Client, 'direct', meta)).toEqual({
      ok: false,
      message: 'Không tải lên được',
    });

    // Control and bidi chars are stripped and newlines collapsed to spaces.
    const clientDirty = makeClient(meta.meetingId);
    clientDirty.client.uploadMedia.mockRejectedValueOnce(new Error('  Server\r\n\u202Erejected\u0000\tupload  '));
    expect(await uploadSaved({ store }, clientDirty.client as unknown as Client, 'direct', meta)).toEqual({
      ok: false,
      message: 'Server rejected upload',
    });

    // Overly long error messages are capped without breaking surrogate pairs.
    const clientLong = makeClient(meta.meetingId);
    clientLong.client.uploadMedia.mockRejectedValueOnce(new Error(`${'a'.repeat(239)}😀tail`));
    const longRes = await uploadSaved({ store }, clientLong.client as unknown as Client, 'direct', meta);
    expect(longRes.ok).toBe(false);
    if (longRes.ok) throw new Error('expected uploadSaved failure');
    expect([...longRes.message].length).toBeLessThanOrEqual(240);
    expect(longRes.message.endsWith('😀')).toBe(true);

    // Same sanitization inside running.stop() when upload fails with empty/control-char error.
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();
    const stopStore = memoryStore();
    const stopClient = makeClient('mtg-stop-err-sanitize');
    stopClient.client.uploadMedia.mockRejectedValueOnce(new Error('\u202E   \n\u0000'));
    const started = await startCapture(baseParams(), {
      store: stopStore.store,
      client: () => stopClient.client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 8_000_000,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected startCapture to succeed');
    expect(await started.running.stop()).toEqual({
      uploaded: false,
      meetingId: 'mtg-stop-err-sanitize',
      message: 'Không tải lên được',
    });
  });

  it('rejects malformed meta, meta.id, and meta.meetingId in uploadSaved() and ignores them in reportEnded()', async () => {
    const store = {
      list: vi.fn(async () => []),
      put: vi.fn(async () => undefined),
      append: vi.fn(async () => undefined),
      chunks: vi.fn(async () => [new Blob(['audio'])]),
      remove: vi.fn(async () => undefined),
    } satisfies ChunkStore;
    const { client } = makeClient('mtg-unused');

    const inheritedMeta = Object.create({ id: 'rec-inherited', meetingId: 'mtg-inherited' }) as RecordingMeta;
    const malformedMetas: unknown[] = [
      null,
      undefined,
      [],
      inheritedMeta,
      validMeta({ id: '' }),
      validMeta({ id: '   ' }),
      validMeta({ id: ' rec-1 ' }),
      validMeta({ id: 'rec\n1' }),
      validMeta({ id: 'rec\u202E1' }),
      validMeta({ meetingId: '' }),
      validMeta({ meetingId: '   ' }),
      validMeta({ meetingId: 'mtg 1' }),
      validMeta({ meetingId: 'mtg\r\n1' }),
      validMeta({ meetingId: 'mtg\u00001' }),
    ];

    for (const badMeta of malformedMetas) {
      const res = await uploadSaved({ store }, client as unknown as Client, 'direct', badMeta as RecordingMeta);
      expect(res).toEqual({ ok: false, message: 'Không tải lên được' });
    }
    expect(store.chunks).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(client.uploadMedia).not.toHaveBeenCalled();
    expect(client.recordingStopped).not.toHaveBeenCalled();

    // reportEnded also ignores malformed meta or meetingId.
    for (const badMeta of [null, undefined, [], inheritedMeta, validMeta({ meetingId: '' }), validMeta({ meetingId: 'mtg\n1' })]) {
      await expect(reportEnded(client as unknown as Client, badMeta as RecordingMeta)).resolves.toBeUndefined();
    }
    expect(client.recordingStopped).not.toHaveBeenCalled();
  });
});
