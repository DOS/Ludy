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
import {
  createDesktopCaptureModule,
  createPcmFrameChunker,
  type ElectronWorkerBridge,
} from '../src/capture/desktop-capture.ts';
import {
  CaptureCancelledError,
  ProcessLoopbackUnsupportedError,
  type CaptureAudioHealth,
} from '../src/capture/interface.ts';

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
  let armCalls = 0;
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
    armSystemFallback: () => {
      armCalls += 1;
    },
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
    emitRawChunk: (raw: unknown) => {
      for (const cb of Array.from(chunkListeners)) {
        cb(raw as { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number });
      }
    },
    emitLevels: (loopbackRms: number, micRms: number) => {
      for (const cb of Array.from(levelListeners)) cb({ loopbackRms, micRms });
    },
    emitRawLevels: (raw: unknown) => {
      for (const cb of Array.from(levelListeners)) {
        cb(raw as { loopbackRms: number; micRms: number });
      }
    },
    emitEnded: (reason: 'device_lost' | 'unknown' | string) => {
      for (const cb of Array.from(endedListeners)) {
        cb(reason as 'device_lost' | 'unknown');
      }
    },
    counts: () => ({
      openCalls,
      startCalls,
      stopCalls,
      pauseCalls,
      resumeCalls,
      closeCalls,
      armCalls,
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

describe('desktop-capture PID and numeric option bound validation (#10516)', () => {
  const invalidPids = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, 42.25];

  it('rejects invalid targetPid fail-closed without spawning helpers on Windows and macOS in probe() and start()', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const mock = makeMockBridge();
      let spawnCount = 0;
      const mod = createDesktopCaptureModule({
        isPackaged: false,
        resourcesPath: '',
        platform,
        darwinRelease: '24.0.0',
        bridge: mock.bridge,
        resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
        resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
        spawnHelper: () => {
          spawnCount += 1;
          return makeFakeChild() as unknown as ChildProcessWithoutNullStreams;
        },
      });

      for (const badPid of invalidPids) {
        await expect(mod.probe?.('system-audio', 'meeting-bad-pid', { targetPid: badPid })).rejects.toBeInstanceOf(
          ProcessLoopbackUnsupportedError,
        );
        await expect(mod.start('system-audio', 'meeting-bad-pid', { targetPid: badPid })).rejects.toBeInstanceOf(
          ProcessLoopbackUnsupportedError,
        );
      }

      expect(spawnCount).toBe(0);
      expect(mock.counts().armCalls).toBe(0);
      expect(mock.counts().openCalls).toBe(0);
    }
  });

  it('normalizes invalid and 32-bit-overflowing startupTimeoutMs / workerReadyTimeoutMs bounds safely', async () => {
    vi.useFakeTimers();

    // Invalid (<= 0, NaN, Infinity) timeout options fall back to safe defaults (10_000 ms startup, 60_000 ms ready).
    const invalidMock = makeMockBridge({ autoReady: false });
    const invalidMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: -50,
      workerReadyTimeoutMs: Number.NaN,
      bridge: invalidMock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => makeFakeChild() as unknown as ChildProcessWithoutNullStreams,
    });

    const helperStartP = invalidMod.start('system-audio', 'meeting-invalid-timeout', { targetPid: 4242 });
    const helperStartErr = helperStartP.catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(9_999);
    // Must not have timed out before the 10_000 ms default.
    let helperSettledEarly = false;
    void helperStartP.then(
      () => {
        helperSettledEarly = true;
      },
      () => {
        helperSettledEarly = true;
      },
    );
    await flushMicrotasks();
    expect(helperSettledEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const err = await helperStartErr;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('10000 ms');

    // workerReadyTimeoutMs falls back to 60_000 ms when startupTimeoutMs is also invalid.
    const readyStartP = invalidMod.start('microphone', 'meeting-invalid-ready-timeout');
    const readyStartErr = readyStartP.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(59_999);
    let readySettledEarly = false;
    void readyStartP.then(
      () => {
        readySettledEarly = true;
      },
      () => {
        readySettledEarly = true;
      },
    );
    await flushMicrotasks();
    expect(readySettledEarly).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const readyErr = await readyStartErr;
    expect(readyErr).toBeInstanceOf(Error);
    expect((readyErr as Error).message).toContain('60000 ms');

    // Overflowing timeout (> 2_147_483_647) is clamped to 2_147_483_647 so setTimeout never overflows to 1 ms.
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const overflowMock = makeMockBridge({ autoReady: false });
      const overflowMod = createDesktopCaptureModule({
        isPackaged: false,
        resourcesPath: '',
        platform: 'win32',
        startupTimeoutMs: 3_000_000_000,
        workerReadyTimeoutMs: 9_000_000_000,
        bridge: overflowMock.bridge,
      });

      const overflowStartP = overflowMod.start('microphone', 'meeting-overflow-timeout');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(50);

      const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
      expect(delays).toContain(2_147_483_647);

      await overflowMod.stop();
      await expect(overflowStartP).rejects.toBeInstanceOf(CaptureCancelledError);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('clamps maxQueuedPieces to >= 1 and falls back on non-finite values so the first chunk never overflows', async () => {
    for (const badMax of [0, -5, 0.2]) {
      const mock = makeMockBridge();
      const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
      const mod = createDesktopCaptureModule({
        isPackaged: false,
        resourcesPath: '',
        platform: 'win32',
        maxQueuedPieces: badMax,
        bridge: mock.bridge,
      });

      await mod.start('microphone', `meeting-max-${String(badMax)}`, {
        onUnexpectedEnd: (r) => unexpectedReasons.push(r),
      });

      // Clamped to 1: first chunk succeeds without immediate overflow; second unconsumed chunk overflows.
      mock.emitMainChunk(0);
      expect(unexpectedReasons).toEqual([]);

      const iter = mod.pieces[Symbol.asyncIterator]();
      const first = await iter.next();
      expect(first.done).toBe(false);
      expect(first.value?.sequence).toBe(0);

      mock.emitMainChunk(1);
      expect(unexpectedReasons).toEqual([]);
      mock.emitMainChunk(2);
      expect(unexpectedReasons).toEqual(['unknown']);
      await mod.stop();
    }

    // Non-finite maxQueuedPieces falls back to MAX_QUEUED_PIECES (256) rather than overflowing or staying unbounded.
    const nanMock = makeMockBridge();
    const nanReasons: Array<'device_lost' | 'unknown'> = [];
    const nanMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: Number.NaN,
      bridge: nanMock.bridge,
    });
    await nanMod.start('microphone', 'meeting-nan-max', {
      onUnexpectedEnd: (r) => nanReasons.push(r),
    });
    nanMock.emitMainChunk(0);
    nanMock.emitMainChunk(1);
    expect(nanReasons).toEqual([]);
    await nanMod.stop();
  });
});

describe('desktop-capture helper kill isolation and probe stdout draining (#10516)', () => {
  it('still kills helper when stdin.end() throws in both probe() and cleanupAll()', async () => {
    const mock = makeMockBridge();
    let probeProc!: FakeChild;
    let startProc!: FakeChild;
    let spawnIdx = 0;

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: (_exe, args) => {
        spawnIdx += 1;
        const proc = makeFakeChild();
        proc.stdin.end = (() => {
          throw new Error('EPIPE: broken pipe');
        }) as unknown as typeof proc.stdin.end;
        if (args[0] === '--probe-pid') {
          probeProc = proc;
          queueMicrotask(() => {
            proc.stderr.write('PROCESS_LOOPBACK_UNSUPPORTED\n');
          });
        } else {
          startProc = proc;
          queueMicrotask(() => {
            proc.stderr.write('WASAPI_READY\n');
          });
        }
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await expect(mod.probe?.('system-audio', 'meeting-probe-epipe', { targetPid: 5001 })).rejects.toBeInstanceOf(
      ProcessLoopbackUnsupportedError,
    );
    expect(probeProc.killed).toBe(true);

    await mod.start('system-audio', 'meeting-stop-epipe', { targetPid: 5002 });
    await expect(mod.stop()).resolves.toBeUndefined();
    expect(startProc.killed).toBe(true);
    expect(spawnIdx).toBe(2);
  });

  it('drains >64 KB from probeProc.stdout without stalling and detaches listener on finish and abort', async () => {
    const mock = makeMockBridge();
    const spawned: FakeChild[] = [];

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild(4096);
        spawned.push(proc);
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const probeP = mod.probe!('system-audio', 'meeting-probe-stdout', { targetPid: 6001 });
    const firstProc = spawned[0]!;
    expect(firstProc.stdout.listenerCount('data')).toBe(1);
    expect(firstProc.stdout.write(Buffer.alloc(128 * 1024, 0x55))).toBe(true);
    expect(firstProc.stdout.readableLength).toBe(0);

    firstProc.exitCode = 0;
    firstProc.emit('exit', 0);
    firstProc.emit('close', 0);
    await expect(probeP).resolves.toBeUndefined();
    expect(firstProc.stdout.listenerCount('data')).toBe(0);

    // Abort path also detaches stdout listener and kills helper.
    const ac = new AbortController();
    const abortProbeP = mod.probe!('system-audio', 'meeting-probe-abort', { targetPid: 6002, signal: ac.signal });
    const secondProc = spawned[1]!;
    expect(secondProc.stdout.listenerCount('data')).toBe(1);
    ac.abort();
    await expect(abortProbeP).rejects.toBeInstanceOf(CaptureCancelledError);
    expect(secondProc.stdout.listenerCount('data')).toBe(0);
    expect(secondProc.killed).toBe(true);
  });
});

describe('desktop-capture callback isolation and idempotent onUnexpectedEnd teardown (#10516)', () => {
  it('isolates throwing onMicMissing, onLiveChunk, onSilentAlert, onSilentRecovered, onAudioHealth, and onUnexpectedEnd without hanging or breaking IPC', async () => {
    const logs: string[] = [];
    const receivedLiveSeqs: number[] = [];
    const healthEvents: CaptureAudioHealth[] = [];
    let liveCount = 0;
    let alertCount = 0;
    let recoveredCount = 0;
    let healthCount = 0;
    let unexpectedCount = 0;

    const mock = makeMockBridge({ autoReady: false, throwOnSendStop: true });
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: 500,
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    const startP = mod.start('system-audio-and-microphone', 'meeting-cb-throws', {
      allowSystemFallback: true,
      onMicMissing: () => {
        throw new Error('onMicMissing boom');
      },
      onLiveChunk: (piece) => {
        liveCount += 1;
        if (liveCount === 1) throw new Error('onLiveChunk boom');
        receivedLiveSeqs.push(piece.bytes[0] ?? -1);
      },
      onSilentAlert: () => {
        alertCount += 1;
        throw new Error('onSilentAlert boom');
      },
      onSilentRecovered: () => {
        recoveredCount += 1;
        throw new Error('onSilentRecovered boom');
      },
      onAudioHealth: (h) => {
        healthCount += 1;
        healthEvents.push(h);
        if (healthCount === 1) throw new Error('onAudioHealth boom');
      },
      onUnexpectedEnd: () => {
        unexpectedCount += 1;
        throw new Error('onUnexpectedEnd boom');
      },
    });

    // Wait for sendStart, then emit ready with micMissing=true. Throwing onMicMissing must NOT hang start().
    await flushMicrotasks();
    mock.emitReady({ ok: true, micMissing: true });
    await expect(startP).resolves.toBeUndefined();
    expect(logs.some((l) => l.includes('onMicMissing callback failed'))).toBe(true);

    // Live chunks: first throws, second still succeeds.
    expect(() => {
      mock.emitLiveChunk(1);
      mock.emitLiveChunk(2);
    }).not.toThrow();
    expect(receivedLiveSeqs).toEqual([2]);
    expect(logs.some((l) => l.includes('onLiveChunk callback failed'))).toBe(true);

    // Levels: trigger silent-loopback alert (throws) + health update (throws on first), then recover (throws) + health update.
    expect(() => {
      for (let i = 0; i < 7; i += 1) {
        mock.emitLevels(0, 0);
      }
      mock.emitLevels(0.1, 0);
    }).not.toThrow();

    expect(alertCount).toBe(1);
    expect(recoveredCount).toBe(1);
    expect(healthEvents).toEqual([
      { app: 'active', mic: 'missing' },
      { app: 'silent', mic: 'missing' },
      { app: 'active', mic: 'missing' },
    ]);
    expect(logs.some((l) => l.includes('onSilentAlert callback failed'))).toBe(true);
    expect(logs.some((l) => l.includes('onSilentRecovered callback failed'))).toBe(true);
    expect(logs.some((l) => l.includes('onAudioHealth callback failed'))).toBe(true);

    // Throwing onUnexpectedEnd still initiates teardown cleanly when worker ends.
    expect(() => mock.emitEnded('device_lost')).not.toThrow();
    await flushMicrotasks();
    await mod.stop();
    expect(unexpectedCount).toBe(1);
    expect(logs.some((l) => l.includes('onUnexpectedEnd callback failed'))).toBe(true);
    expect(mock.counts().closeCalls).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');
  });

  it('fires onUnexpectedEnd at most once with accurate reason and tears down when both worker end and helper exit fire', async () => {
    // Case A: worker ends with device_lost first, then helper exits + duplicate worker end.
    const mockA = makeMockBridge();
    let procA!: FakeChild;
    const modA = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mockA.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        procA = makeFakeChild();
        queueMicrotask(() => procA.stderr.write('WASAPI_READY\n'));
        return procA as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const reasonsA: Array<'device_lost' | 'unknown'> = [];
    await modA.start('system-audio', 'meeting-once-a', {
      targetPid: 7001,
      onUnexpectedEnd: (r) => reasonsA.push(r),
    });

    mockA.emitEnded('device_lost');
    procA.stderr.write('DEVICE_INVALIDATED\n');
    procA.exitCode = 1;
    procA.emit('exit', 1);
    procA.emit('close', 1);
    mockA.emitEnded('unknown');
    await flushMicrotasks();

    expect(reasonsA).toEqual(['device_lost']);
    expect(procA.killed).toBe(true);
    expect(mockA.counts().closeCalls).toBe(1);
    expect(() => modA.pieces).toThrow('capture is not running');

    // Case B: helper exits with DEVICE_INVALIDATED first, then worker ends unexpectedly -> still at most once + tears down.
    const mockB = makeMockBridge();
    let procB!: FakeChild;
    const modB = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mockB.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        procB = makeFakeChild();
        queueMicrotask(() => procB.stderr.write('WASAPI_READY\n'));
        return procB as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const reasonsB: Array<'device_lost' | 'unknown'> = [];
    await modB.start('system-audio', 'meeting-once-b', {
      targetPid: 7002,
      onUnexpectedEnd: (r) => reasonsB.push(r),
    });

    procB.stderr.write('DEVICE_INVALIDATED\n');
    procB.exitCode = 0;
    procB.emit('exit', 0);
    procB.emit('close', 0);
    await flushMicrotasks();
    expect(reasonsB).toEqual(['device_lost']);

    mockB.emitEnded('unknown');
    await flushMicrotasks();
    expect(reasonsB).toEqual(['device_lost']);
    expect(mockB.counts().closeCalls).toBe(1);
    expect(() => modB.pieces).toThrow('capture is not running');

    // Case C: worker ends before workerReady settles -> start() rejects immediately without hanging.
    const mockC = makeMockBridge({ autoReady: false });
    const modC = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: 5_000,
      bridge: mockC.bridge,
    });
    const startC = modC.start('microphone', 'meeting-early-worker-end');
    await flushMicrotasks();
    mockC.emitEnded('device_lost');
    await expect(startC).rejects.toThrow('CAPTURE_WORKER_ENDED_DEVICE_LOST');
    expect(mockC.counts().closeCalls).toBe(1);
    expect(() => modC.pieces).toThrow('capture is not running');
  });
});

describe('desktop-capture IPC payload guards, chunker remainder, and cursor queue (#10516)', () => {
  it('ignores malformed worker chunk and levels payloads without throwing while accepting valid ArrayBufferView chunks', async () => {
    const logs: string[] = [];
    const liveBytes: number[][] = [];
    const healthEvents: CaptureAudioHealth[] = [];
    const mock = makeMockBridge();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await mod.start('microphone', 'meeting-malformed-ipc', {
      onLiveChunk: (p) => liveBytes.push([...p.bytes]),
      onAudioHealth: (h) => healthEvents.push(h),
    });

    const validBuf = new Uint8Array([1, 2, 3, 4]).buffer;
    const malformedChunks: unknown[] = [
      null,
      undefined,
      'not-an-object',
      42,
      { kind: 'other', seq: 0, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: -1, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: Number.NaN, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 1.5, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 0, bytes: validBuf, mimeType: 'audio/webm', offsetMs: -10, durationMs: 1000 },
      { kind: 'main', seq: 0, bytes: validBuf, mimeType: 'audio/webm', offsetMs: Number.POSITIVE_INFINITY, durationMs: 1000 },
      { kind: 'live', seq: 0, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: -1 },
      { kind: 'live', seq: 0, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: Number.NaN },
      { kind: 'main', seq: 0, bytes: validBuf, mimeType: '', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 0, bytes: validBuf, mimeType: '   ', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 0, bytes: 'not-bytes', mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 0, bytes: null, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      {
        kind: 'main',
        seq: 0,
        bytes: { [Symbol.toStringTag]: 'ArrayBuffer' },
        mimeType: 'audio/webm',
        offsetMs: 0,
        durationMs: 1000,
      },
      { kind: 'main', seq: 1e21, bytes: validBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
    ];

    const malformedLevels: unknown[] = [
      null,
      undefined,
      'bad',
      123,
      {},
      { loopbackRms: 'bad', micRms: 0.1 },
      { loopbackRms: Number.NaN, micRms: 0.1 },
      { loopbackRms: 0.1, micRms: Number.POSITIVE_INFINITY },
    ];

    expect(() => {
      for (const bad of malformedChunks) {
        mock.emitRawChunk(bad);
      }
      for (const badLevel of malformedLevels) {
        mock.emitRawLevels(badLevel);
      }
    }).not.toThrow();

    expect(liveBytes).toEqual([]);
    expect(healthEvents).toEqual([]);
    expect(logs.filter((l) => l.includes('malformed worker chunk')).length).toBe(malformedChunks.length);
    expect(logs.filter((l) => l.includes('malformed worker levels')).length).toBe(malformedLevels.length);

    // Valid ArrayBufferView subarray (non-zero byteOffset) and valid levels work cleanly afterwards.
    const backing = new Uint8Array([99, 11, 22, 33, 88]);
    const slice = backing.subarray(1, 4);
    mock.emitRawChunk({
      kind: 'live',
      seq: 0,
      bytes: slice,
      mimeType: 'audio/webm',
      offsetMs: 0,
      durationMs: 1000,
    });
    mock.emitRawChunk({
      kind: 'main',
      seq: 7,
      bytes: slice,
      mimeType: 'audio/webm',
      offsetMs: 7000,
      durationMs: 1000,
    });
    mock.emitLevels(0, 0.2);

    expect(liveBytes).toEqual([[11, 22, 33]]);
    expect(healthEvents).toEqual([{ app: 'off', mic: 'active' }]);

    const iter = mod.pieces[Symbol.asyncIterator]();
    const piece = await iter.next();
    expect(piece.done).toBe(false);
    expect(piece.value?.sequence).toBe(7);
    expect([...(piece.value?.data ?? [])]).toEqual([11, 22, 33]);

    await mod.stop();
  });

  it('updates createPcmFrameChunker remainder before invoking onFrame so throws never leave stale bytes', () => {
    const frames: number[][] = [];
    let shouldThrow = true;
    const chunker = createPcmFrameChunker((buf) => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('sendPcm failed');
      }
      frames.push([...new Uint8Array(buf)]);
    });

    // Seed 2-byte remainder [1, 2].
    chunker.push(new Uint8Array([1, 2]));
    // Push 3 bytes [3, 4, 5]: frame [1, 2, 3, 4] throws, but remainder must already be updated to [5].
    expect(() => chunker.push(new Uint8Array([3, 4, 5]))).toThrow('sendPcm failed');
    // Next 3 bytes [6, 7, 8] must combine with [5] -> [5, 6, 7, 8], not stale [1, 2].
    chunker.push(new Uint8Array([6, 7, 8]));
    expect(frames).toEqual([[5, 6, 7, 8]]);

    // Calling reset() inside onFrame must clear remainder rather than being overwritten afterwards.
    const resetFrames: number[][] = [];
    const resetChunker = createPcmFrameChunker((buf) => {
      resetFrames.push([...new Uint8Array(buf)]);
      if (resetFrames.length === 1) {
        resetChunker.reset();
      }
    });
    resetChunker.push(new Uint8Array([10, 20, 30, 40, 99]));
    resetChunker.push(new Uint8Array([1, 2, 3, 4]));
    expect(resetFrames).toEqual([
      [10, 20, 30, 40],
      [1, 2, 3, 4],
    ]);
  });

  it('preserves strict FIFO ordering and bounded capacity across >150 pieces with head-index cursor queue compaction', async () => {
    const mock = makeMockBridge();
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 4,
      bridge: mock.bridge,
    });

    await mod.start('microphone', 'meeting-cursor-queue', {
      onUnexpectedEnd: (r) => unexpectedReasons.push(r),
    });

    const iter = mod.pieces[Symbol.asyncIterator]();
    const received: number[] = [];

    // Interleave bursts (never fully draining between bursts) past the 64-entry compaction threshold.
    mock.emitMainChunk(0);
    mock.emitMainChunk(1);
    for (let seq = 2; seq < 160; seq += 1) {
      const next = await iter.next();
      expect(next.done).toBe(false);
      received.push(next.value!.sequence);
      mock.emitMainChunk(seq);
    }

    // Drain remaining 2 buffered pieces and verify waiter path too.
    for (let i = 0; i < 2; i += 1) {
      const next = await iter.next();
      expect(next.done).toBe(false);
      received.push(next.value!.sequence);
    }

    const waiting1 = iter.next();
    const waiting2 = iter.next();
    mock.emitMainChunk(160);
    mock.emitMainChunk(161);
    const [w1, w2] = await Promise.all([waiting1, waiting2]);
    received.push(w1.value!.sequence, w2.value!.sequence);

    expect(unexpectedReasons).toEqual([]);
    expect(received).toEqual(Array.from({ length: 162 }, (_v, i) => i));

    await mod.stop();
  });
});
