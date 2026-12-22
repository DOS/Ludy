// SPDX-License-Identifier: AGPL-3.0-only
// Hidden capture worker renderer (ludy-desktop://ui/worker.html): mixes WASAPI per-app PCM worklet (or explicit fallback
// system loopback) with microphone getUserMedia, meters RMS every 500 ms for silent-track detection, and encodes WebM/Ogg Opus pieces.
import { PCM_WORKLET_NAME } from './pcm-worklet.ts';

export const AUDIO_MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'] as const;
// Keep worker stop + read-drain deadlines strictly below desktop-capture.ts's 4000 ms outer kill timeout
// so activeStop can always flush chunks, release devices, and deliver workerStopped().
export const RECORDER_STOP_TIMEOUT_MS = 2_500;
export const RECORDER_DRAIN_TIMEOUT_MS = 1_000;
export const MAX_PCM_FRAME_BYTES = 4 * 1024 * 1024;
export const MAX_WORKER_ERROR_CODE_POINTS = 200;
const DEFAULT_WORKER_ERROR = 'CAPTURE_WORKER_FAILED';
const MAX_WORKER_ERROR_SCAN_CHARS = 4_096;
const ERROR_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const ERROR_INVISIBLE_AND_CONTROL_RE =
  /(?:[\p{Cc}\p{Cf}\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5|[\u180B-\u180D]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])+/gu;

type OwnPropertyRead =
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: false; readonly present: false; readonly value: undefined };

function isRecordObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnProperty(target: object, key: string): OwnPropertyRead {
  try {
    if (!Object.prototype.hasOwnProperty.call(target, key)) {
      return { ok: true, present: false, value: undefined };
    }
    const value = (target as Record<string, unknown>)[key];
    return { ok: true, present: true, value };
  } catch {
    return { ok: false, present: false, value: undefined };
  }
}

function sliceUtf16Prefix(raw: string, maxUnits: number): string {
  if (raw.length <= maxUnits) return raw;
  let end = maxUnits;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = raw.charCodeAt(end);
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return raw.slice(0, end);
}

function stripLoneSurrogates(raw: string): string {
  let out = '';
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      out += raw.slice(start, i);
      start = i + 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += raw.slice(start, i);
      start = i + 1;
    }
  }
  return start < raw.length ? out + raw.slice(start) : out;
}

function capCodePoints(text: string, maxCodePoints: number): string {
  if (!Number.isFinite(maxCodePoints) || maxCodePoints <= 0 || text.length === 0) return '';
  const limit = Math.floor(maxCodePoints);
  let count = 0;
  let endIndex = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
      }
    }
    if (count >= limit) break;
    count += 1;
    endIndex = i + step;
    if (step === 2) i += 1;
  }
  return endIndex >= text.length ? text : text.slice(0, endIndex);
}

export function sanitizeWorkerErrorMessage(error: unknown): string {
  let raw = '';
  try {
    if (error instanceof Error) {
      const message: unknown = error.message;
      if (typeof message === 'string') {
        raw = message;
      }
    }
  } catch {
    return DEFAULT_WORKER_ERROR;
  }
  if (raw.length === 0) return DEFAULT_WORKER_ERROR;
  const bounded = sliceUtf16Prefix(raw, MAX_WORKER_ERROR_SCAN_CHARS);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(ERROR_WHITESPACE_RE, ' ')
    .replace(ERROR_INVISIBLE_AND_CONTROL_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return DEFAULT_WORKER_ERROR;
  const capped = capCodePoints(cleaned, MAX_WORKER_ERROR_CODE_POINTS).trim();
  return capped.length > 0 ? capped : DEFAULT_WORKER_ERROR;
}

function readEventBlob(ev: BlobEvent | null | undefined): Blob | null {
  if (ev === null || ev === undefined) return null;
  try {
    const blob = ev.data;
    if (!blob || typeof blob !== 'object') return null;
    const size = blob.size;
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null;
    return blob;
  } catch {
    return null;
  }
}

function readRecorderMimeType(recorder: MediaRecorder, fallback: string | undefined): string {
  try {
    const raw = recorder.mimeType;
    if (typeof raw === 'string' && raw.length > 0) {
      return raw;
    }
  } catch {
    // ignore hostile or detached MediaRecorder.mimeType getter
  }
  return fallback || 'audio/webm';
}

function isTrackEnded(track: MediaStreamTrack): boolean {
  try {
    return track.readyState === 'ended';
  } catch {
    return false;
  }
}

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

function isFloat32Array(value: unknown): value is Float32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Float32Array]';
}

export function rmsFloat(samples: Float32Array): number {
  if (!isFloat32Array(samples)) return 0;
  const len = samples.length;
  if (len === 0) return 0;
  let sum = 0;
  let validCount = 0;
  for (let i = 0; i < len; i++) {
    const raw = samples[i];
    if (raw === undefined || !Number.isFinite(raw)) continue;
    const clamped = Math.max(-1, Math.min(1, raw));
    sum += clamped * clamped;
    validCount += 1;
  }
  if (validCount === 0 || !Number.isFinite(sum) || sum <= 0) return 0;
  const rms = Math.sqrt(sum / validCount);
  return Number.isFinite(rms) && rms > 0 ? Math.min(1, rms) : 0;
}

function monotonicNow(): number {
  try {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      const now = performance.now();
      if (typeof now === 'number' && Number.isFinite(now)) {
        return now;
      }
    }
  } catch {
    // fall back to Date.now() when monotonic performance.now() is unavailable
  }
  const wall = Date.now();
  return Number.isFinite(wall) ? wall : 0;
}

function disconnectNode(node: { disconnect?: () => void } | null | undefined): void {
  if (!node || typeof node.disconnect !== 'function') return;
  try {
    node.disconnect();
  } catch {
    // ignore AudioNode disconnect error during teardown
  }
}

function stopStreamTracks(stream: MediaStream): void {
  let tracks: MediaStreamTrack[];
  try {
    tracks = stream.getTracks();
  } catch {
    return;
  }
  for (const t of tracks) {
    try {
      t.stop();
    } catch {
      // isolate per-track stop error so remaining OS capture handles still close
    }
  }
}

const ALLOWED_CAPTURE_SOURCES = new Set<string>(['system-audio', 'microphone', 'system-audio-and-microphone']);
const ALLOWED_CAPTURE_MODES = new Set<string>(['wasapi', 'coreaudio', 'system-fallback', 'mic-only']);

export interface WorkerStartConfig {
  source: 'system-audio' | 'microphone' | 'system-audio-and-microphone';
  mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only';
  liveNotes: boolean;
}

function parseWorkerStartConfig(cfg: unknown): WorkerStartConfig | null {
  if (!isRecordObject(cfg)) return null;
  const sourceRead = readOwnProperty(cfg, 'source');
  if (
    !sourceRead.ok ||
    !sourceRead.present ||
    typeof sourceRead.value !== 'string' ||
    !ALLOWED_CAPTURE_SOURCES.has(sourceRead.value)
  ) {
    return null;
  }
  const modeRead = readOwnProperty(cfg, 'mode');
  if (!modeRead.ok || !modeRead.present || typeof modeRead.value !== 'string' || !ALLOWED_CAPTURE_MODES.has(modeRead.value)) {
    return null;
  }
  const liveNotesRead = readOwnProperty(cfg, 'liveNotes');
  if (!liveNotesRead.ok || !liveNotesRead.present || typeof liveNotesRead.value !== 'boolean') {
    return null;
  }
  const source = sourceRead.value as WorkerStartConfig['source'];
  const mode = modeRead.value as WorkerStartConfig['mode'];
  const liveNotes = liveNotesRead.value;
  // Enforce strict source/mode privacy gate: microphone-only source may only use mic-only mode,
  // and system-audio sources must use a system loopback mode (never mic-only).
  const isMicSource = source === 'microphone';
  const isMicOnlyMode = mode === 'mic-only';
  if (isMicSource !== isMicOnlyMode) return null;
  return { source, mode, liveNotes };
}

export function isValidWorkerStartConfig(cfg: unknown): cfg is WorkerStartConfig {
  return parseWorkerStartConfig(cfg) !== null;
}

interface RecorderStartHandlers {
  onDataAvailable: (ev: BlobEvent | null | undefined, recorder: MediaRecorder, candidateMime: string | undefined) => void;
  onStop: () => void;
  onError: () => void;
}

function startRecorderWithFallback(
  stream: MediaStream,
  candidates: ReadonlyArray<string | undefined>,
  timesliceMs: number,
  handlers: RecorderStartHandlers,
  audioBitsPerSecond?: number,
): { recorder: MediaRecorder; mimeType: string | undefined; detachListeners: () => void } {
  let lastError: unknown;
  for (const candidate of candidates) {
    let rec: MediaRecorder | null = null;
    let detachCandidate: (() => void) | null = null;
    let candidateActive = true;
    let starting = true;
    let deferredStop = false;
    let deferredError = false;
    const bufferedDataEvents: Array<BlobEvent | null | undefined> = [];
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
      const currentRec = rec;
      const onStop = () => {
        if (!candidateActive) return;
        if (starting) {
          deferredStop = true;
          return;
        }
        handlers.onStop();
      };
      const onError = () => {
        if (!candidateActive) return;
        if (starting) {
          deferredError = true;
          return;
        }
        handlers.onError();
      };
      const onDataAvailable = (ev: BlobEvent) => {
        if (!candidateActive) return;
        if (starting) {
          bufferedDataEvents.push(ev);
          return;
        }
        handlers.onDataAvailable(ev, currentRec, candidate);
      };
      // Attach ondataavailable and error/stop listeners before start() so initial header chunks
      // or synchronous errors cannot be dropped.
      currentRec.ondataavailable = onDataAvailable;
      if (typeof currentRec.addEventListener === 'function') {
        currentRec.addEventListener('stop', onStop, { once: true });
        currentRec.addEventListener('error', onError);
      }
      detachCandidate = () => {
        candidateActive = false;
        currentRec.ondataavailable = null;
        if (typeof currentRec.removeEventListener === 'function') {
          currentRec.removeEventListener('stop', onStop);
          currentRec.removeEventListener('error', onError);
        }
      };
      currentRec.start(timesliceMs);
      starting = false;
      for (const bufferedEv of bufferedDataEvents.splice(0)) {
        if (!candidateActive) break;
        handlers.onDataAvailable(bufferedEv, currentRec, candidate);
      }
      if (deferredError && candidateActive) {
        handlers.onError();
      }
      if (deferredStop && candidateActive) {
        handlers.onStop();
      }
      return { recorder: currentRec, mimeType: candidate, detachListeners: detachCandidate };
    } catch (error) {
      lastError = error;
      if (detachCandidate) {
        try {
          detachCandidate();
        } catch {
          // ignore listener detach error on failed MIME candidate
        }
      }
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

  const handleWorkerStart = async (rawCfg: unknown) => {
    if (disposed) return;
    const cfg = parseWorkerStartConfig(rawCfg);
    if (!cfg) {
      try {
        bridge.workerReady({ ok: false, error: 'INVALID_CONFIG' });
      } catch {
        // ignore bridge ready error on invalid config
      }
      return;
    }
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

    const attachTrackEndedListener = (
      track: MediaStreamTrack,
      reason: 'device_lost' | 'unknown',
      detachers: Array<() => void>,
    ) => {
      const onTrackEnded = () => {
        notifyUnexpectedEnd(reason);
      };
      if (isTrackEnded(track)) {
        onTrackEnded();
        return;
      }
      try {
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', onTrackEnded);
          detachers.push(() => {
            if (typeof track.removeEventListener === 'function') {
              track.removeEventListener('ended', onTrackEnded);
            }
          });
        }
      } catch {
        // ignore track ended listener attachment error
      }
      if (isTrackEnded(track)) {
        onTrackEnded();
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
      let mixNode: MediaStreamAudioDestinationNode | null = null;
      let displaySourceNode: MediaStreamAudioSourceNode | null = null;
      let micSourceNode: MediaStreamAudioSourceNode | null = null;
      let loopbackAnalyser: AnalyserNode | null = null;
      let micAnalyser: AnalyserNode | null = null;
      runCleanup.push(() => {
        if (stateChangeAttached && typeof ctx.removeEventListener === 'function') {
          stateChangeAttached = false;
          try {
            ctx.removeEventListener('statechange', onAudioContextStateChange);
          } catch {
            // ignore AudioContext statechange detach error
          }
        }
        disconnectNode(displaySourceNode);
        disconnectNode(micSourceNode);
        disconnectNode(loopbackAnalyser);
        disconnectNode(micAnalyser);
        disconnectNode(mixNode);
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
      mixNode = mix;
      let micMissing = false;
      const mutedTracks: MediaStreamTrack[] = [];
      let clearWorkletQueue: (() => void) | null = null;
      const setTracksEnabled = (enabled: boolean) => {
        for (const t of mutedTracks) {
          try {
            t.enabled = enabled;
          } catch {
            // isolate per-track toggle error (e.g. disconnected USB device)
          }
        }
      };

      if (cfg.source !== 'microphone' && (cfg.mode === 'wasapi' || cfg.mode === 'coreaudio')) {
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
            if (!(buf instanceof ArrayBuffer)) return;
            if ((buf as { detached?: unknown }).detached === true) return;
            const byteLength = buf.byteLength;
            if (
              typeof byteLength !== 'number' ||
              !Number.isFinite(byteLength) ||
              byteLength <= 0 ||
              byteLength > MAX_PCM_FRAME_BYTES
            ) {
              return;
            }
            worklet.port.postMessage(buf, [buf]);
          } catch {
            // ignore detached/invalid PCM buffer or closed worklet port
          }
        });
        runCleanup.push(() => {
          try {
            offPcm();
          } catch {
            // ignore PCM listener detach error during teardown
          }
          try {
            worklet.port.postMessage({ type: 'stop' });
          } catch {
            // ignore worklet stop error during teardown
          }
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
          disconnectNode(worklet);
        });
      } else if (cfg.source !== 'microphone' && cfg.mode === 'system-fallback') {
        const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
        if (!mediaDevices || typeof mediaDevices.getDisplayMedia !== 'function') {
          throw new Error('DISPLAY_MEDIA_UNAVAILABLE');
        }
        const display = await mediaDevices.getDisplayMedia({ video: true, audio: true });
        if (!display) {
          throw new Error('SYSTEM_LOOPBACK_NO_AUDIO');
        }
        const displayTrackDetachers: Array<() => void> = [];
        runCleanup.push(() => {
          for (const detach of displayTrackDetachers.splice(0)) {
            try {
              detach();
            } catch {
              // ignore display track listener detach error
            }
          }
          stopStreamTracks(display);
        });
        if (abortIfStale()) return;
        for (const vt of display.getVideoTracks()) {
          try {
            vt.stop();
          } catch {
            // ignore video track stop error
          }
          try {
            display.removeTrack(vt);
          } catch {
            // ignore video track removal error
          }
        }
        const audioTracks = display.getAudioTracks();
        if (audioTracks.length === 0) throw new Error('SYSTEM_LOOPBACK_NO_AUDIO');
        for (const at of audioTracks) {
          if (!at) continue;
          mutedTracks.push(at);
          attachTrackEndedListener(at, 'unknown', displayTrackDetachers);
        }
        const source = ctx.createMediaStreamSource(display);
        displaySourceNode = source;
        loopbackAnalyser = ctx.createAnalyser();
        loopbackAnalyser.fftSize = 1024;
        source.connect(loopbackAnalyser);
        source.connect(mix);
      }

      if (cfg.source !== 'system-audio') {
        const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
        let mic: MediaStream | null = null;
        if (mediaDevices && typeof mediaDevices.getUserMedia === 'function') {
          try {
            mic = await Promise.resolve(
              mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }),
            ).catch(() => null);
          } catch {
            mic = null;
          }
        }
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
            stopStreamTracks(mic);
          });
        }
        if (abortIfStale()) return;
        if (!mic) {
          micMissing = true;
          if (cfg.source === 'microphone') throw new Error('MICROPHONE_UNAVAILABLE');
        } else {
          for (const mt of mic.getAudioTracks()) {
            if (!mt) continue;
            mutedTracks.push(mt);
            attachTrackEndedListener(mt, 'device_lost', micTrackDetachers);
          }
          const micSource = ctx.createMediaStreamSource(mic);
          micSourceNode = micSource;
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
      let activeSince: number | null = monotonicNow();
      const currentActiveMs = (at = monotonicNow()): number => {
        if (activeSince === null) return bankedMs;
        const delta = at - activeSince;
        return bankedMs + (Number.isFinite(delta) && delta > 0 ? delta : 0);
      };
      let mainSeq = 0;
      let liveSeq = 0;
      let lastLiveOffsetMs = 0;
      let mainFailed = false;
      let liveFailed = false;
      let mainEmitChain: Promise<void> = Promise.resolve();
      let liveEmitChain: Promise<void> = Promise.resolve();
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

      let liveRecorder: MediaRecorder | null = null;
      let liveStopSettled = false;
      let resolveLiveStop: () => void = () => {
        liveStopSettled = true;
      };
      let liveStopped: Promise<void> = Promise.resolve();
      let detachLiveListeners: (() => void) | null = null;
      let levelTimer: ReturnType<typeof setInterval> | null = null;

      const clearLevelTimer = () => {
        if (levelTimer !== null) {
          clearInterval(levelTimer);
          levelTimer = null;
        }
      };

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

      const onMainStop = () => {
        resolveMainStop();
      };
      const onMainError = () => {
        if (!isActiveRun()) return;
        mainFailed = true;
        clearLevelTimer();
        failLiveRecorder(true);
        resolveMainStop();
        notifyUnexpectedEnd('unknown');
      };
      const onMainDataAvailable = (
        ev: BlobEvent | null | undefined,
        recorder: MediaRecorder,
        candidateMime: string | undefined,
      ) => {
        if (!isActiveRun() || (paused && !stopping)) return;
        const blob = readEventBlob(ev);
        if (!blob) return;
        const offsetMs = currentActiveMs();
        const resolvedMime = readRecorderMimeType(recorder, candidateMime);
        let readPromise: Promise<ArrayBuffer | null>;
        try {
          readPromise = Promise.resolve(blob.arrayBuffer()).catch(() => null);
        } catch {
          readPromise = Promise.resolve(null);
        }
        const emitPromise = mainEmitChain
          .then(async () => {
            const bytes = await readPromise;
            if (!isActiveRun()) return;
            try {
              if (
                !(bytes instanceof ArrayBuffer) ||
                (bytes as { detached?: unknown }).detached === true ||
                bytes.byteLength === 0
              ) {
                return;
              }
            } catch {
              return;
            }
            const seq = mainSeq;
            mainSeq += 1;
            bridge.workerChunk({ kind: 'main', seq, bytes, mimeType: resolvedMime, offsetMs, durationMs: 5000 });
          })
          .catch(() => undefined);
        mainEmitChain = emitPromise;
        trackRead(emitPromise);
      };

      const startedMain = startRecorderWithFallback(mix.stream, mimeCandidates, 5000, {
        onDataAvailable: onMainDataAvailable,
        onStop: onMainStop,
        onError: onMainError,
      });
      const mainRecorder = startedMain.recorder;
      const mainMimeType = startedMain.mimeType;
      const detachMainListeners = startedMain.detachListeners;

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

      if (cfg.liveNotes && !mainFailed) {
        const onLiveStop = () => {
          resolveLiveStop();
        };
        const onLiveError = () => {
          if (!isActiveRun()) return;
          failLiveRecorder(true);
        };
        const onLiveDataAvailable = (
          ev: BlobEvent | null | undefined,
          recorder: MediaRecorder,
          candidateMime: string | undefined,
        ) => {
          if (!isActiveRun() || liveFailed || (paused && !stopping)) return;
          const blob = readEventBlob(ev);
          if (!blob) return;
          const offsetMs = currentActiveMs();
          const resolvedMime = readRecorderMimeType(recorder, candidateMime);
          let readPromise: Promise<ArrayBuffer | null>;
          try {
            readPromise = Promise.resolve(blob.arrayBuffer()).catch(() => null);
          } catch {
            readPromise = Promise.resolve(null);
          }
          const emitPromise = liveEmitChain
            .then(async () => {
              const bytes = await readPromise;
              if (!isActiveRun() || liveFailed) return;
              try {
                if (
                  !(bytes instanceof ArrayBuffer) ||
                  (bytes as { detached?: unknown }).detached === true ||
                  bytes.byteLength === 0
                ) {
                  return;
                }
              } catch {
                return;
              }
              const durationMs = Math.max(1000, offsetMs - lastLiveOffsetMs);
              lastLiveOffsetMs = offsetMs;
              const seq = liveSeq;
              liveSeq += 1;
              bridge.workerChunk({ kind: 'live', seq, bytes, mimeType: resolvedMime, offsetMs, durationMs });
            })
            .catch(() => undefined);
          liveEmitChain = emitPromise;
          trackRead(emitPromise);
        };

        try {
          liveStopped = new Promise<void>((resolve) => {
            resolveLiveStop = () => {
              if (liveStopSettled) return;
              liveStopSettled = true;
              resolve();
            };
          });
          const startedLive = startRecorderWithFallback(
            mix.stream,
            mimeCandidates,
            15000,
            {
              onDataAvailable: onLiveDataAvailable,
              onStop: onLiveStop,
              onError: onLiveError,
            },
            64_000,
          );
          liveRecorder = startedLive.recorder;
          detachLiveListeners = startedLive.detachListeners;
          if (liveFailed) {
            failLiveRecorder(true);
          }
          const activeLiveRecorder = liveRecorder;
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
        } catch {
          liveRecorder = null;
          detachLiveListeners = null;
          resolveLiveStop();
          liveStopped = Promise.resolve();
        }
      }

      if (!mainFailed) {
        const loopbackBuf = new Float32Array(1024);
        const micBuf = new Float32Array(1024);
        levelTimer = setInterval(() => {
          if (!isActiveRun() || mainFailed || paused || stopping || ctx.state === 'closed') return;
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
        runCleanup.push(clearLevelTimer);
      }

      const offPause = bridge.onWorkerPause?.(() => {
        if (!isActiveRun() || paused || stopping) return;
        const nowTs = monotonicNow();
        if (activeSince !== null) {
          const delta = nowTs - activeSince;
          if (Number.isFinite(delta) && delta > 0) {
            bankedMs += delta;
          }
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
        activeSince = monotonicNow();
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
            const delta = monotonicNow() - activeSince;
            if (Number.isFinite(delta) && delta > 0) {
              bankedMs += delta;
            }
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

      if (abortIfStale()) return;
      if (mainFailed) {
        cleanupRun();
        if (isCurrent()) {
          if (activeCleanup === runCleanup) activeCleanup = [];
          activeStop = null;
        }
        return;
      }
      try {
        bridge.workerReady({ ok: true, micMissing, mimeType: readRecorderMimeType(mainRecorder, mainMimeType) });
      } catch {
        // ignore bridge ready delivery error without falling into failure cleanup or emitting a duplicate workerReady
      }
    } catch (error) {
      cleanupRun();
      if (isCurrent()) {
        if (activeCleanup === runCleanup) activeCleanup = [];
        activeStop = null;
        try {
          bridge.workerReady({ ok: false, error: sanitizeWorkerErrorMessage(error) });
        } catch {
          // ignore bridge ready error during failure cleanup
        }
      }
    }
  };

  let offStart: (() => void) | undefined;
  try {
    offStart = bridge.onWorkerStart(handleWorkerStart);
  } catch (error) {
    disposed = true;
    try {
      if (typeof offStop === 'function') offStop();
    } catch {
      // ignore rollback stop unsubscribe error
    }
    throw error;
  }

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
