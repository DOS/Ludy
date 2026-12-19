// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #10068:
// 1. Prevent permanent stopFn deadlock when worker.sendStop() throws.
// 2. Drain native helper stdout immediately on spawn (no pipe stall / no pre-ready PCM forwarding) and catch worker.sendPcm() throws.
// 3. Abort in-flight start() cleanly when stop() is called while starting === true (requestMicPermission, openWorkerWindow, workerReady, helper startup).
// 4. Ignore pieceQueue.push() === false during stoppingCapture, handle early overflow before stopFn assignment, and guard worker.sendPause()/sendResume().
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDesktopCaptureModule, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { CaptureCancelledError } from '../src/capture/interface.ts';

type WorkerWindow = Awaited<ReturnType<ElectronWorkerBridge['openWorkerWindow']>>;

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  exitCode: number | null;
  kill(): boolean;
}

function makeFakeChild(stdoutHighWaterMark = 16 * 1024): FakeChild {
  const ee = new EventEmitter() as FakeChild;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough({ highWaterMark: stdoutHighWaterMark });
  ee.stderr = new PassThrough();
  ee.killed = false;
  ee.exitCode = null;
  ee.kill = () => {
    if (!ee.killed) {
      ee.killed = true;
      ee.exitCode = 0;
      ee.emit('exit', 0);
      ee.emit('close', 0);
    }
    return true;
  };
  return ee;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

interface MockBridgeOptions {
  autoReady?: boolean;
  autoStopped?: boolean;
  throwOnSendStop?: boolean;
  throwOnSendPcm?: boolean;
  throwOnSendPause?: boolean;
  throwOnSendResume?: boolean;
  throwOnDisarm?: boolean;
  onSendStart?: (cfg: { source: string; mode: string; liveNotes: boolean }) => void;
  onSendStop?: () => void;
  openWorkerWindowImpl?: (makeDefaultWorker: () => WorkerWindow) => Promise<WorkerWindow>;
}

function makeMockBridge(opts: MockBridgeOptions = {}) {
  const readyListeners = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
  const stoppedListeners = new Set<() => void>();
  const chunkListeners = new Set<
    (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => void
  >();
  const levelListeners = new Set<(levels: { loopbackRms: number; micRms: number }) => void>();
  const endedListeners = new Set<(reason: 'device_lost' | 'unknown') => void>();

  const sentPcm: Uint8Array[] = [];
  let openCalls = 0;
  let startCalls = 0;
  let stopCalls = 0;
  let pauseCalls = 0;
  let resumeCalls = 0;
  let closeCalls = 0;
  let disarmCalls = 0;

  const state = {
    autoReady: opts.autoReady ?? true,
    autoStopped: opts.autoStopped ?? true,
    throwOnSendStop: opts.throwOnSendStop ?? false,
    throwOnSendPcm: opts.throwOnSendPcm ?? false,
    throwOnSendPause: opts.throwOnSendPause ?? false,
    throwOnSendResume: opts.throwOnSendResume ?? false,
    throwOnDisarm: opts.throwOnDisarm ?? false,
  };

  const makeDefaultWorker = (): WorkerWindow => ({
    webContentsId: 100 + openCalls,
    sendStart: (cfg) => {
      startCalls += 1;
      opts.onSendStart?.(cfg);
      if (state.autoReady) {
        queueMicrotask(() => {
          for (const cb of Array.from(readyListeners)) cb({ ok: true });
        });
      }
    },
    sendStop: () => {
      stopCalls += 1;
      opts.onSendStop?.();
      if (state.throwOnSendStop) {
        throw new Error('Object has been destroyed');
      }
      if (state.autoStopped) {
        queueMicrotask(() => {
          for (const cb of Array.from(stoppedListeners)) cb();
        });
      }
    },
    sendPause: () => {
      pauseCalls += 1;
      if (state.throwOnSendPause) {
        throw new Error('Worker webContents destroyed on pause');
      }
    },
    sendResume: () => {
      resumeCalls += 1;
      if (state.throwOnSendResume) {
        throw new Error('Worker webContents destroyed on resume');
      }
    },
    sendPcm: (buf) => {
      if (state.throwOnSendPcm) {
        throw new Error('Worker webContents destroyed on sendPcm');
      }
      sentPcm.push(new Uint8Array(buf));
    },
    close: () => {
      closeCalls += 1;
    },
  });

  const bridge: ElectronWorkerBridge = {
    async openWorkerWindow() {
      openCalls += 1;
      if (opts.openWorkerWindowImpl) {
        return opts.openWorkerWindowImpl(makeDefaultWorker);
      }
      return makeDefaultWorker();
    },
    armSystemFallback: () => undefined,
    disarmSystemFallback: () => {
      disarmCalls += 1;
      if (state.throwOnDisarm) {
        throw new Error('disarm failed');
      }
    },
    onWorkerReady: (cb) => {
      readyListeners.add(cb);
      return () => readyListeners.delete(cb);
    },
    onWorkerStopped: (cb) => {
      stoppedListeners.add(cb);
      return () => stoppedListeners.delete(cb);
    },
    onWorkerChunk: (cb) => {
      chunkListeners.add(cb);
      return () => chunkListeners.delete(cb);
    },
    onWorkerLevels: (cb) => {
      levelListeners.add(cb);
      return () => levelListeners.delete(cb);
    },
    onWorkerEnded: (cb) => {
      endedListeners.add(cb);
      return () => endedListeners.delete(cb);
    },
  };

  return {
    bridge,
    state,
    sentPcm,
    emitReady: (res: { ok: boolean; error?: string; micMissing?: boolean } = { ok: true }) => {
      for (const cb of Array.from(readyListeners)) cb(res);
    },
    emitStopped: () => {
      for (const cb of Array.from(stoppedListeners)) cb();
    },
    emitMainChunk: (seq: number) => {
      const chunk = {
        kind: 'main' as const,
        seq,
        bytes: new Uint8Array([seq & 0xff, 1, 2, 3]).buffer,
        mimeType: 'audio/webm',
        offsetMs: seq * 1000,
        durationMs: 1000,
      };
      for (const cb of Array.from(chunkListeners)) cb(chunk);
    },
    emitLiveChunk: (seq: number) => {
      const chunk = {
        kind: 'live' as const,
        seq,
        bytes: new Uint8Array([seq & 0xff, 9]).buffer,
        mimeType: 'audio/webm',
        offsetMs: seq * 1000,
        durationMs: 1000,
      };
      for (const cb of Array.from(chunkListeners)) cb(chunk);
    },
    counts: () => ({
      openCalls,
      startCalls,
      stopCalls,
      pauseCalls,
      resumeCalls,
      closeCalls,
      disarmCalls,
      readyListeners: readyListeners.size,
      stoppedListeners: stoppedListeners.size,
      chunkListeners: chunkListeners.size,
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('desktop-capture stopFn deadlock recovery (#10068)', () => {
  it('cleans up timer, listeners, helper, pieceQueue, and stopFn when worker.sendStop() throws, allowing subsequent start()', async () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const mock = makeMockBridge({ throwOnSendStop: true });
    const spawned: FakeChild[] = [];

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild();
        spawned.push(proc);
        queueMicrotask(() => proc.stderr.write('WASAPI_READY\n'));
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await mod.start('system-audio', 'meeting-1', { targetPid: 4242 });

    // Start consuming pieces concurrently: pieceQueue must close rather than hang forever.
    const consumed: number[] = [];
    const firstPieceConsumed = createDeferred<void>();
    const consumerDone = (async () => {
      for await (const piece of mod.pieces) {
        consumed.push(piece.sequence);
        if (piece.sequence === 0) firstPieceConsumed.resolve();
      }
    })();

    mock.emitMainChunk(0);
    await firstPieceConsumed.promise;
    expect(consumed).toEqual([0]);

    // stop() must resolve cleanly without waiting for the 4000ms fallback timer or leaking stopFn.
    await expect(mod.stop()).resolves.toBeUndefined();
    await consumerDone;

    expect(vi.getTimerCount()).toBe(0);
    expect(mock.counts().stoppedListeners).toBe(0);
    expect(mock.counts().chunkListeners).toBe(0);
    expect(mock.counts().closeCalls).toBe(1);
    expect(spawned[0]!.killed).toBe(true);
    expect(logs.some((line) => line.includes('sendStop failed'))).toBe(true);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() must succeed instead of failing with 'capture already running'.
    mock.state.throwOnSendStop = false;
    await mod.start('system-audio', 'meeting-2', { targetPid: 4242 });
    expect(spawned).toHaveLength(2);
    await mod.stop();
    expect(spawned[1]!.killed).toBe(true);
  });

  it('still closes pieceQueue and clears stopFn even if disarmSystemFallback() throws during teardown', async () => {
    const mock = makeMockBridge({ throwOnSendStop: true, throwOnDisarm: true });
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
    });

    await mod.start('microphone', 'meeting-1');
    const iter = mod.pieces[Symbol.asyncIterator]();
    const pendingNext = iter.next();

    await expect(mod.stop()).resolves.toBeUndefined();
    await expect(pendingNext).resolves.toEqual({ value: undefined, done: true });
    expect(() => mod.pieces).toThrow('capture is not running');

    mock.state.throwOnSendStop = false;
    mock.state.throwOnDisarm = false;
    await mod.start('microphone', 'meeting-2');
    await mod.stop();
  });
});

describe('desktop-capture native stdout draining and sendPcm error handling (#10068)', () => {
  it('drains proc.stdout immediately on spawn without stalling or forwarding pre-ready PCM during permission/open/ready waits', async () => {
    const micRequested = createDeferred<void>();
    const micDeferred = createDeferred<boolean>();
    const openEntered = createDeferred<void>();
    const openDeferred = createDeferred<WorkerWindow>();
    const sendStartEntered = createDeferred<void>();
    let defaultWorkerFactory: (() => WorkerWindow) | null = null;
    const mock = makeMockBridge({
      autoReady: false,
      onSendStart: () => {
        sendStartEntered.resolve();
      },
      openWorkerWindowImpl: (makeDefault) => {
        defaultWorkerFactory = makeDefault;
        openEntered.resolve();
        return openDeferred.promise;
      },
    });

    let helperProc!: FakeChild;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '24.0.0',
      bridge: mock.bridge,
      resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
      requestMicPermission: () => {
        micRequested.resolve();
        return micDeferred.promise;
      },
      spawnHelper: () => {
        helperProc = makeFakeChild(4096);
        queueMicrotask(() => helperProc.stderr.write('COREAUDIO_READY\n'));
        return helperProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const startPromise = mod.start('system-audio-and-microphone', 'meeting-mac', { targetPid: 5150 });

    // Immediately after spawn (even before COREAUDIO_READY settles), stdout must already have a data listener and drain >64 KB without backpressure.
    expect(helperProc.stdout.listenerCount('data')).toBe(1);
    const largePreReadyChunk = Buffer.alloc(128 * 1024 + 3, 0xaa);
    expect(helperProc.stdout.write(largePreReadyChunk)).toBe(true);
    expect(helperProc.stdout.readableLength).toBe(0);
    expect(mock.sentPcm).toHaveLength(0);

    // Wait until start() is deterministically parked inside requestMicPermission().
    await micRequested.promise;
    expect(helperProc.stdout.write(Buffer.alloc(64 * 1024 + 1, 0xab))).toBe(true);
    expect(helperProc.stdout.readableLength).toBe(0);
    expect(mock.sentPcm).toHaveLength(0);

    // Release mic permission -> wait until start() is parked inside openWorkerWindow().
    micDeferred.resolve(true);
    await openEntered.promise;
    expect(helperProc.stdout.write(Buffer.alloc(64 * 1024 + 1, 0xbb))).toBe(true);
    expect(helperProc.stdout.readableLength).toBe(0);
    expect(mock.sentPcm).toHaveLength(0);

    // Resolve openWorkerWindow() -> wait until worker.sendStart() has been called, while workerReady is still pending.
    openDeferred.resolve(defaultWorkerFactory!());
    await sendStartEntered.promise;
    expect(mock.counts().startCalls).toBe(1);

    // Stale pre-ready PCM (including odd length to ensure no stale remainder carries over) must NOT reach sendPcm().
    expect(helperProc.stdout.write(Buffer.from([0xcc, 0xcc, 0xcc, 0xcc, 0xdd]))).toBe(true);
    expect(mock.sentPcm).toHaveLength(0);

    // Settle workerReady -> capture is armed and fresh PCM is forwarded with exact alignment.
    mock.emitReady({ ok: true });
    await startPromise;

    helperProc.stdout.write(Buffer.from([1, 2, 3, 4]));
    expect(mock.sentPcm).toHaveLength(1);
    expect([...mock.sentPcm[0]!]).toEqual([1, 2, 3, 4]);

    await mod.stop();
    expect(helperProc.stdout.listenerCount('data')).toBe(0);
  });

  it('catches worker.sendPcm() throws without crashing main, fires onUnexpectedEnd once, and tears down cleanly', async () => {
    const logs: string[] = [];
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
    const mock = makeMockBridge({ throwOnSendStop: true });
    const spawned: FakeChild[] = [];

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild();
        spawned.push(proc);
        queueMicrotask(() => proc.stderr.write('WASAPI_READY\n'));
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await mod.start('system-audio', 'meeting-pcm-crash', {
      targetPid: 9001,
      onUnexpectedEnd: (reason) => unexpectedReasons.push(reason),
    });

    const iter = mod.pieces[Symbol.asyncIterator]();
    const pendingRead = iter.next();

    // Simulate hidden capture worker crashing before next PCM frame arrives.
    mock.state.throwOnSendPcm = true;
    expect(() => {
      spawned[0]!.stdout.write(Buffer.from([10, 20, 30, 40]));
      spawned[0]!.stdout.write(Buffer.from([50, 60, 70, 80]));
    }).not.toThrow();

    // Teardown completes on microtasks (sendStop throw caught immediately, no 4000ms stall).
    await expect(pendingRead).resolves.toEqual({ value: undefined, done: true });
    await mod.stop();

    expect(unexpectedReasons).toEqual(['unknown']);
    expect(logs.some((line) => line.includes('sendPcm failed'))).toBe(true);
    expect(spawned[0]!.killed).toBe(true);
    expect(mock.counts().closeCalls).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly.
    mock.state.throwOnSendPcm = false;
    mock.state.throwOnSendStop = false;
    await mod.start('system-audio', 'meeting-pcm-recover', { targetPid: 9001 });
    await mod.stop();
  });
});

describe('desktop-capture stop() aborting in-flight start() (#10068)', () => {
  it('aborts start() cleanly when stop() is called while awaiting requestMicPermission()', async () => {
    const micRequested = createDeferred<void>();
    const micDeferred = createDeferred<boolean>();
    let micCalls = 0;
    const mock = makeMockBridge();
    let spawnedProc: FakeChild | null = null;

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '24.0.0',
      bridge: mock.bridge,
      resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
      requestMicPermission: () => {
        micCalls += 1;
        micRequested.resolve();
        return micDeferred.promise;
      },
      spawnHelper: () => {
        spawnedProc = makeFakeChild();
        queueMicrotask(() => spawnedProc!.stderr.write('COREAUDIO_READY\n'));
        return spawnedProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const startPromise = mod.start('system-audio-and-microphone', 'meeting-mic-abort', { targetPid: 3001 });
    // Wait until start() is deterministically parked inside requestMicPermission().
    await micRequested.promise;
    expect(micCalls).toBe(1);

    await mod.stop();
    await expect(startPromise).rejects.toBeInstanceOf(CaptureCancelledError);

    expect(spawnedProc!.killed).toBe(true);
    expect(mock.counts().openCalls).toBe(0);
    expect(mock.counts().startCalls).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Late permission resolution must not open a worker or arm stopFn.
    micDeferred.resolve(true);
    await flushMicrotasks();
    expect(mock.counts().openCalls).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Immediate next start() works cleanly.
    await mod.start('microphone', 'meeting-after-mic-abort');
    await mod.stop();
  });

  it('aborts start() cleanly when stop() is called while awaiting openWorkerWindow() and closes the late worker window', async () => {
    const openEntered = createDeferred<void>();
    const openDeferred = createDeferred<WorkerWindow>();
    const lateWorkerClosedDeferred = createDeferred<void>();
    let deferFirstOpen = true;
    let lateWorkerClosed = 0;
    let lateWorkerStarted = 0;

    const mock = makeMockBridge({
      openWorkerWindowImpl: (makeDefault) => {
        if (!deferFirstOpen) {
          return Promise.resolve(makeDefault());
        }
        deferFirstOpen = false;
        openEntered.resolve();
        const w = makeDefault();
        const wrapped: WorkerWindow = {
          ...w,
          sendStart: (cfg) => {
            lateWorkerStarted += 1;
            w.sendStart(cfg);
          },
          close: () => {
            lateWorkerClosed += 1;
            w.close();
            lateWorkerClosedDeferred.resolve();
          },
        };
        return openDeferred.promise.then(() => wrapped);
      },
    });

    const spawned: FakeChild[] = [];
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild();
        spawned.push(proc);
        queueMicrotask(() => proc.stderr.write('WASAPI_READY\n'));
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const startPromise = mod.start('system-audio', 'meeting-open-abort', { targetPid: 4002 });
    await openEntered.promise;
    expect(mock.counts().openCalls).toBe(1);

    // Call stop() with NO external AbortSignal while openWorkerWindow() is still pending.
    await mod.stop();
    await expect(startPromise).rejects.toBeInstanceOf(CaptureCancelledError);

    expect(spawned[0]!.killed).toBe(true);
    expect(lateWorkerStarted).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Late resolution of openWorkerWindow() must immediately close the late worker and never arm stopFn.
    openDeferred.resolve({} as WorkerWindow);
    await lateWorkerClosedDeferred.promise;
    await flushMicrotasks();

    expect(lateWorkerClosed).toBe(1);
    expect(lateWorkerStarted).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() on the SAME module instance succeeds cleanly (no stale stopFn or starting lock).
    await mod.start('system-audio', 'meeting-recover', { targetPid: 4002 });
    expect(spawned).toHaveLength(2);
    await mod.stop();
    expect(spawned[1]!.killed).toBe(true);
  });

  it('aborts start() cleanly when stop() is called while awaiting native helper startup', async () => {
    vi.useFakeTimers();
    const mock = makeMockBridge();
    let helperProc!: FakeChild;

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: 5_000,
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        helperProc = makeFakeChild();
        return helperProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const startPromise = mod.start('system-audio', 'meeting-helper-abort', { targetPid: 4003 });
    await Promise.resolve();

    await mod.stop();
    await expect(startPromise).rejects.toBeInstanceOf(CaptureCancelledError);

    expect(helperProc.killed).toBe(true);
    expect(helperProc.stdout.listenerCount('data')).toBe(0);
    expect(mock.counts().openCalls).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');
  });

  it('aborts start() cleanly when stop() is called while awaiting workerReadyPromise', async () => {
    const sendStartEntered = createDeferred<void>();
    const mock = makeMockBridge({
      autoReady: false,
      onSendStart: () => {
        sendStartEntered.resolve();
      },
    });
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
    });

    const startPromise = mod.start('microphone', 'meeting-ready-abort');
    await sendStartEntered.promise;
    expect(mock.counts().startCalls).toBe(1);
    expect(mock.counts().readyListeners).toBe(1);

    await mod.stop();
    await expect(startPromise).rejects.toBeInstanceOf(CaptureCancelledError);

    expect(mock.counts().closeCalls).toBe(1);
    expect(mock.counts().readyListeners).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Late workerReady must be ignored and never arm capture.
    mock.emitReady({ ok: true });
    await flushMicrotasks();
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly.
    mock.state.autoReady = true;
    await mod.start('microphone', 'meeting-after-ready-abort');
    await mod.stop();
  });
});

describe('desktop-capture queue overflow races and guarded pause/resume IPC (#10068)', () => {
  it('does not log overflow or fire onUnexpectedEnd when pieceQueue.push() returns false during stoppingCapture', async () => {
    const logs: string[] = [];
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
    let emitChunksDuringStop!: () => void;

    const mock = makeMockBridge({
      autoStopped: false,
      onSendStop: () => {
        emitChunksDuringStop();
      },
    });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 2,
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await mod.start('microphone', 'meeting-stop-overflow', {
      onUnexpectedEnd: (reason) => unexpectedReasons.push(reason),
    });

    // Fill queue to capacity before stopping.
    mock.emitMainChunk(0);
    mock.emitMainChunk(1);
    expect(unexpectedReasons).toEqual([]);

    // During sendStop(), worker flushes additional main chunks that cause pieceQueue.push() to return false.
    emitChunksDuringStop = () => {
      mock.emitMainChunk(2);
      mock.emitMainChunk(3);
      queueMicrotask(() => mock.emitStopped());
    };

    await mod.stop();

    expect(unexpectedReasons).toEqual([]);
    expect(logs.some((line) => line.includes('overflow'))).toBe(false);
    expect(() => mod.pieces).toThrow('capture is not running');
  });

  it('rejects start() and cleans up when pieceQueue overflows between worker.sendStart() and stopFn assignment', async () => {
    const logs: string[] = [];
    let emitEarlyOverflow!: () => void;
    const mock = makeMockBridge({
      autoReady: false,
      onSendStart: () => {
        emitEarlyOverflow();
      },
    });

    let helperProc!: FakeChild;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 2,
      bridge: mock.bridge,
      log: (line) => logs.push(line),
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        helperProc = makeFakeChild();
        queueMicrotask(() => helperProc.stderr.write('WASAPI_READY\n'));
        return helperProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    emitEarlyOverflow = () => {
      // Overflow happens synchronously before workerReady settles and before stopFn is assigned.
      mock.emitMainChunk(0);
      mock.emitMainChunk(1);
      mock.emitMainChunk(2);
    };

    await expect(mod.start('system-audio', 'meeting-early-overflow', { targetPid: 6060 })).rejects.toThrow(
      'CAPTURE_PIECE_QUEUE_OVERFLOW',
    );

    expect(logs.some((line) => line.includes('overflow'))).toBe(true);
    expect(helperProc.killed).toBe(true);
    expect(mock.counts().closeCalls).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly.
    emitEarlyOverflow = () => undefined;
    mock.state.autoReady = true;
    await mod.start('microphone', 'meeting-after-early-overflow');
    await mod.stop();
  });

  it('rejects start() cleanly when overflow arrives right after workerReady resolves before stopFn is assigned', async () => {
    const logs: string[] = [];
    const mock = makeMockBridge({
      autoReady: false,
      onSendStart: () => {
        // Resolve workerReady first, then immediately overflow pieceQueue before start() resumes to arm stopFn.
        mock.emitReady({ ok: true });
        mock.emitMainChunk(0);
        mock.emitMainChunk(1);
        mock.emitMainChunk(2);
      },
    });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 2,
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await expect(mod.start('microphone', 'meeting-ready-then-overflow')).rejects.toThrow(
      'CAPTURE_PIECE_QUEUE_OVERFLOW',
    );
    expect(logs.some((line) => line.includes('overflow'))).toBe(true);
    expect(mock.counts().closeCalls).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');
  });

  it('does not corrupt paused state or throw unhandled when worker.sendPause() throws', async () => {
    const logs: string[] = [];
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
    const liveChunks: number[] = [];
    const mock = makeMockBridge({ throwOnSendPause: true, throwOnSendStop: true });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    let liveEmittedDuringUnexpectedEnd = false;
    await mod.start('microphone', 'meeting-pause-err', {
      onLiveChunk: (piece) => liveChunks.push(piece.durationMs),
      onUnexpectedEnd: (reason) => {
        unexpectedReasons.push(reason);
        // Because paused was NOT corrupted to true, resume() must be a no-op and live chunks remain unpaused prior to stopFn.
        mod.resume?.();
        mock.emitLiveChunk(1);
        liveEmittedDuringUnexpectedEnd = liveChunks.length === 1;
      },
    });

    expect(() => mod.pause?.()).not.toThrow();
    await mod.stop();

    expect(unexpectedReasons).toEqual(['unknown']);
    expect(liveEmittedDuringUnexpectedEnd).toBe(true);
    expect(mock.counts().pauseCalls).toBe(1);
    expect(mock.counts().resumeCalls).toBe(0);
    expect(logs.some((line) => line.includes('sendPause failed'))).toBe(true);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly.
    mock.state.throwOnSendPause = false;
    mock.state.throwOnSendStop = false;
    await mod.start('microphone', 'meeting-pause-recover');
    await mod.stop();
  });

  it('does not corrupt paused state or throw unhandled when worker.sendResume() throws', async () => {
    const logs: string[] = [];
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
    const liveChunks: number[] = [];
    const mock = makeMockBridge({ throwOnSendResume: true, throwOnSendStop: true });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    let liveSuppressedDuringUnexpectedEnd = false;
    await mod.start('microphone', 'meeting-resume-err', {
      onLiveChunk: (piece) => liveChunks.push(piece.durationMs),
      onUnexpectedEnd: (reason) => {
        unexpectedReasons.push(reason);
        // Because paused remained true when sendResume() threw, live chunks stay suppressed and pause() is a no-op.
        mod.pause?.();
        mock.emitLiveChunk(2);
        liveSuppressedDuringUnexpectedEnd = liveChunks.length === 0;
      },
    });

    mod.pause?.();
    expect(mock.counts().pauseCalls).toBe(1);

    expect(() => mod.resume?.()).not.toThrow();
    await mod.stop();

    expect(unexpectedReasons).toEqual(['unknown']);
    expect(liveSuppressedDuringUnexpectedEnd).toBe(true);
    expect(mock.counts().pauseCalls).toBe(1);
    expect(mock.counts().resumeCalls).toBe(1);
    expect(logs.some((line) => line.includes('sendResume failed'))).toBe(true);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly.
    mock.state.throwOnSendResume = false;
    mock.state.throwOnSendStop = false;
    await mod.start('microphone', 'meeting-resume-recover');
    await mod.stop();
  });
});
