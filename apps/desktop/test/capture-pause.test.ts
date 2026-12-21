// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for pause and resume recording on Ludy Desktop (#8978):
// silence-monitor pause suppression, AudioWorklet clear, worker MediaRecorder/track gating and active timestamps,
// desktop-capture PCM drop and live/level suppression, controller stopwatch freeze (clock, [mm:ss] notes, heartbeat,
// unexpectedEnd/quit while paused), tray/Home/pill pause state and IPC sender guards.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createCaptureController,
  DESKTOP_HEARTBEAT_INTERVAL_MS,
  type CaptureDraft,
  type CaptureSessionInfo,
  type PillViewState,
} from '../src/capture/controller.ts';
import { createDesktopCaptureModule, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { createSilenceMonitor } from '../src/capture/levels.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { buildHomeViewState } from '../src/capture/ui/home-model.ts';
import { PCM_WORKLET_NAME, registerPcmWorklet } from '../src/capture/ui/pcm-worklet.ts';
import {
  bootPillUi,
  PILL_PAUSED_BADGE_TEXT,
  PILL_PAUSE_LABEL,
  PILL_PAUSING_LABEL,
  PILL_RESUME_LABEL,
  PILL_RESUMING_LABEL,
  PILL_STOP_LABEL,
  type PillViewPayload,
} from '../src/capture/ui/pill-ui.ts';
import { bootCaptureWorker } from '../src/capture/ui/worker.ts';
import type { FetchLike } from '../src/exchange.ts';
import { trayIconPng } from '../src/icons.ts';
import { describeTray, type CaptureTrayState, type ShellModel, type TrayItem } from '../src/tray-model.ts';
import { testBox } from './support/recording-box.ts';

const MEETING_ID = '22222222-2222-4222-8222-222222222222';
const BASE_URL = 'https://api.ludy.example.vn';
const TOKEN = `crx_${'p'.repeat(43)}`;

const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSession(): CaptureSessionInfo {
  return {
    ludyUrl: BASE_URL,
    token: TOKEN,
    orgId: 'org-1',
    userId: 'user-1',
    uploads: 'direct',
    meetingsEnabled: true,
    agendaEnabled: false,
  };
}

function makeDraft(liveNotes = true): CaptureDraft {
  return {
    title: 'Weekly Product Sync',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes,
    source: 'microphone',
  };
}

describe('silence monitor pause/resume (#8978)', () => {
  it('suppresses silent-track alerts while paused and resets silent tick count on resume', () => {
    const monitor = createSilenceMonitor({
      silenceThreshold: 1e-4,
      ticksBeforeAlert: 7,
      checkLoopback: true,
      checkMic: true,
    });

    // 5 silent ticks before pausing: not yet alerted.
    for (let i = 0; i < 5; i += 1) {
      expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    }

    monitor.setPaused(true);
    expect(monitor.isPaused()).toBe(true);
    for (let i = 0; i < 10; i += 1) {
      const snap = monitor.recordTick(0, 0);
      expect(snap.newlyTriggered).toEqual([]);
      expect(snap.loopbackSilent).toBe(false);
      expect(snap.micSilent).toBe(false);
    }

    // Resuming restarts the 7-tick threshold rather than alerting on the 2nd tick.
    monitor.setPaused(false);
    expect(monitor.isPaused()).toBe(false);
    for (let i = 0; i < 6; i += 1) {
      expect(monitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    }
    expect(monitor.recordTick(0, 0).newlyTriggered).toEqual(['silent-loopback', 'silent-mic']);
  });
});

describe('PCM worklet queue clearing and capture worker pause/resume (#8978)', () => {
  it('clears queued Int16 PCM frames on { type: "clear" } so paused tail audio cannot leak', () => {
    const g = globalThis as Record<string, unknown>;
    const prevProc = g.AudioWorkletProcessor;
    const prevReg = g.registerProcessor;
    try {
      class FakeProcessor {
        port = { onmessage: null as ((ev: { data: unknown }) => void) | null };
      }
      let registeredCtor:
        | (new () => FakeProcessor & { process(i: Float32Array[][], o: Float32Array[][]): boolean })
        | null = null;
      g.AudioWorkletProcessor = FakeProcessor;
      g.registerProcessor = (name: string, ctor: typeof registeredCtor) => {
        if (name === PCM_WORKLET_NAME) registeredCtor = ctor;
      };

      registerPcmWorklet();
      const proc = new registeredCtor!();
      const pcm = new Uint8Array(8);
      const dv = new DataView(pcm.buffer);
      dv.setInt16(0, 16384, true);
      dv.setInt16(2, -16384, true);
      dv.setInt16(4, 16384, true);
      dv.setInt16(6, -16384, true);
      proc.port.onmessage?.({ data: pcm.buffer });
      proc.port.onmessage?.({ data: { type: 'clear' } });

      const left = new Float32Array(2);
      const right = new Float32Array(2);
      proc.process([], [[left, right]]);
      expect([...left]).toEqual([0, 0]);
      expect([...right]).toEqual([0, 0]);
    } finally {
      g.AudioWorkletProcessor = prevProc;
      g.registerProcessor = prevReg;
    }
  });

  it('pauses MediaRecorders, mutes tracks, drops PCM, skips workerLevels, and computes active-only timestamps', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);

    try {
      const workletMessages: unknown[] = [];
      const workerChunks: Array<{ kind: string; seq: number; offsetMs: number; durationMs: number }> = [];
      let levelsCount = 0;
      const micTrack = {
        enabled: true,
        stop: vi.fn(),
        addEventListener: vi.fn(),
      };
      const recorders: FakeMediaRecorder[] = [];

      class FakeMediaRecorder {
        state: 'inactive' | 'recording' | 'paused' = 'inactive';
        mimeType = 'audio/webm';
        ondataavailable:
          | ((ev: { data: { size: number; arrayBuffer(): Promise<ArrayBuffer> } }) => void)
          | null = null;
        private stopListeners: Array<() => void> = [];
        static isTypeSupported(t: string) {
          return t === 'audio/webm;codecs=opus';
        }
        constructor() {
          recorders.push(this);
        }
        addEventListener(type: string, cb: () => void) {
          if (type === 'stop') this.stopListeners.push(cb);
        }
        start() {
          this.state = 'recording';
        }
        pause() {
          this.state = 'paused';
        }
        resume() {
          this.state = 'recording';
        }
        emitChunk(byteVal: number) {
          this.ondataavailable?.({
            data: {
              size: 2,
              arrayBuffer: async () => new Uint8Array([byteVal, byteVal]).buffer,
            },
          });
        }
        stop() {
          this.state = 'inactive';
          this.emitChunk(9);
          for (const cb of this.stopListeners) cb();
        }
      }

      class FakeAudioWorkletNode {
        port = {
          postMessage: (msg: unknown) => {
            workletMessages.push(msg);
          },
        };
        connect = vi.fn();
        disconnect = vi.fn();
      }

      vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
      vi.stubGlobal(
        'AudioContext',
        class {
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
          async close() {}
        },
      );
      vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: async () => ({
            getAudioTracks: () => [micTrack],
            getTracks: () => [micTrack],
          }),
        },
      });

      let onStart!: (cfg: { source: string; mode: 'wasapi'; liveNotes: boolean }) => Promise<void>;
      let onPause!: () => void;
      let onResume!: () => void;
      let onStop!: () => Promise<void>;
      let onPcm!: (buf: ArrayBuffer) => void;
      let stoppedFired = false;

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
          onWorkerPcm: (cb: typeof onPcm) => {
            onPcm = cb;
            return () => undefined;
          },
          workerReady: vi.fn(),
          workerStopped: () => {
            stoppedFired = true;
          },
          workerChunk: (chunk: { kind: string; seq: number; offsetMs: number; durationMs: number }) =>
            workerChunks.push(chunk),
          workerLevels: () => {
            levelsCount += 1;
          },
          workerUnexpectedEnd: vi.fn(),
        },
      });

      bootCaptureWorker();
      await onStart({ source: 'system-audio-and-microphone', mode: 'wasapi', liveNotes: true });
      const mainRec = recorders[0]!;
      const liveRec = recorders[1]!;

      // Forward PCM during active recording.
      const frame = new Uint8Array([1, 2, 3, 4]).buffer;
      onPcm(frame);
      expect(workletMessages).toHaveLength(1);
      vi.advanceTimersByTime(1000);
      expect(levelsCount).toBe(2);

      // Pause after 10s total active (advance 9s more -> 10s elapsed).
      vi.advanceTimersByTime(9000);
      const levelsBeforePause = levelsCount;
      onPause();
      expect(micTrack.enabled).toBe(false);
      expect(mainRec.state).toBe('paused');
      expect(liveRec.state).toBe('paused');
      expect(workletMessages.at(-1)).toEqual({ type: 'clear' });

      // While paused for 60s: PCM dropped, no workerLevels emitted, live chunks skipped.
      const workletCountAtPause = workletMessages.length;
      onPcm(new Uint8Array([5, 6, 7, 8]).buffer);
      expect(workletMessages).toHaveLength(workletCountAtPause);
      vi.advanceTimersByTime(60_000);
      expect(levelsCount).toBe(levelsBeforePause);
      liveRec.emitChunk(77);
      await Promise.resolve();
      expect(workerChunks.some((c) => c.kind === 'live')).toBe(false);

      // Resume -> clears worklet again, enables mic track, resumes recorders.
      onResume();
      expect(micTrack.enabled).toBe(true);
      expect(mainRec.state).toBe('recording');
      expect(liveRec.state).toBe('recording');
      expect(workletMessages.at(-1)).toEqual({ type: 'clear' });

      // Record 5s more (15s active total, 75s wall time) -> offsetMs and durationMs exclude 60s pause!
      vi.advanceTimersByTime(5000);
      liveRec.emitChunk(1);
      mainRec.emitChunk(2);
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(workerChunks.length).toBeGreaterThanOrEqual(2);
      const liveChunk = workerChunks.find((c) => c.kind === 'live');
      const mainChunk = workerChunks.find((c) => c.kind === 'main');
      expect(liveChunk).toMatchObject({ offsetMs: 15_000, durationMs: 15_000 });
      expect(mainChunk).toMatchObject({ offsetMs: 15_000 });

      // Pause again and stop while paused -> both main and final buffered live pre-pause audio flush cleanly with frozen active offsetMs.
      onPause();
      vi.advanceTimersByTime(20_000);
      const countBeforeStop = workerChunks.length;
      await onStop();
      expect(stoppedFired).toBe(true);
      const newChunks = workerChunks.slice(countBeforeStop);
      expect(newChunks.filter((c) => c.kind === 'main')).toHaveLength(1);
      expect(newChunks.find((c) => c.kind === 'main')?.offsetMs).toBe(15_000);
      expect(newChunks.filter((c) => c.kind === 'live')).toHaveLength(1);
      expect(newChunks.find((c) => c.kind === 'live')?.offsetMs).toBe(15_000);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('createDesktopCaptureModule pause/resume (#8978)', () => {
  it('drops helper PCM, forwards sendPause/sendResume, and suppresses silence & live callbacks while paused', async () => {
    const readyHandlers = new Set<(res: { ok: boolean }) => void>();
    const stopHandlers = new Set<() => void>();
    const chunkHandlers = new Set<
      (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => void
    >();
    const levelHandlers = new Set<(levels: { loopbackRms: number; micRms: number }) => void>();
    const sentPcm: Uint8Array[] = [];
    const bridgeEvents: string[] = [];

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
          webContentsId: 11,
          sendStart: () => {
            queueMicrotask(() => readyHandlers.forEach((cb) => cb({ ok: true })));
          },
          sendPause: () => {
            bridgeEvents.push('pause');
          },
          sendResume: () => {
            bridgeEvents.push('resume');
          },
          sendStop: () => {
            queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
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

    helperProc.stdout.write(Buffer.from([1, 2, 3, 4]));
    expect(sentPcm).toHaveLength(1);

    // Pause drops PCM and resets silent warnings & live chunk forwarding.
    capture.pause?.();
    expect(bridgeEvents).toEqual(['pause']);
    helperProc.stdout.write(Buffer.from([5, 6, 7, 8]));
    expect(sentPcm).toHaveLength(1);

    for (let i = 0; i < 10; i += 1) {
      levelHandlers.forEach((cb) => cb({ loopbackRms: 0, micRms: 0 }));
    }
    expect(silentAlerts).toEqual([]);

    chunkHandlers.forEach((cb) =>
      cb({
        kind: 'live',
        seq: 0,
        bytes: new Uint8Array([9, 9]).buffer,
        mimeType: 'audio/webm',
        offsetMs: 5000,
        durationMs: 5000,
      }),
    );
    expect(liveReceived).toEqual([]);

    // Resume forwards new PCM and allows live chunks & post-resume 7-tick silence alerts.
    capture.resume?.();
    expect(bridgeEvents).toEqual(['pause', 'resume']);
    helperProc.stdout.write(Buffer.from([9, 10, 11, 12]));
    expect(sentPcm).toHaveLength(2);

    chunkHandlers.forEach((cb) =>
      cb({
        kind: 'live',
        seq: 1,
        bytes: new Uint8Array([8, 8]).buffer,
        mimeType: 'audio/webm',
        offsetMs: 10_000,
        durationMs: 5000,
      }),
    );
    expect(liveReceived).toEqual([5000]);

    for (let i = 0; i < 7; i += 1) {
      levelHandlers.forEach((cb) => cb({ loopbackRms: 0, micRms: 1 }));
    }
    expect(silentAlerts).toEqual(['silent-loopback']);

    await capture.stop();
  });
});

describe('capture controller pause/resume, frozen clock, [mm:ss] notes, heartbeat & stop-while-paused (#8978)', () => {
  it('freezes elapsedMs and [mm:ss] notes while paused, keeps heartbeats alive, suppresses live/silence, and uploads pre-pause duration on stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-pause-'));
    try {
      let currentNow = 2_000_000;
      const trayPatches: Partial<CaptureTrayState>[] = [];
      const pillUpdates: PillViewState[] = [];
      const heartbeatBodies: unknown[] = [];
      const liveChunksSent: unknown[] = [];
      const noteSeconds: number[] = [];
      let uploadedLengthSeconds = -1;
      let capturePauseCalls = 0;
      let captureResumeCalls = 0;
      let onLiveChunkCb: ((p: { bytes: Uint8Array; mimeType: string; durationMs: number }) => void) | undefined;
      let onSilentAlertCb: ((kind: 'silent-loopback' | 'silent-mic') => void) | undefined;

      const intervals: Array<{ cb: () => void; ms: number }> = [];
      let piecesStopped = false;
      let releasePieces: (() => void) | null = null;
      const pieceStream = (async function* () {
        yield { sequence: 0, data: new Uint8Array([1, 2, 3, 4]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 5000 };
        if (!piecesStopped) {
          await new Promise<void>((resolve) => {
            releasePieces = resolve;
          });
        }
      })();

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
        if (u.endsWith('/api/rpc/meetings/create')) return jsonRes(200, { json: { meetingId: MEETING_ID } });
        if (u.endsWith('/api/rpc/meetings/captureHeartbeat')) {
          heartbeatBodies.push(body);
          return jsonRes(200, { json: { open: true } });
        }
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          noteSeconds.push((body as { json: { elapsedSeconds: number } }).json.elapsedSeconds);
          return jsonRes(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-15T06:00:00.000Z' } });
        }
        if (u.includes('/api/meetings/') && u.includes('/live')) {
          liveChunksSent.push(u);
          return jsonRes(200, { ok: true });
        }
        if (u.includes('/api/meetings/') && u.includes('/media')) {
          uploadedLengthSeconds = Number(new URL(u).searchParams.get('lengthSeconds') ?? '-1');
          return jsonRes(200, { fileId: 'file-paused-ok' });
        }
        return jsonRes(200, {});
      };

      const controller = createCaptureController({
        capture: {
          async start(_s, _k, opts) {
            onLiveChunkCb = opts?.onLiveChunk;
            onSilentAlertCb = opts?.onSilentAlert;
          },
          pause() {
            capturePauseCalls += 1;
          },
          resume() {
            captureResumeCalls += 1;
          },
          async stop() {
            piecesStopped = true;
            releasePieces?.();
            releasePieces = null;
          },
          pieces: pieceStream,
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: (patch) => trayPatches.push(patch),
        now: () => currentNow,
        noteSleep: async () => undefined,
        setInterval: (cb, ms) => {
          intervals.push({ cb, ms });
          return intervals.length;
        },
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillUpdates.push(s),
          updatePill: (s) => pillUpdates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const started = await controller.startCapture(makeDraft(true));
      expect(started).toEqual({ ok: true, meetingId: MEETING_ID });
      expect(controller.phase()).toBe('recording');

      // Advance 20s active recording.
      currentNow += 20_000;
      const elapsedTick = intervals.find((i) => i.ms === 1000)!.cb;
      const heartbeatTick = intervals.find((i) => i.ms === DESKTOP_HEARTBEAT_INTERVAL_MS)!.cb;
      elapsedTick();
      expect(pillUpdates.at(-1)?.elapsedMs).toBe(20_000);

      // Pause at 20s -> phase becomes 'paused', clock freezes, UI flips to paused.
      const paused = await controller.pauseCapture();
      expect(paused).toEqual({ ok: true });
      expect(controller.phase()).toBe('paused');
      expect(capturePauseCalls).toBe(1);
      expect(trayPatches.at(-1)).toEqual({ phase: 'paused', elapsedMs: 20_000 });
      expect(pillUpdates.at(-1)).toMatchObject({ paused: true, elapsedMs: 20_000 });

      // Advance wall clock 90s while paused: elapsed timer does not advance, heartbeat continues, live & silence suppressed.
      const pillCountOnPause = pillUpdates.length;
      currentNow += 90_000;
      elapsedTick();
      expect(pillUpdates).toHaveLength(pillCountOnPause);
      heartbeatTick();
      heartbeatTick();
      await vi.waitFor(() => expect(heartbeatBodies.length).toBeGreaterThanOrEqual(2));

      onLiveChunkCb?.({ bytes: new Uint8Array([1, 2]), mimeType: 'audio/webm', durationMs: 5000 });
      onSilentAlertCb?.('silent-loopback');
      expect(liveChunksSent).toEqual([]);
      expect(pillUpdates.at(-1)?.warning).toBeNull();

      // Bookmarks & quick notes saved while paused use frozen 20s offset.
      const bm = await controller.appendBookmark();
      const qn = await controller.appendQuickNote('Ghi chú khi tạm dừng');
      expect(bm).toMatchObject({ ok: true, elapsedSeconds: 20 });
      expect(qn).toMatchObject({ ok: true, elapsedSeconds: 20 });
      expect(noteSeconds).toEqual([20, 20]);

      // Quick Note bar expand works while paused without advancing elapsedMs.
      expect(controller.setPillNotesExpanded(true)).toEqual({ ok: true, expanded: true });
      expect(pillUpdates.at(-1)).toMatchObject({ paused: true, elapsedMs: 20_000, notesExpanded: true });

      // Resume -> advance 5s -> active clock hits 25s; live chunks resume!
      const resumed = await controller.resumeCapture();
      expect(resumed).toEqual({ ok: true });
      expect(controller.phase()).toBe('recording');
      expect(captureResumeCalls).toBe(1);
      expect(trayPatches.at(-1)).toEqual({ phase: 'recording', elapsedMs: 20_000 });

      currentNow += 5_000;
      elapsedTick();
      expect(pillUpdates.at(-1)).toMatchObject({ elapsedMs: 25_000 });
      expect(pillUpdates.at(-1)?.paused).toBeUndefined();
      onLiveChunkCb?.({ bytes: new Uint8Array([3, 4]), mimeType: 'audio/webm', durationMs: 5000 });
      await vi.waitFor(() => expect(liveChunksSent).toHaveLength(1));

      // Pause again at 25s, wait 120s paused, then click Stop -> uploads pre-pause audio with 25s lengthSeconds.
      await controller.pauseCapture();
      currentNow += 120_000;
      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
      expect(uploadedLengthSeconds).toBe(25);
      expect(heartbeatBodies.at(-1)).toEqual({ json: { meetingId: MEETING_ID, end: true } });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('handles unexpected device end and prepareForQuit cleanly while paused', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-ctrl-pause-quit-'));
    try {
      let currentNow = 3_000_000;
      let onUnexpectedEndCb: ((reason: 'device_lost' | 'unknown') => void) | undefined;
      let piecesStopped = false;
      let releasePieces: (() => void) | null = null;
      let stopReasonUploaded: string | null = null;

      const controller = createCaptureController({
        capture: {
          async start(_s, _k, opts) {
            onUnexpectedEndCb = opts?.onUnexpectedEnd;
          },
          pause() {},
          resume() {},
          async stop() {
            piecesStopped = true;
            releasePieces?.();
            releasePieces = null;
          },
          pieces: (async function* () {
            yield { sequence: 0, data: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 };
            if (!piecesStopped) {
              await new Promise<void>((resolve) => {
                releasePieces = resolve;
              });
            }
          })(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) return jsonRes(200, { json: { meetingId: MEETING_ID } });
          if (u.includes('/media')) {
            stopReasonUploaded = new URL(u).searchParams.get('stopReason');
            return jsonRes(200, { fileId: 'file-lost' });
          }
          return jsonRes(200, { json: { open: true } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        now: () => currentNow,
        noteSleep: async () => undefined,
        setInterval: () => 1,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      await controller.startCapture(makeDraft(false));
      currentNow += 7_000;
      await controller.pauseCapture();
      expect(controller.phase()).toBe('paused');

      onUnexpectedEndCb?.('device_lost');
      await controller.prepareForQuit();
      expect(controller.phase()).toBe('idle');
      expect(stopReasonUploaded).toBe('mic_lost');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('tray, icon, Home model, pill UI & IPC guards for pause/resume (#8978)', () => {
  const actions = (items: TrayItem[]) =>
    items.filter((i) => i.kind === 'action').map((i) => (i.kind === 'action' ? `${i.id}:${i.label}:${i.enabled}` : ''));

  it('produces amber paused tray icon/menu/Home state and keeps recording Home primaryActions stable', () => {
    const pausedPng = trayIconPng('paused', 32);
    expect([...pausedPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(pausedPng.equals(trayIconPng('recording', 32))).toBe(false);
    expect(pausedPng.equals(trayIconPng('signed-in', 32))).toBe(false);

    const base: ShellModel = {
      auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
      update: { kind: 'idle' },
      configProblems: [],
      configured: true,
      notice: null,
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'paused',
        meetingTitle: 'Sync',
        elapsedMs: 75_000,
        detectedApp: null,
        warning: null,
        pendingRecordings: 1,
      },
    };

    const pausedSpec = describeTray(base);
    expect(pausedSpec.icon).toBe('paused');
    expect(pausedSpec.items[0]).toEqual({ kind: 'status', label: 'Đang tạm dừng Sync (01:15)' });
    expect(actions(pausedSpec.items)).toContain('resume-record:Tiếp tục ghi âm:true');
    expect(actions(pausedSpec.items)).toContain('stop-record:Dừng ghi âm và lưu:true');
    expect(actions(pausedSpec.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:false');
    expect(actions(pausedSpec.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:false');

    const pausedHome = buildHomeViewState(pausedSpec);
    expect(pausedHome.icon).toBe('paused');
    expect(pausedHome.primaryActions.map((a) => ({ id: a.id, tone: a.tone, enabled: a.enabled }))).toEqual([
      { id: 'resume-record', tone: 'primary', enabled: true },
      { id: 'stop-record', tone: 'danger', enabled: true },
      { id: 'retry-recordings', tone: 'secondary', enabled: false },
    ]);

    const recordingSpec = describeTray({
      ...base,
      capture: { ...base.capture!, phase: 'recording', pendingRecordings: 0 },
    });
    expect(actions(recordingSpec.items)).toContain('pause-record:Tạm dừng ghi âm:true');
    const recordingHome = buildHomeViewState(recordingSpec);
    expect(recordingHome.primaryActions.map((a) => ({ id: a.id, tone: a.tone }))).toEqual([
      { id: 'stop-record', tone: 'danger' },
    ]);
    expect(recordingHome.secondaryActions.map((a) => a.id)).toContain('pause-record');
  });

  it('updates pill UI paused badge/button and enforces IPC sender & quit guards', async () => {
    const makeEl = () => {
      const listeners = new Map<string, Array<() => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
        textContent: '',
        disabled: false,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        addEventListener(type: string, cb: () => void) {
          listeners.set(type, [...(listeners.get(type) ?? []), cb]);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb();
        },
      };
    };

    const byId = new Map(
      [
        'pill-shell',
        'pill-paused-badge',
        'pill-pause',
        'pill-title',
        'pill-clock',
        'pill-warning',
        'pill-stop',
        'pill-event',
        'pill-event-title',
        'pill-detach',
        'pill-detach-status',
      ].map((id) => [id, makeEl()]),
    );
    byId.get('pill-paused-badge')!.classList.add('hidden');
    byId.get('pill-stop')!.textContent = PILL_STOP_LABEL;

    let pushUpdate: (state: PillViewPayload) => void = () => undefined;
    let resolvePause!: (res: { ok: boolean }) => void;
    let resolveResume!: (res: { ok: boolean }) => void;

    try {
      vi.stubGlobal('document', { getElementById: (id: string) => byId.get(id) ?? null });
      vi.stubGlobal('window', {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: MEETING_ID,
            title: 'Sprint Review',
            elapsedMs: 42_000,
            warning: null,
          }),
          pillPause: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolvePause = resolve;
            }),
          pillResume: () =>
            new Promise<{ ok: boolean }>((resolve) => {
              resolveResume = resolve;
            }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: (cb: (state: PillViewPayload) => void) => {
            pushUpdate = cb;
            return () => undefined;
          },
        },
      });

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const shell = byId.get('pill-shell')!;
      const badge = byId.get('pill-paused-badge')!;
      const pauseBtn = byId.get('pill-pause')!;
      const stopBtn = byId.get('pill-stop')!;

      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
      expect(shell.classList.contains('is-paused')).toBe(false);
      expect(badge.classList.contains('hidden')).toBe(true);

      // Clicking Pause shows loading then settles cleanly when paused state arrives.
      pauseBtn.dispatch('click');
      expect(pauseBtn.disabled).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_PAUSING_LABEL);
      resolvePause({ ok: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_RESUME_LABEL);
      expect(pauseBtn.getAttribute('aria-pressed')).toBe('true');
      expect(shell.classList.contains('is-paused')).toBe(true);
      expect(badge.textContent).toBe(PILL_PAUSED_BADGE_TEXT);
      expect(badge.classList.contains('hidden')).toBe(false);

      // Resume failure keeps paused state & recovers button.
      pauseBtn.dispatch('click');
      expect(pauseBtn.textContent).toBe(PILL_RESUMING_LABEL);
      resolveResume({ ok: false });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(pauseBtn.disabled).toBe(false);
      expect(pauseBtn.textContent).toBe(PILL_RESUME_LABEL);
      expect(shell.classList.contains('is-paused')).toBe(true);

      // Push resumed update -> restores recording state cleanly.
      pushUpdate({ meetingId: MEETING_ID, title: 'Sprint Review', elapsedMs: 45_000, paused: false, warning: null });
      expect(shell.classList.contains('is-paused')).toBe(false);
      expect(badge.classList.contains('hidden')).toBe(true);
      expect(pauseBtn.textContent).toBe(PILL_PAUSE_LABEL);
      expect(stopBtn.textContent).toBe(PILL_STOP_LABEL);
    } finally {
      vi.unstubAllGlobals();
    }

    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const preloadSrc = read('../src/capture/preload.cjs');
    const mainSrc = read('../src/main.ts');
    expect(preloadSrc).toContain("pillPause: () => ipcRenderer.invoke('desktop-capture:pause')");
    expect(preloadSrc).toContain("pillResume: () => ipcRenderer.invoke('desktop-capture:resume')");
    expect(preloadSrc).toContain('onWorkerPause:');
    expect(preloadSrc).toContain('onWorkerResume:');
    for (const channel of ['desktop-capture:pause', 'desktop-capture:resume']) {
      const idx = mainSrc.indexOf(`ipcMain.handle('${channel}'`);
      expect(idx).toBeGreaterThan(-1);
      expect(mainSrc.slice(idx, idx + 180)).toContain('isPillSender(ev)');
    }
    expect(mainSrc).toContain("activePhase === 'paused'");
  });
});
