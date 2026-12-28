// SPDX-License-Identifier: AGPL-3.0-only
// Live notes capture, the client side (ADR-0052 section 2, L4a, #3109). A recorder who ticked "Ghi chú trực tiếp" also
// sends pieces of about 15 seconds of the audio to the server while the meeting is recorded. This file holds the parts
// that need no browser: the sender (one piece at a time, in order, a few retries, bounded memory), the wrapper around a
// second, audio-only MediaRecorder, and the stop order. The full recording the screen uploads at the end stays the
// authoritative copy, so nothing here may lose it, delay it for good or throw into the recorder: every failure ends as
// a dropped piece and the recording goes on.
import { pickRecorderMime } from './index.ts';

// The server's limits for one piece (seq 0 to 999, 1 to 120 seconds).
export const LIVE_MAX_SEQ = 999;
export const LIVE_TIMESLICE_MS = 15_000;
const MAX_LENGTH_SECONDS = 120;
const DEFAULT_MAX_RETRIES = 3;
const MAX_ALLOWED_RETRIES = 20;
const DEFAULT_BASE_DELAY_MS = 1000;
const MAX_BACKOFF_DELAY_MS = 300_000;
const DEFAULT_MAX_QUEUE = 8;
const MAX_ALLOWED_QUEUE = LIVE_MAX_SEQ + 1;
const DEFAULT_FINISH_TIMEOUT_MS = 10_000;
const MAX_FINISH_TIMEOUT_MS = 300_000;
const MIN_TIMESLICE_MS = 1_000;
const MAX_TIMESLICE_MS = MAX_LENGTH_SECONDS * 1000;
const DEFAULT_STOP_GRACE_MS = 5_000;
const MAX_STOP_GRACE_MS = 60_000;

export interface LivePiece {
  seq: number;
  lengthSeconds: number;
  blob: Blob;
}

// The length a piece is sent with: the recorder clock's duration rounded up, at least 1, at most 120.
export function liveLengthSeconds(durationMs: number): number {
  const seconds = Number.isFinite(durationMs) ? Math.ceil(durationMs / 1000) : 1;
  return Math.min(MAX_LENGTH_SECONDS, Math.max(1, seconds));
}

// All HTTP 4xx statuses except 408 (Request Timeout) and 429 (Too Many Requests) are permanent failures
// (matching apps/desktop/src/capture/live-sender.ts). A network failure, 408, 429, 5xx, or an error with
// no valid integer status is retried.
export function isPermanentLiveError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  let status: unknown;
  try {
    status = (error as { status?: unknown }).status;
  } catch {
    return false;
  }
  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  );
}

function normalizeMaxRetries(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_RETRIES;
  return Math.min(MAX_ALLOWED_RETRIES, Math.max(0, Math.floor(value)));
}

function normalizeBaseDelayMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_BASE_DELAY_MS;
  return Math.min(MAX_BACKOFF_DELAY_MS, Math.max(0, value));
}

function normalizeMaxQueue(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_QUEUE;
  return Math.min(MAX_ALLOWED_QUEUE, Math.max(1, Math.floor(value)));
}

function normalizeFinishTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_FINISH_TIMEOUT_MS;
  return Math.min(MAX_FINISH_TIMEOUT_MS, Math.max(0, value));
}

function normalizeTimesliceMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return LIVE_TIMESLICE_MS;
  return Math.min(MAX_TIMESLICE_MS, Math.max(MIN_TIMESLICE_MS, Math.floor(value)));
}

function normalizeStopGraceMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_STOP_GRACE_MS;
  return Math.min(MAX_STOP_GRACE_MS, Math.max(0, value));
}

function hasValidBlob(blob: unknown): blob is Blob {
  if (!blob || typeof blob !== 'object') return false;
  let size: unknown;
  try {
    size = (blob as { size?: unknown }).size;
  } catch {
    return false;
  }
  return typeof size === 'number' && Number.isFinite(size) && size > 0;
}

export interface LiveSenderStatus {
  sent: number;
  dropped: number;
  // True once the server refused for good, the time to finish ran out, or the sender was closed.
  stopped: boolean;
}

export interface LiveDeliveryStatus extends LiveSenderStatus {
  // Total valid pieces accepted into the sender before any queue eviction or send failure.
  pushed: number;
  // True once piece 0 (carrying the container header) was delivered to the server.
  hasPieceZero: boolean;
  // True when at least one piece was pushed, piece 0 was delivered, zero pieces were dropped/ignored, and none were aborted in flight.
  allDelivered: boolean;
  // Highest seq successfully delivered to the server, or null if none succeeded.
  lastSeq: number | null;
}

export interface LiveSenderOptions {
  send(piece: LivePiece, signal?: AbortSignal): Promise<void>;
  // Retries after the first attempt (default 3: waits of 1 s, 2 s and 4 s).
  maxRetries?: number;
  baseDelayMs?: number;
  // Pieces kept waiting while one is being sent (default 8); the oldest are dropped past that.
  maxQueue?: number;
  // The wait between attempts; tests replace it.
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  isPermanent?(error: unknown): boolean;
}

export interface LiveSender {
  // Never throws. The piece gets its seq now, so a dropped piece leaves a gap and the order stays.
  push(blob: Blob, durationMs: number): void;
  // Waits for the queue to drain or the time to run out, then closes the sender. Always resolves.
  finish(options?: { timeoutMs?: number }): Promise<void>;
  status(): LiveSenderStatus;
  deliveryStatus(): LiveDeliveryStatus;
}

export function createLiveSender(options: LiveSenderOptions): LiveSender {
  const maxRetries = normalizeMaxRetries(options.maxRetries);
  const baseDelayMs = normalizeBaseDelayMs(options.baseDelayMs);
  const maxQueue = normalizeMaxQueue(options.maxQueue);
  const abortController = new AbortController();
  const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve) => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const delayMs = typeof ms === 'number' && Number.isFinite(ms) ? Math.min(MAX_BACKOFF_DELAY_MS, Math.max(0, ms)) : 0;
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  const rawSleep = options.sleep ?? defaultSleep;
  // Settles at once on abort even when a custom sleep ignores the signal, and drops its abort listener when sleep wins.
  const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (rawSleep === defaultSleep) return defaultSleep(ms, signal);
    return new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      let slept: Promise<void>;
      try {
        slept = Promise.resolve(rawSleep(ms, signal));
      } catch {
        slept = Promise.resolve();
      }
      void slept
        .catch(() => undefined)
        .then(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
    });
  };
  const isPermanent = options.isPermanent ?? isPermanentLiveError;
  const safeIsPermanent = (error: unknown): boolean => {
    try {
      return Boolean(isPermanent(error));
    } catch {
      return false;
    }
  };
  const backoffDelayMs = (attempt: number): number => {
    const raw = baseDelayMs * 2 ** attempt;
    if (!Number.isFinite(raw)) return MAX_BACKOFF_DELAY_MS;
    return Math.min(MAX_BACKOFF_DELAY_MS, Math.max(0, raw));
  };
  const queue: LivePiece[] = [];
  let nextSeq = 0;
  let pushed = 0;
  let sent = 0;
  let dropped = 0;
  let pieceZeroDelivered = false;
  let lastSentSeq: number | null = null;
  let lateIgnored = false;
  let abortedInFlight = false;
  let stopped = false;
  let finishing = false;
  let running = false;
  const idleWaiters: Array<() => void> = [];

  const settleIdle = () => {
    if (running || queue.length > 0) return;
    for (const wake of idleWaiters.splice(0)) wake();
  };
  const stopForGood = () => {
    finishing = true;
    stopped = true;
    if (running) abortedInFlight = true;
    dropped += queue.length;
    queue.length = 0;
    if (!abortController.signal.aborted) abortController.abort();
    for (const wake of idleWaiters.splice(0)) wake();
  };

  const deliver = async (piece: LivePiece): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      if (stopped) {
        dropped += 1;
        return;
      }
      try {
        await options.send(piece, abortController.signal);
        sent += 1;
        if (piece.seq === 0) pieceZeroDelivered = true;
        lastSentSeq = lastSentSeq === null ? piece.seq : Math.max(lastSentSeq, piece.seq);
        return;
      } catch (error) {
        if (stopped) {
          dropped += 1;
          return;
        }
        if (safeIsPermanent(error)) {
          dropped += 1;
          stopForGood();
          return;
        }
        if (attempt >= maxRetries || stopped) {
          dropped += 1;
          return;
        }
      }
      await sleep(backoffDelayMs(attempt), abortController.signal);
      if (stopped) {
        dropped += 1;
        return;
      }
    }
  };

  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      while (!stopped) {
        const piece = queue.shift();
        if (!piece) break;
        await deliver(piece);
      }
    } catch {
      // deliver never throws; this keeps the loop from ever rejecting into the caller.
    } finally {
      running = false;
      settleIdle();
    }
  };

  return {
    push(blob, durationMs) {
      try {
        if (!hasValidBlob(blob)) return;
        if (stopped || finishing) {
          lateIgnored = true;
          return;
        }
        if (nextSeq > LIVE_MAX_SEQ) {
          dropped += 1;
          return;
        }
        queue.push({ seq: nextSeq, lengthSeconds: liveLengthSeconds(durationMs), blob });
        nextSeq += 1;
        pushed += 1;
        // The oldest waiting pieces go first, but never piece 0: it carries the container header, and without it no later piece can be read.
        while (queue.length > maxQueue) {
          const at = queue.findIndex((p) => p.seq !== 0);
          if (at < 0) break;
          queue.splice(at, 1);
          dropped += 1;
        }
        void run();
      } catch {
        dropped += 1;
      }
    },
    async finish(finishOptions?: { timeoutMs?: number }) {
      const timeoutMs = normalizeFinishTimeoutMs(finishOptions?.timeoutMs);
      finishing = true;
      if (timeoutMs <= 0 || stopped || (!running && queue.length === 0)) {
        stopForGood();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: () => void = () => undefined;
      const drained = new Promise<void>((resolve) => {
        wake = resolve;
        idleWaiters.push(resolve);
      });
      if (!stopped && !running && queue.length > 0) {
        void run();
      }
      if (stopped || (!running && queue.length === 0)) {
        const idx = idleWaiters.indexOf(wake);
        if (idx >= 0) idleWaiters.splice(idx, 1);
        stopForGood();
        return;
      }
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([drained, timedOut]);
      clearTimeout(timer);
      const idx = idleWaiters.indexOf(wake);
      if (idx >= 0) idleWaiters.splice(idx, 1);
      // Whatever is still waiting is dropped and a piece still in flight is not retried: the final upload goes next.
      stopForGood();
    },
    status: () => ({ sent, dropped, stopped }),
    deliveryStatus: () => ({
      sent,
      dropped,
      stopped,
      pushed,
      hasPieceZero: pieceZeroDelivered,
      allDelivered: !lateIgnored && !abortedInFlight && pushed > 0 && sent === pushed && dropped === 0 && pieceZeroDelivered,
      lastSeq: lastSentSeq,
    }),
  };
}

// What the capture needs of a MediaRecorder, so it tests without a browser. A real MediaRecorder fits.
export interface LiveMediaRecorder {
  readonly state: string;
  start(timeslice?: number): void;
  stop(): void;
  pause(): void;
  resume(): void;
  addEventListener(type: string, listener: (event: any) => void): void; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface LiveCapture {
  // While the main recording is paused no audio is sent.
  pause(): void;
  resume(): void;
  // Stops the live recorder, waits for its last piece and hands it to the sender. Safe to call twice; never throws.
  halt(): Promise<void>;
  // halt, then waits for the sender to drain or `timeoutMs` (default 10 s). Always resolves.
  stopAndFinish(options?: { timeoutMs?: number }): Promise<void>;
  // Stops everything without waiting (the screen was left).
  abandon(): void;
  status(): LiveSenderStatus;
  deliveryStatus(): LiveDeliveryStatus;
}

export interface LiveCaptureOptions {
  // The box ticked at the consent step. False: nothing is created and nothing is sent.
  enabled: boolean;
  // Builds the audio-only recorder over the audio tracks of the capture stream; may throw or return null.
  makeRecorder(): LiveMediaRecorder | null;
  send(piece: LivePiece, signal?: AbortSignal): Promise<void>;
  now(): number;
  timesliceMs?: number;
  // A wait for the recorder's `stop` event that never comes (default 5 s).
  stopGraceMs?: number;
  sender?: Omit<LiveSenderOptions, 'send'>;
}

// Starts the live recorder, or returns null (live notes off, or the recorder could not be made or started): the
// recording then simply goes on without live notes.
export function startLiveCapture(options: LiveCaptureOptions): LiveCapture | null {
  if (!options.enabled) return null;
  let recorder: LiveMediaRecorder | null;
  try {
    recorder = options.makeRecorder();
  } catch {
    return null;
  }
  if (!recorder) return null;
  const live = recorder;
  const safeNow = (): number | null => {
    try {
      const value = options.now();
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  };
  const sender = createLiveSender({ ...options.sender, send: options.send });
  // The duration of a piece is the recorder's own running time, so a pause is not counted.
  let banked = 0;
  let paused = false;
  let activeSince: number | null = null;
  const takeDuration = (): number => {
    const now = safeNow();
    let delta = 0;
    if (activeSince !== null && now !== null) {
      const diff = now - activeSince;
      if (Number.isFinite(diff) && diff > 0) delta = diff;
    }
    const rawTotal = banked + delta;
    const total = Number.isFinite(rawTotal) && rawTotal >= 0 ? rawTotal : banked;
    banked = 0;
    activeSince = paused ? null : now;
    return total;
  };
  let abandoned = false;
  let stoppedSeen = false;
  let recorderError = false;
  let unexpectedStop = false;
  let stopTimedOut = false;
  let pauseResumeBroken = false;
  let haltStarted = false;
  let cleanStop = false;
  let resolveStopped: () => void = () => undefined;
  let stoppedEvent: Promise<void> = Promise.resolve();
  try {
    // Read the initial timestamp inside the startup guard so a throwing clock stops sender cleanly and returns null.
    const initialNow = options.now();
    activeSince = typeof initialNow === 'number' && Number.isFinite(initialNow) ? initialNow : null;
    live.addEventListener('dataavailable', (event: { data?: Blob } | null | undefined) => {
      try {
        if (abandoned) return;
        // An empty or malformed chunk (pause, resume or codec flush) must not take the banked duration of the next real piece.
        if (!event || !hasValidBlob(event.data)) return;
        const duration = takeDuration();
        sender.push(event.data, duration);
      } catch {
        // never into the recorder
      }
    });
    live.addEventListener('error', () => {
      recorderError = true;
    });
    stoppedEvent = new Promise<void>((resolve) => {
      resolveStopped = resolve;
      live.addEventListener('stop', () => {
        if (!haltStarted && !abandoned) unexpectedStop = true;
        stoppedSeen = true;
        resolve();
      });
    });
    live.start(normalizeTimesliceMs(options.timesliceMs));
  } catch {
    abandoned = true;
    recorderError = true;
    stoppedSeen = true;
    resolveStopped();
    void sender.finish({ timeoutMs: 0 }).catch(() => undefined);
    try {
      if (live.state !== 'inactive') live.stop();
    } catch {
      // already stopped
    }
    return null;
  }
  let halted: Promise<void> | null = null;
  const stopGraceMs = normalizeStopGraceMs(options.stopGraceMs);
  const halt = (): Promise<void> => {
    halted ??= (async () => {
      haltStarted = true;
      try {
        if (abandoned) return;
        if (live.state !== 'inactive') {
          live.stop();
          if (!stoppedSeen && stopGraceMs > 0) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const grace = new Promise<void>((resolve) => {
              timer = setTimeout(resolve, stopGraceMs);
            });
            await Promise.race([stoppedEvent, grace]);
            clearTimeout(timer);
          }
          if (!stoppedSeen) stopTimedOut = true;
        } else if (!stoppedSeen) {
          // Recorder already died/went inactive before halt() without delivering its stop event.
          unexpectedStop = true;
        }
      } catch {
        // a recorder that will not stop is left; the final upload goes on
        recorderError = true;
      } finally {
        cleanStop = !abandoned && !recorderError && !unexpectedStop && !stopTimedOut && !pauseResumeBroken && stoppedSeen;
      }
    })();
    return halted;
  };
  const recorderState = () => live.state;
  return {
    pause() {
      try {
        if (abandoned || halted !== null) return;
        if (recorderState() !== 'recording') {
          pauseResumeBroken = true;
          return;
        }
        live.pause();
        if (recorderState() !== 'paused') {
          pauseResumeBroken = true;
        }
        paused = true;
        banked = takeDuration();
        activeSince = null;
      } catch {
        pauseResumeBroken = true;
      }
    },
    resume() {
      try {
        if (abandoned || halted !== null) return;
        if (recorderState() !== 'paused') {
          pauseResumeBroken = true;
          return;
        }
        live.resume();
        if (recorderState() !== 'recording') {
          pauseResumeBroken = true;
        }
        paused = false;
        activeSince = safeNow();
      } catch {
        pauseResumeBroken = true;
      }
    },
    halt,
    async stopAndFinish(finishOptions) {
      await halt();
      await sender.finish(finishOptions).catch(() => undefined);
    },
    abandon() {
      abandoned = true;
      stoppedSeen = true;
      resolveStopped();
      void sender.finish({ timeoutMs: 0 }).catch(() => undefined);
      try {
        if (live.state !== 'inactive') live.stop();
      } catch {
        // already stopped
      }
    },
    status: () => sender.status(),
    deliveryStatus: () => {
      const ds = sender.deliveryStatus();
      return { ...ds, allDelivered: ds.allDelivered && cleanStop };
    },
  };
}

// The stop order of a recording: the live pieces first (they are refused once the final recording is stored), then the
// final upload, which runs whatever became of the live sender. `live` is null for a recording without live notes.
export async function uploadAfterLive<T>(live: LiveCapture | null, upload: () => Promise<T>, finishOptions?: { timeoutMs?: number }): Promise<T> {
  if (live) await live.stopAndFinish(finishOptions).catch(() => undefined);
  return upload();
}

// An audio-only recorder over the audio tracks of the capture stream, in the browser. The type is the package's audio
// pick; a stream with no live audio track or an unavailable/throwing MediaRecorder gives null. It is separate from the
// main recorder, which keeps its own slices.
export function createBrowserLiveRecorder(stream: { getAudioTracks(): MediaStreamTrack[] }): LiveMediaRecorder | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaStream === 'undefined') return null;
  try {
    const rawTracks = stream.getAudioTracks();
    if (!Array.isArray(rawTracks)) return null;
    const tracks = rawTracks.filter((track) => Boolean(track) && track.readyState !== 'ended');
    if (tracks.length === 0) return null;
    const isTypeSupported = (type: string): boolean => {
      try {
        return typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(type);
      } catch {
        return false;
      }
    };
    const mimeType = pickRecorderMime(isTypeSupported, 'audio');
    return new MediaRecorder(new MediaStream(tracks), { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 64_000 });
  } catch {
    return null;
  }
}
