// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for #11024:
// 1. Mid-capture native helper exit/error routes through full worker/queue teardown.
// 2. Signal-aware hasProcessExited, close/stderr-flush-safe probe/startup classification, and sync spawnHelper error mapping.
// 3. Defensive IPC payload boundary validation (ArrayBuffer isolation, 1..16 MiB byte bounds, mimeType/error/stderrTail sanitization, guarded >=0 RMS levels).
// 4. Armed-only live chunk forwarding and AsyncPieceQueue iterator return() cleanup.
// 5. Runtime source validation and stopFn() teardown ordering (immediate PCM pause + levels/ended detach while chunk listener flushes).
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopCaptureModule,
  MAX_WORKER_CHUNK_BYTES,
  type ElectronWorkerBridge,
} from '../src/capture/desktop-capture.ts';
import {
  AudioCapturePermissionDeniedError,
  ProcessLoopbackUnsupportedError,
  type CaptureAudioHealth,
  type CaptureSource,
} from '../src/capture/interface.ts';

type WorkerWindow = Awaited<ReturnType<ElectronWorkerBridge['openWorkerWindow']>>;

interface FakeChild extends EventEmitter {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill(): boolean;
}

function makeFakeChild(): FakeChild {
  const ee = new EventEmitter() as FakeChild;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.killed = false;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.kill = () => {
    if (!ee.killed) {
      ee.killed = true;
      if (ee.exitCode === null && ee.signalCode === null) {
        ee.exitCode = 0;
      }
      ee.emit('exit', ee.exitCode, ee.signalCode);
      ee.emit('close', ee.exitCode, ee.signalCode);
    }
    return true;
  };
  return ee;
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
  onSendStart?: () => void;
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
  let closeCalls = 0;
  let armCalls = 0;
  let disarmCalls = 0;

  const state = {
    autoReady: opts.autoReady ?? true,
    autoStopped: opts.autoStopped ?? true,
    throwOnSendStop: opts.throwOnSendStop ?? false,
  };

  const makeDefaultWorker = (): WorkerWindow => ({
    webContentsId: 200 + openCalls,
    sendStart: () => {
      startCalls += 1;
      opts.onSendStart?.();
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
        throw new Error('Worker webContents already destroyed');
      }
      if (state.autoStopped) {
        queueMicrotask(() => {
          for (const cb of Array.from(stoppedListeners)) cb();
        });
      }
    },
    sendPcm: (buf) => {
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
    emitReady: (res: unknown) => {
      for (const cb of Array.from(readyListeners)) {
        cb(res as { ok: boolean; error?: string; micMissing?: boolean });
      }
    },
    emitStopped: () => {
      for (const cb of Array.from(stoppedListeners)) cb();
    },
    emitChunk: (raw: unknown) => {
      for (const cb of Array.from(chunkListeners)) {
        cb(raw as { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number });
      }
    },
    emitLevels: (raw: unknown) => {
      for (const cb of Array.from(levelListeners)) {
        cb(raw as { loopbackRms: number; micRms: number });
      }
    },
    emitEnded: (reason: 'device_lost' | 'unknown') => {
      for (const cb of Array.from(endedListeners)) cb(reason);
    },
    counts: () => ({
      openCalls,
      startCalls,
      stopCalls,
      closeCalls,
      armCalls,
      disarmCalls,
      readyListeners: readyListeners.size,
      stoppedListeners: stoppedListeners.size,
      chunkListeners: chunkListeners.size,
      levelListeners: levelListeners.size,
      endedListeners: endedListeners.size,
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('desktop-capture mid-capture helper crash teardown (#11024)', () => {
  it('tears down worker, removes listeners, closes pieceQueue, and allows restart when native helper exits mid-capture', async () => {
    const mock = makeMockBridge();
    const spawned: FakeChild[] = [];
    const unexpectedReasons: Array<'device_lost' | 'unknown'> = [];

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

    await mod.start('system-audio', 'meeting-helper-crash', {
      targetPid: 4242,
      onUnexpectedEnd: (reason) => unexpectedReasons.push(reason),
    });

    const iter = mod.pieces[Symbol.asyncIterator]();
    const pendingNext = iter.next();

    // Helper dies mid-capture WITHOUT any worker-ended event: worker and pieceQueue must still tear down fully.
    spawned[0]!.exitCode = 1;
    spawned[0]!.emit('exit', 1, null);
    spawned[0]!.emit('close', 1, null);
    await flushMicrotasks();

    await expect(pendingNext).resolves.toEqual({ value: undefined, done: true });
    expect(unexpectedReasons).toEqual(['unknown']);
    expect(mock.counts().stopCalls).toBe(1);
    expect(mock.counts().closeCalls).toBe(1);
    expect(mock.counts().chunkListeners).toBe(0);
    expect(mock.counts().levelListeners).toBe(0);
    expect(mock.counts().endedListeners).toBe(0);
    expect(() => mod.pieces).toThrow('capture is not running');

    // Subsequent start() succeeds cleanly with no stale stopFn.
    await mod.start('system-audio', 'meeting-helper-restart', { targetPid: 4242 });
    expect(spawned).toHaveLength(2);
    await mod.stop();
  });

  it('tears down worker and pieceQueue when native helper emits error or dies by OS signal mid-capture', async () => {
    const logs: string[] = [];
    const mockErr = makeMockBridge();
    let errProc!: FakeChild;
    const modErr = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mockErr.bridge,
      log: (line) => logs.push(line),
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        errProc = makeFakeChild();
        queueMicrotask(() => errProc.stderr.write('WASAPI_READY\n'));
        return errProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const reasonsErr: string[] = [];
    await modErr.start('system-audio', 'meeting-err', {
      targetPid: 5001,
      onUnexpectedEnd: (r) => reasonsErr.push(r),
    });
    const nextErr = modErr.pieces[Symbol.asyncIterator]().next();

    errProc.emit('error', new Error('helper crashed'));
    await flushMicrotasks();
    await expect(nextErr).resolves.toEqual({ value: undefined, done: true });
    expect(reasonsErr).toEqual(['unknown']);
    expect(mockErr.counts().closeCalls).toBe(1);
    expect(() => modErr.pieces).toThrow('capture is not running');

    // Signal death without explicit close still triggers teardown via microtask and logs signal.
    const mockSig = makeMockBridge();
    let sigProc!: FakeChild;
    const modSig = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '24.0.0',
      bridge: mockSig.bridge,
      log: (line) => logs.push(line),
      resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
      spawnHelper: () => {
        sigProc = makeFakeChild();
        queueMicrotask(() => sigProc.stderr.write('COREAUDIO_READY\n'));
        return sigProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const reasonsSig: string[] = [];
    await modSig.start('system-audio', 'meeting-sig', {
      targetPid: 5002,
      onUnexpectedEnd: (r) => reasonsSig.push(r),
    });
    const nextSig = modSig.pieces[Symbol.asyncIterator]().next();

    sigProc.signalCode = 'SIGKILL';
    sigProc.emit('exit', null, 'SIGKILL');
    await flushMicrotasks();
    await expect(nextSig).resolves.toEqual({ value: undefined, done: true });
    expect(reasonsSig).toEqual(['unknown']);
    expect(mockSig.counts().closeCalls).toBe(1);
    expect(logs.some((line) => line.includes('signal SIGKILL'))).toBe(true);
    expect(() => modSig.pieces).toThrow('capture is not running');
  });
});

describe('desktop-capture signalCode, close-safe stderr drain, and sync spawnHelper mapping (#11024)', () => {
  it('treats proc.signalCode as exited in hasProcessExited before worker window opens', async () => {
    let helperProc!: FakeChild;
    const mock = makeMockBridge({
      openWorkerWindowImpl: async (makeDefault) => {
        // Simulate OS killing helper with a signal (exitCode stays null, killed stays false, no exit event yet).
        helperProc.signalCode = 'SIGABRT';
        return makeDefault();
      },
    });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '24.0.0',
      bridge: mock.bridge,
      resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
      spawnHelper: () => {
        helperProc = makeFakeChild();
        queueMicrotask(() => helperProc.stderr.write('COREAUDIO_READY\n'));
        return helperProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await expect(mod.start('system-audio', 'meeting-signal-code', { targetPid: 6001 })).rejects.toThrow(
      /exited before capture started/,
    );
    expect(mock.counts().closeCalls).toBe(1);
    expect(() => mod.pieces).toThrow('capture is not running');
  });

  it('waits for close/stderr drain in probe() and startup so late stderr markers are never lost', async () => {
    const mock = makeMockBridge();
    let scenario: 'mac-perm' | 'win-unsupported' | 'mac-startup-perm' = 'mac-perm';

    const macMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '24.0.0',
      bridge: mock.bridge,
      resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
      spawnHelper: () => {
        const proc = makeFakeChild();
        queueMicrotask(() => {
          // Emit exit BEFORE final stderr marker flushes (real Node ChildProcess behavior before close).
          proc.exitCode = 1;
          proc.emit('exit', 1, null);
          queueMicrotask(() => {
            if (scenario === 'mac-perm' || scenario === 'mac-startup-perm') {
              proc.stderr.write('AUDIO_CAPTURE_PERMISSION_DENIED:1\n');
            }
            proc.stderr.end();
            proc.emit('close', 1, null);
          });
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    scenario = 'mac-perm';
    await expect(macMod.probe?.('system-audio', 'meeting-mac-probe', { targetPid: 6101 })).rejects.toBeInstanceOf(
      AudioCapturePermissionDeniedError,
    );

    scenario = 'mac-startup-perm';
    await expect(macMod.start('system-audio', 'meeting-mac-start', { targetPid: 6102 })).rejects.toBeInstanceOf(
      AudioCapturePermissionDeniedError,
    );

    const winMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild();
        queueMicrotask(() => {
          proc.exitCode = 1;
          proc.emit('exit', 1, null);
          queueMicrotask(() => {
            proc.stderr.write('PROCESS_LOOPBACK_UNSUPPORTED:0x80004002\n');
            proc.stderr.end();
            proc.emit('close', 1, null);
          });
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    scenario = 'win-unsupported';
    await expect(winMod.probe?.('system-audio', 'meeting-win-probe', { targetPid: 6103 })).rejects.toBeInstanceOf(
      ProcessLoopbackUnsupportedError,
    );
    await expect(winMod.start('system-audio', 'meeting-win-start', { targetPid: 6104 })).rejects.toBeInstanceOf(
      ProcessLoopbackUnsupportedError,
    );
  });

  it('maps synchronous spawnHelper() throws to ProcessLoopbackUnsupportedError in probe() and start()', async () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const mock = makeMockBridge();
      const mod = createDesktopCaptureModule({
        isPackaged: false,
        resourcesPath: '',
        platform,
        darwinRelease: '24.0.0',
        bridge: mock.bridge,
        resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
        resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
        spawnHelper: () => {
          throw new Error('ENOENT: spawn failed synchronously');
        },
      });

      await expect(mod.probe?.('system-audio', 'meeting-sync-probe', { targetPid: 6201 })).rejects.toBeInstanceOf(
        ProcessLoopbackUnsupportedError,
      );
      await expect(mod.start('system-audio', 'meeting-sync-start', { targetPid: 6201 })).rejects.toBeInstanceOf(
        ProcessLoopbackUnsupportedError,
      );
      expect(mock.counts().openCalls).toBe(0);

      // Module remains usable after sync spawn failure (starting lock cleared).
      await mod.start('microphone', 'meeting-after-sync-spawn');
      await mod.stop();
    }
  });
});

describe('desktop-capture defensive IPC payload boundaries (#11024)', () => {
  it('copies raw ArrayBuffer chunks to prevent aliasing, rejects 0-byte/oversized chunks, and validates mimeType', async () => {
    const logs: string[] = [];
    const liveReceived: Array<{ bytes: number[]; mimeType: string }> = [];
    const mock = makeMockBridge();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await mod.start('microphone', 'meeting-ipc-isolation', {
      onLiveChunk: (p) => liveReceived.push({ bytes: [...p.bytes], mimeType: p.mimeType }),
    });

    // Raw ArrayBuffer aliasing check for both main and live chunks.
    const mainBacking = new Uint8Array([10, 20, 30, 40]);
    mock.emitChunk({
      kind: 'main',
      seq: 0,
      bytes: mainBacking.buffer,
      mimeType: '  audio/webm;codecs=opus  ',
      offsetMs: 0,
      durationMs: 1000,
    });
    mainBacking.fill(0xff);

    const liveBacking = new Uint8Array([5, 6, 7]);
    mock.emitChunk({
      kind: 'live',
      seq: 1,
      bytes: liveBacking.buffer,
      mimeType: '  audio/webm  ',
      offsetMs: 1000,
      durationMs: 1000,
    });
    liveBacking.fill(0xee);

    const iter = mod.pieces[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect([...first.value!.data]).toEqual([10, 20, 30, 40]);
    expect(first.value!.mimeType).toBe('audio/webm;codecs=opus');
    expect(liveReceived).toEqual([{ bytes: [5, 6, 7], mimeType: 'audio/webm' }]);

    // Reject 0-byte, >16 MiB, and control/bidi/overlong mimeType chunks.
    const validBuf = new Uint8Array([1, 2]).buffer;
    const oversizedBuf = new ArrayBuffer(MAX_WORKER_CHUNK_BYTES + 1);
    const badChunks: unknown[] = [
      { kind: 'main', seq: 2, bytes: new ArrayBuffer(0), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 3, bytes: new Uint8Array(0), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 4, bytes: oversizedBuf, mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 5, bytes: new Uint8Array(oversizedBuf), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 6, bytes: validBuf, mimeType: 'audio/webm\r\nX-Header: 1', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 7, bytes: validBuf, mimeType: 'audio/webm\u0000', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 8, bytes: validBuf, mimeType: 'audio/\u202Ewebm', offsetMs: 0, durationMs: 1000 },
      { kind: 'main', seq: 9, bytes: validBuf, mimeType: `audio/${'a'.repeat(300)}`, offsetMs: 0, durationMs: 1000 },
      {
        get kind() {
          throw new Error('hostile getter');
        },
      },
    ];

    for (const bad of badChunks) {
      expect(() => mock.emitChunk(bad)).not.toThrow();
    }
    expect(logs.filter((l) => l.includes('malformed worker chunk')).length).toBe(badChunks.length);

    await mod.stop();
  });

  it('sanitizes and length-caps parseWorkerReady().error and stderrTail by stripping Cc/Cf/bidi chars', async () => {
    const mock = makeMockBridge({ autoReady: false });
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
    });

    // Control/bidi characters stripped and length capped at 512 code points.
    const longSpoofedError = `\u0000\u001b\u202EFAIL\nLINE2 ${'x'.repeat(800)}`;
    const startP1 = mod.start('microphone', 'meeting-ready-sanitize');
    await flushMicrotasks();
    mock.emitReady({ ok: false, error: longSpoofedError });
    const err1: unknown = await startP1.catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(Error);
    if (!(err1 instanceof Error)) throw new Error('expected Error');
    expect(err1.message).toMatch(/^FAIL LINE2 x+$/);
    expect(Array.from(err1.message).length).toBe(512);
    expect(/[\p{Cc}\p{Cf}]/u.test(err1.message)).toBe(false);

    // Control/bidi-only error falls back to CAPTURE_WORKER_FAILED.
    const startP2 = mod.start('microphone', 'meeting-ready-empty-err');
    await flushMicrotasks();
    mock.emitReady({ ok: false, error: ' \u0000\u001b\u202E\u2066\r\n ' });
    await expect(startP2).rejects.toThrow('CAPTURE_WORKER_FAILED');

    // stderrTail in probe() and start() strips Cc/Cf/bidi and caps length.
    const logs: string[] = [];
    const noisyMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        const proc = makeFakeChild();
        queueMicrotask(() => {
          proc.stderr.write(`\u0000\u202E${'z'.repeat(900)}TAIL_MARKER\u001b\u2066\n`);
          proc.exitCode = 9;
          proc.emit('exit', 9, null);
          proc.emit('close', 9, null);
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const probeErr: unknown = await noisyMod
      .probe?.('system-audio', 'meeting-probe-stderr', { targetPid: 6301 })
      .catch((e: unknown) => e);
    expect(probeErr).toBeInstanceOf(Error);
    if (!(probeErr instanceof Error)) throw new Error('expected Error');
    expect(probeErr.message).toContain('TAIL_MARKER');
    expect(/[\p{Cc}\p{Cf}]/u.test(probeErr.message)).toBe(false);
    const detailPart = probeErr.message.split(': ').slice(1).join(': ');
    expect(Array.from(detailPart).length).toBeLessThanOrEqual(512);
  });

  it('guards levels payload reads in try/catch and rejects negative RMS values', async () => {
    const logs: string[] = [];
    const healthEvents: CaptureAudioHealth[] = [];
    const mock = makeMockBridge();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await mod.start('microphone', 'meeting-levels-guard', {
      onAudioHealth: (h) => healthEvents.push(h),
    });

    let reads = 0;
    const toctouPayload = {
      get loopbackRms() {
        reads += 1;
        if (reads > 1) throw new Error('second read exploded');
        return 0;
      },
      micRms: 0.2,
    };

    const throwingPayload = {
      get loopbackRms() {
        throw new Error('getter exploded');
      },
      micRms: 0.2,
    };

    expect(() => {
      mock.emitLevels({ loopbackRms: -0.01, micRms: 0.1 });
      mock.emitLevels({ loopbackRms: 0.1, micRms: -1 });
      mock.emitLevels(throwingPayload);
    }).not.toThrow();

    expect(healthEvents).toEqual([]);
    expect(logs.filter((l) => l.includes('malformed worker levels')).length).toBe(3);

    // Single-read TOCTOU payload succeeds without triggering second read.
    expect(() => mock.emitLevels(toctouPayload)).not.toThrow();
    expect(reads).toBe(1);
    expect(healthEvents).toEqual([{ app: 'off', mic: 'active' }]);

    await mod.stop();
  });
});

describe('desktop-capture armed-only live chunks and AsyncPieceQueue return() (#11024)', () => {
  it('suppresses pre-armed live chunks arriving before stopFn is assigned and forwards once armed', async () => {
    const liveSeqs: number[] = [];
    const mock = makeMockBridge({
      autoReady: false,
      onSendStart: () => {
        // Emit a live chunk BEFORE workerReady resolves and before stopFn is armed.
        mock.emitChunk({
          kind: 'live',
          seq: 0,
          bytes: new Uint8Array([1, 2, 3]).buffer,
          mimeType: 'audio/webm',
          offsetMs: 0,
          durationMs: 1000,
        });
      },
    });

    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
    });

    const startP = mod.start('microphone', 'meeting-pre-armed-live', {
      onLiveChunk: (p) => liveSeqs.push(p.bytes[0] ?? -1),
    });
    await flushMicrotasks();
    expect(liveSeqs).toEqual([]);

    // Resolve ready, then emit a live chunk while armed.
    mock.emitReady({ ok: true });
    await startP;

    mock.emitChunk({
      kind: 'live',
      seq: 1,
      bytes: new Uint8Array([42, 43]).buffer,
      mimeType: 'audio/webm',
      offsetMs: 1000,
      durationMs: 1000,
    });
    expect(liveSeqs).toEqual([42]);

    await mod.stop();
  });

  it('closes AsyncPieceQueue and releases buffered chunks on for-await break without spurious overflow', async () => {
    const logs: string[] = [];
    const unexpectedReasons: string[] = [];
    const mock = makeMockBridge();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 4,
      bridge: mock.bridge,
      log: (line) => logs.push(line),
    });

    await mod.start('microphone', 'meeting-queue-return', {
      onUnexpectedEnd: (r) => unexpectedReasons.push(r),
    });

    // Buffer 3 pieces before iterating.
    for (let seq = 0; seq < 3; seq += 1) {
      mock.emitChunk({
        kind: 'main',
        seq,
        bytes: new Uint8Array([seq, 1, 2, 3]).buffer,
        mimeType: 'audio/webm',
        offsetMs: seq * 1000,
        durationMs: 1000,
      });
    }

    const seen: number[] = [];
    for await (const piece of mod.pieces) {
      seen.push(piece.sequence);
      if (piece.sequence === 0) break;
    }
    expect(seen).toEqual([0]);

    // Buffered pieces 1 and 2 must be released and queue closed.
    const afterBreak = await mod.pieces[Symbol.asyncIterator]().next();
    expect(afterBreak).toEqual({ value: undefined, done: true });

    // Further chunks arriving before mod.stop() must NOT falsely report overflow or fire onUnexpectedEnd.
    mock.emitChunk({
      kind: 'main',
      seq: 3,
      bytes: new Uint8Array([3, 1, 2, 3]).buffer,
      mimeType: 'audio/webm',
      offsetMs: 3000,
      durationMs: 1000,
    });
    expect(unexpectedReasons).toEqual([]);
    expect(logs.some((l) => l.includes('overflow'))).toBe(false);

    await mod.stop();
  });
});

describe('desktop-capture runtime source validation and stopFn() teardown ordering (#11024)', () => {
  it('rejects invalid CaptureSource values at entry to probe() and start() with INVALID_CAPTURE_SOURCE', async () => {
    const mock = makeMockBridge();
    let spawnCount = 0;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        spawnCount += 1;
        return makeFakeChild() as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const invalidSources: unknown[] = [
      '',
      'both',
      'loopback',
      'system-audio ',
      '__proto__',
      null,
      undefined,
      123,
      {},
    ];

    for (const badSource of invalidSources) {
      await expect(
        mod.probe?.(badSource as CaptureSource, 'meeting-bad-source', { targetPid: 4242 }),
      ).rejects.toThrow('INVALID_CAPTURE_SOURCE');
      await expect(
        mod.start(badSource as CaptureSource, 'meeting-bad-source', { targetPid: 4242 }),
      ).rejects.toThrow('INVALID_CAPTURE_SOURCE');
    }

    expect(spawnCount).toBe(0);
    expect(mock.counts().armCalls).toBe(0);
    expect(mock.counts().openCalls).toBe(0);

    // Valid source still starts cleanly afterwards.
    await mod.start('microphone', 'meeting-valid-source');
    await mod.stop();
  });

  it('pauses pcmForwarder and detaches levels/ended immediately on stopFn() while keeping chunk listener open to flush final audio', async () => {
    const mock = makeMockBridge({ autoStopped: false });
    let helperProc!: FakeChild;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: mock.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        helperProc = makeFakeChild();
        queueMicrotask(() => helperProc.stderr.write('WASAPI_READY\n'));
        return helperProc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const unexpectedReasons: string[] = [];
    const healthEvents: CaptureAudioHealth[] = [];
    await mod.start('system-audio', 'meeting-stop-order', {
      targetPid: 7001,
      onUnexpectedEnd: (r) => unexpectedReasons.push(r),
      onAudioHealth: (h) => healthEvents.push(h),
    });

    // While running, PCM flows and all three worker listeners are attached.
    helperProc.stdout.write(Buffer.from([1, 2, 3, 4]));
    expect(mock.sentPcm).toHaveLength(1);
    expect(mock.counts().chunkListeners).toBe(1);
    expect(mock.counts().levelListeners).toBe(1);
    expect(mock.counts().endedListeners).toBe(1);

    // Begin stop() without emitting workerStopped yet.
    const stopPromise = mod.stop();

    // Immediately upon stopFn() entry: levels & ended listeners are detached, PCM is paused, chunk listener stays attached.
    expect(mock.counts().levelListeners).toBe(0);
    expect(mock.counts().endedListeners).toBe(0);
    expect(mock.counts().chunkListeners).toBe(1);

    // Late helper PCM, levels, and ended events during stop flush are ignored.
    helperProc.stdout.write(Buffer.from([5, 6, 7, 8]));
    expect(mock.sentPcm).toHaveLength(1);
    mock.emitLevels({ loopbackRms: 0.2, micRms: 0 });
    mock.emitEnded('device_lost');
    expect(healthEvents).toEqual([]);
    expect(unexpectedReasons).toEqual([]);

    // Final audio piece flushed before workerStopped is still captured cleanly.
    const iter = mod.pieces[Symbol.asyncIterator]();
    mock.emitChunk({
      kind: 'main',
      seq: 0,
      bytes: new Uint8Array([9, 8, 7, 6]).buffer,
      mimeType: 'audio/webm',
      offsetMs: 0,
      durationMs: 500,
    });
    const flushed = await iter.next();
    expect(flushed.done).toBe(false);
    expect([...flushed.value!.data]).toEqual([9, 8, 7, 6]);

    // Resolve workerStopped: chunk listener detaches, queue closes, stop completes.
    mock.emitStopped();
    await stopPromise;
    expect(mock.counts().chunkListeners).toBe(0);
    await expect(iter.next()).resolves.toEqual({ value: undefined, done: true });
    expect(() => mod.pieces).toThrow('capture is not running');
  });
});
