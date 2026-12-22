// SPDX-License-Identifier: AGPL-3.0-only
// Wave 108 hardening tests for #11607 (apps/desktop/src/capture/ui/worker.ts):
// 1. Getter-safe config validation (including TOCTOU snapshot) and bootCaptureWorker partial-listener rollback.
// 2. Clean AudioWorklet { type: 'stop' } before { type: 'clear' }, detached/oversized PCM guards, and synchronous track-end checks.
// 3. Bounded activeStop() emit-chain drain on both empty and non-empty pendingReads paths with timer cleanup.
// 4. Getter-safe ondataavailable / MediaRecorder.mimeType reads and sanitized/capped IPC workerReady error payloads.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootCaptureWorker,
  isValidWorkerStartConfig,
  MAX_PCM_FRAME_BYTES,
  MAX_WORKER_ERROR_CODE_POINTS,
  RECORDER_DRAIN_TIMEOUT_MS,
  sanitizeWorkerErrorMessage,
} from '../src/capture/ui/worker.ts';

interface FakeBlob {
  size?: number;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

interface FakeChunkEvent {
  data?: FakeBlob | null;
}

interface Wave108TrackMock {
  enabled: boolean;
  readyState?: 'live' | 'ended';
  stop: ReturnType<typeof vi.fn>;
  addEventListener?: (type: string, cb: () => void) => void;
  removeEventListener?: (type: string, cb: () => void) => void;
}

function createTrack(opts?: {
  readyState?: 'live' | 'ended';
  omitAddEventListener?: boolean;
  throwOnAddEventListener?: boolean;
  throwOnReadyState?: boolean;
}): Wave108TrackMock {
  const listeners = new Set<() => void>();
  const track: Wave108TrackMock = {
    enabled: true,
    stop: vi.fn(),
  };
  if (opts?.throwOnReadyState) {
    Object.defineProperty(track, 'readyState', {
      configurable: true,
      get() {
        throw new Error('READY_STATE_GETTER_THREW');
      },
    });
  } else {
    track.readyState = opts?.readyState ?? 'live';
  }
  if (!opts?.omitAddEventListener) {
    track.addEventListener = (type: string, cb: () => void) => {
      if (opts?.throwOnAddEventListener) {
        throw new Error('ADD_LISTENER_THREW');
      }
      if (type === 'ended') listeners.add(cb);
    };
    track.removeEventListener = (type: string, cb: () => void) => {
      if (type === 'ended') listeners.delete(cb);
    };
  }
  return track;
}

class Wave108FakeMediaRecorder {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  private mimeValue: string;
  throwOnMimeTypeGetter = false;
  ondataavailable: ((ev: FakeChunkEvent | null | undefined) => void) | null = null;
  readonly stopListeners = new Set<() => void>();
  readonly errorListeners = new Set<() => void>();
  readonly isLive: boolean;
  onStopHook: ((rec: Wave108FakeMediaRecorder) => void) | null = null;

  static instances: Wave108FakeMediaRecorder[] = [];
  static throwMimeTypeOnConstruct = false;

  static isTypeSupported(t: string): boolean {
    return t === 'audio/webm;codecs=opus' || t === 'audio/webm';
  }

  constructor(_stream: unknown, opts?: { mimeType?: string; audioBitsPerSecond?: number }) {
    this.mimeValue = opts?.mimeType ?? 'audio/webm';
    this.isLive = opts?.audioBitsPerSecond !== undefined;
    this.throwOnMimeTypeGetter = Wave108FakeMediaRecorder.throwMimeTypeOnConstruct;
    Wave108FakeMediaRecorder.instances.push(this);
  }

  get mimeType(): string {
    if (this.throwOnMimeTypeGetter) {
      throw new Error('MIME_GETTER_THREW');
    }
    return this.mimeValue;
  }

  addEventListener(type: string, cb: () => void): void {
    if (type === 'stop') this.stopListeners.add(cb);
    if (type === 'error') this.errorListeners.add(cb);
  }

  removeEventListener(type: string, cb: () => void): void {
    if (type === 'stop') this.stopListeners.delete(cb);
    if (type === 'error') this.errorListeners.delete(cb);
  }

  start(): void {
    this.state = 'recording';
  }

  stop(): void {
    this.state = 'inactive';
    this.onStopHook?.(this);
    for (const cb of Array.from(this.stopListeners)) cb();
  }

  emitEvent(ev: FakeChunkEvent | null | undefined): void {
    this.ondataavailable?.(ev);
  }

  emitBytes(bytes: Uint8Array): void {
    this.ondataavailable?.({
      data: {
        size: bytes.byteLength,
        arrayBuffer: async () => bytes.slice().buffer,
      },
    });
  }

  emitDeferredChunk(bufPromise: Promise<ArrayBuffer>): void {
    this.ondataavailable?.({
      data: {
        size: 4,
        arrayBuffer: () => bufPromise,
      },
    });
  }
}

class Wave108FakeAudioContext {
  state: 'running' | 'suspended' | 'closed' = 'running';
  audioWorklet = { addModule: vi.fn(async () => undefined) };
  closeCalls = 0;

  static instances: Wave108FakeAudioContext[] = [];
  static ctorError: unknown = null;

  constructor() {
    if (Wave108FakeAudioContext.ctorError !== null) {
      const err = Wave108FakeAudioContext.ctorError;
      Wave108FakeAudioContext.ctorError = null;
      throw err;
    }
    Wave108FakeAudioContext.instances.push(this);
  }

  createMediaStreamDestination() {
    return { stream: {}, disconnect: vi.fn() };
  }

  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }

  createAnalyser() {
    return {
      fftSize: 1024,
      getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0.25),
      disconnect: vi.fn(),
    };
  }

  async close() {
    this.closeCalls += 1;
    this.state = 'closed';
  }
}

function setupWave108Harness(opts?: {
  micTracks?: Wave108TrackMock[];
  displayAudioTracks?: Wave108TrackMock[];
  displayVideoTracks?: Wave108TrackMock[];
  throwOnWorkletStopPost?: boolean;
}) {
  Wave108FakeMediaRecorder.instances = [];
  Wave108FakeMediaRecorder.throwMimeTypeOnConstruct = false;
  Wave108FakeAudioContext.instances = [];
  Wave108FakeAudioContext.ctorError = null;

  const micTracks = opts?.micTracks ?? [createTrack()];
  const displayAudioTracks = opts?.displayAudioTracks ?? [createTrack()];
  const displayVideoTracks = opts?.displayVideoTracks ?? [];

  const portMessages: unknown[] = [];
  const portClose = vi.fn();
  const workletDisconnect = vi.fn();
  const workletPortRef: { current: { onmessage: unknown } | null } = { current: null };

  vi.stubGlobal('AudioContext', Wave108FakeAudioContext);
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = {
        onmessage: (() => undefined) as unknown,
        postMessage: (msg: unknown) => {
          if (opts?.throwOnWorkletStopPost && typeof msg === 'object' && msg !== null && (msg as { type?: unknown }).type === 'stop') {
            throw new Error('WORKLET_STOP_PORT_ERROR');
          }
          portMessages.push(msg);
        },
        close: portClose,
      };
      connect = vi.fn();
      disconnect = workletDisconnect;
      constructor() {
        workletPortRef.current = this.port;
      }
    },
  );
  vi.stubGlobal('MediaRecorder', Wave108FakeMediaRecorder);

  const getUserMedia = vi.fn(async () => ({
    getAudioTracks: () => micTracks,
    getTracks: () => micTracks,
  }));
  const getDisplayMedia = vi.fn(async () => ({
    getVideoTracks: () => displayVideoTracks,
    getAudioTracks: () => displayAudioTracks,
    getTracks: () => [...displayVideoTracks, ...displayAudioTracks],
    removeTrack: vi.fn(),
  }));

  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia,
      getDisplayMedia,
    },
  });

  let onStart!: (cfg: unknown) => Promise<void>;
  let onStop!: () => Promise<void>;
  let onPcm!: (buf: unknown) => void;
  const offPcm = vi.fn();

  const readyCalls: Array<{ ok: boolean; error?: string; micMissing?: boolean; mimeType?: string }> = [];
  const chunks: Array<{ kind: 'main' | 'live'; seq: number; mimeType: string; firstByte: number }> = [];
  const unexpectedEnds: Array<'device_lost' | 'unknown'> = [];
  let stoppedCount = 0;

  vi.stubGlobal('window', {
    ludyDesktopBridge: {
      onWorkerStart: (cb: typeof onStart) => {
        onStart = cb;
        return () => undefined;
      },
      onWorkerStop: (cb: typeof onStop) => {
        onStop = cb;
        return () => undefined;
      },
      onWorkerPcm: (cb: typeof onPcm) => {
        onPcm = cb;
        return offPcm;
      },
      workerReady: (res: { ok: boolean; error?: string; micMissing?: boolean; mimeType?: string }) => {
        readyCalls.push(res);
      },
      workerStopped: () => {
        stoppedCount += 1;
      },
      workerChunk: (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string }) => {
        chunks.push({
          kind: chunk.kind,
          seq: chunk.seq,
          mimeType: chunk.mimeType,
          firstByte: new Uint8Array(chunk.bytes)[0] ?? -1,
        });
      },
      workerLevels: () => undefined,
      workerUnexpectedEnd: (reason: 'device_lost' | 'unknown') => {
        unexpectedEnds.push(reason);
      },
    },
  });

  const dispose = bootCaptureWorker();
  return {
    dispose,
    getUserMedia,
    getDisplayMedia,
    portMessages,
    portClose,
    workletDisconnect,
    workletPortRef,
    offPcm,
    readyCalls,
    chunks,
    unexpectedEnds,
    stoppedCount: () => stoppedCount,
    triggerStart: (cfg: unknown) => onStart(cfg),
    triggerStop: () => onStop(),
    triggerPcm: (buf: unknown) => onPcm(buf),
  };
}

afterEach(() => {
  Wave108FakeMediaRecorder.instances = [];
  Wave108FakeMediaRecorder.throwMimeTypeOnConstruct = false;
  Wave108FakeAudioContext.instances = [];
  Wave108FakeAudioContext.ctorError = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('worker.ts getter-safe config validation and partial-listener rollback (#11607)', () => {
  it('fails closed on throwing getters, hostile proxies, and prototype-inherited config properties', async () => {
    const throwingSource = { mode: 'mic-only', liveNotes: false };
    Object.defineProperty(throwingSource, 'source', {
      enumerable: true,
      get() {
        throw new Error('SOURCE_GETTER_EXPLODED');
      },
    });

    const throwingMode = { source: 'microphone', liveNotes: false };
    Object.defineProperty(throwingMode, 'mode', {
      enumerable: true,
      get() {
        throw new Error('MODE_GETTER_EXPLODED');
      },
    });

    const throwingLiveNotes = { source: 'microphone', mode: 'mic-only' };
    Object.defineProperty(throwingLiveNotes, 'liveNotes', {
      enumerable: true,
      get() {
        throw new Error('LIVENOTES_GETTER_EXPLODED');
      },
    });

    const hostileProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('PROXY_TRAP_EXPLODED');
        },
      },
    );

    const inheritedProto = { source: 'microphone', mode: 'mic-only', liveNotes: false };
    const inheritedCfg = Object.create(inheritedProto) as Record<string, unknown>;

    expect(isValidWorkerStartConfig(throwingSource)).toBe(false);
    expect(isValidWorkerStartConfig(throwingMode)).toBe(false);
    expect(isValidWorkerStartConfig(throwingLiveNotes)).toBe(false);
    expect(isValidWorkerStartConfig(hostileProxy)).toBe(false);
    expect(isValidWorkerStartConfig(inheritedCfg)).toBe(false);

    const h = setupWave108Harness();
    await expect(h.triggerStart(throwingSource)).resolves.toBeUndefined();
    await expect(h.triggerStart(throwingMode)).resolves.toBeUndefined();
    await expect(h.triggerStart(throwingLiveNotes)).resolves.toBeUndefined();
    await expect(h.triggerStart(hostileProxy)).resolves.toBeUndefined();
    await expect(h.triggerStart(inheritedCfg)).resolves.toBeUndefined();

    expect(h.readyCalls).toHaveLength(5);
    expect(h.readyCalls.every((r) => r.ok === false && r.error === 'INVALID_CONFIG')).toBe(true);
    expect(Wave108FakeAudioContext.instances).toHaveLength(0);
    expect(h.getUserMedia).not.toHaveBeenCalled();
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    h.dispose();
  });

  it('snapshots validated config fields once so a TOCTOU getter cannot mutate or throw after validation', async () => {
    const h = setupWave108Harness();
    let sourceReads = 0;
    let modeReads = 0;
    let liveNotesReads = 0;

    const toctouCfg = {};
    Object.defineProperty(toctouCfg, 'source', {
      enumerable: true,
      get() {
        sourceReads += 1;
        if (sourceReads === 1) return 'microphone';
        throw new Error('SECOND_SOURCE_READ_SHOULD_NOT_HAPPEN');
      },
    });
    Object.defineProperty(toctouCfg, 'mode', {
      enumerable: true,
      get() {
        modeReads += 1;
        if (modeReads === 1) return 'mic-only';
        return 'wasapi';
      },
    });
    Object.defineProperty(toctouCfg, 'liveNotes', {
      enumerable: true,
      get() {
        liveNotesReads += 1;
        if (liveNotesReads === 1) return false;
        return true;
      },
    });

    await h.triggerStart(toctouCfg);
    expect(sourceReads).toBe(1);
    expect(modeReads).toBe(1);
    expect(liveNotesReads).toBe(1);
    expect(h.readyCalls).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm;codecs=opus' }]);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    expect(Wave108FakeMediaRecorder.instances).toHaveLength(1);

    await h.triggerStop();
    h.dispose();
  });

  it('rolls back offStop and marks worker disposed when bridge.onWorkerStart throws during bootCaptureWorker', async () => {
    let capturedStopCb!: () => Promise<void>;
    const offStop = vi.fn();
    const workerStopped = vi.fn();

    vi.stubGlobal('window', {
      ludyDesktopBridge: {
        onWorkerStop: (cb: () => Promise<void>) => {
          capturedStopCb = cb;
          return offStop;
        },
        onWorkerStart: () => {
          throw new Error('START_LISTENER_REGISTER_FAILED');
        },
        onWorkerPcm: () => () => undefined,
        workerReady: () => undefined,
        workerStopped,
        workerChunk: () => undefined,
        workerLevels: () => undefined,
        workerUnexpectedEnd: () => undefined,
      },
    });

    expect(() => bootCaptureWorker()).toThrow('START_LISTENER_REGISTER_FAILED');
    expect(offStop).toHaveBeenCalledTimes(1);
    expect(typeof capturedStopCb).toBe('function');

    // Even if a broken bridge still invokes the stop callback after rollback, it stays inert.
    await capturedStopCb();
    expect(workerStopped).not.toHaveBeenCalled();
  });
});

describe('worker.ts worklet stop ordering, PCM buffer guards, and synchronous track-end detection (#11607)', () => {
  it('posts { type: "stop" } before { type: "clear" } during worklet cleanup and preserves clear even if stop post throws', async () => {
    const h = setupWave108Harness();
    await h.triggerStart({ source: 'system-audio', mode: 'wasapi', liveNotes: false });
    await h.triggerStop();

    expect(h.portMessages).toEqual([{ type: 'stop' }, { type: 'clear' }]);
    expect(h.portMessages.at(-1)).toEqual({ type: 'clear' });
    expect(h.workletPortRef.current?.onmessage).toBeNull();
    expect(h.portClose).toHaveBeenCalledTimes(1);
    expect(h.workletDisconnect).toHaveBeenCalledTimes(1);
    h.dispose();

    const hThrow = setupWave108Harness({ throwOnWorkletStopPost: true });
    await hThrow.triggerStart({ source: 'system-audio', mode: 'wasapi', liveNotes: false });
    await hThrow.triggerStop();

    expect(hThrow.portMessages).toEqual([{ type: 'clear' }]);
    expect(hThrow.portClose).toHaveBeenCalledTimes(1);
    expect(hThrow.workletDisconnect).toHaveBeenCalledTimes(1);
    hThrow.dispose();
  });

  it('drops detached, throwing, and oversized PCM buffers while allowing valid buffers up to MAX_PCM_FRAME_BYTES', async () => {
    const h = setupWave108Harness();
    await h.triggerStart({ source: 'system-audio', mode: 'wasapi', liveNotes: false });

    // Real detached ArrayBuffer via transfer().
    const transferred = new ArrayBuffer(16);
    transferred.transfer();
    expect(() => h.triggerPcm(transferred)).not.toThrow();

    // ArrayBuffer with throwing .detached getter.
    const throwingDetached = new ArrayBuffer(16);
    Object.defineProperty(throwingDetached, 'detached', {
      get() {
        throw new Error('DETACHED_GETTER_THREW');
      },
    });
    expect(() => h.triggerPcm(throwingDetached)).not.toThrow();

    // Oversized buffer above MAX_PCM_FRAME_BYTES is dropped.
    const oversized = new ArrayBuffer(MAX_PCM_FRAME_BYTES + 1);
    expect(() => h.triggerPcm(oversized)).not.toThrow();
    expect(h.portMessages).toHaveLength(0);

    // Exact MAX_PCM_FRAME_BYTES boundary is accepted.
    const atLimit = new ArrayBuffer(MAX_PCM_FRAME_BYTES);
    expect(() => h.triggerPcm(atLimit)).not.toThrow();
    expect(h.portMessages).toEqual([atLimit]);

    await h.triggerStop();
    h.dispose();
  });

  it('guards missing/throwing track.addEventListener and immediately fires workerUnexpectedEnd for already-ended tracks', async () => {
    // 1. Display track already ended before attachment -> immediate 'unknown'.
    const endedDisplay = createTrack({ readyState: 'ended', omitAddEventListener: true });
    const hDisplay = setupWave108Harness({ displayAudioTracks: [endedDisplay] });
    await hDisplay.triggerStart({ source: 'system-audio', mode: 'system-fallback', liveNotes: false });
    expect(hDisplay.unexpectedEnds).toEqual(['unknown']);
    await hDisplay.triggerStop();
    hDisplay.dispose();

    // 2. Mic track already ended before attachment -> immediate 'device_lost'.
    const endedMic = createTrack({ readyState: 'ended', omitAddEventListener: true });
    const hMic = setupWave108Harness({ micTracks: [endedMic] });
    await hMic.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(hMic.unexpectedEnds).toEqual(['device_lost']);
    await hMic.triggerStop();
    hMic.dispose();

    // 3. Tracks with missing or throwing addEventListener / readyState getter do not crash start or stop.
    const noListenerDisplay = createTrack({ omitAddEventListener: true });
    const throwingListenerMic = createTrack({ throwOnAddEventListener: true, throwOnReadyState: true });
    const hResilient = setupWave108Harness({
      displayAudioTracks: [noListenerDisplay],
      micTracks: [throwingListenerMic],
    });
    await hResilient.triggerStart({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: false });
    expect(hResilient.readyCalls).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm;codecs=opus' }]);
    expect(hResilient.unexpectedEnds).toEqual([]);
    await hResilient.triggerStop();
    expect(hResilient.stoppedCount()).toBe(1);
    hResilient.dispose();
  });
});

describe('worker.ts bounded activeStop() emit-chain drain (#11607)', () => {
  it('bounds stalled mainEmitChain arriving after stop when pendingReads starts empty and clears drain timer', async () => {
    vi.useFakeTimers();
    const h = setupWave108Harness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    const mainRec = Wave108FakeMediaRecorder.instances[0]!;
    mainRec.onStopHook = (rec) => {
      // Schedule after await Promise.all(stopPromises) resumes so pendingReads.size === 0 on initial drain entry,
      // then emit a hanging chunk during the initial Promise.allSettled([mainTail, liveTail]) wait.
      void Promise.resolve()
        .then(() => undefined)
        .then(() => undefined)
        .then(() => {
          rec.emitDeferredChunk(new Promise<ArrayBuffer>(() => undefined));
        });
    };

    const stopPromise = h.triggerStop();
    await vi.advanceTimersByTimeAsync(RECORDER_DRAIN_TIMEOUT_MS - 1);
    expect(h.stoppedCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await stopPromise;

    expect(h.stoppedCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    h.dispose();
  });

  it('bounds stalled liveEmitChain arriving after stop and flushes valid post-stop microtask chunks while clearing timers', async () => {
    vi.useFakeTimers();
    const h = setupWave108Harness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = Wave108FakeMediaRecorder.instances[0]!;
    const liveRec = Wave108FakeMediaRecorder.instances[1]!;

    mainRec.onStopHook = (rec) => {
      void Promise.resolve()
        .then(() => undefined)
        .then(() => undefined)
        .then(() => {
          rec.emitBytes(new Uint8Array([0x42]));
        });
    };
    liveRec.onStopHook = (rec) => {
      void Promise.resolve()
        .then(() => undefined)
        .then(() => undefined)
        .then(() => {
          rec.emitDeferredChunk(new Promise<ArrayBuffer>(() => undefined));
        });
    };

    const stopPromise = h.triggerStop();
    await vi.advanceTimersByTimeAsync(RECORDER_DRAIN_TIMEOUT_MS);
    await stopPromise;

    expect(h.chunks).toEqual([{ kind: 'main', seq: 0, mimeType: 'audio/webm;codecs=opus', firstByte: 0x42 }]);
    expect(h.stoppedCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    h.dispose();
  });

  it('clears the drain timer immediately in finally on clean stop with empty pendingReads', async () => {
    vi.useFakeTimers();
    const h = setupWave108Harness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    await h.triggerStop();
    expect(h.stoppedCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    h.dispose();
  });
});

describe('worker.ts getter-safe ondataavailable reads and sanitized IPC error payloads (#11607)', () => {
  it('isolates throwing ev.data, blob.size, and recorder.mimeType getters on both main and live recorders', async () => {
    const h = setupWave108Harness();
    Wave108FakeMediaRecorder.throwMimeTypeOnConstruct = true;
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    // workerReady({ ok: true }) also survives throwing mainRecorder.mimeType getter via candidateMime fallback.
    expect(h.readyCalls).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm;codecs=opus' }]);

    const mainRec = Wave108FakeMediaRecorder.instances[0]!;
    const liveRec = Wave108FakeMediaRecorder.instances[1]!;

    const throwingEvData: FakeChunkEvent = {};
    Object.defineProperty(throwingEvData, 'data', {
      get() {
        throw new Error('EV_DATA_GETTER_THREW');
      },
    });

    const throwingBlobSize: FakeBlob = {
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    };
    Object.defineProperty(throwingBlobSize, 'size', {
      get() {
        throw new Error('BLOB_SIZE_GETTER_THREW');
      },
    });

    const nanBlobSize: FakeBlob = {
      size: Number.NaN,
      arrayBuffer: async () => new Uint8Array([2]).buffer,
    };

    for (const rec of [mainRec, liveRec]) {
      expect(() => rec.emitEvent(throwingEvData)).not.toThrow();
      expect(() => rec.emitEvent({ data: throwingBlobSize })).not.toThrow();
      expect(() => rec.emitEvent({ data: nanBlobSize })).not.toThrow();
    }

    // Subsequent valid chunks still emit with contiguous seq 0 and fallback candidate MIME.
    mainRec.emitBytes(new Uint8Array([0x11]));
    liveRec.emitBytes(new Uint8Array([0x22]));
    await h.triggerStop();

    expect(h.chunks).toEqual([
      { kind: 'main', seq: 0, mimeType: 'audio/webm;codecs=opus', firstByte: 0x11 },
      { kind: 'live', seq: 0, mimeType: 'audio/webm;codecs=opus', firstByte: 0x22 },
    ]);
    h.dispose();
  });

  it('sanitizes control, BiDi, invisible, and lone-surrogate chars, caps code points, and falls back on blank/throwing errors', async () => {
    // Strips C0/C1, BiDi overrides, invisible fillers, variation selectors, tags, and lone surrogates; collapses newlines/tabs.
    const dirty = 'Audio\u0000\u001B\u007F\u0080\u009F\r\n\t\u202Edevice\u200B\uFEFF\u2800\u3164\uFE0F\u{E0001}\uDC00\uD800 lost';
    expect(sanitizeWorkerErrorMessage(new Error(dirty))).toBe('Audio device lost');

    // Blank, invisible-only, lone-surrogate-only, non-Error, and throwing .message getter fall back to CAPTURE_WORKER_FAILED.
    expect(sanitizeWorkerErrorMessage(new Error(''))).toBe('CAPTURE_WORKER_FAILED');
    expect(sanitizeWorkerErrorMessage(new Error('   \r\n\t  '))).toBe('CAPTURE_WORKER_FAILED');
    expect(sanitizeWorkerErrorMessage(new Error('\u0000\u001b\u202E\u200B\u2800\uDC00\uD800'))).toBe('CAPTURE_WORKER_FAILED');
    expect(sanitizeWorkerErrorMessage('raw string')).toBe('CAPTURE_WORKER_FAILED');
    expect(sanitizeWorkerErrorMessage(null)).toBe('CAPTURE_WORKER_FAILED');

    const throwingMessageErr = new Error('ignored');
    Object.defineProperty(throwingMessageErr, 'message', {
      get() {
        throw new Error('MESSAGE_GETTER_EXPLODED');
      },
    });
    expect(sanitizeWorkerErrorMessage(throwingMessageErr)).toBe('CAPTURE_WORKER_FAILED');

    // TOCTOU Error.message getter is read only once.
    let messageReads = 0;
    const toctouMessageErr = new Error('ignored');
    Object.defineProperty(toctouMessageErr, 'message', {
      get() {
        messageReads += 1;
        return messageReads === 1 ? 'ONCE_ONLY_ERR' : (undefined as unknown as string);
      },
    });
    expect(sanitizeWorkerErrorMessage(toctouMessageErr)).toBe('ONCE_ONLY_ERR');
    expect(messageReads).toBe(1);

    // Code-point cap never splits surrogate pairs.
    const astralBurst = '😀'.repeat(MAX_WORKER_ERROR_CODE_POINTS + 50);
    const capped = sanitizeWorkerErrorMessage(new Error(astralBurst));
    expect(Array.from(capped)).toHaveLength(MAX_WORKER_ERROR_CODE_POINTS);
    expect(capped).toBe('😀'.repeat(MAX_WORKER_ERROR_CODE_POINTS));

    // End-to-end catch path in onWorkerStart delivers sanitized message via bridge.workerReady.
    const h = setupWave108Harness();
    Wave108FakeAudioContext.ctorError = new Error('Init\u0000\r\n\u202Efailed\uDC00: ' + 'x'.repeat(250));
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    const expectedPrefix = 'Init failed: ';
    const expected = expectedPrefix + 'x'.repeat(MAX_WORKER_ERROR_CODE_POINTS - expectedPrefix.length);
    expect(h.readyCalls).toEqual([{ ok: false, error: expected }]);

    // Blank/control-only error on catch path falls back to CAPTURE_WORKER_FAILED.
    Wave108FakeAudioContext.ctorError = new Error('\u0007\u202E\u200B\uD800');
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(h.readyCalls[1]).toEqual({ ok: false, error: 'CAPTURE_WORKER_FAILED' });

    h.dispose();
  });
});
