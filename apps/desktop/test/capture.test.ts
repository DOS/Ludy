// SPDX-License-Identifier: AGPL-3.0-only
import { EventEmitter } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createDesktopCaptureModule, MAX_QUEUED_PIECES, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { CaptureCancelledError, ProcessLoopbackUnsupportedError, type CaptureAudioHealth, type CaptureModule } from '../src/capture/interface.ts';
import { createDesktopLiveSender, isPermanentLiveError } from '../src/capture/live-sender.ts';
import { CAPTURE_NOT_AVAILABLE, CaptureNotAvailableError, captureStub } from '../src/capture/stub.ts';
import { bootCaptureWorker } from '../src/capture/ui/worker.ts';
import { DesktopApiError, uploadDesktopMedia } from '../src/server-api.ts';

function makeFakeChild() {
  const ee = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    kill(): boolean;
  };
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.killed = false;
  ee.exitCode = null;
  ee.kill = () => {
    ee.killed = true;
    ee.exitCode = 0;
    ee.emit('exit', 0);
    ee.emit('close', 0);
    return true;
  };
  return ee;
}

function makeBridgeTracker() {
  let openCalls = 0;
  let armCalls = 0;
  let disarmCalls = 0;
  let workerClosed = 0;
  const stoppedListeners = new Set<() => void>();
  const readyListeners = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
  const chunkListeners = new Set<
    (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => void
  >();
  const levelListeners = new Set<(levels: { loopbackRms: number; micRms: number }) => void>();
  let emitStoppedOnStop = true;
  let readyPayload: { ok: boolean; error?: string; micMissing?: boolean } = { ok: true };

  const bridge: ElectronWorkerBridge = {
    async openWorkerWindow() {
      openCalls += 1;
      return {
        webContentsId: 101,
        sendStart: () => {
          queueMicrotask(() => readyListeners.forEach((cb) => cb(readyPayload)));
        },
        sendStop: () => {
          if (emitStoppedOnStop) {
            queueMicrotask(() => stoppedListeners.forEach((cb) => cb()));
          }
        },
        sendPcm: () => undefined,
        close: () => {
          workerClosed += 1;
        },
      };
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
    onWorkerEnded: () => () => undefined,
  };

  return {
    bridge,
    stoppedListeners,
    setEmitStoppedOnStop: (v: boolean) => {
      emitStoppedOnStop = v;
    },
    setReadyPayload: (payload: { ok: boolean; error?: string; micMissing?: boolean }) => {
      readyPayload = payload;
    },
    emitChunk: (seq: number) => {
      const chunk = { kind: 'main' as const, seq, bytes: new ArrayBuffer(8), mimeType: 'audio/webm', offsetMs: seq * 1000, durationMs: 1000 };
      chunkListeners.forEach((cb) => cb(chunk));
    },
    emitLevels: (loopbackRms: number, micRms: number) => {
      levelListeners.forEach((cb) => cb({ loopbackRms, micRms }));
    },
    counts: () => ({ openCalls, armCalls, disarmCalls, workerClosed, stoppedCount: stoppedListeners.size }),
  };
}

describe('capture module slot', () => {
  const module: CaptureModule = captureStub;
  it('refuses probe, start, stop and pieces with a stable code and a clear message', async () => {
    await expect(module.probe?.('system-audio', 'zoom:123')).rejects.toBeInstanceOf(CaptureNotAvailableError);
    await expect(module.start('system-audio', 'zoom:123')).rejects.toBeInstanceOf(CaptureNotAvailableError);
    await expect(module.start('microphone', 'm')).rejects.toMatchObject({ code: CAPTURE_NOT_AVAILABLE });
    await expect(module.stop()).rejects.toMatchObject({ code: 'CAPTURE_NOT_AVAILABLE' });
    expect(() => module.pieces).toThrow(CaptureNotAvailableError);
    await expect(module.start('system-audio', 'x')).rejects.toThrow(/chưa có tính năng ghi âm.*not available/s);
  });
});

// Nothing outside src/capture records or opens the microphone: shell source files outside src/capture may never mention the capture APIs.
describe('no capture in the shell', () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (dir === src && e.name === 'capture' ? [] : files(join(dir, e.name))) : [join(dir, e.name)]));
  const FORBIDDEN = ['getUserMedia', 'desktopCapturer', 'setDisplayMediaRequestHandler', 'askForMediaAccess', 'getDisplayMedia', 'MediaRecorder', 'MediaDevices', "audio: 'loopback'", 'audio: "loopback"'];
  it('mentions none of the capture APIs', () => {
    const offenders = files(src).flatMap((file) => FORBIDDEN.filter((word) => readFileSync(file, 'utf8').includes(word)).map((word) => `${file}: ${word}`));
    expect(offenders).toEqual([]);
  });
});

describe('desktop-capture probe, lifecycle, DEVICE_INVALIDATED, timeout cleanup, and bounded queue', () => {
  it('probes capability with zero audio, zero worker window, zero mic prompt, and --probe-pid on Win32', async () => {
    const tracker = makeBridgeTracker();
    let micCalls = 0;
    const spawned: Array<{ exe: string; args: readonly string[] }> = [];
    let probeBehavior: 'ok' | 'unsupported' = 'ok';

    const winMod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: tracker.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      requestMicPermission: async () => {
        micCalls += 1;
        return true;
      },
      spawnHelper: (exe, args) => {
        spawned.push({ exe, args });
        const proc = makeFakeChild();
        queueMicrotask(() => {
          if (probeBehavior === 'unsupported') {
            proc.stderr.write('PROCESS_LOOPBACK_UNSUPPORTED:0x80004002\n');
            proc.exitCode = 42;
            proc.emit('exit', 42);
            proc.emit('close', 42);
          } else {
            proc.stderr.write('WASAPI_PROBE_OK\n');
            proc.exitCode = 0;
            proc.emit('exit', 0);
            proc.emit('close', 0);
          }
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await winMod.probe?.('system-audio-and-microphone', '', { targetPid: 4242 });
    expect(spawned).toEqual([{ exe: 'C:\\fake\\ludy-wasapi-loopback.exe', args: ['--probe-pid', '4242'] }]);
    expect(tracker.counts()).toEqual({ openCalls: 0, armCalls: 0, disarmCalls: 0, workerClosed: 0, stoppedCount: 0 });
    expect(micCalls).toBe(0);

    probeBehavior = 'unsupported';
    await expect(winMod.probe?.('system-audio', '', { targetPid: 4242 })).rejects.toBeInstanceOf(ProcessLoopbackUnsupportedError);
    await winMod.probe?.('system-audio', '', { allowSystemFallback: true });
    expect(tracker.counts().armCalls).toBe(0);

    // macOS probe checks Darwin version & allowSystemFallback without opening worker or mic.
    const oldMac = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '23.1.0',
      bridge: tracker.bridge,
      requestMicPermission: async () => {
        micCalls += 1;
        return true;
      },
    });
    await expect(oldMac.probe?.('system-audio', '')).rejects.toMatchObject({ code: 'PROCESS_LOOPBACK_UNSUPPORTED', systemFallbackAvailable: false });
    await oldMac.probe?.('microphone', '');
    expect(micCalls).toBe(0);
    expect(tracker.counts().openCalls).toBe(0);
  });

  it('aborts WASAPI_READY startup cleanly via signal and kills the helper process', async () => {
    const tracker = makeBridgeTracker();
    let proc: ReturnType<typeof makeFakeChild> | null = null;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      startupTimeoutMs: 5000,
      bridge: tracker.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        proc = makeFakeChild();
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const ac = new AbortController();
    const startP = mod.start('system-audio', '', { targetPid: 123, signal: ac.signal });
    await Promise.resolve();
    ac.abort();
    await expect(startP).rejects.toBeInstanceOf(CaptureCancelledError);
    expect(proc!.killed).toBe(true);
    expect(tracker.counts().openCalls).toBe(0);
  });

  it('rejects start() cleanly if helper exits after WASAPI_READY before stopFn is armed', async () => {
    const tracker = makeBridgeTracker();
    let proc: ReturnType<typeof makeFakeChild> | null = null;
    const slowBridge: ElectronWorkerBridge = {
      ...tracker.bridge,
      async openWorkerWindow() {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return tracker.bridge.openWorkerWindow();
      },
    };
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: slowBridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        proc = makeFakeChild();
        queueMicrotask(() => {
          proc!.stderr.write('WASAPI_READY\n');
          setTimeout(() => {
            proc!.exitCode = 1;
            proc!.emit('exit', 1);
            proc!.emit('close', 1);
          }, 5);
        });
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    let unexpectedCalled = 0;
    await expect(
      mod.start('system-audio', '', {
        targetPid: 777,
        onUnexpectedEnd: () => {
          unexpectedCalled += 1;
        },
      }),
    ).rejects.toThrow(/exited/);
    expect(unexpectedCalled).toBe(0);
  });

  it('maps DEVICE_INVALIDATED stderr to device_lost and cleans up stop listener on 4000ms timeout', async () => {
    const tracker = makeBridgeTracker();
    let proc: ReturnType<typeof makeFakeChild> | null = null;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: tracker.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: () => {
        proc = makeFakeChild();
        queueMicrotask(() => proc!.stderr.write('WASAPI_READY\n'));
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    const reasons: Array<'device_lost' | 'unknown'> = [];
    await mod.start('system-audio', '', {
      targetPid: 888,
      onUnexpectedEnd: (reason) => reasons.push(reason),
    });

    proc!.stderr.write('DEVICE_INVALIDATED\n');
    proc!.exitCode = 0;
    proc!.emit('exit', 0);
    proc!.emit('close', 0);
    await Promise.resolve();
    expect(reasons).toEqual(['device_lost']);
    await mod.stop();

    // Simulate worker never sending worker-stopped: 4000 ms timeout must still call offStopped().
    await mod.start('microphone', '');
    vi.useFakeTimers();
    try {
      tracker.setEmitStoppedOnStop(false);
      const stopPromise = mod.stop();
      expect(tracker.counts().stoppedCount).toBe(1);
      await vi.advanceTimersByTimeAsync(4000);
      await stopPromise;
      expect(tracker.counts().stoppedCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds AsyncPieceQueue defensively when consumer stalls past maxQueuedPieces', async () => {
    const tracker = makeBridgeTracker();
    const ended: string[] = [];
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      maxQueuedPieces: 2,
      bridge: tracker.bridge,
    });

    expect(MAX_QUEUED_PIECES).toBeGreaterThan(2);
    await mod.start('microphone', '', {
      onUnexpectedEnd: (r) => ended.push(r),
    });
    tracker.emitChunk(0);
    tracker.emitChunk(1);
    tracker.emitChunk(2);
    tracker.emitChunk(3);
    expect(ended).toEqual(['unknown']);

    const iter = mod.pieces[Symbol.asyncIterator]();
    await expect(iter.next()).rejects.toThrow('CAPTURE_PIECE_QUEUE_OVERFLOW');
    await mod.stop();
  });

  it('forwards deduplicated audioHealth transitions and silent-track recovery across active, silent, paused, mic-only, and micMissing states (#9839)', async () => {
    const tracker = makeBridgeTracker();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: tracker.bridge,
    });

    const alerts: string[] = [];
    const recovered: string[] = [];
    const healthEvents: CaptureAudioHealth[] = [];

    await mod.start('system-audio-and-microphone', '', {
      allowSystemFallback: true,
      onSilentAlert: (k) => alerts.push(k),
      onSilentRecovered: (k) => recovered.push(k),
      onAudioHealth: (h) => healthEvents.push(h),
    });

    // Repeated active ticks emit onAudioHealth only once (edge-triggered deduplication).
    tracker.emitLevels(0.08, 0.05);
    tracker.emitLevels(0.09, 0.06);
    expect(healthEvents).toEqual([{ app: 'active', mic: 'active' }]);
    expect(alerts).toEqual([]);
    expect(recovered).toEqual([]);

    // 7 consecutive silent loopback ticks trigger alert + silent health; extra silent tick does not duplicate.
    for (let i = 0; i < 7; i += 1) {
      tracker.emitLevels(0, 0.05);
    }
    tracker.emitLevels(0, 0.05);
    expect(alerts).toEqual(['silent-loopback']);
    expect(healthEvents).toEqual([
      { app: 'active', mic: 'active' },
      { app: 'silent', mic: 'active' },
    ]);

    // First active loopback tick emits onSilentRecovered and restores active health.
    tracker.emitLevels(0.04, 0.05);
    expect(recovered).toEqual(['silent-loopback']);
    expect(healthEvents).toEqual([
      { app: 'active', mic: 'active' },
      { app: 'silent', mic: 'active' },
      { app: 'active', mic: 'active' },
    ]);

    // Pause ignores ticks and resets deduplication so resume re-emits current health cleanly.
    await mod.pause?.();
    tracker.emitLevels(0, 0);
    expect(healthEvents).toHaveLength(3);
    await mod.resume?.();
    tracker.emitLevels(0.05, 0.05);
    expect(healthEvents).toHaveLength(4);
    expect(healthEvents.at(-1)).toEqual({ app: 'active', mic: 'active' });
    await mod.stop();

    // Mic-only mode reports app: 'off' and never emits silent-loopback.
    const micOnlyHealth: CaptureAudioHealth[] = [];
    const micOnlyAlerts: string[] = [];
    await mod.start('microphone', '', {
      onSilentAlert: (k) => micOnlyAlerts.push(k),
      onAudioHealth: (h) => micOnlyHealth.push(h),
    });
    for (let i = 0; i < 7; i += 1) {
      tracker.emitLevels(0, 0.05);
    }
    expect(micOnlyAlerts).toEqual([]);
    expect(micOnlyHealth).toEqual([{ app: 'off', mic: 'active' }]);
    await mod.stop();

    // System-audio-only mode reports mic: 'off' and never emits silent-mic or claims mic is recording.
    const sysOnlyHealth: CaptureAudioHealth[] = [];
    const sysOnlyAlerts: string[] = [];
    await mod.start('system-audio', '', {
      allowSystemFallback: true,
      onSilentAlert: (k) => sysOnlyAlerts.push(k),
      onAudioHealth: (h) => sysOnlyHealth.push(h),
    });
    for (let i = 0; i < 7; i += 1) {
      tracker.emitLevels(0.05, 0);
    }
    expect(sysOnlyAlerts).toEqual([]);
    expect(sysOnlyHealth).toEqual([{ app: 'active', mic: 'off' }]);
    await mod.stop();

    // Permanent micMissing keeps mic: 'missing' and suppresses spurious silent-mic alerts.
    const missingHealth: CaptureAudioHealth[] = [];
    const missingAlerts: string[] = [];
    let micMissingCalls = 0;
    tracker.setReadyPayload({ ok: true, micMissing: true });
    await mod.start('system-audio-and-microphone', '', {
      allowSystemFallback: true,
      onMicMissing: () => {
        micMissingCalls += 1;
      },
      onSilentAlert: (k) => missingAlerts.push(k),
      onAudioHealth: (h) => missingHealth.push(h),
    });
    for (let i = 0; i < 7; i += 1) {
      tracker.emitLevels(0.05, 0);
    }
    expect(micMissingCalls).toBe(1);
    expect(missingAlerts).toEqual([]);
    expect(missingHealth).toEqual([{ app: 'active', mic: 'missing' }]);
    await mod.stop();
  });
});

describe('worker.ts AudioContext resume & mainRecorder error, live-sender 401/422, server-api presigned retry, and build.mjs entrypoint', () => {
  it('resumes suspended AudioContext and reports workerUnexpectedEnd on mainRecorder error', async () => {
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevAudioCtx = g.AudioContext;
    const prevMediaRecorder = g.MediaRecorder;
    const prevNavigatorDesc = Object.getOwnPropertyDescriptor(g, 'navigator');

    try {
      let resumeCalls = 0;
      let startHandler: ((cfg: { source: string; mode: 'mic-only'; liveNotes: boolean }) => Promise<void>) | null = null;
      const recorderErrorRef: { cb: (() => void) | null } = { cb: null };
      const unexpectedReasons: string[] = [];
      const readyResults: Array<{ ok: boolean }> = [];

      g.AudioContext = class {
        state = 'suspended';
        async resume() {
          resumeCalls += 1;
          this.state = 'running';
        }
        createMediaStreamDestination() {
          return { stream: {} };
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        createAnalyser() {
          return { fftSize: 1024, getFloatTimeDomainData() {} };
        }
        async close() {}
      };
      Object.defineProperty(g, 'navigator', {
        value: {
          mediaDevices: {
            getUserMedia: async () => ({
              getAudioTracks: () => [],
              getTracks: () => [],
            }),
          },
        },
        configurable: true,
        writable: true,
      });
      g.MediaRecorder = class {
        state = 'recording';
        mimeType = 'audio/webm';
        static isTypeSupported(t: string) {
          return t === 'audio/webm';
        }
        addEventListener(type: string, cb: () => void) {
          if (type === 'error') recorderErrorRef.cb = cb;
        }
        start() {}
        stop() {}
      };
      g.window = {
        ludyDesktopBridge: {
          onWorkerStart: (cb: typeof startHandler) => {
            startHandler = cb;
            return () => undefined;
          },
          onWorkerStop: () => () => undefined,
          onWorkerPcm: () => () => undefined,
          workerReady: (r: { ok: boolean }) => readyResults.push(r),
          workerStopped: () => undefined,
          workerChunk: () => undefined,
          workerLevels: () => undefined,
          workerUnexpectedEnd: (reason: string) => unexpectedReasons.push(reason),
        },
      };

      bootCaptureWorker();
      await startHandler!({ source: 'microphone', mode: 'mic-only', liveNotes: false });
      expect(resumeCalls).toBe(1);
      expect(readyResults).toEqual([{ ok: true, micMissing: false, mimeType: 'audio/webm' }]);
      recorderErrorRef.cb?.();
      expect(unexpectedReasons).toEqual(['unknown']);
    } finally {
      g.window = prevWindow;
      g.AudioContext = prevAudioCtx;
      g.MediaRecorder = prevMediaRecorder;
      if (prevNavigatorDesc) {
        Object.defineProperty(g, 'navigator', prevNavigatorDesc);
      } else {
        delete g.navigator;
      }
    }
  });

  it('treats 401 and 422 as permanent statuses in live-sender', async () => {
    expect(isPermanentLiveError({ status: 401 })).toBe(true);
    expect(isPermanentLiveError({ status: 422 })).toBe(true);

    for (const status of [401, 422]) {
      let attempts = 0;
      const sender = createDesktopLiveSender({
        send: async () => {
          attempts += 1;
          throw Object.assign(new Error(`HTTP ${status}`), { status });
        },
        sleep: async () => undefined,
      });
      sender.push(new Uint8Array([1, 2, 3]), 'audio/webm', 1000);
      await sender.finish();
      expect(attempts).toBe(1);
      expect(sender.status()).toEqual({ sent: 0, dropped: 1, stopped: true });
    }
  });

  it('retries transient errors on presigned grant and storage upload without retrying permanent 4xx or aborted calls', async () => {
    let grantCalls = 0;
    let storageCalls = 0;
    let finCalls = 0;

    const ok = await uploadDesktopMedia(
      async (url) => {
        const u = String(url);
        if (u.endsWith('/api/files/uploads')) {
          grantCalls += 1;
          if (grantCalls === 1) return new Response(JSON.stringify({ code: 'BUSY' }), { status: 503 });
          return new Response(JSON.stringify({ uploadId: 'u1', url: 'https://storage.example.vn/up', fields: { key: 'k' } }), { status: 200 });
        }
        if (u === 'https://storage.example.vn/up') {
          storageCalls += 1;
          if (storageCalls === 1) throw new TypeError('network reset');
          if (storageCalls === 2) return new Response(null, { status: 502 });
          return new Response(null, { status: 204 });
        }
        finCalls += 1;
        return new Response(JSON.stringify({ fileId: 'file-ok' }), { status: 200 });
      },
      'https://ludy.example.vn',
      'crx_token',
      { meetingId: 'm1', bytes: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', lengthSeconds: 10, uploads: 'presigned' },
      { sleep: async () => undefined, maxRetries: 3 },
    );
    expect(ok).toEqual({ fileId: 'file-ok' });
    expect(grantCalls).toBe(2);
    expect(storageCalls).toBe(3);
    expect(finCalls).toBe(1);

    // Permanent 403 on grant is not retried.
    let permGrantCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          permGrantCalls += 1;
          return new Response(JSON.stringify({ code: 'FORBIDDEN' }), { status: 403 });
        },
        'https://ludy.example.vn',
        'crx_token',
        { meetingId: 'm2', bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'presigned' },
        { sleep: async () => undefined, maxRetries: 3 },
      ),
    ).rejects.toBeInstanceOf(DesktopApiError);
    expect(permGrantCalls).toBe(1);

    // Aborted signal does not retry.
    const ac = new AbortController();
    ac.abort();
    let abortedCalls = 0;
    await expect(
      uploadDesktopMedia(
        async () => {
          abortedCalls += 1;
          return new Response(null, { status: 503 });
        },
        'https://ludy.example.vn',
        'crx_token',
        { meetingId: 'm3', bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', lengthSeconds: 5, uploads: 'presigned' },
        { signal: ac.signal, sleep: async () => undefined },
      ),
    ).rejects.toThrow();
    expect(abortedCalls).toBe(0);
  });

  it('guards scripts/build.mjs CLI execution with isMainEntry', () => {
    const buildSrc = readFileSync(fileURLToPath(new URL('../scripts/build.mjs', import.meta.url)), 'utf8');
    expect(buildSrc).toContain("import { isMainEntry } from './build-native.mjs';");
    expect(buildSrc).toContain('if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url)))');
  });
});
