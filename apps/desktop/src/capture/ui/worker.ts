// SPDX-License-Identifier: AGPL-3.0-only
// Hidden capture worker renderer (ludy-desktop://ui/worker.html): mixes WASAPI per-app PCM worklet (or explicit fallback
// system loopback) with microphone getUserMedia, meters RMS every 500 ms for silent-track detection, and encodes WebM/Ogg Opus pieces.
import { PCM_WORKLET_NAME } from './pcm-worklet.ts';

export const AUDIO_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'] as const;

export function pickDesktopAudioMime(isSupported: (t: string) => boolean): string | undefined {
  return AUDIO_MIME_CANDIDATES.find((t) => isSupported(t));
}

function rmsFloat(samples: Float32Array<ArrayBuffer>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

interface WorkerBridge {
  onWorkerStart(cb: (cfg: { source: string; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }) => void): () => void;
  onWorkerStop(cb: () => void): () => void;
  onWorkerPause?(cb: () => void): () => void;
  onWorkerResume?(cb: () => void): () => void;
  onWorkerPcm(cb: (buf: ArrayBuffer) => void): () => void;
  workerReady(res: { ok: boolean; error?: string; micMissing?: boolean; mimeType?: string }): void;
  workerStopped(): void;
  workerChunk(chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }): void;
  workerLevels(levels: { loopbackRms: number; micRms: number }): void;
  workerUnexpectedEnd(reason: 'device_lost' | 'unknown'): void;
}

export function bootCaptureWorker(): void {
  const bridge = (window as unknown as { ludyDesktopBridge?: WorkerBridge }).ludyDesktopBridge;
  if (!bridge) return;

  let runToken = 0;
  let activeCleanup: Array<() => void> = [];
  let activeStop: (() => Promise<void>) | null = null;

  const drainCleanup = (fns: Array<() => void>) => {
    for (const fn of fns.splice(0)) {
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
  };

  const teardownActive = () => {
    activeStop = null;
    drainCleanup(activeCleanup);
  };

  const stopRecorder = (
    rec: MediaRecorder,
    stoppedPromise: Promise<void>,
    resolveStopped: () => void,
  ): Promise<void> => {
    if (rec.state === 'inactive') {
      resolveStopped();
      return Promise.resolve();
    }
    try {
      rec.stop();
    } catch {
      resolveStopped();
      return Promise.resolve();
    }
    return stoppedPromise;
  };

  bridge.onWorkerStop(async () => {
    if (activeStop) {
      await activeStop();
      return;
    }
    // Stop arrived before a capture run armed (or while startup awaits media permissions).
    runToken += 1;
    teardownActive();
    bridge.workerStopped();
  });

  bridge.onWorkerStart(async (cfg) => {
    const myRun = ++runToken;
    const isCurrent = () => myRun === runToken;
    teardownActive();
    const runCleanup: Array<() => void> = [];
    activeCleanup = runCleanup;
    let stopping = false;
    let paused = false;
    let cleanedUp = false;
    const isActiveRun = () => isCurrent() && !cleanedUp;

    const cleanupRun = () => {
      cleanedUp = true;
      drainCleanup(runCleanup);
    };

    const abortIfStale = (): boolean => {
      if (isCurrent()) return false;
      cleanupRun();
      return true;
    };

    try {
      const ctx = new AudioContext({ sampleRate: 48000 });
      runCleanup.push(() => void ctx.close());
      if (ctx.state === 'suspended') {
        await ctx.resume();
        if (abortIfStale()) return;
      }
      const mix = ctx.createMediaStreamDestination();
      let loopbackAnalyser: AnalyserNode | null = null;
      let micAnalyser: AnalyserNode | null = null;
      let micMissing = false;
      const mutedTracks: MediaStreamTrack[] = [];
      let clearWorkletQueue: (() => void) | null = null;
      const setTracksEnabled = (enabled: boolean) => {
        for (const t of mutedTracks) {
          t.enabled = enabled;
        }
      };

      if (cfg.mode === 'wasapi' || cfg.mode === 'coreaudio') {
        await ctx.audioWorklet.addModule('./pcm-worklet.js');
        if (abortIfStale()) return;
        const worklet = new AudioWorkletNode(ctx, PCM_WORKLET_NAME, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        clearWorkletQueue = () => worklet.port.postMessage({ type: 'clear' });
        loopbackAnalyser = ctx.createAnalyser();
        loopbackAnalyser.fftSize = 1024;
        worklet.connect(loopbackAnalyser);
        worklet.connect(mix);
        const offPcm = bridge.onWorkerPcm((buf) => {
          if (!isActiveRun() || paused || stopping) return;
          worklet.port.postMessage(buf, [buf]);
        });
        runCleanup.push(() => {
          offPcm();
          worklet.disconnect();
        });
      } else if (cfg.mode === 'system-fallback') {
        const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        runCleanup.push(() => {
          for (const t of display.getTracks()) t.stop();
        });
        if (abortIfStale()) return;
        for (const vt of display.getVideoTracks()) {
          vt.stop();
          display.removeTrack(vt);
        }
        const audioTracks = display.getAudioTracks();
        if (audioTracks.length === 0) throw new Error('SYSTEM_LOOPBACK_NO_AUDIO');
        for (const at of audioTracks) {
          mutedTracks.push(at);
          at.addEventListener('ended', () => {
            if (isActiveRun() && !stopping) bridge.workerUnexpectedEnd('unknown');
          });
        }
        const source = ctx.createMediaStreamSource(display);
        loopbackAnalyser = ctx.createAnalyser();
        loopbackAnalyser.fftSize = 1024;
        source.connect(loopbackAnalyser);
        source.connect(mix);
      }

      if (cfg.source !== 'system-audio') {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).catch(() => null);
        if (mic) {
          runCleanup.push(() => {
            for (const t of mic.getTracks()) t.stop();
          });
        }
        if (abortIfStale()) return;
        if (!mic) {
          micMissing = true;
          if (cfg.source === 'microphone') throw new Error('MICROPHONE_UNAVAILABLE');
        } else {
          for (const mt of mic.getAudioTracks()) {
            mutedTracks.push(mt);
            mt.addEventListener('ended', () => {
              if (isActiveRun() && !stopping) bridge.workerUnexpectedEnd('device_lost');
            });
          }
          const micSource = ctx.createMediaStreamSource(mic);
          micAnalyser = ctx.createAnalyser();
          micAnalyser.fftSize = 1024;
          micSource.connect(micAnalyser);
          micSource.connect(mix);
        }
      }

      const mimeType = pickDesktopAudioMime((t) => MediaRecorder.isTypeSupported(t));
      const mainRecorder = new MediaRecorder(mix.stream, mimeType ? { mimeType } : undefined);
      let liveRecorder: MediaRecorder | null = null;
      if (cfg.liveNotes) {
        try {
          liveRecorder = new MediaRecorder(mix.stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 64_000 });
        } catch {
          liveRecorder = null;
        }
      }
      let bankedMs = 0;
      let activeSince: number | null = Date.now();
      const currentActiveMs = (at = Date.now()): number =>
        bankedMs + (activeSince !== null ? Math.max(0, at - activeSince) : 0);
      let mainSeq = 0;
      let liveSeq = 0;
      let lastLiveOffsetMs = 0;
      let liveFailed = false;
      const pendingReads = new Set<Promise<void>>();
      const trackRead = (p: Promise<void>) => {
        pendingReads.add(p);
        void p.finally(() => pendingReads.delete(p));
      };

      let mainStopSettled = false;
      let resolveMainStop!: () => void;
      const mainStopped = new Promise<void>((resolve) => {
        resolveMainStop = () => {
          if (mainStopSettled) return;
          mainStopSettled = true;
          resolve();
        };
      });
      mainRecorder.addEventListener('stop', resolveMainStop, { once: true });
      mainRecorder.addEventListener('error', () => {
        if (!isActiveRun()) return;
        resolveMainStop();
        if (!stopping) bridge.workerUnexpectedEnd('unknown');
      });

      let liveStopSettled = false;
      let resolveLiveStop: () => void = () => {
        liveStopSettled = true;
      };
      const liveStopped = liveRecorder
        ? new Promise<void>((resolve) => {
            resolveLiveStop = () => {
              if (liveStopSettled) return;
              liveStopSettled = true;
              resolve();
            };
          })
        : Promise.resolve();
      if (liveRecorder) {
        const activeLiveRecorder = liveRecorder;
        activeLiveRecorder.addEventListener('stop', resolveLiveStop, { once: true });
        activeLiveRecorder.addEventListener('error', () => {
          if (!isActiveRun()) return;
          liveFailed = true;
          activeLiveRecorder.ondataavailable = null;
          resolveLiveStop();
          if (activeLiveRecorder.state !== 'inactive') {
            try {
              activeLiveRecorder.stop();
            } catch {
              // ignore stop error on failed live recorder
            }
          }
        });
      }

      runCleanup.push(() => {
        cleanedUp = true;
        mainRecorder.ondataavailable = null;
        if (liveRecorder) liveRecorder.ondataavailable = null;
        resolveMainStop();
        resolveLiveStop();
        if (liveRecorder && liveRecorder.state !== 'inactive') {
          try {
            liveRecorder.stop();
          } catch {
            // ignore cleanup stop error
          }
        }
        if (mainRecorder.state !== 'inactive') {
          try {
            mainRecorder.stop();
          } catch {
            // ignore cleanup stop error
          }
        }
      });

      mainRecorder.ondataavailable = (ev) => {
        if (!isActiveRun() || ev.data.size === 0) return;
        const seq = mainSeq++;
        const offsetMs = currentActiveMs();
        trackRead(
          ev.data
            .arrayBuffer()
            .then((bytes) => {
              if (!isActiveRun()) return;
              bridge.workerChunk({ kind: 'main', seq, bytes, mimeType: mainRecorder.mimeType || mimeType || 'audio/webm', offsetMs, durationMs: 5000 });
            })
            .catch(() => undefined),
        );
      };
      if (liveRecorder) {
        const activeLiveRecorder = liveRecorder;
        activeLiveRecorder.ondataavailable = (ev) => {
          if (!isActiveRun() || liveFailed || ev.data.size === 0 || (paused && !stopping)) return;
          const offsetMs = currentActiveMs();
          const durationMs = Math.max(1000, offsetMs - lastLiveOffsetMs);
          lastLiveOffsetMs = offsetMs;
          const seq = liveSeq++;
          trackRead(
            ev.data
              .arrayBuffer()
              .then((bytes) => {
                if (!isActiveRun()) return;
                bridge.workerChunk({ kind: 'live', seq, bytes, mimeType: activeLiveRecorder.mimeType || mimeType || 'audio/webm', offsetMs, durationMs });
              })
              .catch(() => undefined),
          );
        };
      }

      const loopbackBuf = new Float32Array(1024);
      const micBuf = new Float32Array(1024);
      const levelTimer = setInterval(() => {
        if (!isActiveRun() || paused || stopping) return;
        let lbRms = 1;
        let mRms = 1;
        if (loopbackAnalyser) {
          loopbackAnalyser.getFloatTimeDomainData(loopbackBuf);
          lbRms = rmsFloat(loopbackBuf);
        }
        if (micAnalyser) {
          micAnalyser.getFloatTimeDomainData(micBuf);
          mRms = rmsFloat(micBuf);
        }
        bridge.workerLevels({ loopbackRms: lbRms, micRms: mRms });
      }, 500);

      runCleanup.push(() => clearInterval(levelTimer));

      const offPause = bridge.onWorkerPause?.(() => {
        if (!isActiveRun() || paused || stopping) return;
        const nowTs = Date.now();
        if (activeSince !== null) {
          bankedMs += Math.max(0, nowTs - activeSince);
          activeSince = null;
        }
        paused = true;
        setTracksEnabled(false);
        clearWorkletQueue?.();
        if (mainRecorder.state === 'recording' && typeof mainRecorder.pause === 'function') {
          mainRecorder.pause();
        }
        if (liveRecorder && !liveFailed && liveRecorder.state === 'recording' && typeof liveRecorder.pause === 'function') {
          liveRecorder.pause();
        }
      });
      if (offPause) runCleanup.push(offPause);

      const offResume = bridge.onWorkerResume?.(() => {
        if (!isActiveRun() || !paused || stopping) return;
        paused = false;
        clearWorkletQueue?.();
        setTracksEnabled(true);
        activeSince = Date.now();
        if (mainRecorder.state === 'paused' && typeof mainRecorder.resume === 'function') {
          mainRecorder.resume();
        }
        if (liveRecorder && !liveFailed && liveRecorder.state === 'paused' && typeof liveRecorder.resume === 'function') {
          liveRecorder.resume();
        }
      });
      if (offResume) runCleanup.push(offResume);

      let stopPromise: Promise<void> | null = null;
      activeStop = () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          stopping = true;
          if (activeSince !== null) {
            bankedMs += Math.max(0, Date.now() - activeSince);
            activeSince = null;
          }
          try {
            const stopPromises: Array<Promise<void>> = [];
            if (liveRecorder && !liveFailed) {
              stopPromises.push(stopRecorder(liveRecorder, liveStopped, resolveLiveStop));
            } else {
              resolveLiveStop();
            }
            stopPromises.push(stopRecorder(mainRecorder, mainStopped, resolveMainStop));
            await Promise.all(stopPromises);
            while (pendingReads.size > 0) {
              await Promise.allSettled(pendingReads);
            }
          } finally {
            paused = false;
            cleanupRun();
            if (isCurrent()) {
              if (activeCleanup === runCleanup) activeCleanup = [];
              activeStop = null;
              bridge.workerStopped();
            }
          }
        })();
        return stopPromise;
      };

      mainRecorder.start(5000);
      if (liveRecorder) {
        try {
          liveRecorder.start(15000);
        } catch {
          liveFailed = true;
          liveRecorder.ondataavailable = null;
          resolveLiveStop();
        }
      }
      bridge.workerReady({ ok: true, micMissing, mimeType: mainRecorder.mimeType || mimeType || 'audio/webm' });
    } catch (error) {
      cleanupRun();
      if (isCurrent()) {
        if (activeCleanup === runCleanup) activeCleanup = [];
        activeStop = null;
        bridge.workerReady({ ok: false, error: error instanceof Error ? error.message : 'CAPTURE_WORKER_FAILED' });
      }
    }
  });
}

if (typeof window !== 'undefined' && typeof navigator !== 'undefined') {
  bootCaptureWorker();
}
