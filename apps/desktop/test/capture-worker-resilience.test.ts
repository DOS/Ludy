// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit tests for #9976:
// 1. Strictly ordered main/live workerChunk delivery (mainEmitChain, liveEmitChain) and stop flush ordering.
// 2. Bounded stopRecorder() timeout when MediaRecorder.stop() never fires 'stop', plus timer cleanup on normal stop/error.
// 3. Isolated main/live pause()/resume() error handling and AudioContext statechange auto-resume + cleanup.
// 4. PCM worklet 0..3 byte tail carry-over across unaligned splits, sample-based queue cap (MAX_QUEUED_SAMPLES), and clear reset.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_QUEUED_SAMPLES, PCM_WORKLET_NAME, registerPcmWorklet } from '../src/capture/ui/pcm-worklet.ts';
import {
  bootCaptureWorker,
  desktopAudioMimeCandidates,
  pickDesktopAudioMime,
  RECORDER_DRAIN_TIMEOUT_MS,
  RECORDER_STOP_TIMEOUT_MS,
  rmsFloat,
} from '../src/capture/ui/worker.ts';

interface FakeChunkEvent {
  data: {
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
  };
}

class ResilienceFakeMediaRecorder {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((ev: FakeChunkEvent) => void) | null = null;
  stopCalls = 0;
  pauseCalls = 0;
  resumeCalls = 0;
  throwOnPause = false;
  throwOnResume = false;
  emitStopEventOnStop = true;
  asyncStopDelayMs: number | null = null;
  private readonly stopListeners: Array<() => void> = [];
  private readonly errorListeners: Array<() => void> = [];

  static instances: ResilienceFakeMediaRecorder[] = [];
  static isTypeSupported(t: string): boolean {
    return t === 'audio/webm;codecs=opus';
  }

  constructor() {
    ResilienceFakeMediaRecorder.instances.push(this);
  }

  addEventListener(type: string, cb: () => void): void {
    if (type === 'stop') this.stopListeners.push(cb);
    if (type === 'error') this.errorListeners.push(cb);
  }

  start(): void {
    this.state = 'recording';
  }

  pause(): void {
    this.pauseCalls += 1;
    if (this.throwOnPause) {
      throw new Error('PAUSE_FAILED');
    }
    this.state = 'paused';
  }

  resume(): void {
    this.resumeCalls += 1;
    if (this.throwOnResume) {
      throw new Error('RESUME_FAILED');
    }
    this.state = 'recording';
  }

  emitDeferredChunk(promise: Promise<ArrayBuffer>, size = 4): void {
    this.ondataavailable?.({
      data: {
        size,
        arrayBuffer: () => promise,
      },
    });
  }

  fireStop(): void {
    this.state = 'inactive';
    for (const cb of this.stopListeners.splice(0)) cb();
  }

  fireError(): void {
    this.state = 'inactive';
    for (const cb of this.errorListeners.slice()) cb();
  }

  stop(): void {
    this.stopCalls += 1;
    if (!this.emitStopEventOnStop) {
      // Simulate Chromium MediaRecorder hang where stop() never emits 'stop'.
      return;
    }
    if (this.asyncStopDelayMs !== null) {
      const delay = this.asyncStopDelayMs;
      setTimeout(() => {
        this.fireStop();
      }, delay);
      return;
    }
    this.fireStop();
  }
}

class ResilienceFakeAudioContext {
  state: 'running' | 'suspended' | 'interrupted' | 'closed' = 'running';
  audioWorklet = { addModule: async () => undefined };
  resumeCalls = 0;
  closeCalls = 0;
  rejectResume = false;
  throwSyncOnResume = false;
  private readonly stateChangeListeners = new Set<() => void>();

  static instances: ResilienceFakeAudioContext[] = [];

  constructor() {
    ResilienceFakeAudioContext.instances.push(this);
  }

  addEventListener(type: string, cb: () => void): void {
    if (type === 'statechange') this.stateChangeListeners.add(cb);
  }

  removeEventListener(type: string, cb: () => void): void {
    if (type === 'statechange') this.stateChangeListeners.delete(cb);
  }

  listenerCount(): number {
    return this.stateChangeListeners.size;
  }

  emitStateChange(nextState: 'running' | 'suspended' | 'interrupted' | 'closed'): void {
    this.state = nextState;
    for (const cb of Array.from(this.stateChangeListeners)) cb();
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    if (this.throwSyncOnResume) {
      throw new Error('AUDIO_CTX_RESUME_SYNC_FAILED');
    }
    if (this.rejectResume) {
      return Promise.reject(new Error('AUDIO_CTX_RESUME_FAILED'));
    }
    this.state = 'running';
    return Promise.resolve();
  }

  createMediaStreamDestination(): { stream: Record<string, never> } {
    return { stream: {} };
  }

  createAnalyser(): { fftSize: number; getFloatTimeDomainData(buf: Float32Array): void } {
    return { fftSize: 1024, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0) };
  }

  createMediaStreamSource(): { connect: ReturnType<typeof vi.fn> } {
    return { connect: vi.fn() };
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.state = 'closed';
  }
}

function setupWorkerHarness() {
  ResilienceFakeMediaRecorder.instances = [];
  ResilienceFakeAudioContext.instances = [];

  const micTrack = {
    enabled: true,
    stop: vi.fn(),
    addEventListener: vi.fn(),
  };

  vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = { postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal('MediaRecorder', ResilienceFakeMediaRecorder);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia: async () => ({
        getAudioTracks: () => [micTrack],
        getTracks: () => [micTrack],
      }),
    },
  });

  let onStart!: (cfg: { source: string; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }) => Promise<void>;
  let onStop!: () => Promise<void>;
  let onPause!: () => void;
  let onResume!: () => void;
  const events: string[] = [];
  const chunks: Array<{ kind: 'main' | 'live'; seq: number; firstByte: number }> = [];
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
      workerReady: (res: { ok: boolean }) => events.push(`ready:${res.ok}`),
      workerStopped: () => {
        stoppedCount += 1;
        events.push('stopped');
      },
      workerChunk: (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer }) => {
        const firstByte = new Uint8Array(chunk.bytes)[0] ?? -1;
        chunks.push({ kind: chunk.kind, seq: chunk.seq, firstByte });
        events.push(`${chunk.kind}:${chunk.seq}:${firstByte}`);
      },
      workerLevels: () => undefined,
      workerUnexpectedEnd: (reason: string) => events.push(`ended:${reason}`),
    },
  });

  bootCaptureWorker();

  return {
    micTrack,
    events,
    chunks,
    stoppedCount: () => stoppedCount,
    triggerStart: (cfg: { source: string; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }) => onStart(cfg),
    triggerStop: () => onStop(),
    triggerPause: () => onPause(),
    triggerResume: () => onResume(),
  };
}

function createWorkletProcessor() {
  const g = globalThis as Record<string, unknown>;
  const prevProc = g.AudioWorkletProcessor;
  const prevReg = g.registerProcessor;

  class FakeAudioWorkletProcessor {
    port = { onmessage: null as ((ev: { data: unknown }) => void) | null };
  }
  let registeredCtor:
    | (new () => FakeAudioWorkletProcessor & { process(i: Float32Array[][], o: Float32Array[][]): boolean })
    | null = null;
  g.AudioWorkletProcessor = FakeAudioWorkletProcessor;
  g.registerProcessor = (name: string, ctor: typeof registeredCtor) => {
    if (name === PCM_WORKLET_NAME) registeredCtor = ctor;
  };
  registerPcmWorklet();
  const proc = new registeredCtor!();

  return {
    proc,
    restore: () => {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  ResilienceFakeMediaRecorder.instances = [];
  ResilienceFakeAudioContext.instances = [];
});

describe('worker.ts chunk emit ordering and stop flush (#9976)', () => {
  it('emits workerChunk strictly in ondataavailable order when chunk 0 resolves slower than chunk 1, and awaits chains before workerStopped', async () => {
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    const liveRec = ResilienceFakeMediaRecorder.instances[1]!;

    let resolveMain0!: (buf: ArrayBuffer) => void;
    let resolveLive0!: (buf: ArrayBuffer) => void;
    const main0Promise = new Promise<ArrayBuffer>((resolve) => {
      resolveMain0 = resolve;
    });
    const live0Promise = new Promise<ArrayBuffer>((resolve) => {
      resolveLive0 = resolve;
    });

    // Emit chunk 0 (slow) then chunk 1 (fast) on both recorders.
    mainRec.emitDeferredChunk(main0Promise);
    mainRec.emitDeferredChunk(Promise.resolve(new Uint8Array([20, 21]).buffer));
    liveRec.emitDeferredChunk(live0Promise);
    liveRec.emitDeferredChunk(Promise.resolve(new Uint8Array([40, 41]).buffer));

    // Flush microtasks: chunk 1 must remain queued behind chunk 0 for both recorders.
    await Promise.resolve();
    await Promise.resolve();
    expect(h.chunks).toEqual([]);

    // Trigger stop while chunk 0 reads are still pending: workerStopped must wait for chains.
    const stopPromise = h.triggerStop();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.stoppedCount()).toBe(0);

    // Release slow chunk 0 reads -> strict [0, 1] ordering for both main and live before stopped.
    resolveMain0(new Uint8Array([10, 11]).buffer);
    resolveLive0(new Uint8Array([30, 31]).buffer);
    await stopPromise;

    const mainChunks = h.chunks.filter((c) => c.kind === 'main');
    const liveChunks = h.chunks.filter((c) => c.kind === 'live');
    expect(mainChunks).toEqual([
      { kind: 'main', seq: 0, firstByte: 10 },
      { kind: 'main', seq: 1, firstByte: 20 },
    ]);
    expect(liveChunks).toEqual([
      { kind: 'live', seq: 0, firstByte: 30 },
      { kind: 'live', seq: 1, firstByte: 40 },
    ]);
    expect(h.events.at(-1)).toBe('stopped');
  });

  it('keeps emitting subsequent chunks even if an earlier Blob.arrayBuffer() rejects', async () => {
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    const liveRec = ResilienceFakeMediaRecorder.instances[1]!;

    mainRec.emitDeferredChunk(Promise.reject(new Error('BLOB_READ_FAILED')));
    mainRec.emitDeferredChunk(Promise.resolve(new Uint8Array([55]).buffer));
    liveRec.emitDeferredChunk(Promise.reject(new Error('LIVE_BLOB_READ_FAILED')));
    liveRec.emitDeferredChunk(Promise.resolve(new Uint8Array([66]).buffer));

    await h.triggerStop();

    expect(h.chunks).toEqual([
      { kind: 'main', seq: 0, firstByte: 55 },
      { kind: 'live', seq: 0, firstByte: 66 },
    ]);
    expect(h.stoppedCount()).toBe(1);
  });
});

describe('worker.ts bounded stopRecorder() timeout (#9976)', () => {
  it('settles after RECORDER_STOP_TIMEOUT_MS, cleans up resources, and calls workerStopped when MediaRecorder never emits stop', async () => {
    vi.useFakeTimers();
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    const liveRec = ResilienceFakeMediaRecorder.instances[1]!;
    const ctx = ResilienceFakeAudioContext.instances[0]!;

    mainRec.emitStopEventOnStop = false;
    liveRec.emitStopEventOnStop = false;

    const stopPromise = h.triggerStop();
    await vi.advanceTimersByTimeAsync(RECORDER_STOP_TIMEOUT_MS - 1);
    expect(h.stoppedCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await stopPromise;

    expect(h.stoppedCount()).toBe(1);
    expect(h.micTrack.stop).toHaveBeenCalledTimes(1);
    expect(ctx.closeCalls).toBe(1);
    expect(ctx.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the stopRecorder timeout immediately when stop resolves asynchronously before the deadline', async () => {
    vi.useFakeTimers();
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    mainRec.asyncStopDelayMs = 100;

    const stopPromise = h.triggerStop();
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;

    expect(h.stoppedCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds stop drain when a Blob.arrayBuffer() never settles and stays below the 4000 ms outer kill timeout', async () => {
    vi.useFakeTimers();
    expect(RECORDER_STOP_TIMEOUT_MS + RECORDER_DRAIN_TIMEOUT_MS).toBeLessThan(4_000);

    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    mainRec.emitDeferredChunk(new Promise<ArrayBuffer>(() => undefined));

    const stopPromise = h.triggerStop();
    await vi.advanceTimersByTimeAsync(RECORDER_DRAIN_TIMEOUT_MS - 1);
    expect(h.stoppedCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await stopPromise;

    expect(h.stoppedCount()).toBe(1);
    expect(h.micTrack.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('worker.ts isolated pause/resume and AudioContext statechange recovery (#9976)', () => {
  it('isolates throwing liveRecorder.pause() so mainRecorder pauses and liveFailed disables further live chunks', async () => {
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    const liveRec = ResilienceFakeMediaRecorder.instances[1]!;
    liveRec.throwOnPause = true;

    expect(() => h.triggerPause()).not.toThrow();
    expect(mainRec.state).toBe('paused');
    expect(mainRec.pauseCalls).toBe(1);
    expect(h.micTrack.enabled).toBe(false);
    expect(liveRec.ondataavailable).toBeNull();
    expect(liveRec.stopCalls).toBe(1);

    // Late live chunk cannot emit; resume and stop complete cleanly for mainRecorder.
    liveRec.emitDeferredChunk(Promise.resolve(new Uint8Array([99]).buffer));
    h.triggerResume();
    expect(mainRec.state).toBe('recording');
    expect(liveRec.resumeCalls).toBe(0);

    await h.triggerStop();
    expect(h.chunks.filter((c) => c.kind === 'live')).toEqual([]);
    expect(h.stoppedCount()).toBe(1);
  });

  it('isolates throwing mainRecorder.pause() and throwing liveRecorder.resume()', async () => {
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    const liveRec = ResilienceFakeMediaRecorder.instances[1]!;
    mainRec.throwOnPause = true;

    expect(() => h.triggerPause()).not.toThrow();
    expect(liveRec.state).toBe('paused');
    expect(liveRec.pauseCalls).toBe(1);

    liveRec.throwOnResume = true;
    expect(() => h.triggerResume()).not.toThrow();
    expect(liveRec.ondataavailable).toBeNull();
    expect(liveRec.stopCalls).toBe(1);

    await h.triggerStop();
    expect(h.stoppedCount()).toBe(1);
  });

  it('auto-resumes AudioContext on statechange to suspended while active+unpaused, skips while paused, and detaches on cleanup', async () => {
    const h = setupWorkerHarness();
    await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });

    const ctx = ResilienceFakeAudioContext.instances[0]!;
    expect(ctx.listenerCount()).toBe(1);
    expect(ctx.resumeCalls).toBe(0);

    // Active and unpaused -> statechange('suspended') and ('interrupted') trigger ctx.resume().
    ctx.emitStateChange('suspended');
    expect(ctx.resumeCalls).toBe(1);
    expect(ctx.state).toBe('running');

    ctx.emitStateChange('interrupted');
    expect(ctx.resumeCalls).toBe(2);
    expect(ctx.state).toBe('running');

    // Rejected resume during active recording is swallowed cleanly.
    ctx.rejectResume = true;
    ctx.emitStateChange('suspended');
    await Promise.resolve();
    expect(ctx.resumeCalls).toBe(3);
    ctx.rejectResume = false;

    // While paused -> statechange('suspended') does NOT call ctx.resume().
    h.triggerPause();
    ctx.emitStateChange('suspended');
    expect(ctx.resumeCalls).toBe(3);

    // Synchronous throw from ctx.resume() during worker resume must not abort mainRecorder.resume().
    const mainRec = ResilienceFakeMediaRecorder.instances[0]!;
    ctx.throwSyncOnResume = true;
    expect(() => h.triggerResume()).not.toThrow();
    expect(ctx.resumeCalls).toBe(4);
    expect(mainRec.state).toBe('recording');
    ctx.throwSyncOnResume = false;

    // Pause and resume again with healthy ctx -> ctx recovers to 'running'.
    h.triggerPause();
    ctx.emitStateChange('suspended');
    h.triggerResume();
    expect(ctx.resumeCalls).toBe(5);
    expect(ctx.state).toBe('running');

    // Cleanup removes statechange listener so post-stop events never call ctx.resume().
    await h.triggerStop();
    expect(ctx.listenerCount()).toBe(0);
    ctx.emitStateChange('suspended');
    expect(ctx.resumeCalls).toBe(5);
  });
});

describe('pcm-worklet.ts tail carry-over, sample-based backlog cap, and clear reset (#9976)', () => {
  it('carries over 0..3 trailing bytes across split PCM buffers ([6 bytes], then [2 bytes], and odd splits) without channel shift', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      // Frame 0: L=16384 (0.5), R=-16384 (-0.5); Frame 1: L=8192 (0.25), R=-8192 (-0.25).
      const full = new Uint8Array(8);
      const dv = new DataView(full.buffer);
      dv.setInt16(0, 16384, true);
      dv.setInt16(2, -16384, true);
      dv.setInt16(4, 8192, true);
      dv.setInt16(6, -8192, true);

      // Push first 6 bytes: frame 0 emits immediately, trailing 2 bytes stay in tailBytes.
      proc.port.onmessage?.({ data: full.slice(0, 6).buffer });
      const left1 = new Float32Array(2);
      const right1 = new Float32Array(2);
      proc.process([], [[left1, right1]]);
      expect(left1[0]).toBeCloseTo(0.5, 4);
      expect(right1[0]).toBeCloseTo(-0.5, 4);
      expect(left1[1]).toBe(0);
      expect(right1[1]).toBe(0);

      // Push remaining 2 bytes: combines with tailBytes to emit frame 1 cleanly without channel swap.
      proc.port.onmessage?.({ data: full.slice(6, 8).buffer });
      const left2 = new Float32Array(1);
      const right2 = new Float32Array(1);
      proc.process([], [[left2, right2]]);
      expect(left2[0]).toBeCloseTo(0.25, 4);
      expect(right2[0]).toBeCloseTo(-0.25, 4);

      // Verify 1-byte and odd splits across 3 stereo frames (12 bytes total: 1 + 2 + 2 + 6 + 1).
      const oddFull = new Uint8Array(12);
      const oddDv = new DataView(oddFull.buffer);
      oddDv.setInt16(0, 4096, true);
      oddDv.setInt16(2, -4096, true);
      oddDv.setInt16(4, 12288, true);
      oddDv.setInt16(6, -12288, true);
      oddDv.setInt16(8, 24576, true);
      oddDv.setInt16(10, -24576, true);

      proc.port.onmessage?.({ data: oddFull.slice(0, 1).buffer });
      proc.port.onmessage?.({ data: oddFull.slice(1, 3).buffer });
      proc.port.onmessage?.({ data: oddFull.slice(3, 5).buffer });
      proc.port.onmessage?.({ data: oddFull.slice(5, 11).buffer });
      proc.port.onmessage?.({ data: oddFull.slice(11, 12).buffer });

      const leftOdd = new Float32Array(3);
      const rightOdd = new Float32Array(3);
      proc.process([], [[leftOdd, rightOdd]]);
      expect(leftOdd[0]).toBeCloseTo(4096 / 32768, 4);
      expect(rightOdd[0]).toBeCloseTo(-4096 / 32768, 4);
      expect(leftOdd[1]).toBeCloseTo(12288 / 32768, 4);
      expect(rightOdd[1]).toBeCloseTo(-12288 / 32768, 4);
      expect(leftOdd[2]).toBeCloseTo(24576 / 32768, 4);
      expect(rightOdd[2]).toBeCloseTo(-24576 / 32768, 4);
    } finally {
      restore();
    }
  });

  it('resets both tailBytes and queuedSamples on { type: "clear" }', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      // Leave 2 bytes in tailBytes and 1 frame in queue, then clear.
      const dirty = new Uint8Array(6);
      const dirtyDv = new DataView(dirty.buffer);
      dirtyDv.setInt16(0, 16384, true);
      dirtyDv.setInt16(2, -16384, true);
      dirtyDv.setInt16(4, 32767, true);
      proc.port.onmessage?.({ data: dirty.buffer });
      proc.port.onmessage?.({ data: { type: 'clear' } });

      // Next aligned 4-byte frame must not merge with the discarded 2-byte tail.
      const clean = new Uint8Array(4);
      const cleanDv = new DataView(clean.buffer);
      cleanDv.setInt16(0, 8192, true);
      cleanDv.setInt16(2, -8192, true);
      proc.port.onmessage?.({ data: clean.buffer });

      const left = new Float32Array(2);
      const right = new Float32Array(2);
      proc.process([], [[left, right]]);
      expect(left[0]).toBeCloseTo(0.25, 4);
      expect(right[0]).toBeCloseTo(-0.25, 4);
      expect(left[1]).toBe(0);
      expect(right[1]).toBe(0);
    } finally {
      restore();
    }
  });

  it('caps backlog by total queued samples (MAX_QUEUED_SAMPLES) rather than chunk count while keeping stereo alignment', () => {
    const { proc, restore } = createWorkletProcessor();
    try {
      // 150 tiny chunks (each 1 stereo frame = 2 samples, total 300 samples << MAX_QUEUED_SAMPLES): none dropped.
      for (let i = 0; i < 150; i++) {
        const frame = new Uint8Array(4);
        const dv = new DataView(frame.buffer);
        dv.setInt16(0, 100 + i, true);
        dv.setInt16(2, -(100 + i), true);
        proc.port.onmessage?.({ data: frame.buffer });
      }
      const smallLeft = new Float32Array(150);
      const smallRight = new Float32Array(150);
      proc.process([], [[smallLeft, smallRight]]);
      expect(smallLeft[0]).toBeCloseTo(100 / 32768, 5);
      expect(smallRight[0]).toBeCloseTo(-100 / 32768, 5);
      expect(smallLeft[149]).toBeCloseTo(249 / 32768, 5);
      expect(smallRight[149]).toBeCloseTo(-249 / 32768, 5);

      // Overflow MAX_QUEUED_SAMPLES across 3 chunks: 100_000 + 100_000 + 40_000 = 240_000 samples (> 192_000).
      // Oldest 48_000 samples (24_000 frames) must be trimmed while keeping L positive and R negative.
      const makeFilledChunk = (sampleCount: number, leftVal: number, rightVal: number): ArrayBuffer => {
        const buf = new ArrayBuffer(sampleCount * 2);
        const view = new Int16Array(buf);
        for (let i = 0; i < sampleCount; i += 2) {
          view[i] = leftVal;
          view[i + 1] = rightVal;
        }
        return buf;
      };

      proc.port.onmessage?.({ data: makeFilledChunk(100_000, 4096, -4096) });
      proc.port.onmessage?.({ data: makeFilledChunk(100_000, 8192, -8192) });
      proc.port.onmessage?.({ data: makeFilledChunk(40_000, 16384, -16384) });

      // Total remaining frames must equal MAX_QUEUED_SAMPLES / 2 (96_000 frames):
      // 26_000 frames from chunk 1 (4096/-4096), 50_000 from chunk 2 (8192/-8192), 20_000 from chunk 3 (16384/-16384).
      const totalFrames = MAX_QUEUED_SAMPLES / 2;
      const outLeft = new Float32Array(totalFrames + 1);
      const outRight = new Float32Array(totalFrames + 1);
      proc.process([], [[outLeft, outRight]]);

      expect(outLeft[0]).toBeCloseTo(4096 / 32768, 4);
      expect(outRight[0]).toBeCloseTo(-4096 / 32768, 4);
      expect(outLeft[25_999]).toBeCloseTo(4096 / 32768, 4);
      expect(outRight[25_999]).toBeCloseTo(-4096 / 32768, 4);
      expect(outLeft[26_000]).toBeCloseTo(8192 / 32768, 4);
      expect(outRight[26_000]).toBeCloseTo(-8192 / 32768, 4);
      expect(outLeft[76_000]).toBeCloseTo(16384 / 32768, 4);
      expect(outRight[76_000]).toBeCloseTo(-16384 / 32768, 4);
      expect(outLeft[totalFrames - 1]).toBeCloseTo(16384 / 32768, 4);
      expect(outRight[totalFrames - 1]).toBeCloseTo(-16384 / 32768, 4);
      // Frame right after MAX_QUEUED_SAMPLES / 2 must be silence (queue drained cleanly).
      expect(outLeft[totalFrames]).toBe(0);
      expect(outRight[totalFrames]).toBe(0);

      // Single oversized chunk (> MAX_QUEUED_SAMPLES) keeps only the newest MAX_QUEUED_SAMPLES stereo-aligned samples.
      const hugeSamples = MAX_QUEUED_SAMPLES + 2_000;
      const hugeBuf = new ArrayBuffer(hugeSamples * 2);
      const hugeView = new Int16Array(hugeBuf);
      for (let i = 0; i < 2_000; i += 2) {
        hugeView[i] = 1024;
        hugeView[i + 1] = -1024;
      }
      for (let i = 2_000; i < hugeSamples; i += 2) {
        hugeView[i] = 16384;
        hugeView[i + 1] = -16384;
      }
      proc.port.onmessage?.({ data: hugeBuf });
      const hugeLeft = new Float32Array(totalFrames + 1);
      const hugeRight = new Float32Array(totalFrames + 1);
      proc.process([], [[hugeLeft, hugeRight]]);
      expect(hugeLeft[0]).toBeCloseTo(16384 / 32768, 4);
      expect(hugeRight[0]).toBeCloseTo(-16384 / 32768, 4);
      expect(hugeLeft[totalFrames - 1]).toBeCloseTo(16384 / 32768, 4);
      expect(hugeRight[totalFrames - 1]).toBeCloseTo(-16384 / 32768, 4);
      expect(hugeLeft[totalFrames]).toBe(0);

      // Odd byteOffset Uint8Array view is handled via aligned copy without RangeError.
      const raw = new Uint8Array(5);
      const rawDv = new DataView(raw.buffer);
      rawDv.setInt16(1, 16384, true);
      rawDv.setInt16(3, -16384, true);
      const oddView = raw.subarray(1, 5);
      expect(oddView.byteOffset).toBe(1);
      expect(() => proc.port.onmessage?.({ data: oddView })).not.toThrow();
      const oddOutL = new Float32Array(1);
      const oddOutR = new Float32Array(1);
      proc.process([], [[oddOutL, oddOutR]]);
      expect(oddOutL[0]).toBeCloseTo(0.5, 4);
      expect(oddOutR[0]).toBeCloseTo(-0.5, 4);
    } finally {
      restore();
    }
  });
});

interface TrackWithListeners {
  enabled: boolean;
  stop: ReturnType<typeof vi.fn>;
  addEventListener(type: string, cb: () => void): void;
  removeEventListener(type: string, cb: () => void): void;
  fireEnded(): void;
  endedListenerCount(): number;
}

function createFakeTrack(): TrackWithListeners {
  const endedListeners = new Set<() => void>();
  return {
    enabled: true,
    stop: vi.fn(),
    addEventListener(type: string, cb: () => void) {
      if (type === 'ended') endedListeners.add(cb);
    },
    removeEventListener(type: string, cb: () => void) {
      if (type === 'ended') endedListeners.delete(cb);
    },
    fireEnded() {
      for (const cb of Array.from(endedListeners)) cb();
    },
    endedListenerCount() {
      return endedListeners.size;
    },
  };
}

describe('worker.ts MIME fallback, listener teardown, PCM/RMS guards, and config validation (#10290)', () => {
  it('builds ordered desktopAudioMimeCandidates ending in undefined and tolerates throwing isSupported probes', () => {
    expect(desktopAudioMimeCandidates(() => true)).toEqual([
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/ogg',
      undefined,
    ]);
    expect(desktopAudioMimeCandidates((t) => t === 'audio/webm' || t === 'audio/ogg')).toEqual([
      'audio/webm',
      'audio/ogg',
      undefined,
    ]);
    expect(desktopAudioMimeCandidates(() => false)).toEqual([undefined]);
    expect(
      desktopAudioMimeCandidates((t) => {
        if (t === 'audio/webm;codecs=opus') throw new Error('PROBE_FAILED');
        return t === 'audio/ogg';
      }),
    ).toEqual(['audio/ogg', undefined]);
    expect(pickDesktopAudioMime(() => false)).toBeUndefined();
    expect(pickDesktopAudioMime((t) => t === 'audio/ogg')).toBe('audio/ogg');
  });

  it('falls back across MIME candidates and browser default on constructor/start errors for mainRecorder and liveRecorder independently', async () => {
    const attempts: Array<{ mimeType: string | undefined; audioBitsPerSecond: number | undefined; phase: string }> = [];
    const createdRecorders: Array<{ mimeType: string; isLive: boolean; emitChunk(byteVal: number): void }> = [];

    class FallbackFakeMediaRecorder {
      state: 'inactive' | 'recording' | 'paused' = 'inactive';
      mimeType: string;
      ondataavailable: ((ev: FakeChunkEvent) => void) | null = null;
      private readonly isLive: boolean;
      private readonly requestedMime: string | undefined;
      private readonly stopListeners = new Set<() => void>();
      private readonly errorListeners = new Set<() => void>();

      static isTypeSupported(t: string): boolean {
        return t === 'audio/webm;codecs=opus' || t === 'audio/webm';
      }

      constructor(_stream: unknown, opts?: { mimeType?: string; audioBitsPerSecond?: number }) {
        this.isLive = opts?.audioBitsPerSecond !== undefined;
        this.requestedMime = opts?.mimeType;
        attempts.push({ mimeType: opts?.mimeType, audioBitsPerSecond: opts?.audioBitsPerSecond, phase: 'ctor' });
        // Main recorder throws in constructor for opus, throws in start() for audio/webm, succeeds on default (undefined).
        if (!this.isLive && opts?.mimeType === 'audio/webm;codecs=opus') {
          throw new Error('OPUS_CTOR_UNSUPPORTED');
        }
        // Live recorder throws in constructor for audio/webm;codecs=opus and succeeds on audio/webm independently.
        if (this.isLive && opts?.mimeType === 'audio/webm;codecs=opus') {
          throw new Error('LIVE_OPUS_UNSUPPORTED');
        }
        this.mimeType = opts?.mimeType ?? 'audio/ogg';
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
        attempts.push({
          mimeType: this.requestedMime,
          audioBitsPerSecond: this.isLive ? 64_000 : undefined,
          phase: 'start',
        });
        if (!this.isLive && this.requestedMime === 'audio/webm') {
          throw new Error('WEBM_START_FAILED');
        }
        this.state = 'recording';
        createdRecorders.push({
          mimeType: this.mimeType,
          isLive: this.isLive,
          emitChunk: (byteVal: number) => {
            this.ondataavailable?.({
              data: {
                size: 2,
                arrayBuffer: async () => new Uint8Array([byteVal, byteVal]).buffer,
              },
            });
          },
        });
      }

      stop(): void {
        this.state = 'inactive';
        for (const cb of Array.from(this.stopListeners)) cb();
        this.stopListeners.clear();
      }
    }

    const micTrack = createFakeTrack();
    vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
    vi.stubGlobal('MediaRecorder', FallbackFakeMediaRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [micTrack],
          getTracks: () => [micTrack],
        }),
      },
    });

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    const readyResults: Array<{ ok: boolean; error?: string; mimeType?: string }> = [];
    const emittedChunks: Array<{ kind: 'main' | 'live'; mimeType: string }> = [];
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
        onWorkerPcm: () => () => undefined,
        workerReady: (res: { ok: boolean; error?: string; mimeType?: string }) => readyResults.push(res),
        workerStopped: () => undefined,
        workerChunk: (chunk: { kind: 'main' | 'live'; mimeType: string }) => emittedChunks.push({ kind: chunk.kind, mimeType: chunk.mimeType }),
        workerLevels: () => undefined,
        workerUnexpectedEnd: () => undefined,
      },
    });

    const dispose = bootCaptureWorker();
    await onStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });

    expect(readyResults).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/ogg' }]);
    expect(attempts).toEqual([
      { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: undefined, phase: 'ctor' },
      { mimeType: 'audio/webm', audioBitsPerSecond: undefined, phase: 'ctor' },
      { mimeType: 'audio/webm', audioBitsPerSecond: undefined, phase: 'start' },
      { mimeType: undefined, audioBitsPerSecond: undefined, phase: 'ctor' },
      { mimeType: undefined, audioBitsPerSecond: undefined, phase: 'start' },
      { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64_000, phase: 'ctor' },
      { mimeType: 'audio/webm', audioBitsPerSecond: 64_000, phase: 'ctor' },
      { mimeType: 'audio/webm', audioBitsPerSecond: 64_000, phase: 'start' },
    ]);

    createdRecorders[0]!.emitChunk(1);
    createdRecorders[1]!.emitChunk(2);
    await onStop();

    expect(emittedChunks).toEqual([
      { kind: 'main', mimeType: 'audio/ogg' },
      { kind: 'live', mimeType: 'audio/webm' },
    ]);
    dispose();
  });

  it('fails capture cleanly with cleanup when all MIME candidates fail for mainRecorder, while keeping capture alive when all fail for liveRecorder', async () => {
    let failAllMain = false;

    class FailingCandidatesRecorder {
      state: 'inactive' | 'recording' | 'paused' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: FakeChunkEvent) => void) | null = null;
      private readonly stopListeners = new Set<() => void>();
      static isTypeSupported(t: string): boolean {
        return t === 'audio/webm;codecs=opus' || t === 'audio/webm';
      }
      constructor(_stream: unknown, opts?: { mimeType?: string; audioBitsPerSecond?: number }) {
        if (opts?.audioBitsPerSecond !== undefined) {
          throw new Error('LIVE_ALL_FAILED');
        }
        if (failAllMain) {
          throw new Error('MAIN_ALL_FAILED');
        }
      }
      addEventListener(type: string, cb: () => void): void {
        if (type === 'stop') this.stopListeners.add(cb);
      }
      removeEventListener(type: string, cb: () => void): void {
        if (type === 'stop') this.stopListeners.delete(cb);
      }
      start(): void {
        this.state = 'recording';
      }
      stop(): void {
        this.state = 'inactive';
        for (const cb of Array.from(this.stopListeners)) cb();
      }
    }

    const micTrack = createFakeTrack();
    vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
    vi.stubGlobal('MediaRecorder', FailingCandidatesRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [micTrack],
          getTracks: () => [micTrack],
        }),
      },
    });

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    const readyResults: Array<{ ok: boolean; error?: string; mimeType?: string }> = [];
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
        onWorkerPcm: () => () => undefined,
        workerReady: (res: { ok: boolean; error?: string; mimeType?: string }) => readyResults.push(res),
        workerStopped: () => undefined,
        workerChunk: () => undefined,
        workerLevels: () => undefined,
        workerUnexpectedEnd: () => undefined,
      },
    });

    const dispose = bootCaptureWorker();
    await onStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
    expect(readyResults[0]).toEqual({ ok: true, micMissing: false, mimeType: 'audio/webm' });
    await onStop();

    failAllMain = true;
    await onStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(readyResults[1]).toEqual({ ok: false, error: 'MAIN_ALL_FAILED' });
    expect(ResilienceFakeAudioContext.instances.at(-1)?.closeCalls).toBe(1);
    expect(micTrack.endedListenerCount()).toBe(0);
    dispose();
  });

  it('latches workerUnexpectedEnd to one-shot per run and explicitly detaches all track and recorder listeners on cleanup', async () => {
    class ListenerTrackingMediaRecorder {
      state: 'inactive' | 'recording' | 'paused' = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: FakeChunkEvent) => void) | null = null;
      readonly stopListeners = new Set<() => void>();
      readonly errorListeners = new Set<() => void>();
      static instances: ListenerTrackingMediaRecorder[] = [];
      static isTypeSupported(t: string): boolean {
        return t === 'audio/webm';
      }
      constructor() {
        ListenerTrackingMediaRecorder.instances.push(this);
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
      fireError(): void {
        for (const cb of Array.from(this.errorListeners)) cb();
      }
      stop(): void {
        this.state = 'inactive';
        // Intentionally keep stopListeners intact on stop() so only explicit removeEventListener clears them.
        for (const cb of Array.from(this.stopListeners)) cb();
      }
    }

    const displayAudioTrack = createFakeTrack();
    const displayVideoTrack = createFakeTrack();
    const micTrack = createFakeTrack();

    vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
    vi.stubGlobal('MediaRecorder', ListenerTrackingMediaRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getDisplayMedia: async () => ({
          getVideoTracks: () => [displayVideoTrack],
          getAudioTracks: () => [displayAudioTrack],
          getTracks: () => [displayAudioTrack],
          removeTrack: vi.fn(),
        }),
        getUserMedia: async () => ({
          getAudioTracks: () => [micTrack],
          getTracks: () => [micTrack],
        }),
      },
    });

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    const unexpectedEnds: string[] = [];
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
        onWorkerPcm: () => () => undefined,
        workerReady: () => undefined,
        workerStopped: () => undefined,
        workerChunk: () => undefined,
        workerLevels: () => undefined,
        workerUnexpectedEnd: (reason: string) => unexpectedEnds.push(reason),
      },
    });

    const dispose = bootCaptureWorker();
    await onStart({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: true });

    const mainRec = ListenerTrackingMediaRecorder.instances[0]!;
    const liveRec = ListenerTrackingMediaRecorder.instances[1]!;

    expect(displayAudioTrack.endedListenerCount()).toBe(1);
    expect(micTrack.endedListenerCount()).toBe(1);
    expect(mainRec.stopListeners.size).toBe(1);
    expect(mainRec.errorListeners.size).toBe(1);
    expect(liveRec.stopListeners.size).toBe(1);
    expect(liveRec.errorListeners.size).toBe(1);

    // Simultaneous mic track 'ended', display track 'ended', and mainRecorder 'error' emit at most once.
    micTrack.fireEnded();
    displayAudioTrack.fireEnded();
    mainRec.fireError();
    expect(unexpectedEnds).toEqual(['device_lost']);

    // Cleanup removes every track and recorder listener cleanly.
    await onStop();
    expect(displayAudioTrack.endedListenerCount()).toBe(0);
    expect(micTrack.endedListenerCount()).toBe(0);
    expect(mainRec.stopListeners.size).toBe(0);
    expect(mainRec.errorListeners.size).toBe(0);
    expect(liveRec.stopListeners.size).toBe(0);
    expect(liveRec.errorListeners.size).toBe(0);

    // A fresh run resets the one-shot unexpectedEndSent latch.
    await onStart({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: false });
    const run2MainRec = ListenerTrackingMediaRecorder.instances[2]!;
    run2MainRec.fireError();
    displayAudioTrack.fireEnded();
    expect(unexpectedEnds).toEqual(['device_lost', 'unknown']);

    dispose();
  });

  it('guards onWorkerPcm against invalid/detached/throwing payloads and clears + closes worklet.port on teardown', async () => {
    const portMessages: unknown[] = [];
    const portClose = vi.fn();
    let throwOnNextPost = false;
    const capturedPortRef: {
      current: {
        postMessage: (msg: unknown, transfer?: unknown[]) => void;
        onmessage: unknown;
        close: ReturnType<typeof vi.fn>;
      } | null;
    } = { current: null };
    const workletDisconnect = vi.fn();

    vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = {
          onmessage: (() => undefined) as unknown,
          postMessage: (msg: unknown) => {
            if (throwOnNextPost) {
              throwOnNextPost = false;
              throw new Error('PORT_DETACHED');
            }
            portMessages.push(msg);
          },
          close: portClose,
        };
        connect = vi.fn();
        disconnect = workletDisconnect;
        constructor() {
          capturedPortRef.current = this.port;
        }
      },
    );
    vi.stubGlobal('MediaRecorder', ResilienceFakeMediaRecorder);

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    let onPcm!: (buf: unknown) => void;
    const offPcm = vi.fn();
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
        workerReady: () => undefined,
        workerStopped: () => undefined,
        workerChunk: () => undefined,
        workerLevels: () => undefined,
        workerUnexpectedEnd: () => undefined,
      },
    });

    const dispose = bootCaptureWorker();
    await onStart({ source: 'system-audio', mode: 'wasapi', liveNotes: false });

    // Valid non-empty ArrayBuffer forwards.
    const goodBuf = new Uint8Array([1, 2, 3, 4]).buffer;
    onPcm(goodBuf);
    expect(portMessages).toEqual([goodBuf]);

    // Invalid, empty, non-ArrayBuffer, detached, and throwing payloads never throw uncaught or forward.
    const emptyBuf = new ArrayBuffer(0);
    const throwingGetter = Object.create(ArrayBuffer.prototype) as ArrayBuffer;
    Object.defineProperty(throwingGetter, 'byteLength', {
      get() {
        throw new TypeError('DETACHED');
      },
    });
    expect(() => onPcm(null)).not.toThrow();
    expect(() => onPcm(undefined)).not.toThrow();
    expect(() => onPcm('not-a-buffer')).not.toThrow();
    expect(() => onPcm(new Uint8Array([1, 2, 3, 4]))).not.toThrow();
    expect(() => onPcm(emptyBuf)).not.toThrow();
    expect(() => onPcm(throwingGetter)).not.toThrow();
    throwOnNextPost = true;
    expect(() => onPcm(new Uint8Array([5, 6, 7, 8]).buffer)).not.toThrow();
    expect(portMessages).toHaveLength(1);

    // Cleanup detaches PCM listener, sends { type: 'clear' }, clears onmessage, closes port, and disconnects worklet.
    await onStop();
    expect(offPcm).toHaveBeenCalledTimes(1);
    expect(portMessages.at(-1)).toEqual({ type: 'clear' });
    expect(capturedPortRef.current).not.toBeNull();
    expect(capturedPortRef.current?.onmessage).toBeNull();
    expect(portClose).toHaveBeenCalledTimes(1);
    expect(workletDisconnect).toHaveBeenCalledTimes(1);
    dispose();
  });

  it('sanitizes non-finite samples in rmsFloat and guards levelTimer against closed ctx and throwing analysers/bridge', async () => {
    expect(rmsFloat(new Float32Array(0))).toBe(0);
    expect(rmsFloat(new Float32Array([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]))).toBe(0);
    expect(rmsFloat(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5, 5);
    const mixed = rmsFloat(new Float32Array([0.5, Number.NaN, -0.5, Number.POSITIVE_INFINITY]));
    expect(Number.isFinite(mixed)).toBe(true);
    expect(mixed).toBeGreaterThanOrEqual(0);

    vi.useFakeTimers();
    let mode: 'nan' | 'throw-loopback' | 'normal' = 'nan';
    let throwOnLevels = false;
    let analyserIndex = 0;
    let analyserCalls = 0;

    class MeteringAudioContext extends ResilienceFakeAudioContext {
      override createAnalyser(): { fftSize: number; getFloatTimeDomainData(buf: Float32Array): void } {
        const isLoopback = analyserIndex++ === 0;
        return {
          fftSize: 1024,
          getFloatTimeDomainData: (buf: Float32Array) => {
            analyserCalls += 1;
            if (mode === 'nan') {
              buf.fill(Number.NaN);
              buf[0] = Number.POSITIVE_INFINITY;
              buf[1] = Number.NEGATIVE_INFINITY;
              return;
            }
            if (mode === 'throw-loopback' && isLoopback) {
              throw new Error('ANALYSER_READ_ERROR');
            }
            buf.fill(isLoopback ? 0.25 : 0.5);
          },
        };
      }
    }

    const micTrack = createFakeTrack();
    vi.stubGlobal('AudioContext', MeteringAudioContext);
    vi.stubGlobal(
      'AudioWorkletNode',
      class {
        port = { postMessage: vi.fn(), onmessage: null, close: vi.fn() };
        connect = vi.fn();
        disconnect = vi.fn();
      },
    );
    vi.stubGlobal('MediaRecorder', ResilienceFakeMediaRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [micTrack],
          getTracks: () => [micTrack],
        }),
      },
    });

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    const levels: Array<{ loopbackRms: number; micRms: number }> = [];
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
        onWorkerPcm: () => () => undefined,
        workerReady: () => undefined,
        workerStopped: () => undefined,
        workerChunk: () => undefined,
        workerLevels: (lvl: { loopbackRms: number; micRms: number }) => {
          if (throwOnLevels) throw new Error('IPC_LEVELS_FAILED');
          levels.push(lvl);
        },
        workerUnexpectedEnd: () => undefined,
      },
    });

    const dispose = bootCaptureWorker();
    await onStart({ source: 'system-audio-and-microphone', mode: 'wasapi', liveNotes: false });
    const ctx = ResilienceFakeAudioContext.instances[0]!;

    // Tick 1: NaN/Infinity samples produce finite 0 RMS.
    vi.advanceTimersByTime(500);
    expect(levels).toEqual([{ loopbackRms: 0, micRms: 0 }]);

    // Tick 2: throwing loopback analyser falls back to 0 while micRms still succeeds.
    mode = 'throw-loopback';
    vi.advanceTimersByTime(500);
    expect(levels[1]!.loopbackRms).toBe(0);
    expect(levels[1]!.micRms).toBeCloseTo(0.5, 5);

    // Tick 3: throwing bridge.workerLevels is caught without crashing timer.
    mode = 'normal';
    throwOnLevels = true;
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    throwOnLevels = false;

    // Tick 4: closed AudioContext skips reading analysers and skips workerLevels.
    ctx.state = 'closed';
    const callsBeforeClosed = analyserCalls;
    const levelsBeforeClosed = levels.length;
    vi.advanceTimersByTime(500);
    expect(analyserCalls).toBe(callsBeforeClosed);
    expect(levels.length).toBe(levelsBeforeClosed);

    await onStop();
    dispose();
  });

  it('rejects malformed onWorkerStart configs with INVALID_CONFIG and detaches listeners via bootCaptureWorker disposer', async () => {
    const micTrack = createFakeTrack();
    vi.stubGlobal('AudioContext', ResilienceFakeAudioContext);
    vi.stubGlobal('MediaRecorder', ResilienceFakeMediaRecorder);
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: async () => ({
          getAudioTracks: () => [micTrack],
          getTracks: () => [micTrack],
        }),
      },
    });

    // Missing bridge returns safe no-op disposer.
    vi.stubGlobal('window', {});
    const noopDispose = bootCaptureWorker();
    expect(() => noopDispose()).not.toThrow();

    let onStart!: (cfg: unknown) => Promise<void>;
    let onStop!: () => Promise<void>;
    const offStart = vi.fn();
    const offStop = vi.fn();
    const readyResults: Array<{ ok: boolean; error?: string }> = [];
    let stoppedCount = 0;

    vi.stubGlobal('window', {
      ludyDesktopBridge: {
        onWorkerStart: (cb: typeof onStart) => {
          onStart = cb;
          return offStart;
        },
        onWorkerStop: (cb: typeof onStop) => {
          onStop = cb;
          return offStop;
        },
        onWorkerPcm: () => () => undefined,
        workerReady: (res: { ok: boolean; error?: string }) => readyResults.push(res),
        workerStopped: () => {
          stoppedCount += 1;
        },
        workerChunk: () => undefined,
        workerLevels: () => undefined,
        workerUnexpectedEnd: () => undefined,
      },
    });

    const dispose = bootCaptureWorker();

    for (const badCfg of [
      null,
      undefined,
      'invalid',
      {},
      { source: 'unknown-source', mode: 'mic-only', liveNotes: false },
      { source: 'microphone', mode: 'invalid-mode', liveNotes: false },
      { source: 'microphone', mode: 'mic-only', liveNotes: 'yes' },
    ]) {
      await onStart(badCfg);
    }

    expect(readyResults).toHaveLength(7);
    expect(readyResults.every((r) => r.ok === false && r.error === 'INVALID_CONFIG')).toBe(true);
    expect(ResilienceFakeAudioContext.instances).toHaveLength(0);

    // Start a valid run, confirm invalid config does not disrupt it, then dispose() tears everything down.
    await onStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(ResilienceFakeAudioContext.instances).toHaveLength(1);
    const activeCtx = ResilienceFakeAudioContext.instances[0]!;
    await onStart({ source: 'bad', mode: 'mic-only', liveNotes: false });
    expect(activeCtx.closeCalls).toBe(0);
    expect(readyResults.at(-1)).toEqual({ ok: false, error: 'INVALID_CONFIG' });

    dispose();
    expect(offStart).toHaveBeenCalledTimes(1);
    expect(offStop).toHaveBeenCalledTimes(1);
    expect(activeCtx.closeCalls).toBe(1);
    expect(micTrack.stop).toHaveBeenCalledTimes(1);
    expect(micTrack.endedListenerCount()).toBe(0);
    expect(stoppedCount).toBe(0);

    // Idempotent second dispose and ignored late IPC invocations.
    dispose();
    expect(offStart).toHaveBeenCalledTimes(1);
    expect(offStop).toHaveBeenCalledTimes(1);
    await onStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    await onStop();
    expect(ResilienceFakeAudioContext.instances).toHaveLength(1);
    expect(stoppedCount).toBe(0);
  });
});
