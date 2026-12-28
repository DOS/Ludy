// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #10489: capture-run serialized chunk write flush on stop,
// MediaRecorder/capturePlan/deps.client error isolation, pause/resume serialization,
// live pause/resume/halt error isolation, fireLost suppression during stop and listener isolation,
// reportEnded non-finite elapsedMs bounds, heldOf strict ISO validation, and teardown listener cleanup.
import type { ChunkStore, LiveCapture, RecordingMeta, RecordingWriter } from '@ludy/meeting-recorder';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../src/api.ts';
import { heldOf, reportEnded, startCapture, type CaptureDeps, type CaptureParams } from '../src/capture-run.ts';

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
  endedListeners: () => Array<() => void>;
  end: () => void;
}

function makeTrackedTrack(
  opts: { initialState?: 'live' | 'ended'; throwOnRemove?: boolean } = {},
): TrackedTrack {
  const listeners = new Map<string, Array<() => void>>();
  const track: TrackedTrack = {
    enabled: true,
    readyState: opts.initialState ?? 'live',
    stop: vi.fn<() => void>(),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (opts.throwOnRemove) {
        throw new Error('removeEventListener failed');
      }
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((fn) => fn !== listener),
      );
    }),
    endedListeners: () => [...(listeners.get('ended') ?? [])],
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

  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  finalChunkText: string | null = 'final-chunk';
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  constructor() {
    FakeRecorder.instances.push(this);
  }

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.state = 'paused';
  }

  resume(): void {
    this.state = 'recording';
  }

  stop(): void {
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

  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }

  emitChunk(text: string): void {
    const event = { data: new Blob([text], { type: 'audio/webm' }) };
    this.ondataavailable?.(event);
    this.emit('dataavailable', event);
  }

  emitBlob(blob: Blob): void {
    const event = { data: blob };
    this.ondataavailable?.(event);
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
} {
  const metas = new Map<string, RecordingMeta>();
  const chunks = new Map<string, Blob[]>();
  return {
    metas,
    chunks,
    store: {
      put: async (meta) => {
        metas.set(meta.id, meta);
      },
      append: async (id, seq, chunk) => {
        const list = chunks.get(id) ?? [];
        list[seq] = chunk;
        chunks.set(id, list);
      },
      list: async () => [...metas.values()],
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
  const heartbeatCalls: Array<{ meetingId: string; end?: boolean }> = [];
  const stoppedCalls: Array<{ meetingId: string; reason?: string; lengthSeconds: number }> = [];
  const uploaded: Array<{ meetingId: string; lengthSeconds: number; size: number; text: string }> = [];

  const client = {
    createMeeting: vi.fn(async () => ({ meetingId })),
    captureHeartbeat: vi.fn(async (input: { meetingId: string; end?: boolean }) => {
      heartbeatCalls.push(input);
      return { open: true };
    }),
    sendLiveChunk: vi.fn(async () => undefined),
    uploadMedia: vi.fn(async (input: { meetingId: string; lengthSeconds: number; file: File }) => {
      const text = await input.file.text();
      uploaded.push({ meetingId: input.meetingId, lengthSeconds: input.lengthSeconds, size: input.file.size, text });
      return { fileId: 'file-1' };
    }),
    recordingStopped: vi.fn(async (input: { meetingId: string; reason?: string; lengthSeconds: number }) => {
      stoppedCalls.push(input);
    }),
  };

  return { client, heartbeatCalls, stoppedCalls, uploaded };
}

function stubDefaultAudioContext(ctxClose = vi.fn(async () => undefined), mixTrack = makeTrackedTrack()): void {
  vi.stubGlobal(
    'AudioContext',
    class {
      state = 'running';
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream([mixTrack]) });
      createMediaStreamSource = () => ({ connect: () => undefined });
      close = ctxClose;
    },
  );
}

afterEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.isTypeSupported = () => true;
  vi.doUnmock('@ludy/meeting-recorder');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('capture-run serialized chunk write flush on stop (#10489)', () => {
  it('awaits an asynchronous final dataavailable chunk write before assembling and uploading on stop()', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { store } = memoryStore();
    const appendStarted = createDeferred<void>();
    const releaseAppend = createDeferred<void>();
    let appendFinished = false;
    let uploadSawAppendFinished = false;

    const slowStore: ChunkStore = {
      ...store,
      append: async (id, seq, chunk) => {
        appendStarted.resolve();
        await releaseAppend.promise;
        await store.append(id, seq, chunk);
        appendFinished = true;
      },
      chunks: async (id) => {
        uploadSawAppendFinished = appendFinished;
        return store.chunks(id);
      },
    };

    const { client, uploaded, stoppedCalls } = makeClient('mtg-final-chunk-flush');
    let nowMs = 1_000_000;
    const res = await startCapture(baseParams(), {
      store: slowStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');
    rec.finalChunkText = 'only-final-audio-payload';

    // Short recording: no periodic chunks arrived before stop; the only chunk is emitted on stop().
    nowMs += 3_000;
    let stopResolved = false;
    const stopPromise = res.running.stop().then((r) => {
      stopResolved = true;
      return r;
    });

    await appendStarted.promise;
    await flushMicrotasks();

    // stop() must wait for the final chunk commit rather than assembling an empty store.
    expect(stopResolved).toBe(false);
    expect(uploaded).toHaveLength(0);
    expect(stoppedCalls).toEqual([]);

    releaseAppend.resolve();
    const stopped = await stopPromise;

    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-final-chunk-flush' });
    expect(uploadSawAppendFinished).toBe(true);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]).toMatchObject({
      meetingId: 'mtg-final-chunk-flush',
      lengthSeconds: 3,
      text: 'only-final-audio-payload',
    });
    expect(stoppedCalls).toEqual([]);
  });

  it('serializes buffered, live, and final chunks in strict FIFO order while skipping zero-byte blobs', async () => {
    class BufferedStartRecorder extends FakeRecorder {
      override mimeType = '';
      override start(): void {
        this.state = 'recording';
        this.mimeType = 'audio/mp4';
        // Emitted while syncingMime is still true.
        this.emitBlob(new Blob([]));
        this.emitChunk('chunk-0|');
      }
    }

    vi.stubGlobal('MediaRecorder', BufferedStartRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { store } = memoryStore();
    const gates = [createDeferred<void>(), createDeferred<void>(), createDeferred<void>()];
    const startedSeqs: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const serializedStore: ChunkStore = {
      ...store,
      append: async (id, seq, chunk) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        startedSeqs.push(seq);
        const gate = gates[seq];
        if (gate) await gate.promise;
        await store.append(id, seq, chunk);
        inFlight -= 1;
      },
    };

    const { client, uploaded } = makeClient('mtg-fifo-chunks');
    let nowMs = 2_000_000;
    const res = await startCapture(baseParams(), {
      store: serializedStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');
    rec.finalChunkText = 'chunk-2';

    nowMs += 4_000;
    rec.emitBlob(new Blob([]));
    rec.emitChunk('chunk-1|');
    await flushMicrotasks();

    // Only chunk-0 has entered store.append while gate 0 is still closed.
    expect(startedSeqs).toEqual([0]);
    expect(maxInFlight).toBe(1);

    const stopPromise = res.running.stop();
    await flushMicrotasks();
    // While gate 0 is closed, chunk-1 and stop()'s markStopped wait behind chunk-0 before recorder.stop() emits chunk-2.
    expect(startedSeqs).toEqual([0]);

    // Release gates in reverse order to prove FIFO serialization still holds.
    gates[2]!.resolve();
    gates[1]!.resolve();
    await flushMicrotasks();
    expect(startedSeqs).toEqual([0]);

    gates[0]!.resolve();
    const stopped = await stopPromise;

    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-fifo-chunks' });
    expect(startedSeqs).toEqual([0, 1, 2]);
    expect(maxInFlight).toBe(1);
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.text).toBe('chunk-0|chunk-1|chunk-2');
  });

  it('triggers storage_full lost signal without unhandled rejection when a queued chunk write fails', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { store } = memoryStore();
    let appendCalls = 0;
    const failingStore: ChunkStore = {
      ...store,
      append: async (id, seq, chunk) => {
        appendCalls += 1;
        if (appendCalls === 1) {
          throw new Error('QuotaExceededError');
        }
        await store.append(id, seq, chunk);
      },
    };

    const { client, uploaded } = makeClient('mtg-chunk-fail');
    const res = await startCapture(baseParams(), {
      store: failingStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 3_000_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const lostReasons: string[] = [];
    res.running.onLost((reason) => lostReasons.push(reason));

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');
    rec.emitChunk('fails-quota');
    await flushMicrotasks();

    expect(lostReasons).toEqual(['storage_full']);

    rec.finalChunkText = 'recovers-on-stop';
    const stopped = await res.running.stop('storage_full');
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-chunk-fail' });
    expect(uploaded[0]?.text).toBe('recovers-on-stop');
  });
});

describe('capture-run startCapture MediaRecorder / capturePlan / deps.client error isolation (#10489)', () => {
  it('returns { ok: false, reason: "device" } when global MediaRecorder is undefined', async () => {
    vi.stubGlobal('MediaRecorder', undefined);
    const listSpy = vi.fn(async () => []);
    const clientSpy = vi.fn();
    const getTabSpy = vi.fn();

    const res = await startCapture(baseParams(), {
      store: { ...memoryStore().store, list: listSpy },
      client: clientSpy as unknown as CaptureDeps['client'],
      getTabStream: getTabSpy as unknown as CaptureDeps['getTabStream'],
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'device' });
    expect(clientSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(getTabSpy).not.toHaveBeenCalled();
  });

  it('returns { ok: false, reason: "setup" } when capturePlan throws on invalid streamId', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    const listSpy = vi.fn(async () => []);
    const clientSpy = vi.fn();
    const getTabSpy = vi.fn();

    for (const badStreamId of ['', '   ', 'stream\n1', 'stream\x00id']) {
      const res = await startCapture(baseParams({ streamId: badStreamId }), {
        store: { ...memoryStore().store, list: listSpy },
        client: clientSpy as unknown as CaptureDeps['client'],
        getTabStream: getTabSpy as unknown as CaptureDeps['getTabStream'],
        getMicStream: async () => null,
        now: () => 1_000_000,
      });

      expect(res, JSON.stringify(badStreamId)).toEqual({ ok: false, reason: 'setup' });
    }
    expect(clientSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(getTabSpy).not.toHaveBeenCalled();
  });

  it('returns { ok: false, reason: "setup" } when deps.client throws synchronously', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    const listSpy = vi.fn(async () => []);
    const getTabSpy = vi.fn();

    const res = await startCapture(baseParams(), {
      store: { ...memoryStore().store, list: listSpy },
      client: () => {
        throw new Error('invalid api address');
      },
      getTabStream: getTabSpy as unknown as CaptureDeps['getTabStream'],
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res).toEqual({ ok: false, reason: 'setup' });
    expect(listSpy).not.toHaveBeenCalled();
    expect(getTabSpy).not.toHaveBeenCalled();
  });

  it('degrades cleanly when MediaRecorder.isTypeSupported throws synchronously', async () => {
    FakeRecorder.isTypeSupported = () => {
      throw new Error('codec probe unavailable');
    };
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { store } = memoryStore();
    const { client } = makeClient('mtg-probe-throw');
    const res = await startCapture(baseParams(), {
      store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_000_000,
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');
    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-probe-throw' });
  });
});

describe('capture-run pause/resume serialization, live hook isolation, and fireLost hardening (#10489)', () => {
  it('serializes overlapping pause() and resume() so mic track, recorder state, and clock stay consistent', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const micTrack = makeTrackedTrack();
    const { store } = memoryStore();
    const touchStarted = createDeferred<void>();
    const releaseTouch = createDeferred<void>();
    let touchBlockedOnce = false;

    const gatedStore: ChunkStore = {
      ...store,
      put: async (meta) => {
        if (!touchBlockedOnce && meta.elapsedMs === 10_000 && meta.stopped === undefined) {
          touchBlockedOnce = true;
          touchStarted.resolve();
          await releaseTouch.promise;
        }
        await store.put(meta);
      },
    };

    let nowMs = 5_000_000;
    const { client } = makeClient('mtg-overlap-pause-resume');
    const res = await startCapture(baseParams(), {
      store: gatedStore,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');

    nowMs += 10_000;
    const pausePromise = res.running.pause!();
    await touchStarted.promise;

    // Overlap resume() while pause() is still suspended in activeWriter.touch().
    nowMs += 20_000;
    let resumeResolved = false;
    const resumePromise = Promise.resolve(res.running.resume!()).then((r) => {
      resumeResolved = true;
      return r;
    });
    await flushMicrotasks();

    // resume() must wait behind pause() instead of racing micTrack/recorder/paused state.
    expect(resumeResolved).toBe(false);
    expect(res.running.isPaused!()).toBe(true);
    expect(micTrack.enabled).toBe(false);
    expect(rec.state).toBe('paused');

    releaseTouch.resolve();
    const [pauseRes, resumeRes] = await Promise.all([pausePromise, resumePromise]);

    expect(pauseRes).toEqual({ paused: true, elapsedMs: 10_000 });
    expect(resumeRes).toEqual({ paused: false, elapsedMs: 10_000, resumedAt: 5_030_000 });
    expect(res.running.isPaused!()).toBe(false);
    expect(micTrack.enabled).toBe(true);
    expect(rec.state).toBe('recording');

    // Recording clock resumes cleanly from 10_000 ms (excluding the 20_000 ms paused window).
    nowMs += 5_000;
    expect(res.running.elapsedMs()).toBe(15_000);

    await res.running.stop();
  });

  it('recovers pauseResumeQueue cleanly after a rejected pause() so subsequent pause/resume still work', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const micTrack = makeTrackedTrack();
    let nowMs = 6_000_000;
    const { client } = makeClient('mtg-queue-recover');
    const res = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');
    const origPause = rec.pause.bind(rec);
    rec.pause = () => {
      throw new DOMException('transient pause failure', 'InvalidStateError');
    };

    nowMs += 4_000;
    await expect(res.running.pause!()).rejects.toThrow('transient pause failure');

    rec.pause = origPause;
    nowMs += 3_000;
    const paused = await res.running.pause!();
    expect(paused).toEqual({ paused: true, elapsedMs: 7_000 });
    expect(micTrack.enabled).toBe(false);

    nowMs += 10_000;
    const resumed = await res.running.resume!();
    expect(resumed).toEqual({ paused: false, elapsedMs: 7_000, resumedAt: nowMs });
    expect(micTrack.enabled).toBe(true);

    nowMs += 2_000;
    expect(res.running.elapsedMs()).toBe(9_000);
    await res.running.stop();
  });

  it('isolates synchronous throws from live.pause(), live.resume(), and live.halt() without freezing the clock or blocking upload', async () => {
    vi.resetModules();
    const livePause = vi.fn(() => {
      throw new Error('live pause threw');
    });
    const liveResume = vi.fn(() => {
      throw new Error('live resume threw');
    });
    const liveHalt = vi.fn(() => {
      throw new Error('live halt threw synchronously');
    });
    const fakeLive: LiveCapture = {
      pause: livePause,
      resume: liveResume,
      halt: liveHalt as unknown as LiveCapture['halt'],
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
    const micTrack = makeTrackedTrack();
    let nowMs = 7_000_000;
    const { client, uploaded } = makeClient('mtg-live-throws');

    const res = await isolatedStartCapture(baseParams({ liveNotes: true }), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => new FakeStream([micTrack]) as unknown as MediaStream,
      now: () => nowMs,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    nowMs += 10_000;
    const paused = await res.running.pause!();
    expect(livePause).toHaveBeenCalledTimes(1);
    expect(paused).toEqual({ paused: true, elapsedMs: 10_000 });
    expect(res.running.isPaused!()).toBe(true);
    expect(micTrack.enabled).toBe(false);

    nowMs += 25_000;
    expect(res.running.elapsedMs()).toBe(10_000);

    const resumed = await res.running.resume!();
    expect(liveResume).toHaveBeenCalledTimes(1);
    expect(resumed).toEqual({ paused: false, elapsedMs: 10_000, resumedAt: nowMs });
    expect(res.running.isPaused!()).toBe(false);
    expect(micTrack.enabled).toBe(true);

    // Clock MUST NOT be frozen after throwing live.resume().
    nowMs += 8_000;
    expect(res.running.elapsedMs()).toBe(18_000);

    const stopped = await res.running.stop();
    expect(liveHalt).toHaveBeenCalledTimes(1);
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-live-throws' });
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]?.lengthSeconds).toBe(18);
  });

  it('suppresses fireLost while stop() is awaiting markStopped (both synchronously and asynchronously)', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    // Sub-case A: tab_closed fires asynchronously while markStopped store.put is pending.
    const tabTrackA = makeTrackedTrack();
    const { store: storeA } = memoryStore();
    const markStoppedStarted = createDeferred<void>();
    const releaseMarkStopped = createDeferred<void>();
    const gatedStoreA: ChunkStore = {
      ...storeA,
      put: async (meta) => {
        if (meta.stopped !== undefined) {
          markStoppedStarted.resolve();
          await releaseMarkStopped.promise;
        }
        await storeA.put(meta);
      },
    };
    const { client: clientA } = makeClient('mtg-stop-suppress-async');
    const resA = await startCapture(baseParams(), {
      store: gatedStoreA,
      client: () => clientA as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrackA]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 8_000_000,
    });
    expect(resA.ok).toBe(true);
    if (!resA.ok) throw new Error('expected startCapture A to succeed');

    const lostSpyA = vi.fn();
    resA.running.onLost(lostSpyA);

    const stopPromiseA = resA.running.stop();
    await markStoppedStarted.promise;
    tabTrackA.end();
    await flushMicrotasks();
    expect(lostSpyA).not.toHaveBeenCalled();

    releaseMarkStopped.resolve();
    expect(await stopPromiseA).toEqual({ uploaded: true, meetingId: 'mtg-stop-suppress-async' });
    expect(lostSpyA).not.toHaveBeenCalled();

    // Sub-case B: tab_closed fires synchronously inside markStopped before stopInFlight assignment completes.
    FakeRecorder.instances = [];
    const tabTrackB = makeTrackedTrack();
    const { store: storeB } = memoryStore();
    let syncEnded = false;
    const syncEndStoreB: ChunkStore = {
      ...storeB,
      put: (meta) => {
        if (meta.stopped !== undefined && !syncEnded) {
          syncEnded = true;
          tabTrackB.end();
        }
        return storeB.put(meta);
      },
    };
    const { client: clientB } = makeClient('mtg-stop-suppress-sync');
    const resB = await startCapture(baseParams(), {
      store: syncEndStoreB,
      client: () => clientB as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrackB]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 8_000_000,
    });
    expect(resB.ok).toBe(true);
    if (!resB.ok) throw new Error('expected startCapture B to succeed');

    const lostSpyB = vi.fn();
    resB.running.onLost(lostSpyB);

    expect(await resB.running.stop()).toEqual({ uploaded: true, meetingId: 'mtg-stop-suppress-sync' });
    expect(syncEnded).toBe(true);
    expect(lostSpyB).not.toHaveBeenCalled();
  });

  it('resets stop guards cleanly when pre-stop markStopped rejects so retry and fireLost still work', async () => {
    vi.resetModules();
    let markStoppedCalls = 0;

    vi.doMock('@ludy/meeting-recorder', async (importOriginal) => {
      const actual = await importOriginal<typeof import('@ludy/meeting-recorder')>();
      return {
        ...actual,
        beginRecording: async (...args: Parameters<typeof actual.beginRecording>): Promise<RecordingWriter> => {
          const writer = await actual.beginRecording(...args);
          return {
            ...writer,
            markStopped: async (by) => {
              markStoppedCalls += 1;
              if (markStoppedCalls === 1) {
                throw new Error('transient markStopped rejection');
              }
              return writer.markStopped(by);
            },
          };
        },
      };
    });

    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const { startCapture: isolatedStartCapture } = await import('../src/capture-run.ts');
    const tabTrack = makeTrackedTrack();
    const { client } = makeClient('mtg-markstopped-retry');

    const res = await isolatedStartCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 9_000_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const lostReasons: string[] = [];
    res.running.onLost((reason) => lostReasons.push(reason));

    await expect(res.running.stop()).rejects.toThrow('transient markStopped rejection');

    // After failed pre-stop markStopped, lost signals are no longer suppressed and stop() is retryable.
    tabTrack.end();
    expect(lostReasons).toEqual(['tab_closed']);

    const retried = await res.running.stop('tab_closed');
    expect(retried).toEqual({ uploaded: true, meetingId: 'mtg-markstopped-retry' });
    expect(markStoppedCalls).toBe(2);
  });

  it('isolates throwing onLost listeners over a snapshot array so remaining listeners still run', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const tabTrack = makeTrackedTrack();
    const { client } = makeClient('mtg-lost-isolation');
    const res = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabTrack]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 10_000_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const received: string[] = [];
    res.running.onLost(() => {
      received.push('first-before-throw');
      throw new Error('listener 1 crashed');
    });
    res.running.onLost((reason) => {
      received.push(`second:${reason}`);
    });

    expect(() => tabTrack.end()).not.toThrow();
    expect(received).toEqual(['first-before-throw', 'second:tab_closed']);

    // Late throwing onLost registration after lost already latched must also not throw.
    expect(() => {
      res.running.onLost(() => {
        throw new Error('late listener crashed');
      });
    }).not.toThrow();

    await res.running.stop('tab_closed');
  });
});

describe('capture-run reportEnded non-finite bounds and heldOf ISO validation (#10489)', () => {
  it('defaults non-finite or negative elapsedMs to lengthSeconds: 0, clamps above 24h, and isolates sync throws in reportEnded', async () => {
    const baseMeta = (elapsedMs: number): RecordingMeta => ({
      id: 'rec-1',
      scope: 'org-1',
      meetingId: 'mtg-ended',
      title: 'Sync',
      kind: 'audio',
      mimeType: 'audio/webm',
      startedAt: 1_700_000_000_000,
      elapsedMs,
      chunkCount: 0,
      updatedAt: 1_700_000_000_000,
      stopped: 'user',
    });

    const { client, stoppedCalls } = makeClient('mtg-ended');
    const c = client as unknown as Client;

    await reportEnded(c, baseMeta(Number.NaN));
    await reportEnded(c, baseMeta(Number.NEGATIVE_INFINITY));
    await reportEnded(c, baseMeta(Number.POSITIVE_INFINITY));
    await reportEnded(c, baseMeta(-12_000));
    await reportEnded(c, baseMeta(undefined as unknown as number));
    await reportEnded(c, baseMeta(12_600));
    await reportEnded(c, baseMeta(30 * 3600 * 1000));

    expect(stoppedCalls.map((call) => call.lengthSeconds)).toEqual([0, 0, 0, 0, 0, 13, 24 * 3600]);

    // Synchronous throw from client.recordingStopped must never reject reportEnded.
    const throwingClient = {
      recordingStopped: () => {
        throw new Error('sync recordingStopped failure');
      },
    } as unknown as Client;
    await expect(reportEnded(throwingClient, baseMeta(5_000))).resolves.toBeUndefined();
  });

  it('requires a trimmed, bounded, valid ISO-8601 timestamp in heldOf and rejects malformed/inherited inputs', () => {
    expect(heldOf({ kind: 'extension', since: '2027-01-20T07:02:00.000Z' })).toEqual({
      kind: 'extension',
      since: '2027-01-20T07:02:00.000Z',
    });
    expect(heldOf({ kind: 'app', since: '  2027-01-20T07:02:00.000Z  ', own: true })).toEqual({
      kind: 'app',
      since: '2027-01-20T07:02:00.000Z',
      own: true,
    });
    expect(heldOf({ kind: 'desktop', since: '2027-01-20T14:02:00+07:00' })).toEqual({
      kind: 'desktop',
      since: '2027-01-20T14:02:00+07:00',
    });
    expect(heldOf({ kind: 'app', since: '2024-02-29T12:00Z' })).toEqual({
      kind: 'app',
      since: '2024-02-29T12:00Z',
    });

    const invalidSinceValues: unknown[] = [
      '',
      '   ',
      '1',
      '2027',
      '2027-01-20',
      '2027-01-20 07:02:00',
      '2027-01-20T07:02:00',
      'Jan 20 2027 07:02:00 GMT',
      '2027-02-29T07:02:00Z',
      '2027-02-31T07:02:00Z',
      '2027-01-20T24:00:00Z',
      '2027-01-20T07:02:00+25:00',
      '2027-01-20T07:02:00.000Z\n',
      '2027-01-20T07:02:00.000Z\x00',
      `${' '.repeat(50)}2027-01-20T07:02:00.000Z`,
    ];
    for (const since of invalidSinceValues) {
      expect(heldOf({ kind: 'app', since }), JSON.stringify(since)).toBeNull();
    }

    // Reject prototype-inherited properties and arrays.
    const inherited = Object.create({ kind: 'app', since: '2027-01-20T07:02:00.000Z' }) as Record<string, unknown>;
    expect(heldOf(inherited)).toBeNull();
    expect(heldOf(['app', '2027-01-20T07:02:00.000Z'])).toBeNull();
  });
});

describe('capture-run teardown track listener removal and lostListeners cleanup (#10489)', () => {
  it('removes ended listeners from every tab track, detaches recorder listeners, and clears lostListeners on stop()', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const tabAudio = makeTrackedTrack();
    const tabVideo = makeTrackedTrack();
    const { client } = makeClient('mtg-cleanup-stop');

    const res = await startCapture(baseParams({ keepVideo: true }), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([tabAudio], [tabVideo]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 11_000_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const rec = FakeRecorder.instances[0];
    if (!rec) throw new Error('missing recorder');

    expect(tabAudio.addEventListener).toHaveBeenCalledTimes(1);
    expect(tabVideo.addEventListener).toHaveBeenCalledTimes(1);
    expect(tabAudio.endedListeners()).toHaveLength(1);
    expect(tabVideo.endedListeners()).toHaveLength(1);

    const audioHandler = tabAudio.addEventListener.mock.calls[0]?.[1];
    const videoHandler = tabVideo.addEventListener.mock.calls[0]?.[1];
    expect(audioHandler).toBeTypeOf('function');
    expect(videoHandler).toBeTypeOf('function');

    const lostSpy = vi.fn();
    res.running.onLost(lostSpy);

    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-cleanup-stop' });

    expect(tabAudio.removeEventListener).toHaveBeenCalledWith('ended', audioHandler);
    expect(tabVideo.removeEventListener).toHaveBeenCalledWith('ended', videoHandler);
    expect(tabAudio.endedListeners()).toEqual([]);
    expect(tabVideo.endedListeners()).toEqual([]);
    expect(rec.listenerCount('stop')).toBe(0);
    expect(rec.listenerCount('error')).toBe(0);

    // Firing track ended after teardown must never invoke the cleared listener.
    tabAudio.end();
    expect(lostSpy).not.toHaveBeenCalled();
  });

  it('removes tab track ended listeners on failed getStream(), failed prepareCapture(), and cleanupFailedStart()', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    // Case A: getMicStream() throws after tab tracks registered 'ended' listeners.
    const tabAudioA = makeTrackedTrack();
    const tabVideoA = makeTrackedTrack();
    const { client: clientA } = makeClient('mtg-fail-mic');
    const resA = await startCapture(baseParams({ keepVideo: true }), {
      store: memoryStore().store,
      client: () => clientA as unknown as Client,
      getTabStream: async () => new FakeStream([tabAudioA], [tabVideoA]) as unknown as MediaStream,
      getMicStream: async () => {
        throw new Error('mic denied');
      },
      now: () => 12_000_000,
    });
    expect(resA).toEqual({ ok: false, reason: 'device' });
    expect(tabAudioA.endedListeners()).toEqual([]);
    expect(tabVideoA.endedListeners()).toEqual([]);
    expect(tabAudioA.removeEventListener).toHaveBeenCalledTimes(1);
    expect(tabVideoA.removeEventListener).toHaveBeenCalledTimes(1);

    // Case B: cleanupFailedStart() when all MediaRecorder.start() attempts throw.
    class AlwaysThrowStartRecorder extends FakeRecorder {
      override start(): void {
        throw new Error('start failed');
      }
    }
    vi.stubGlobal('MediaRecorder', AlwaysThrowStartRecorder);
    const tabAudioB = makeTrackedTrack();
    const { client: clientB } = makeClient('mtg-fail-start');
    const resB = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => clientB as unknown as Client,
      getTabStream: async () => new FakeStream([tabAudioB]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 12_000_000,
    });
    expect(resB).toEqual({ ok: false, reason: 'setup' });
    expect(tabAudioB.endedListeners()).toEqual([]);
    expect(tabAudioB.removeEventListener).toHaveBeenCalledTimes(1);
    expect(tabAudioB.stop).toHaveBeenCalledTimes(1);

    // Case C: prepareCapture() fails after getStream() when createMeeting() rejects.
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    const tabAudioC = makeTrackedTrack();
    const { client: clientC } = makeClient('mtg-fail-create');
    clientC.createMeeting.mockRejectedValueOnce(new Error('network down'));
    const resC = await startCapture(baseParams(), {
      store: memoryStore().store,
      client: () => clientC as unknown as Client,
      getTabStream: async () => new FakeStream([tabAudioC]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 12_000_000,
    });
    expect(resC).toEqual({ ok: false, reason: 'setup' });
    expect(tabAudioC.endedListeners()).toEqual([]);
    expect(tabAudioC.removeEventListener).toHaveBeenCalledTimes(1);
    expect(tabAudioC.stop).toHaveBeenCalledTimes(1);
  });

  it('isolates removeEventListener throws so remaining tab tracks still detach and stop cleanly', async () => {
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    stubDefaultAudioContext();

    const throwingTrack = makeTrackedTrack({ throwOnRemove: true });
    const healthyTrack = makeTrackedTrack();
    const { client } = makeClient('mtg-remove-throw');

    const res = await startCapture(baseParams({ keepVideo: true }), {
      store: memoryStore().store,
      client: () => client as unknown as Client,
      getTabStream: async () => new FakeStream([throwingTrack], [healthyTrack]) as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 13_000_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error('expected startCapture to succeed');

    const stopped = await res.running.stop();
    expect(stopped).toEqual({ uploaded: true, meetingId: 'mtg-remove-throw' });
    expect(throwingTrack.removeEventListener).toHaveBeenCalledTimes(1);
    expect(healthyTrack.removeEventListener).toHaveBeenCalledTimes(1);
    expect(healthyTrack.endedListeners()).toEqual([]);
    expect(throwingTrack.stop).toHaveBeenCalled();
    expect(healthyTrack.stop).toHaveBeenCalled();
  });
});
