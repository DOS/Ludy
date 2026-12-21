// SPDX-License-Identifier: AGPL-3.0-only
// Desktop live-notes piece sender & the local recording store's interface (ADR-0052 L4a & crash-safe recovery).
// Matches packages/meeting-recorder/src/live.ts semantics: sequential 15 s pieces, keeps header seq 0 on overflow,
// retries transient errors (5xx/408/429/network), stops on permanent 4xx (all 4xx except 408/429), and stores full-recording chunks cleanly on disk.
import type { SecretBox } from '../token-store.ts';
import { createSealedRecordingStore, type SealedStoreOptions } from './recording-store.ts';

export const LIVE_MAX_SEQ = 999;
export const MAX_ALLOWED_QUEUE = LIVE_MAX_SEQ + 1;
// Matches server LIVE_CHUNK_MAX_BYTES in packages/kernel-contract/src/meetings.ts (1 MiB per live piece).
export const MAX_LIVE_PIECE_BYTES = 1024 * 1024;
export const MAX_MIME_TYPE_LENGTH = 256;
const MAX_LENGTH_SECONDS = 120;
const DEFAULT_MAX_RETRIES = 3;
const MAX_ALLOWED_RETRIES = 20;
const DEFAULT_BASE_DELAY_MS = 1000;
const MAX_BACKOFF_DELAY_MS = 300_000;
const DEFAULT_MAX_QUEUE = 8;
const DEFAULT_FINISH_TIMEOUT_MS = 10_000;
const MAX_FINISH_TIMEOUT_MS = 300_000;
const NON_PRINTABLE_ASCII_RE = /[^\x20-\x7e]/;
const VALID_LIVE_MIME_RE =
  /^(?:audio|video)\/[a-z0-9][a-z0-9.+-]*(?:; *[a-z0-9][a-z0-9.+-]*=(?:[a-z0-9._+-]+(?:,[a-z0-9._+-]+)*|"[a-z0-9._+-]+(?:,[a-z0-9._+-]+)*"))*$/i;

export interface LivePieceInput {
  seq: number;
  lengthSeconds: number;
  bytes: Uint8Array;
  mimeType: string;
}

export function liveLengthSeconds(durationMs: number): number {
  const seconds = Number.isFinite(durationMs) ? Math.ceil(durationMs / 1000) : 1;
  return Math.min(MAX_LENGTH_SECONDS, Math.max(1, seconds));
}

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

export function normalizeMaxQueue(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_QUEUE;
  return Math.min(MAX_ALLOWED_QUEUE, Math.max(1, Math.floor(value)));
}

export function normalizeLiveMimeType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_MIME_TYPE_LENGTH * 2) return null;
  if (NON_PRINTABLE_ASCII_RE.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_MIME_TYPE_LENGTH) return null;
  if (!VALID_LIVE_MIME_RE.test(trimmed)) return null;
  return trimmed.replace(/; +/g, ';');
}

function normalizeFinishTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_FINISH_TIMEOUT_MS;
  return Math.min(MAX_FINISH_TIMEOUT_MS, Math.max(0, value));
}

export interface LiveSenderOptions {
  send(piece: LivePieceInput, signal?: AbortSignal): Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  maxQueue?: number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  isPermanent?(error: unknown): boolean;
}

export interface LiveSenderStatus {
  sent: number;
  dropped: number;
  stopped: boolean;
}

export interface LiveSender {
  push(bytes: Uint8Array, mimeType: string, durationMs: number): void;
  finish(options?: { timeoutMs?: number }): Promise<void>;
  abort(): void;
  status(): LiveSenderStatus;
}

function defaultLiveSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const delayMs = Number.isFinite(ms) ? Math.min(MAX_BACKOFF_DELAY_MS, Math.max(0, ms)) : 0;
  return new Promise<void>((resolve) => {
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
}

export function createDesktopLiveSender(options: LiveSenderOptions): LiveSender {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('createDesktopLiveSender requires an options object with a send function');
  }
  const send = options.send;
  if (typeof send !== 'function') {
    throw new TypeError('createDesktopLiveSender requires options.send to be a function');
  }
  const maxRetries = normalizeMaxRetries(options.maxRetries);
  const baseDelayMs = normalizeBaseDelayMs(options.baseDelayMs);
  const maxQueue = normalizeMaxQueue(options.maxQueue);
  const rawSleep = options.sleep;
  const rawIsPermanent = options.isPermanent;
  const sleep = typeof rawSleep === 'function' ? rawSleep : defaultLiveSleep;
  const isPermanent = typeof rawIsPermanent === 'function' ? rawIsPermanent : isPermanentLiveError;
  const queue: LivePieceInput[] = [];
  const stopAbort = new AbortController();
  let nextSeq = 0;
  let sent = 0;
  let dropped = 0;
  let finishing = false;
  let stopped = false;
  let running = false;
  const idleWaiters: Array<() => void> = [];

  const safeIsPermanent = (error: unknown): boolean => {
    try {
      return Boolean(isPermanent.call(options, error));
    } catch {
      return false;
    }
  };

  const backoffDelayMs = (attempt: number): number => {
    const raw = baseDelayMs * 2 ** attempt;
    if (!Number.isFinite(raw)) return MAX_BACKOFF_DELAY_MS;
    return Math.min(MAX_BACKOFF_DELAY_MS, Math.max(0, raw));
  };

  const wakeIdleWaiters = () => {
    for (const wake of idleWaiters.splice(0)) wake();
  };

  const settleIdle = () => {
    if (running || queue.length > 0) return;
    wakeIdleWaiters();
  };

  const stopForGood = () => {
    finishing = true;
    stopped = true;
    dropped += queue.length;
    queue.length = 0;
    if (!stopAbort.signal.aborted) stopAbort.abort();
    wakeIdleWaiters();
  };

  const sleepAbortable = (ms: number): Promise<void> => {
    const signal = stopAbort.signal;
    if (signal.aborted) return Promise.resolve();
    if (sleep === defaultLiveSleep) return defaultLiveSleep(ms, signal);
    const sleepPromise = Promise.resolve()
      .then(() => sleep.call(options, ms, signal))
      .catch(() => undefined);
    return new Promise<void>((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void sleepPromise.finally(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  };

  const deliver = async (piece: LivePieceInput): Promise<void> => {
    for (let attempt = 0; ; attempt += 1) {
      if (stopped) {
        dropped += 1;
        return;
      }
      try {
        await send.call(options, piece, stopAbort.signal);
        sent += 1;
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
      await sleepAbortable(backoffDelayMs(attempt));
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
    push(bytes, mimeType, durationMs) {
      try {
        if (stopped || finishing) return;
        if (!(bytes instanceof Uint8Array)) return;
        const byteLength = bytes.byteLength;
        if (!Number.isSafeInteger(byteLength) || byteLength <= 0) return;
        const normalizedMimeType = normalizeLiveMimeType(mimeType);
        if (normalizedMimeType === null) return;
        if (byteLength > MAX_LIVE_PIECE_BYTES || nextSeq > LIVE_MAX_SEQ) {
          dropped += 1;
          return;
        }
        const snapshot = new Uint8Array(bytes);
        if (snapshot.byteLength === 0 || snapshot.byteLength > MAX_LIVE_PIECE_BYTES) {
          dropped += 1;
          return;
        }
        queue.push({
          seq: nextSeq,
          lengthSeconds: liveLengthSeconds(durationMs),
          bytes: snapshot,
          mimeType: normalizedMimeType,
        });
        nextSeq += 1;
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
      let wakeFn!: () => void;
      const drained = new Promise<void>((resolve) => {
        wakeFn = resolve;
        idleWaiters.push(wakeFn);
      });
      if (!stopped && !running && queue.length > 0) {
        void run();
      }
      if (stopped || (!running && queue.length === 0)) {
        const idx = idleWaiters.indexOf(wakeFn);
        if (idx >= 0) idleWaiters.splice(idx, 1);
        stopForGood();
        return;
      }
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      });
      await Promise.race([drained, timedOut]);
      clearTimeout(timer);
      const idx = idleWaiters.indexOf(wakeFn);
      if (idx >= 0) idleWaiters.splice(idx, 1);
      stopForGood();
    },
    abort() {
      stopForGood();
    },
    status: () => ({ sent, dropped, stopped }),
  };
}

// What the sweep of the kept recordings needs to know about one (#5860). Written beside the pieces once the server meeting exists, and again when the upload failed.
export interface RecordingMeta {
  v: 1;
  meetingId: string;
  ludyUrl: string;
  ludyApiUrl?: string | undefined;
  orgId: string | null;
  userId: string | null;
  startedAtMs: number;
  mimeType: string;
  uploads: 'presigned' | 'direct';
  // 'recording': made, never stopped cleanly (a crash or a kill); 'pending': stopped, and the upload failed.
  state: 'recording' | 'pending';
  lengthSeconds: number | null;
  stopReason: string | null;
}

export interface StoredRecording {
  recordingId: string;
  // The meta, when it opened: 'ok'. 'absent': there is none (the file is not there: the recording never reached the server, or an older build made it). 'invalid': it does not open with the
  // recording's key, or is not a meta (not vouched for). 'unavailable': it cannot be read or opened now (a lock, no permission, the OS key store): keep the folder and ask again later.
  metaStatus: 'ok' | 'absent' | 'invalid' | 'unavailable';
  meta: RecordingMeta | null;
  modifiedMs: number;
  lastPieceMs: number | null;
}

export interface LocalRecordingStore {
  prepareDir(recordingId: string): Promise<void>;
  appendChunk(recordingId: string, seq: number, bytes: Uint8Array): Promise<void>;
  assemble(recordingId: string): Promise<Uint8Array>;
  remove(recordingId: string): Promise<void>;
  // Whether the recording is on the disk (sealed) and not held in memory only (no OS key store): only the first can be sent again later.
  keepsOnDisk(recordingId: string): boolean;
  // Best effort: a recording held in memory only has no folder to write it to.
  writeMeta(recordingId: string, meta: RecordingMeta): Promise<void>;
  // The recordings left on the disk, by an earlier run or by a failed upload.
  list(): Promise<StoredRecording[]>;
}

// The local copy of a recording: the pieces are sealed with a per-recording key that only the OS key store opens, or kept in memory when there is none (recording-store.ts, #5861).
export function createDiskRecordingStore(baseDir: string, box: SecretBox, options?: SealedStoreOptions): LocalRecordingStore {
  return createSealedRecordingStore(baseDir, box, options);
}
