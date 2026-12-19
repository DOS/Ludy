// SPDX-License-Identifier: AGPL-3.0-only
// Hidden capture worker renderer (ludy-desktop://ui/worker.html): mixes WASAPI per-app PCM worklet (or explicit fallback
// system loopback) with microphone getUserMedia, meters RMS every 500 ms for silent-track detection, and encodes WebM/Ogg Opus pieces.
import { PCM_WORKLET_NAME } from './pcm-worklet.ts';

export const AUDIO_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'] as const;
// Keep worker stop + read-drain deadlines strictly below desktop-capture.ts's 4000 ms outer kill timeout
// so activeStop can always flush chunks, release devices, and deliver workerStopped().
export const RECORDER_STOP_TIMEOUT_MS = 2_500;
export const RECORDER_DRAIN_TIMEOUT_MS = 1_000;

export function desktopAudioMimeCandidates(isSupported: (t: string) => boolean): Array<string | undefined> {
  const candidates: Array<string | undefined> = [];
  for (const candidate of AUDIO_MIME_CANDIDATES) {
    try {
      if (isSupported(candidate)) {
        candidates.push(candidate);
      }
    } catch {
      // ignore isTypeSupported probe error and continue to next candidate
    }
  }
  candidates.push(undefined);
  return candidates;
}

export function pickDesktopAudioMime(isSupported: (t: string) => boolean): string | undefined {
  return desktopAudioMimeCandidates(isSupported)[0];
}

export function rmsFloat(samples: Float32Array<ArrayBuffer>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const raw = samples[i];
    const v = raw !== undefined && Number.isFinite(raw) ? raw : 0;
    sum += v * v;
  }
  if (!Number.isFinite(sum) || sum <= 0) return 0;
  const rms = Math.sqrt(sum / samples.length);
  return Number.isFinite(rms) && rms >= 0 ? rms : 0;
}

const ALLOWED_CAPTURE_SOURCES = new Set<string>(['system-audio', 'microphone', 'system-audio-and-microphone']);
const ALLOWED_CAPTURE_MODES = new Set<string>(['wasapi', 'coreaudio', 'system-fallback', 'mic-only']);

interface WorkerStartConfig {
  source: 'system-audio' | 'microphone' | 'system-audio-and-microphone';
  mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only';
  liveNotes: boolean;
}

function isValidWorkerStartConfig(cfg: unknown): cfg is WorkerStartConfig {
  if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) return false;
  const record = cfg as Record<string, unknown>;
  return (
    typeof record.source === 'string' &&
    ALLOWED_CAPTURE_SOURCES.has(record.source) &&
    typeof record.mode === 'string' &&
    ALLOWED_CAPTURE_MODES.has(record.mode) &&
    typeof record.liveNotes === 'boolean'
  );
}

function startRecorderWithFallback(
  stream: MediaStream,
  candidates: ReadonlyArray<string | undefined>,
  timesliceMs: number,
  audioBitsPerSecond?: number,
): { recorder: MediaRecorder; mimeType: string | undefined } {
  let lastError: unknown;
  for (const candidate of candidates) {
    let rec: MediaRecorder | null = null;
    try {
      let options: MediaRecorderOptions | undefined;
      if (candidate !== undefined && audioBitsPerSecond !== undefined) {
        options = { mimeType: candidate, audioBitsPerSecond };
      } else if (candidate !== undefined) {
        options = { mimeType: candidate };
      } else if (audioBitsPerSecond !== undefined) {
        options = { audioBitsPerSecond };
      }
      rec = options !== undefined ? new MediaRecorder(stream, options) : new MediaRecorder(stream);
      rec.start(timesliceMs);
      return { recorder: rec, mimeType: candidate };
    } catch (error) {
      lastError = error;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // ignore cleanup stop error for failed MIME candidate
        }
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('MEDIA_RECORDER_START_FAILED');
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

export function bootCaptureWorker(): () => void {
  const bridge = (window as unknown as { ludyDesktopBridge?: WorkerBridge }).ludyDesktopBridge;
  if (!bridge) return () => undefined;

  let disposed = false;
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
    isSettled: () => boolean,
  ): Promise<void> => {
    if (rec.state === 'inactive' || isSettled()) {
      resolveStopped();
      return Promise.resolve();
    }
    try {
      rec.stop();
    } catch {
      resolveStopped();
      return Promise.resolve();
    }
    if (isSettled()) {
      return Promise.resolve();
    }
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      resolveStopped();
    }, RECORDER_STOP_TIMEOUT_MS);
    return stoppedPromise.finally(() => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
  };

  const offStop = bridge.onWorkerStop(async () => {
    if (disposed) return;
    if (activeStop) {
      await activeStop();
      return;
    }
    // Stop arrived before a capture run armed (or while startup awaits media permissions).
    runToken += 1;
    teardownActive();
    try {
      bridge.workerStopped();
    } catch {
      // ignore bridge stopped notification error
    }
  });

  const offStart = bridge.onWorkerStart(async (rawCfg: unknown) => {
    if (disposed) return;
    if (!isValidWorkerStartConfig(rawCfg)) {
      try {
        bridge.workerReady({ ok: false, error: 'INVALID_CONFIG' });
      } catch {
        // ignore bridge ready error on invalid config
      }
      return;
    }
    const cfg = rawCfg;
    const myRun = ++runToken;
    const isCurrent = () => myRun === runToken;
    teardownActive();
    const runCleanup: Array<() => void> = [];
    activeCleanup = runCleanup;
    let stopping = false;
    let paused = false;
    let cleanedUp = false;
    let unexpectedEndSent = false;
    const isActiveRun = () => isCurrent() && !cleanedUp;

    const notifyUnexpectedEnd = (reason: 'device_lost' | 'unknown') => {
      if (unexpectedEndSent || !isActiveRun() || stopping) return;
      unexpectedEndSent = true;
      try {
        bridge.workerUnexpectedEnd(reason);
      } catch {
        // ignore bridge unexpected-end notification error
      }
    };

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
      const resumeContextIfSuspended = () => {
        const ctxState = ctx.state as string;
        if ((ctxState === 'suspended' || ctxState === 'interrupted') && typeof ctx.resume === 'function') {
          try {
            void Promise.resolve(ctx.resume()).catch(() => undefined);
          } catch {
            // ignore synchronous AudioContext.resume() errors
          }
        }
      };
      const onAudioContextStateChange = () => {
        if (!isActiveRun() || paused || stopping) return;
        resumeContextIfSuspended();
      };
      let stateChangeAttached = false;
      runCleanup.push(() => {
        if (stateChangeAttached && typeof ctx.removeEventListener === 'function') {
          ctx.removeEventListener('statechange', onAudioContextStateChange);
          stateChangeAttached = false;
        }
        try {
          void Promise.resolve(ctx.close()).catch(() => undefined);
        } catch {
          // ignore synchronous AudioContext.close() errors
        }
      });
      const initialCtxState = ctx.state as string;
      if ((initialCtxState === 'suspended' || initialCtxState === 'interrupted') && typeof ctx.resume === 'function') {
        await ctx.resume();
        if (abortIfStale()) return;
      }
      if (typeof ctx.addEventListener === 'function') {
        ctx.addEventListener('statechange', onAudioContextStateChange);
        stateChangeAttached = true;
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
        clearWorkletQueue = () => {
          try {
            worklet.port.postMessage({ type: 'clear' });
          } catch {
            // ignore worklet clear error
          }
        };
        loopbackAnalyser = ctx.createAnalyser();
        loopbackAnalyser.fftSize = 1024;
        worklet.connect(loopbackAnalyser);
        worklet.connect(mix);
        const offPcm = bridge.onWorkerPcm((buf: unknown) => {
          if (!isActiveRun() || paused || stopping) return;
          try {
            if (buf instanceof ArrayBuffer && buf.byteLength > 0) {
              worklet.port.postMessage(buf, [buf]);
            }
          } catch {
            // ignore detached/invalid PCM buffer or closed worklet port
          }
        });
        runCleanup.push(() => {
          offPcm();
          try {
            worklet.port.postMessage({ type: 'clear' });
          } catch {
            // ignore worklet clear error during teardown
          }
          try {
            worklet.port.onmessage = null;
          } catch {
            // ignore worklet port onmessage teardown error
          }
          try {
            worklet.port?.close?.();
          } catch {
            // ignore worklet port close error during teardown
          }
          try {
            worklet.disconnect();
          } catch {
            // ignore worklet disconnect error during teardown
          }
        });
      } else if (cfg.mode === 'system-fallback') {
        const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        const displayTrackDetachers: Array<() => void> = [];
        runCleanup.push(() => {
          for (const detach of displayTrackDetachers.splice(0)) {
            try {
              detach();
            } catch {
              // ignore display track listener detach error
            }
          }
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
          const onDisplayTrackEnded = () => {
            notifyUnexpectedEnd('unknown');
          };
          at.addEventListener('ended', onDisplayTrackEnded);
          displayTrackDetachers.push(() => {
            if (typeof at.removeEventListener === 'function') {
              at.removeEventListener('ended', onDisplayTrackEnded);
            }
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
        const micTrackDetachers: Array<() => void> = [];
        if (mic) {
          runCleanup.push(() => {
            for (const detach of micTrackDetachers.splice(0)) {
              try {
                detach();
              } catch {
                // ignore mic track listener detach error
              }
            }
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
            const onMicTrackEnded = () => {
              notifyUnexpectedEnd('device_lost');
            };
            mt.addEventListener('ended', onMicTrackEnded);
            micTrackDetachers.push(() => {
              if (typeof mt.removeEventListener === 'function') {
                mt.removeEventListener('ended', onMicTrackEnded);
              }
            });
          }
          const micSource = ctx.createMediaStreamSource(mic);
          micAnalyser = ctx.createAnalyser();
          micAnalyser.fftSize = 1024;
          micSource.connect(micAnalyser);
          micSource.connect(mix);
        }
      }

      const mimeCandidates = desktopAudioMimeCandidates((t) =>
        typeof MediaRecorder.isTypeSupported === 'function' ? MediaRecorder.isTypeSupported(t) : false,
      );
      let bankedMs = 0;
      let activeSince: number | null = Date.now();
      const currentActiveMs = (at = Date.now()): number =>
        bankedMs + (activeSince !== null ? Math.max(0, at - activeSince) : 0);
      let mainSeq = 0;
      let liveSeq = 0;
      let lastLiveOffsetMs = 0;
      let liveFailed = false;
      let mainEmitChain: Promise<void> = Promise.resolve();
      let liveEmitChain: Promise<void> = Promise.resolve();
      const pendingReads = new Set<Promise<void>>();
      const trackRead = (p: Promise<void>) => {
        pendingReads.add(p);
        void p.finally(() => pendingReads.delete(p));
      };

      const startedMain = startRecorderWithFallback(mix.stream, mimeCandidates, 5000);
      const mainRecorder = startedMain.recorder;
      const mainMimeType = startedMain.mimeType;

      let mainStopSettled = false;
      let resolveMainStop!: () => void;
      const mainStopped = new Promise<void>((resolve) => {
        resolveMainStop = () => {
          if (mainStopSettled) return;
          mainStopSettled = true;
          resolve();
        };
      });
      const onMainStop = () => {
        resolveMainStop();
      };
      const onMainError = () => {
        if (!isActiveRun()) return;
        resolveMainStop();
        notifyUnexpectedEnd('unknown');
      };
      mainRecorder.addEventListener('stop', onMainStop, { once: true });
      mainRecorder.addEventListener('error', onMainError);
      const detachMainListeners = () => {
        mainRecorder.ondataavailable = null;
        if (typeof mainRecorder.removeEventListener === 'function') {
          mainRecorder.removeEventListener('stop', onMainStop);
          mainRecorder.removeEventListener('error', onMainError);
        }
      };
      runCleanup.push(() => {
        cleanedUp = true;
        detachMainListeners();
        resolveMainStop();
        if (mainRecorder.state !== 'inactive') {
          try {
            mainRecorder.stop();
          } catch {
            // ignore cleanup stop error
          }
        }
      });

      let liveRecorder: MediaRecorder | null = null;
      let liveMimeType: string | undefined;
      if (cfg.liveNotes) {
        try {
          const startedLive = startRecorderWithFallback(mix.stream, mimeCandidates, 15000, 64_000);
          liveRecorder = startedLive.recorder;
          liveMimeType = startedLive.mimeType;
        } catch {
          liveRecorder = null;
        }
      }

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
      let detachLiveListeners: (() => void) | null = null;
      const failLiveRecorder = (stopRec: boolean) => {
        liveFailed = true;
        detachLiveListeners?.();
        resolveLiveStop();
        if (stopRec && liveRecorder && liveRecorder.state !== 'inactive') {
          try {
            liveRecorder.stop();
          } catch {
            // ignore stop error on failed live recorder
          }
        }
      };
      if (liveRecorder) {
        const activeLiveRecorder = liveRecorder;
        const onLiveStop = () => {
          resolveLiveStop();
        };
        const onLiveError = () => {
          if (!isActiveRun()) return;
          failLiveRecorder(true);
        };
        activeLiveRecorder.addEventListener('stop', onLiveStop, { once: true });
        activeLiveRecorder.addEventListener('error', onLiveError);
        detachLiveListeners = () => {
          activeLiveRecorder.ondataavailable = null;
          if (typeof activeLiveRecorder.removeEventListener === 'function') {
            activeLiveRecorder.removeEventListener('stop', onLiveStop);
            activeLiveRecorder.removeEventListener('error', onLiveError);
          }
        };
        runCleanup.push(() => {
          detachLiveListeners?.();
          resolveLiveStop();
          if (activeLiveRecorder.state !== 'inactive') {
            try {
              activeLiveRecorder.stop();
            } catch {
              // ignore cleanup stop error
            }
          }
        });
      }

      mainRecorder.ondataavailable = (ev) => {
        if (!isActiveRun() || ev.data.size === 0) return;
        const seq = mainSeq++;
        const offsetMs = currentActiveMs();
        const resolvedMime = mainRecorder.mimeType || mainMimeType || 'audio/webm';
        let readPromise: Promise<ArrayBuffer | null>;
        try {
          readPromise = Promise.resolve(ev.data.arrayBuffer()).catch(() => null);
        } catch {
          readPromise = Promise.resolve(null);
        }
        const emitPromise = mainEmitChain
          .then(async () => {
            const bytes = await readPromise;
            if (!bytes || !isActiveRun()) return;
            bridge.workerChunk({ kind: 'main', seq, bytes, mimeType: resolvedMime, offsetMs, durationMs: 5000 });
          })
          .catch(() => undefined);
        mainEmitChain = emitPromise;
        trackRead(emitPromise);
      };
      if (liveRecorder) {
        const activeLiveRecorder = liveRecorder;
        activeLiveRecorder.ondataavailable = (ev) => {
          if (!isActiveRun() || liveFailed || ev.data.size === 0 || (paused && !stopping)) return;
          const offsetMs = currentActiveMs();
          const durationMs = Math.max(1000, offsetMs - lastLiveOffsetMs);
          lastLiveOffsetMs = offsetMs;
          const seq = liveSeq++;
          const resolvedMime = activeLiveRecorder.mimeType || liveMimeType || 'audio/webm';
          let readPromise: Promise<ArrayBuffer | null>;
          try {
            readPromise = Promise.resolve(ev.data.arrayBuffer()).catch(() => null);
          } catch {
            readPromise = Promise.resolve(null);
          }
          const emitPromise = liveEmitChain
            .then(async () => {
              const bytes = await readPromise;
              if (!bytes || !isActiveRun()) return;
              bridge.workerChunk({ kind: 'live', seq, bytes, mimeType: resolvedMime, offsetMs, durationMs });
            })
            .catch(() => undefined);
          liveEmitChain = emitPromise;
          trackRead(emitPromise);
        };
      }

      const loopbackBuf = new Float32Array(1024);
      const micBuf = new Float32Array(1024);
      const levelTimer = setInterval(() => {
        if (!isActiveRun() || paused || stopping || ctx.state === 'closed') return;
        let lbRms = 1;
        let mRms = 1;
        if (loopbackAnalyser) {
          try {
            loopbackAnalyser.getFloatTimeDomainData(loopbackBuf);
            lbRms = rmsFloat(loopbackBuf);
          } catch {
            lbRms = 0;
          }
        }
        if (micAnalyser) {
          try {
            micAnalyser.getFloatTimeDomainData(micBuf);
            mRms = rmsFloat(micBuf);
          } catch {
            mRms = 0;
          }
        }
        try {
          bridge.workerLevels({ loopbackRms: lbRms, micRms: mRms });
        } catch {
          // ignore bridge level delivery error
        }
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
          try {
            mainRecorder.pause();
          } catch {
            // isolate mainRecorder pause errors so liveRecorder pause and paused state still apply
          }
        }
        if (liveRecorder && !liveFailed && liveRecorder.state === 'recording' && typeof liveRecorder.pause === 'function') {
          try {
            liveRecorder.pause();
          } catch {
            failLiveRecorder(true);
          }
        }
      });
      if (offPause) runCleanup.push(offPause);

      const offResume = bridge.onWorkerResume?.(() => {
        if (!isActiveRun() || !paused || stopping) return;
        paused = false;
        clearWorkletQueue?.();
        setTracksEnabled(true);
        activeSince = Date.now();
        resumeContextIfSuspended();
        if (mainRecorder.state === 'paused' && typeof mainRecorder.resume === 'function') {
          try {
            mainRecorder.resume();
          } catch {
            // isolate mainRecorder resume errors so liveRecorder and worker keep running
          }
        }
        if (liveRecorder && !liveFailed && liveRecorder.state === 'paused' && typeof liveRecorder.resume === 'function') {
          try {
            liveRecorder.resume();
          } catch {
            failLiveRecorder(true);
          }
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
              stopPromises.push(stopRecorder(liveRecorder, liveStopped, resolveLiveStop, () => liveStopSettled));
            } else {
              resolveLiveStop();
            }
            stopPromises.push(stopRecorder(mainRecorder, mainStopped, resolveMainStop, () => mainStopSettled));
            await Promise.all(stopPromises);
            if (pendingReads.size > 0) {
              let drainTimedOut = false;
              let drainTimer: ReturnType<typeof setTimeout> | null = null;
              const drainTimeout = new Promise<void>((resolve) => {
                drainTimer = setTimeout(() => {
                  drainTimer = null;
                  drainTimedOut = true;
                  resolve();
                }, RECORDER_DRAIN_TIMEOUT_MS);
              });
              try {
                while (!drainTimedOut) {
                  if (pendingReads.size > 0) {
                    await Promise.race([Promise.allSettled(pendingReads), drainTimeout]);
                    continue;
                  }
                  const mainTail = mainEmitChain;
                  const liveTail = liveEmitChain;
                  await Promise.race([Promise.allSettled([mainTail, liveTail]), drainTimeout]);
                  if (pendingReads.size === 0 && mainTail === mainEmitChain && liveTail === liveEmitChain) {
                    break;
                  }
                }
              } finally {
                if (drainTimer !== null) {
                  clearTimeout(drainTimer);
                  drainTimer = null;
                }
              }
            } else {
              await Promise.allSettled([mainEmitChain, liveEmitChain]);
            }
          } finally {
            paused = false;
            cleanupRun();
            if (isCurrent()) {
              if (activeCleanup === runCleanup) activeCleanup = [];
              activeStop = null;
              try {
                bridge.workerStopped();
              } catch {
                // ignore bridge stopped notification error
              }
            }
          }
        })();
        return stopPromise;
      };

      bridge.workerReady({ ok: true, micMissing, mimeType: mainRecorder.mimeType || mainMimeType || 'audio/webm' });
    } catch (error) {
      cleanupRun();
      if (isCurrent()) {
        if (activeCleanup === runCleanup) activeCleanup = [];
        activeStop = null;
        try {
          bridge.workerReady({ ok: false, error: error instanceof Error ? error.message : 'CAPTURE_WORKER_FAILED' });
        } catch {
          // ignore bridge ready error during failure cleanup
        }
      }
    }
  });

  return () => {
    if (disposed) return;
    disposed = true;
    runToken += 1;
    teardownActive();
    try {
      if (typeof offStart === 'function') offStart();
    } catch {
      // ignore start unsubscribe error
    }
    try {
      if (typeof offStop === 'function') offStop();
    } catch {
      // ignore stop unsubscribe error
    }
  };
}

if (typeof window !== 'undefined' && typeof navigator !== 'undefined') {
  bootCaptureWorker();
}
