// SPDX-License-Identifier: AGPL-3.0-only
// Desktop live-notes piece sender & the local recording store's interface (ADR-0052 L4a & crash-safe recovery).
// Matches packages/meeting-recorder/src/live.ts semantics: sequential 15 s pieces, keeps header seq 0 on overflow,
// retries transient errors (5xx/429/network), stops on permanent 4xx (400/401/403/404/409/413/422), and stores full-recording chunks cleanly on disk.
import type { SecretBox } from '../token-store.ts';
import { createSealedRecordingStore, type SealedStoreOptions } from './recording-store.ts';

export const LIVE_MAX_SEQ = 999;
const MAX_LENGTH_SECONDS = 120;
const PERMANENT_STATUSES: readonly number[] = [400, 401, 403, 404, 409, 413, 422];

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
  const status = typeof error === 'object' && error !== null ? (error as { status?: unknown }).status : undefined;
  return typeof status === 'number' && PERMANENT_STATUSES.includes(status);
}

export interface LiveSenderOptions {
  send(piece: LivePieceInput): Promise<void>;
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
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDesktopLiveSender(options: LiveSenderOptions): LiveSender {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxQueue = options.maxQueue ?? 8;
  const sleep = options.sleep ?? defaultLiveSleep;
  const isPermanent = options.isPermanent ?? isPermanentLiveError;
  const queue: LivePieceInput[] = [];
  const stopAbort = new AbortController();
  let nextSeq = 0;
  let sent = 0;
  let dropped = 0;
  let finishing = false;
  let stopped = false;
  let running = false;
  const idleWaiters: Array<() => void> = [];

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
      .then(() => sleep(ms, signal))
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
      try {
        await options.send(piece);
        sent += 1;
        return;
      } catch (error) {
        if (isPermanent(error)) {
          dropped += 1;
          stopForGood();
          return;
        }
        if (attempt >= maxRetries || stopped) {
          dropped += 1;
          return;
        }
      }
      await sleepAbortable(baseDelayMs * 2 ** attempt);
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
        if (stopped || finishing || bytes.byteLength === 0) return;
        if (nextSeq > LIVE_MAX_SEQ) {
          dropped += 1;
          return;
        }
        queue.push({ seq: nextSeq, lengthSeconds: liveLengthSeconds(durationMs), bytes, mimeType });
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
    async finish({ timeoutMs = 10_000 } = {}) {
      finishing = true;
      if (stopped || (!running && queue.length === 0)) {
        stopForGood();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wakeFn!: () => void;
      const drained = new Promise<void>((resolve) => {
        wakeFn = resolve;
        idleWaiters.push(wakeFn);
      });
      const timedOut = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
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
