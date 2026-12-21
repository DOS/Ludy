// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for #10948 (apps/desktop/src/capture/ui/worker.ts):
// 1. Pre-start MediaRecorder handler attachment (initial header chunk preservation), nullish/paused guards, and gap-free seq numbering.
// 2. Strict source/mode privacy gate in isValidWorkerStartConfig + capture setup and guarded navigator.mediaDevices.
// 3. Single workerReady delivery when bridge.workerReady throws and full onMainError teardown (liveRecorder + levelTimer).
// 4. Clamped/non-finite-safe rmsFloat and monotonic performance.now() active clock with Date.now() fallback.
// 5. Per-track try/catch isolation in setTracksEnabled/cleanup and explicit AudioNode .disconnect() in runCleanup.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootCaptureWorker, isValidWorkerStartConfig, rmsFloat } from '../src/capture/ui/worker.ts';

interface FakeChunkBlob {
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface FakeChunkEvent {
  data?: FakeChunkBlob | null;
}

interface TrackMock {
  enabled: boolean;
  stop: ReturnType<typeof vi.fn>;
  addEventListener: (type: string, cb: () => void) => void;
  removeEventListener: (type: string, cb: () => void) => void;
}

function createTrackMock(opts?: { throwOnToggle?: boolean; throwOnStop?: boolean }): TrackMock {
  const listeners = new Set<() => void>();
  let enabledValue = true;
  const stop = vi.fn(() => {
    if (opts?.throwOnStop) throw new Error('TRACK_STOP_FAILED');
  });
  return {
    get enabled() {
      return enabledValue;
    },
    set enabled(next: boolean) {
      if (opts?.throwOnToggle) throw new Error('USB_MIC_DISCONNECTED');
      enabledValue = next;
    },
    stop,
    addEventListener(type: string, cb: () => void) {
      if (type === 'ended') listeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === 'ended') listeners.delete(cb);
    },
  };
}

class HardeningFakeMediaRecorder {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType: string;
  ondataavailable: ((ev: FakeChunkEvent | null | undefined) => void) | null = null;
  readonly stopListeners = new Set<() => void>();
  readonly errorListeners = new Set<() => void>();
  readonly requestedMime: string | undefined;
  readonly isLive: boolean;
  stopCalls = 0;
  pauseCalls = 0;
  resumeCalls = 0;
  hadHandlersAtStart = false;

  static instances: HardeningFakeMediaRecorder[] = [];
  static supportedMimes = new Set<string>(['audio/webm;codecs=opus', 'audio/webm']);
  static onStartHook: ((rec: HardeningFakeMediaRecorder) => void) | null = null;

  static isTypeSupported(t: string): boolean {
    return HardeningFakeMediaRecorder.supportedMimes.has(t);
  }

  constructor(_stream: unknown, opts?: { mimeType?: string; audioBitsPerSecond?: number }) {
    this.requestedMime = opts?.mimeType;
    this.mimeType = opts?.mimeType ?? 'audio/webm';
    this.isLive = opts?.audioBitsPerSecond !== undefined;
    HardeningFakeMediaRecorder.instances.push(this);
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
    this.hadHandlersAtStart =
      typeof this.ondataavailable === 'function' && this.stopListeners.size === 1 && this.errorListeners.size === 1;
    this.state = 'recording';
    HardeningFakeMediaRecorder.onStartHook?.(this);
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
    for (const cb of Array.from(this.stopListeners)) cb();
  }

  fireError(): void {
    this.state = 'inactive';
    for (const cb of Array.from(this.errorListeners)) cb();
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
}

interface TrackedNodes {
  mixDisconnect: ReturnType<typeof vi.fn>;
  sourceDisconnects: Array<ReturnType<typeof vi.fn>>;
  analyserDisconnects: Array<ReturnType<typeof vi.fn>>;
  closeCalls: number;
}

function createFakeAudioContextClass(opts?: { throwOnFirstDisconnect?: boolean }) {
  const tracked: TrackedNodes = {
    mixDisconnect: vi.fn(),
    sourceDisconnects: [],
    analyserDisconnects: [],
    closeCalls: 0,
  };
  let disconnectCount = 0;

  class HardeningFakeAudioContext {
    state: 'running' | 'suspended' | 'closed' = 'running';
    audioWorklet = { addModule: vi.fn(async () => undefined) };

    createMediaStreamDestination() {
      return {
        stream: {},
        disconnect: tracked.mixDisconnect,
      };
    }

    createMediaStreamSource() {
      const disconnect = vi.fn(() => {
        disconnectCount += 1;
        if (opts?.throwOnFirstDisconnect && disconnectCount === 1) {
          throw new Error('SOURCE_DISCONNECT_FAILED');
        }
      });
      tracked.sourceDisconnects.push(disconnect);
      return {
        connect: vi.fn(),
        disconnect,
      };
    }

    createAnalyser() {
      const disconnect = vi.fn();
      tracked.analyserDisconnects.push(disconnect);
      return {
        fftSize: 1024,
        getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0.25),
        disconnect,
      };
    }

    async close() {
      tracked.closeCalls += 1;
      this.state = 'closed';
    }
  }

  return { HardeningFakeAudioContext, tracked };
}

function setupHardeningHarness(opts?: {
  throwOnReadyOk?: boolean;
  throwOnFirstDisconnect?: boolean;
  mediaDevices?: Record<string, unknown> | null;
  micTracks?: TrackMock[];
  displayAudioTracks?: TrackMock[];
  displayVideoTracks?: TrackMock[];
}) {
  HardeningFakeMediaRecorder.instances = [];
  HardeningFakeMediaRecorder.supportedMimes = new Set(['audio/webm;codecs=opus', 'audio/webm']);
  HardeningFakeMediaRecorder.onStartHook = null;

  const { HardeningFakeAudioContext, tracked } = createFakeAudioContextClass({
    throwOnFirstDisconnect: opts?.throwOnFirstDisconnect ?? false,
  });

  const micTracks = opts?.micTracks ?? [createTrackMock()];
  const displayAudioTracks = opts?.displayAudioTracks ?? [createTrackMock()];
  const displayVideoTracks = opts?.displayVideoTracks ?? [createTrackMock()];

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

  vi.stubGlobal('AudioContext', HardeningFakeAudioContext);
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = { postMessage: vi.fn(), onmessage: null, close: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal('MediaRecorder', HardeningFakeMediaRecorder);
  vi.stubGlobal(
    'navigator',
    opts?.mediaDevices === null
      ? {}
      : {
          mediaDevices: opts?.mediaDevices ?? {
            getUserMedia,
            getDisplayMedia,
          },
        },
  );

  let onStart!: (cfg: unknown) => Promise<void>;
  let onStop!: () => Promise<void>;
  let onPause!: () => void;
  let onResume!: () => void;

  const readyCalls: Array<{ ok: boolean; error?: string; micMissing?: boolean; mimeType?: string }> = [];
  const chunks: Array<{ kind: 'main' | 'live'; seq: number; firstByte: number; offsetMs: number; durationMs: number }> = [];
  const levels: Array<{ loopbackRms: number; micRms: number }> = [];
  const unexpectedEnds: string[] = [];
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
      onWorkerPause: (cb: typeof onPause) => {
        onPause = cb;
        return () => undefined;
      },
      onWorkerResume: (cb: typeof onResume) => {
        onResume = cb;
        return () => undefined;
      },
      onWorkerPcm: () => () => undefined,
      workerReady: (res: { ok: boolean; error?: string; micMissing?: boolean; mimeType?: string }) => {
        readyCalls.push(res);
        if (opts?.throwOnReadyOk && res.ok) {
          throw new Error('BRIDGE_READY_IPC_THROW');
        }
      },
      workerStopped: () => {
        stoppedCount += 1;
      },
      workerChunk: (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; offsetMs: number; durationMs: number }) => {
        chunks.push({
          kind: chunk.kind,
          seq: chunk.seq,
          firstByte: new Uint8Array(chunk.bytes)[0] ?? -1,
          offsetMs: chunk.offsetMs,
          durationMs: chunk.durationMs,
        });
      },
      workerLevels: (lvl: { loopbackRms: number; micRms: number }) => {
        levels.push(lvl);
      },
      workerUnexpectedEnd: (reason: string) => {
        unexpectedEnds.push(reason);
      },
    },
  });

  const dispose = bootCaptureWorker();
  return {
    dispose,
    tracked,
    getUserMedia,
    getDisplayMedia,
    micTracks,
    displayAudioTracks,
    displayVideoTracks,
    readyCalls,
    chunks,
    levels,
    unexpectedEnds,
    stoppedCount: () => stoppedCount,
    triggerStart: (cfg: unknown) => onStart(cfg),
    triggerStop: () => onStop(),
    triggerPause: () => onPause(),
    triggerResume: () => onResume(),
  };
}

afterEach(() => {
  HardeningFakeMediaRecorder.onStartHook = null;
  HardeningFakeMediaRecorder.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('worker.ts pre-start handler attachment, paused/nullish guards, and gap-free seq (#10948)', () => {
  it('attaches ondataavailable/stop/error before start() so initial header chunks emitted during start() are preserved, and isolates failed MIME candidates', async () => {
    const h = setupHardeningHarness();
    HardeningFakeMediaRecorder.onStartHook = (rec) => {
      // First MIME candidate throws after emitting a bogus event during start(); fallback must succeed cleanly.
      if (!rec.isLive && rec.requestedMime === 'audio/webm;codecs=opus') {
        rec.emitBytes(new Uint8Array([0xee]));
        rec.fireError();
        throw new Error('OPUS_START_FAILED');
      }
      // Winning candidates emit initial container header synchronously inside start().
      rec.emitBytes(new Uint8Array([rec.isLive ? 0x2a : 0x1a, 0x45]));
    };

    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    // Instances: [0] failed main opus, [1] active main webm, [2] active live opus.
    const failedMain = HardeningFakeMediaRecorder.instances[0]!;
    const activeMain = HardeningFakeMediaRecorder.instances[1]!;
    const activeLive = HardeningFakeMediaRecorder.instances[2]!;

    expect(failedMain.hadHandlersAtStart).toBe(true);
    expect(activeMain.hadHandlersAtStart).toBe(true);
    expect(activeLive.hadHandlersAtStart).toBe(true);
    expect(failedMain.ondataavailable).toBeNull();
    expect(failedMain.stopListeners.size).toBe(0);
    expect(failedMain.errorListeners.size).toBe(0);
    expect(h.unexpectedEnds).toEqual([]);

    await h.triggerStop();

    expect(h.chunks.filter((c) => c.kind === 'main')).toEqual([
      expect.objectContaining({ kind: 'main', seq: 0, firstByte: 0x1a }),
    ]);
    expect(h.chunks.filter((c) => c.kind === 'live')).toEqual([
      expect.objectContaining({ kind: 'live', seq: 0, firstByte: 0x2a }),
    ]);
    h.dispose();
  });

  it('guards mainRecorder.ondataavailable against nullish ev/data and (paused && !stopping), and keeps mainSeq/liveSeq gap-free across failed blob reads', async () => {
    vi.useFakeTimers();
    const h = setupHardeningHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = HardeningFakeMediaRecorder.instances[0]!;
    const liveRec = HardeningFakeMediaRecorder.instances[1]!;

    // Nullish event, nullish data, and zero-byte blobs never throw or burn sequence numbers.
    expect(() => mainRec.emitEvent(undefined)).not.toThrow();
    expect(() => mainRec.emitEvent(null)).not.toThrow();
    expect(() => mainRec.emitEvent({ data: null })).not.toThrow();
    expect(() => mainRec.emitEvent({ data: { size: 0, arrayBuffer: async () => new ArrayBuffer(0) } })).not.toThrow();
    expect(() => liveRec.emitEvent({ data: null })).not.toThrow();

    // Rejected arrayBuffer, synchronous arrayBuffer throw, and empty resolved buffer must NOT advance seq.
    vi.advanceTimersByTime(5_000);
    mainRec.emitEvent({ data: { size: 4, arrayBuffer: () => Promise.reject(new Error('READ_FAIL')) } });
    mainRec.emitEvent({
      data: {
        size: 4,
        arrayBuffer: () => {
          throw new Error('SYNC_READ_FAIL');
        },
      },
    });
    mainRec.emitEvent({ data: { size: 4, arrayBuffer: async () => new ArrayBuffer(0) } });
    mainRec.emitBytes(new Uint8Array([10]));

    liveRec.emitEvent({ data: { size: 4, arrayBuffer: () => Promise.reject(new Error('LIVE_READ_FAIL')) } });
    vi.advanceTimersByTime(10_000);
    liveRec.emitBytes(new Uint8Array([20]));

    // Stray mainRecorder and liveRecorder chunks emitted while paused (and not stopping) are dropped.
    h.triggerPause();
    mainRec.emitBytes(new Uint8Array([99]));
    liveRec.emitBytes(new Uint8Array([98]));

    // Resume and emit a second valid chunk on each recorder -> contiguous seq 0, 1.
    h.triggerResume();
    vi.advanceTimersByTime(5_000);
    mainRec.emitBytes(new Uint8Array([11]));
    liveRec.emitBytes(new Uint8Array([21]));

    await h.triggerStop();

    const mainChunks = h.chunks.filter((c) => c.kind === 'main');
    const liveChunks = h.chunks.filter((c) => c.kind === 'live');
    expect(mainChunks.map((c) => ({ seq: c.seq, firstByte: c.firstByte }))).toEqual([
      { seq: 0, firstByte: 10 },
      { seq: 1, firstByte: 11 },
    ]);
    expect(liveChunks.map((c) => ({ seq: c.seq, firstByte: c.firstByte, durationMs: c.durationMs }))).toEqual([
      { seq: 0, firstByte: 20, durationMs: 15_000 },
      { seq: 1, firstByte: 21, durationMs: 5_000 },
    ]);
    h.dispose();
  });
});

describe('worker.ts strict source/mode privacy gate and guarded navigator.mediaDevices (#10948)', () => {
  it('validates the full source/mode matrix and rejects all contradictory privacy combinations', () => {
    // Valid pairs
    expect(isValidWorkerStartConfig({ source: 'microphone', mode: 'mic-only', liveNotes: false })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio', mode: 'wasapi', liveNotes: false })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio', mode: 'coreaudio', liveNotes: true })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio', mode: 'system-fallback', liveNotes: false })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio-and-microphone', mode: 'wasapi', liveNotes: true })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio-and-microphone', mode: 'coreaudio', liveNotes: false })).toBe(true);
    expect(isValidWorkerStartConfig({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: true })).toBe(true);

    // Contradictory pairs must fail closed
    expect(isValidWorkerStartConfig({ source: 'microphone', mode: 'wasapi', liveNotes: false })).toBe(false);
    expect(isValidWorkerStartConfig({ source: 'microphone', mode: 'coreaudio', liveNotes: false })).toBe(false);
    expect(isValidWorkerStartConfig({ source: 'microphone', mode: 'system-fallback', liveNotes: false })).toBe(false);
    expect(isValidWorkerStartConfig({ source: 'system-audio', mode: 'mic-only', liveNotes: false })).toBe(false);
    expect(isValidWorkerStartConfig({ source: 'system-audio-and-microphone', mode: 'mic-only', liveNotes: true })).toBe(false);
  });

  it('rejects contradictory source/mode pairs in onWorkerStart without opening any audio device or loopback', async () => {
    const h = setupHardeningHarness();

    for (const badPair of [
      { source: 'microphone', mode: 'wasapi', liveNotes: false },
      { source: 'microphone', mode: 'coreaudio', liveNotes: true },
      { source: 'microphone', mode: 'system-fallback', liveNotes: false },
      { source: 'system-audio', mode: 'mic-only', liveNotes: false },
      { source: 'system-audio-and-microphone', mode: 'mic-only', liveNotes: false },
    ]) {
      await h.triggerStart(badPair);
    }

    expect(h.readyCalls).toHaveLength(5);
    expect(h.readyCalls.every((r) => r.ok === false && r.error === 'INVALID_CONFIG')).toBe(true);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.getUserMedia).not.toHaveBeenCalled();
    expect(HardeningFakeMediaRecorder.instances).toHaveLength(0);
    h.dispose();
  });

  it('fails closed cleanly when navigator.mediaDevices is unavailable for system-fallback and microphone captures', async () => {
    const h = setupHardeningHarness({ mediaDevices: null });

    await h.triggerStart({ source: 'system-audio', mode: 'system-fallback', liveNotes: false });
    expect(h.readyCalls[0]).toEqual({ ok: false, error: 'DISPLAY_MEDIA_UNAVAILABLE' });
    expect(h.tracked.closeCalls).toBe(1);

    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(h.readyCalls[1]).toEqual({ ok: false, error: 'MICROPHONE_UNAVAILABLE' });
    expect(h.tracked.closeCalls).toBe(2);

    // Dual-source WASAPI capture degrades gracefully with micMissing=true instead of throwing TypeError.
    await h.triggerStart({ source: 'system-audio-and-microphone', mode: 'wasapi', liveNotes: false });
    expect(h.readyCalls[2]).toEqual({ ok: true, micMissing: true, mimeType: 'audio/webm;codecs=opus' });

    await h.triggerStop();
    h.dispose();
  });
});

describe('worker.ts single workerReady delivery and full onMainError teardown (#10948)', () => {
  it('does not emit a duplicate workerReady({ ok: false }) when bridge.workerReady({ ok: true }) throws', async () => {
    const h = setupHardeningHarness({ throwOnReadyOk: true });

    await expect(h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false })).resolves.toBeUndefined();
    expect(h.readyCalls).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm;codecs=opus' }]);
    expect(h.tracked.closeCalls).toBe(0);

    await h.triggerStop();
    expect(h.stoppedCount()).toBe(1);
    expect(h.tracked.closeCalls).toBe(1);
    h.dispose();
  });

  it('stops liveRecorder and clears levelTimer immediately when mainRecorder fires error', async () => {
    vi.useFakeTimers();
    const h = setupHardeningHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = HardeningFakeMediaRecorder.instances[0]!;
    const liveRec = HardeningFakeMediaRecorder.instances[1]!;

    // Confirm levelTimer is ticking before failure.
    vi.advanceTimersByTime(500);
    expect(h.levels).toHaveLength(1);

    // Main recorder errors -> liveRecorder stops immediately, levelTimer clears immediately, unexpectedEnd fires once.
    mainRec.fireError();
    expect(h.unexpectedEnds).toEqual(['unknown']);
    expect(liveRec.stopCalls).toBe(1);
    expect(liveRec.ondataavailable).toBeNull();
    expect(liveRec.stopListeners.size).toBe(0);
    expect(liveRec.errorListeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Further timer ticks and late live chunks emit nothing.
    vi.advanceTimersByTime(2_000);
    expect(h.levels).toHaveLength(1);
    liveRec.emitBytes(new Uint8Array([77]));
    await Promise.resolve();
    expect(h.chunks.filter((c) => c.kind === 'live')).toEqual([]);

    await h.triggerStop();
    expect(h.stoppedCount()).toBe(1);
    h.dispose();
  });

  it('replays a synchronous error raised inside winning mainRecorder.start() without emitting workerReady({ ok: true }) or starting liveRecorder/levelTimer', async () => {
    vi.useFakeTimers();
    const h = setupHardeningHarness();
    HardeningFakeMediaRecorder.onStartHook = (rec) => {
      if (!rec.isLive) {
        rec.fireError();
      }
    };

    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    expect(HardeningFakeMediaRecorder.instances).toHaveLength(1);
    expect(h.unexpectedEnds).toEqual(['unknown']);
    expect(h.readyCalls).toEqual([]);
    expect(h.tracked.closeCalls).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    h.dispose();
  });
});

describe('worker.ts rmsFloat clamping and monotonic active-duration clock (#10948)', () => {
  it('clamps finite spikes to [-1, 1], skips non-finite samples in numerator and denominator, and guards non-Float32Array inputs', () => {
    expect(Object.is(rmsFloat(new Float32Array(0)), 0)).toBe(true);
    expect(Object.is(rmsFloat(new Float32Array([0, -0, 0])), 0)).toBe(true);
    expect(rmsFloat(null as unknown as Float32Array)).toBe(0);
    expect(rmsFloat(undefined as unknown as Float32Array)).toBe(0);
    expect(rmsFloat({} as unknown as Float32Array)).toBe(0);
    expect(rmsFloat([0.5, -0.5] as unknown as Float32Array)).toBe(0);
    expect(rmsFloat(Object.create(Float32Array.prototype) as Float32Array)).toBe(0);
    expect(rmsFloat(new Uint8Array(4) as unknown as Float32Array)).toBe(0);

    const detachedBuf = new ArrayBuffer(8);
    const detachedView = new Float32Array(detachedBuf);
    detachedBuf.transfer();
    expect(rmsFloat(detachedView)).toBe(0);

    // Non-finite samples excluded from both numerator and denominator.
    expect(rmsFloat(new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]))).toBe(0);
    expect(rmsFloat(new Float32Array([0.5, Number.NaN, -0.5, Number.POSITIVE_INFINITY]))).toBeCloseTo(0.5, 6);

    // Out-of-range finite spikes clamp to [-1, 1] rather than exceeding 1 or overflowing to false silence 0.
    expect(rmsFloat(new Float32Array([2.5, -10, 3e38]))).toBe(1);
    const mixedSpikes = rmsFloat(new Float32Array([Number.NaN, 5, 0, -5, Number.NEGATIVE_INFINITY]));
    expect(mixedSpikes).toBeCloseTo(Math.sqrt(2 / 3), 6);
    expect(mixedSpikes).toBeGreaterThan(0);
    expect(mixedSpikes).toBeLessThanOrEqual(1);
  });

  it('uses monotonic performance.now() so wall-clock Date.now() jumps do not corrupt bankedMs, offsetMs, or durationMs, and falls back to Date.now() when unavailable', async () => {
    let monoMs = 1_000;
    let wallMs = 1_700_000_000_000;
    vi.stubGlobal('performance', { now: () => monoMs });
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallMs);

    try {
      const h = setupHardeningHarness();
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

      const mainRec = HardeningFakeMediaRecorder.instances[0]!;
      const liveRec = HardeningFakeMediaRecorder.instances[1]!;

      // Advance monotonic clock by 5 s while NTP jumps wall-clock forward by +1 hour.
      monoMs += 5_000;
      wallMs += 3_600_000;
      mainRec.emitBytes(new Uint8Array([1]));
      liveRec.emitBytes(new Uint8Array([2]));

      // Pause after 10 s active while wall-clock jumps backward by -2 hours.
      monoMs += 5_000;
      wallMs -= 7_200_000;
      h.triggerPause();

      // Remain paused for 30 s monotonic time (must not count toward active duration).
      monoMs += 30_000;
      wallMs += 600_000;
      h.triggerResume();

      // Record 4 s more active -> total active = 14 s, live delta since first chunk = 9 s.
      monoMs += 4_000;
      wallMs -= 1_000_000;
      mainRec.emitBytes(new Uint8Array([3]));
      liveRec.emitBytes(new Uint8Array([4]));

      await h.triggerStop();

      const mainChunks = h.chunks.filter((c) => c.kind === 'main');
      const liveChunks = h.chunks.filter((c) => c.kind === 'live');
      expect(mainChunks.map((c) => c.offsetMs)).toEqual([5_000, 14_000]);
      expect(liveChunks.map((c) => ({ offsetMs: c.offsetMs, durationMs: c.durationMs }))).toEqual([
        { offsetMs: 5_000, durationMs: 5_000 },
        { offsetMs: 14_000, durationMs: 9_000 },
      ]);
      h.dispose();

      // Verify clean fallback to Date.now() when performance is unavailable.
      vi.stubGlobal('performance', undefined);
      const hFallback = setupHardeningHarness();
      wallMs = 2_000_000;
      await hFallback.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
      const fallbackMain = HardeningFakeMediaRecorder.instances[0]!;
      wallMs += 7_500;
      fallbackMain.emitBytes(new Uint8Array([9]));
      await hFallback.triggerStop();
      expect(hFallback.chunks[0]?.offsetMs).toBe(7_500);
      hFallback.dispose();
    } finally {
      dateSpy.mockRestore();
    }
  });
});

describe('worker.ts per-track isolation and explicit AudioNode disconnect in cleanup (#10948)', () => {
  it('isolates throwing track enabled toggles during pause/resume and throwing track.stop() during teardown, while disconnecting all AudioNodes', async () => {
    const brokenDisplayTrack = createTrackMock({ throwOnToggle: true, throwOnStop: true });
    const healthyDisplayTrack = createTrackMock();
    const brokenMicTrack = createTrackMock({ throwOnToggle: true, throwOnStop: true });
    const healthyMicTrack = createTrackMock();
    const videoTrack = createTrackMock({ throwOnStop: true });

    const h = setupHardeningHarness({
      throwOnFirstDisconnect: true,
      displayAudioTracks: [brokenDisplayTrack, healthyDisplayTrack],
      displayVideoTracks: [videoTrack],
      micTracks: [brokenMicTrack, healthyMicTrack],
    });

    await h.triggerStart({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: false });
    const mainRec = HardeningFakeMediaRecorder.instances[0]!;

    // Pause and resume survive disconnected USB mic track throwing on .enabled setter and still toggle healthy tracks.
    expect(() => h.triggerPause()).not.toThrow();
    expect(healthyDisplayTrack.enabled).toBe(false);
    expect(healthyMicTrack.enabled).toBe(false);
    expect(mainRec.state).toBe('paused');

    expect(() => h.triggerResume()).not.toThrow();
    expect(healthyDisplayTrack.enabled).toBe(true);
    expect(healthyMicTrack.enabled).toBe(true);
    expect(mainRec.state).toBe('recording');

    // Stop isolates throwing track.stop() and throwing AudioNode.disconnect() so all remaining tracks stop and all 5 nodes disconnect.
    await h.triggerStop();

    expect(brokenDisplayTrack.stop).toHaveBeenCalledTimes(1);
    expect(healthyDisplayTrack.stop).toHaveBeenCalledTimes(1);
    expect(brokenMicTrack.stop).toHaveBeenCalledTimes(1);
    expect(healthyMicTrack.stop).toHaveBeenCalledTimes(1);

    // AudioNodes: displaySource, micSource, loopbackAnalyser, micAnalyser, mix.
    expect(h.tracked.sourceDisconnects).toHaveLength(2);
    expect(h.tracked.sourceDisconnects[0]).toHaveBeenCalledTimes(1);
    expect(h.tracked.sourceDisconnects[1]).toHaveBeenCalledTimes(1);
    expect(h.tracked.analyserDisconnects).toHaveLength(2);
    expect(h.tracked.analyserDisconnects[0]).toHaveBeenCalledTimes(1);
    expect(h.tracked.analyserDisconnects[1]).toHaveBeenCalledTimes(1);
    expect(h.tracked.mixDisconnect).toHaveBeenCalledTimes(1);
    expect(h.tracked.closeCalls).toBe(1);
    expect(h.stoppedCount()).toBe(1);
    h.dispose();
  });
});
