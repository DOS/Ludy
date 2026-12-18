// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #9920:
// 1. Stop-while-paused preserves final buffered live audio chunk (worker.ts + desktop-capture.ts).
// 2. Inactive-recorder stop resolves immediately with full teardown, liveRecorder errors do not hang or kill main capture,
//    and stale onWorkerStart/recorder callbacks are ignored via monotonic run token (worker.ts).
// 3. LiveNoteQueue serializes flush() on the FIFO tail and accumulates dropped counts (+=) across permanent + transient failures.
// 4. Desktop LiveSender ignores post-finish push(), aborts backoff timers cleanly on finish/abort, and resolves all idleWaiters.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createDesktopCaptureModule, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { createLiveNoteQueue } from '../src/capture/live-note-queue.ts';
import { createDesktopLiveSender } from '../src/capture/live-sender.ts';
import { bootCaptureWorker } from '../src/capture/ui/worker.ts';
import { DesktopApiError } from '../src/server-api.ts';

interface FakeChunkEvent {
  data: {
    size: number;
    arrayBuffer(): Promise<ArrayBuffer>;
  };
}

class HygieneFakeMediaRecorder {
  state: 'inactive' | 'recording' | 'paused' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((ev: FakeChunkEvent) => void) | null = null;
  stopCalls = 0;
  throwOnStop = false;
  emitChunkOnStop = true;
  emitStopEventOnStop = true;
  private readonly stopListeners: Array<() => void> = [];
  private readonly errorListeners: Array<() => void> = [];

  static instances: HygieneFakeMediaRecorder[] = [];
  static isTypeSupported(t: string): boolean {
    return t === 'audio/webm;codecs=opus';
  }

  constructor() {
    HygieneFakeMediaRecorder.instances.push(this);
  }

  addEventListener(type: string, cb: () => void): void {
    if (type === 'stop') this.stopListeners.push(cb);
    if (type === 'error') this.errorListeners.push(cb);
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

  emitChunk(byteVal: number): void {
    this.ondataavailable?.({
      data: {
        size: 2,
        arrayBuffer: async () => new Uint8Array([byteVal, byteVal]).buffer,
      },
    });
  }

  fireError(markInactive = true): void {
    if (markInactive) this.state = 'inactive';
    for (const cb of this.errorListeners.slice()) cb();
  }

  stop(): void {
    this.stopCalls += 1;
    if (this.throwOnStop) {
      throw new Error('InvalidStateError');
    }
    this.state = 'inactive';
    if (this.emitChunkOnStop) this.emitChunk(9);
    if (this.emitStopEventOnStop) {
      for (const cb of this.stopListeners.splice(0)) cb();
    }
  }
}

function setupWorkerHarness(options?: {
  getUserMedia?: () => Promise<{ getAudioTracks(): Array<{ enabled: boolean; stop: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> }>; getTracks(): Array<{ enabled: boolean; stop: ReturnType<typeof vi.fn>; addEventListener: ReturnType<typeof vi.fn> }> } | null>;
}) {
  HygieneFakeMediaRecorder.instances = [];
  const audioCtxCloses: number[] = [];
  let ctxCounter = 0;

  const defaultMicTrack = {
    enabled: true,
    stop: vi.fn(),
    addEventListener: vi.fn(),
  };

  vi.stubGlobal(
    'AudioContext',
    class {
      id = ++ctxCounter;
      state = 'running';
      audioWorklet = { addModule: async () => undefined };
      createMediaStreamDestination() {
        return { stream: {} };
      }
      createAnalyser() {
        return { fftSize: 1024, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0) };
      }
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
      async close() {
        audioCtxCloses.push(this.id);
      }
    },
  );
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port = { postMessage: vi.fn() };
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal('MediaRecorder', HygieneFakeMediaRecorder);
  vi.stubGlobal('navigator', {
    mediaDevices: {
      getUserMedia:
        options?.getUserMedia ??
        (async () => ({
          getAudioTracks: () => [defaultMicTrack],
          getTracks: () => [defaultMicTrack],
        })),
    },
  });

  let onStart!: (cfg: { source: string; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }) => Promise<void>;
  let onStop!: () => Promise<void>;
  let onPause!: () => void;
  let onResume!: () => void;
  const readyCalls: Array<{ ok: boolean; error?: string }> = [];
  const chunks: Array<{ kind: 'main' | 'live'; seq: number; offsetMs: number; durationMs: number }> = [];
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
      workerReady: (res: { ok: boolean; error?: string }) => readyCalls.push(res),
      workerStopped: () => {
        stoppedCount += 1;
      },
      workerChunk: (chunk: { kind: 'main' | 'live'; seq: number; offsetMs: number; durationMs: number }) => chunks.push(chunk),
      workerLevels: () => undefined,
      workerUnexpectedEnd: (reason: string) => unexpectedEnds.push(reason),
    },
  });

  bootCaptureWorker();

  return {
    defaultMicTrack,
    audioCtxCloses,
    readyCalls,
    chunks,
    unexpectedEnds,
    stoppedCount: () => stoppedCount,
    triggerStart: (cfg: { source: string; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }) => onStart(cfg),
    triggerStop: () => onStop(),
    triggerPause: () => onPause(),
    triggerResume: () => onResume(),
  };
}

describe('stop-while-paused live audio preservation (#9920)', () => {
  it('flushes buffered pre-pause live audio in worker.ts when stopping while paused while dropping live audio during pause', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    try {
      const h = setupWorkerHarness();
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      const liveRec = HygieneFakeMediaRecorder.instances[1]!;

      // Record 10s (before the 15s timeslice fires), then pause for 45s.
      vi.advanceTimersByTime(10_000);
      h.triggerPause();
      vi.advanceTimersByTime(45_000);

      // Stray live chunk while paused (not stopping) is still dropped.
      liveRec.emitChunk(7);
      await Promise.resolve();
      expect(h.chunks.filter((c) => c.kind === 'live')).toHaveLength(0);

      // Stop while paused: both main and final buffered live chunk flush with active-only 10s offset/duration.
      await h.triggerStop();
      expect(h.stoppedCount()).toBe(1);
      expect(h.defaultMicTrack.stop).toHaveBeenCalledTimes(1);
      expect(h.audioCtxCloses).toEqual([1]);

      const mainChunks = h.chunks.filter((c) => c.kind === 'main');
      const liveChunks = h.chunks.filter((c) => c.kind === 'live');
      expect(mainChunks).toHaveLength(1);
      expect(mainChunks[0]).toMatchObject({ kind: 'main', offsetMs: 10_000 });
      expect(liveChunks).toHaveLength(1);
      expect(liveChunks[0]).toMatchObject({ kind: 'live', seq: 0, offsetMs: 10_000, durationMs: 10_000 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('forwards final flushed live chunk in desktop-capture.ts when stop() is called while paused while keeping PCM and levels suppressed', async () => {
    const readyHandlers = new Set<(res: { ok: boolean }) => void>();
    const stopHandlers = new Set<() => void>();
    const chunkHandlers = new Set<
      (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => void
    >();
    const levelHandlers = new Set<(levels: { loopbackRms: number; micRms: number }) => void>();
    const sentPcm: Uint8Array[] = [];

    const helperProc = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      killed: false,
      kill: () => {
        helperProc.killed = true;
        return true;
      },
    });

    const bridge: ElectronWorkerBridge = {
      async openWorkerWindow() {
        return {
          webContentsId: 42,
          sendStart: () => {
            queueMicrotask(() => readyHandlers.forEach((cb) => cb({ ok: true })));
          },
          sendPause: () => undefined,
          sendResume: () => undefined,
          sendStop: () => {
            queueMicrotask(() => {
              // Simulate late PCM and levels during stop (must be ignored) plus final flushed live chunk (must be forwarded).
              helperProc.stdout.write(Buffer.from([9, 9, 9, 9]));
              for (let i = 0; i < 8; i += 1) {
                levelHandlers.forEach((cb) => cb({ loopbackRms: 0, micRms: 0 }));
              }
              chunkHandlers.forEach((cb) =>
                cb({
                  kind: 'live',
                  seq: 0,
                  bytes: new Uint8Array([1, 2, 3]).buffer,
                  mimeType: 'audio/webm',
                  offsetMs: 10_000,
                  durationMs: 10_000,
                }),
              );
              stopHandlers.forEach((cb) => cb());
            });
          },
          sendPcm: (buf) => {
            sentPcm.push(new Uint8Array(buf));
          },
          close: () => undefined,
        };
      },
      armSystemFallback: () => undefined,
      disarmSystemFallback: () => undefined,
      onWorkerReady: (cb) => {
        readyHandlers.add(cb);
        return () => readyHandlers.delete(cb);
      },
      onWorkerStopped: (cb) => {
        stopHandlers.add(cb);
        return () => stopHandlers.delete(cb);
      },
      onWorkerChunk: (cb) => {
        chunkHandlers.add(cb);
        return () => chunkHandlers.delete(cb);
      },
      onWorkerLevels: (cb) => {
        levelHandlers.add(cb);
        return () => levelHandlers.delete(cb);
      },
      onWorkerEnded: () => () => undefined,
    };

    const liveReceived: number[] = [];
    const silentAlerts: string[] = [];
    const capture = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '/tmp',
      platform: 'win32',
      bridge,
      resolveHelperPath: () => 'C:\\fake\\wasapi.exe',
      spawnHelper: () => {
        queueMicrotask(() => helperProc.stderr.write('WASAPI_READY\n'));
        return helperProc as never;
      },
    });

    await capture.start('system-audio', '', {
      targetPid: 4242,
      onLiveChunk: (p) => liveReceived.push(p.durationMs),
      onSilentAlert: (k) => silentAlerts.push(k),
    });

    capture.pause?.();
    // While paused and not stopping, live chunk is suppressed.
    chunkHandlers.forEach((cb) =>
      cb({
        kind: 'live',
        seq: 0,
        bytes: new Uint8Array([4, 5]).buffer,
        mimeType: 'audio/webm',
        offsetMs: 5_000,
        durationMs: 5_000,
      }),
    );
    expect(liveReceived).toEqual([]);

    // Stopping while paused forwards the final flushed live chunk without leaking PCM or silence alerts.
    await capture.stop();
    expect(liveReceived).toEqual([10_000]);
    expect(sentPcm).toEqual([]);
    expect(silentAlerts).toEqual([]);
  });
});

describe('worker.ts inactive-recorder stop, liveRecorder error handling, and run-token guard (#9920)', () => {
  it('resolves stop immediately without hanging and runs teardown when recorders are already inactive or throw on stop', async () => {
    vi.useFakeTimers();
    try {
      const h = setupWorkerHarness();
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      const mainRec = HygieneFakeMediaRecorder.instances[0]!;
      const liveRec = HygieneFakeMediaRecorder.instances[1]!;

      // Simulate both recorders already inactive without ever dispatching a 'stop' event.
      mainRec.state = 'inactive';
      liveRec.state = 'inactive';

      await h.triggerStop();
      expect(mainRec.stopCalls).toBe(0);
      expect(liveRec.stopCalls).toBe(0);
      expect(h.stoppedCount()).toBe(1);
      expect(h.defaultMicTrack.stop).toHaveBeenCalledTimes(1);
      expect(h.audioCtxCloses).toEqual([1]);

      // Start a second run where mainRecorder.stop() throws synchronously -> teardown and workerStopped still run.
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
      const mainRec2 = HygieneFakeMediaRecorder.instances[2]!;
      mainRec2.throwOnStop = true;

      await h.triggerStop();
      expect(h.stoppedCount()).toBe(2);
      expect(h.defaultMicTrack.stop).toHaveBeenCalledTimes(2);
      expect(h.audioCtxCloses).toEqual([1, 2]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('handles liveRecorder error cleanly without aborting mainRecorder or hanging stop', async () => {
    try {
      const h = setupWorkerHarness();
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      const mainRec = HygieneFakeMediaRecorder.instances[0]!;
      const liveRec = HygieneFakeMediaRecorder.instances[1]!;

      // Simulate liveRecorder error while still marked recording (stuck encoder).
      liveRec.emitStopEventOnStop = false;
      liveRec.fireError(false);

      // liveRecorder was stopped cleanly, mainRecorder stays alive, and workerUnexpectedEnd was NOT fired.
      expect(liveRec.stopCalls).toBe(1);
      expect(mainRec.state).toBe('recording');
      expect(h.unexpectedEnds).toEqual([]);

      // Later live chunk is ignored, while stopping completes immediately with main chunk and teardown.
      liveRec.emitChunk(88);
      await h.triggerStop();
      expect(h.stoppedCount()).toBe(1);
      expect(h.chunks.filter((c) => c.kind === 'main')).toHaveLength(1);
      expect(h.chunks.filter((c) => c.kind === 'live')).toHaveLength(0);
      expect(h.defaultMicTrack.stop).toHaveBeenCalledTimes(1);
      expect(h.audioCtxCloses).toEqual([1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores stale onWorkerStart resolutions and superseded recorder callbacks via monotonic run token', async () => {
    try {
      const mic1Track = { enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
      const mic2Track = { enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
      let resolveFirstMic!: (
        v: { getAudioTracks(): Array<typeof mic1Track>; getTracks(): Array<typeof mic1Track> },
      ) => void;
      let micCall = 0;

      const h = setupWorkerHarness({
        getUserMedia: () => {
          micCall += 1;
          if (micCall === 1) {
            return new Promise((resolve) => {
              resolveFirstMic = resolve;
            });
          }
          return Promise.resolve({
            getAudioTracks: () => [mic2Track],
            getTracks: () => [mic2Track],
          });
        },
      });

      // Run 1 starts and awaits getUserMedia.
      const run1Promise = h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      // Run 2 supersedes Run 1 before Run 1's getUserMedia finishes.
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: true });
      expect(h.readyCalls).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm' }]);
      expect(h.audioCtxCloses).toEqual([1]);

      // Run 1's delayed getUserMedia now resolves -> must stop mic1Track immediately and emit no second workerReady.
      resolveFirstMic({ getAudioTracks: () => [mic1Track], getTracks: () => [mic1Track] });
      await run1Promise;
      expect(mic1Track.stop).toHaveBeenCalledTimes(1);
      expect(mic2Track.stop).toHaveBeenCalledTimes(0);
      expect(h.readyCalls).toHaveLength(1);

      // Supersede Run 2 with Run 3 -> late callbacks from Run 2's mainRecorder must be ignored.
      const run2MainRec = HygieneFakeMediaRecorder.instances[0]!;
      await h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
      expect(mic2Track.stop).toHaveBeenCalledTimes(1);

      run2MainRec.emitChunk(42);
      run2MainRec.fireError(true);
      await Promise.resolve();
      expect(h.chunks).toEqual([]);
      expect(h.unexpectedEnds).toEqual([]);

      await h.triggerStop();
      expect(h.stoppedCount()).toBe(1);

      // Stop arriving while a new onWorkerStart is awaiting getUserMedia immediately completes stop and discards the late stream.
      const lateMicTrack = { enabled: true, stop: vi.fn(), addEventListener: vi.fn() };
      let resolveLateMic!: (
        v: { getAudioTracks(): Array<typeof lateMicTrack>; getTracks(): Array<typeof lateMicTrack> },
      ) => void;
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: () =>
            new Promise((resolve) => {
              resolveLateMic = resolve;
            }),
        },
      });
      const readyBeforeLateStart = h.readyCalls.length;
      const lateStartPromise = h.triggerStart({ source: 'microphone', mode: 'mic-only', liveNotes: false });
      await h.triggerStop();
      expect(h.stoppedCount()).toBe(2);
      resolveLateMic({ getAudioTracks: () => [lateMicTrack], getTracks: () => [lateMicTrack] });
      await lateStartPromise;
      expect(lateMicTrack.stop).toHaveBeenCalledTimes(1);
      expect(h.readyCalls).toHaveLength(readyBeforeLateStart);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('live-note-queue FIFO flush serialization and cumulative dropped counter (#9920)', () => {
  it('chains flush() onto the serialized tail so a subsequent enqueue cannot race ahead of an active flush', async () => {
    const order: string[] = [];
    let offline = true;
    let releaseFlushSend: (() => void) | null = null;
    let activeSends = 0;
    let maxConcurrent = 0;

    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        activeSends += 1;
        maxConcurrent = Math.max(maxConcurrent, activeSends);
        try {
          if (offline) {
            throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
          }
          order.push(`start:${entry.elapsedSeconds}`);
          if (entry.elapsedSeconds === 10) {
            await new Promise<void>((resolve) => {
              releaseFlushSend = resolve;
            });
          }
          order.push(`done:${entry.elapsedSeconds}`);
          return { updatedAt: '2026-12-18T14:00:00.000Z' };
        } finally {
          activeSends -= 1;
        }
      },
    });

    // Defer note at 10s while offline.
    const first = await queue.enqueue({ elapsedSeconds: 10, text: 'first', isBookmark: false });
    expect(first).toMatchObject({ ok: false, transient: true });

    // Network recovers: start flush() and immediately enqueue 20s before flush() finishes.
    offline = false;
    const flushPromise = queue.flush();
    const secondPromise = queue.enqueue({ elapsedSeconds: 20, text: 'second', isBookmark: false });

    await vi.waitFor(() => expect(releaseFlushSend).not.toBeNull());
    // Note 20s must not start while flush() is still draining 10s.
    expect(order).toEqual(['start:10']);
    releaseFlushSend!();

    const [flushed, second] = await Promise.all([flushPromise, secondPromise]);
    expect(flushed).toEqual({ flushed: 1, dropped: 0 });
    expect(second).toMatchObject({ ok: true, elapsedSeconds: 20, saved: true });
    expect(maxConcurrent).toBe(1);
    expect(order).toEqual(['start:10', 'done:10', 'start:20', 'done:20']);
  });

  it('accumulates dropped counts (+=) across permanent failures and a subsequent transient outage in the same flush pass', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        if (entry.elapsedSeconds === 10) {
          throw new DesktopApiError('NOTES_TOO_LONG', 422, 'Permanent failure');
        }
        throw new DesktopApiError('UNAVAILABLE', 503, 'Still offline');
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'perm-fail', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'transient-1', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 30, text: 'transient-2', isBookmark: false });
    expect(queue.pendingCount()).toBe(3);

    phase = 'flush';
    const res = await queue.flush();
    // 1 permanently dropped (10s) + 2 remaining deferred on transient outage (20s, 30s) = 3 total dropped.
    expect(res).toEqual({ flushed: 0, dropped: 3 });
    expect(queue.pendingCount()).toBe(2);
  });

  it('re-queues an unconfirmed deferred note and reports cumulative dropped items when flush(signal) aborts mid-request', async () => {
    let phase: 'defer' | 'flush' = 'defer';
    const flushCtrl = new AbortController();
    const queue = createLiveNoteQueue({
      maxRetries: 0,
      baseBackoffMs: 1,
      sleep: async () => undefined,
      send: async (entry, signal) => {
        if (phase === 'defer') {
          throw new DesktopApiError('UNAVAILABLE', 503, 'Offline');
        }
        if (entry.elapsedSeconds === 10) {
          throw new DesktopApiError('NOTES_TOO_LONG', 422, 'Permanent failure');
        }
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          flushCtrl.abort();
        });
      },
    });

    await queue.enqueue({ elapsedSeconds: 10, text: 'perm-fail', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 20, text: 'aborted-mid-flight', isBookmark: false });
    await queue.enqueue({ elapsedSeconds: 30, text: 'untouched', isBookmark: false });

    phase = 'flush';
    const res = await queue.flush(flushCtrl.signal);
    expect(res).toEqual({ flushed: 0, dropped: 3 });
    // Both 20s (unconfirmed) and 30s (untouched) remain preserved in deferred FIFO order.
    expect(queue.pendingCount()).toBe(2);
  });
});

describe('live-sender post-finish push guard, abortable backoff timers, and idleWaiters cleanup (#9920)', () => {
  it('ignores late push() calls once finish() has begun while draining already-queued pieces', async () => {
    const sentSeqs: number[] = [];
    let releaseFirst!: () => void;
    const sender = createDesktopLiveSender({
      sleep: async () => undefined,
      send: async (piece) => {
        if (piece.seq === 0) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        sentSeqs.push(piece.seq);
      },
    });

    sender.push(new Uint8Array([1, 2]), 'audio/webm', 5000);
    const finishPromise = sender.finish({ timeoutMs: 2000 });

    // Late push while finish() is draining must be ignored.
    sender.push(new Uint8Array([3, 4]), 'audio/webm', 5000);
    releaseFirst();
    await finishPromise;

    // Post-finish push must also be ignored.
    sender.push(new Uint8Array([5, 6]), 'audio/webm', 5000);
    expect(sentSeqs).toEqual([0]);
    expect(sender.status()).toEqual({ sent: 1, dropped: 0, stopped: true });
  });

  it('aborts active backoff sleep timers and clears all idleWaiters on finish() timeout and on abort()', async () => {
    vi.useFakeTimers();
    try {
      // Case 1: finish() times out while deliver() is waiting on a 60s backoff sleep timer.
      const sender1 = createDesktopLiveSender({
        maxRetries: 3,
        baseDelayMs: 60_000,
        send: async () => {
          throw Object.assign(new Error('Service unavailable'), { status: 503 });
        },
      });
      sender1.push(new Uint8Array([1, 2, 3]), 'audio/webm', 15_000);
      sender1.push(new Uint8Array([4, 5, 6]), 'audio/webm', 15_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);

      const finish1a = sender1.finish({ timeoutMs: 50 });
      const finish1b = sender1.finish({ timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(50);
      await Promise.all([finish1a, finish1b]);

      // Both the 60s backoff timer and the 5s second-finish timer must be cleared immediately.
      expect(vi.getTimerCount()).toBe(0);
      expect(sender1.status()).toEqual({ sent: 0, dropped: 2, stopped: true });

      // Case 2: abort() cancels backoff timer and wakes pending finish() waiter immediately.
      const sender2 = createDesktopLiveSender({
        maxRetries: 3,
        baseDelayMs: 60_000,
        send: async () => {
          throw Object.assign(new Error('Service unavailable'), { status: 503 });
        },
      });
      sender2.push(new Uint8Array([7, 8]), 'audio/webm', 15_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);

      const finish2 = sender2.finish({ timeoutMs: 10_000 });
      sender2.abort();
      await finish2;
      expect(vi.getTimerCount()).toBe(0);
      expect(sender2.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
