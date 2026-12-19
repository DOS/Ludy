// SPDX-License-Identifier: AGPL-3.0-only
// In-memory sequential retry queue for live quick notes and timestamp bookmarks during an active desktop recording (#8827).
// Never writes note text to disk or logs; clears all pending items when the recording stops.
import { DesktopApiError } from '../server-api.ts';

export interface LiveNoteEntry {
  elapsedSeconds: number;
  text?: string;
  isBookmark: boolean;
}

export type LiveNoteOutcome =
  | { ok: true; elapsedSeconds: number; saved: true; updatedAt: string }
  | { ok: false; elapsedSeconds: number; code: string; transient: boolean };

export interface LiveNoteQueueOptions {
  send: (entry: LiveNoteEntry, signal?: AbortSignal) => Promise<{ updatedAt: string }>;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxDeferred?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onSaved?: (entry: LiveNoteEntry, updatedAt: string) => void;
  onError?: (code: string, status: number | null) => void;
}

export interface LiveNoteQueue {
  enqueue(entry: LiveNoteEntry): Promise<LiveNoteOutcome>;
  flush(signal?: AbortSignal): Promise<{ flushed: number; dropped: number }>;
  clear(): void;
  pendingCount(): number;
}

const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_DEFERRED = 50;

export function isTransientLiveNoteError(error: unknown): boolean {
  if (error instanceof DesktopApiError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || (error.status >= 500 && error.status <= 599);
  }
  if (error instanceof Error && error.name === 'AbortError') return false;
  return true;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof DesktopApiError) return error.code;
  if (error instanceof Error && error.name === 'TimeoutError') return 'TIMEOUT';
  return 'NETWORK_ERROR';
}

function errorStatusOf(error: unknown): number | null {
  return error instanceof DesktopApiError ? error.status : null;
}

function isTerminalSessionError(status: number | null): boolean {
  return status === 401 || status === 403 || status === 404;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface SendAttemptResult {
  outcome: LiveNoteOutcome;
  terminalSessionError: boolean;
}

export function createLiveNoteQueue(options: LiveNoteQueueOptions): LiveNoteQueue {
  const maxRetries = normalizeNonNegativeInt(options.maxRetries, DEFAULT_MAX_RETRIES);
  const baseBackoffMs = normalizeNonNegativeInt(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS);
  const maxDeferred = normalizeNonNegativeInt(options.maxDeferred, DEFAULT_MAX_DEFERRED);
  const sleep = options.sleep ?? defaultSleep;

  let cleared = false;
  let clearedDroppedCount = 0;
  const queueAbort = new AbortController();
  let tail: Promise<void> = Promise.resolve();
  let inFlightCount = 0;
  const deferred: LiveNoteEntry[] = [];

  function safeOnSaved(entry: LiveNoteEntry, updatedAt: string): void {
    try {
      options.onSaved?.(entry, updatedAt);
    } catch {
      // Isolate UI listener errors so a callback throw never retries a saved note or aborts the queue.
    }
  }

  function safeOnError(code: string, status: number | null): void {
    try {
      options.onError?.(code, status);
    } catch {
      // Isolate UI listener errors so a callback throw never aborts queue processing.
    }
  }

  function pushDeferred(entry: LiveNoteEntry): void {
    if (maxDeferred <= 0) return;
    while (deferred.length >= maxDeferred) {
      deferred.shift();
    }
    deferred.push(entry);
  }

  async function sendWithRetry(
    entry: LiveNoteEntry,
    retries: number,
    signal?: AbortSignal,
  ): Promise<SendAttemptResult> {
    for (let attempt = 0; ; attempt += 1) {
      if (cleared || signal?.aborted) {
        return {
          outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false },
          terminalSessionError: false,
        };
      }
      let res: { updatedAt: string };
      try {
        res = await options.send(entry, signal);
      } catch (error) {
        if (cleared || signal?.aborted) {
          return {
            outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false },
            terminalSessionError: false,
          };
        }
        const transient = isTransientLiveNoteError(error);
        const code = errorCodeOf(error);
        const status = errorStatusOf(error);
        if (!transient || attempt >= retries) {
          safeOnError(code, status);
          return {
            outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code, transient },
            terminalSessionError: isTerminalSessionError(status),
          };
        }
        try {
          await sleep(baseBackoffMs * 2 ** attempt, signal);
        } catch {
          return {
            outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false },
            terminalSessionError: false,
          };
        }
        continue;
      }
      if (cleared) {
        return {
          outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false },
          terminalSessionError: false,
        };
      }
      safeOnSaved(entry, res.updatedAt);
      return {
        outcome: { ok: true, elapsedSeconds: entry.elapsedSeconds, saved: true, updatedAt: res.updatedAt },
        terminalSessionError: false,
      };
    }
  }

  async function retryDeferredPass(
    retries: number,
    signal?: AbortSignal,
  ): Promise<{ flushed: number; dropped: number; lastTransientCode: string; terminalErrorCode: string | null }> {
    let flushed = 0;
    let dropped = 0;
    let lastTransientCode = 'NETWORK_ERROR';
    let terminalErrorCode: string | null = null;
    let stoppedOnOutage = false;
    let stoppedOnTerminalError = false;
    while (deferred.length > 0 && !cleared && !signal?.aborted) {
      const next = deferred.shift()!;
      const { outcome, terminalSessionError } = await sendWithRetry(next, retries, signal);
      if (outcome.ok) {
        flushed += 1;
      } else if (terminalSessionError) {
        // Session revoked/expired (401/403) or meeting deleted (404): drop current and remaining items and halt.
        dropped += 1 + (cleared ? clearedDroppedCount : deferred.length);
        deferred.length = 0;
        stoppedOnTerminalError = true;
        terminalErrorCode = outcome.code;
        break;
      } else if (outcome.transient && !cleared && !signal?.aborted) {
        // Put remaining items back in order and stop this pass on persistent outage.
        deferred.unshift(next);
        lastTransientCode = outcome.code;
        dropped += deferred.length;
        stoppedOnOutage = true;
        break;
      } else if (!cleared && signal?.aborted) {
        // Flush signal aborted mid-request: keep unconfirmed item in deferred and report remaining items as un-flushed.
        deferred.unshift(next);
        break;
      } else {
        dropped += 1;
      }
    }
    if (!stoppedOnOutage && !stoppedOnTerminalError && (cleared || signal?.aborted)) {
      dropped += cleared ? clearedDroppedCount : deferred.length;
    }
    return { flushed, dropped, lastTransientCode, terminalErrorCode };
  }

  function enqueue(entry: LiveNoteEntry): Promise<LiveNoteOutcome> {
    if (cleared) {
      return Promise.resolve({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false });
    }
    inFlightCount += 1;
    let resolveOutcome!: (outcome: LiveNoteOutcome) => void;
    const resultPromise = new Promise<LiveNoteOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    tail = tail.then(async () => {
      try {
        if (cleared) {
          resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false });
          return;
        }
        const signal = queueAbort.signal;
        // Drain older deferred items with retries BEFORE sending the new entry; if any deferred item still fails
        // transiently, queue the new entry behind it so strict FIFO chronological order is never violated.
        if (deferred.length > 0) {
          const drained = await retryDeferredPass(maxRetries, signal);
          if (cleared || signal.aborted) {
            resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false });
            return;
          }
          if (drained.terminalErrorCode !== null) {
            resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: drained.terminalErrorCode, transient: false });
            return;
          }
          if (deferred.length > 0) {
            pushDeferred(entry);
            resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: drained.lastTransientCode, transient: true });
            return;
          }
        }
        const { outcome } = await sendWithRetry(entry, maxRetries, signal);
        if (!outcome.ok && outcome.transient && !cleared) {
          pushDeferred(entry);
        }
        resolveOutcome(outcome);
      } catch {
        resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'NETWORK_ERROR', transient: false });
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
      }
    });

    return resultPromise;
  }

  function flush(signal?: AbortSignal): Promise<{ flushed: number; dropped: number }> {
    if (cleared) {
      return Promise.resolve({ flushed: 0, dropped: 0 });
    }
    if (signal?.aborted) {
      return Promise.resolve({ flushed: 0, dropped: deferred.length });
    }
    const combinedSignal = signal ? AbortSignal.any([queueAbort.signal, signal]) : queueAbort.signal;
    let settled = false;
    let started = false;
    let resolveFlush!: (res: { flushed: number; dropped: number }) => void;

    const onAbortWhileWaiting = () => {
      if (!started) {
        resolveFlush({ flushed: 0, dropped: cleared ? clearedDroppedCount : deferred.length });
      }
    };

    const resultPromise = new Promise<{ flushed: number; dropped: number }>((resolve) => {
      resolveFlush = (res) => {
        if (settled) return;
        settled = true;
        combinedSignal.removeEventListener('abort', onAbortWhileWaiting);
        resolve(res);
      };
    });

    combinedSignal.addEventListener('abort', onAbortWhileWaiting, { once: true });

    // Chain flush onto the serialized FIFO tail so flushes never race with in-flight or subsequent enqueues.
    tail = tail.then(async () => {
      started = true;
      combinedSignal.removeEventListener('abort', onAbortWhileWaiting);
      if (settled || cleared || combinedSignal.aborted) {
        resolveFlush({ flushed: 0, dropped: cleared ? clearedDroppedCount : deferred.length });
        return;
      }
      if (deferred.length === 0) {
        resolveFlush({ flushed: 0, dropped: 0 });
        return;
      }
      try {
        const { flushed, dropped } = await retryDeferredPass(1, combinedSignal);
        resolveFlush({ flushed, dropped });
      } catch {
        resolveFlush({ flushed: 0, dropped: cleared ? clearedDroppedCount : deferred.length });
      }
    });

    return resultPromise;
  }

  function clear(): void {
    if (cleared) return;
    cleared = true;
    clearedDroppedCount = deferred.length;
    deferred.length = 0;
    queueAbort.abort();
  }

  function pendingCount(): number {
    if (cleared) return 0;
    return inFlightCount + deferred.length;
  }

  return { enqueue, flush, clear, pendingCount };
}
