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

export const MAX_RETRIES_CAP = 10;
export const MAX_BASE_BACKOFF_MS = 30_000;
export const MAX_BACKOFF_DELAY_MS = 60_000;
export const MAX_DEFERRED_CAP = 500;

function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  try {
    const candidate = error as { name?: unknown; code?: unknown };
    return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR';
  } catch {
    return false;
  }
}

function isTimeoutError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  try {
    return (error as { name?: unknown }).name === 'TimeoutError';
  } catch {
    return false;
  }
}

export function isTransientLiveNoteError(error: unknown): boolean {
  if (error instanceof DesktopApiError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || (error.status >= 500 && error.status <= 599);
  }
  if (isAbortError(error)) return false;
  return true;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof DesktopApiError) return error.code;
  if (isTimeoutError(error)) return 'TIMEOUT';
  return 'NETWORK_ERROR';
}

function errorStatusOf(error: unknown): number | null {
  return error instanceof DesktopApiError ? error.status : null;
}

function isTerminalSessionError(status: number | null): boolean {
  return status === 401 || status === 403 || status === 404;
}

function normalizeNonNegativeInt(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(0, Math.floor(value)));
}

function clampSleepMs(ms: number): number {
  if (Number.isNaN(ms) || ms <= 0) return 0;
  if (!Number.isFinite(ms)) return MAX_BACKOFF_DELAY_MS;
  return Math.min(MAX_BACKOFF_DELAY_MS, Math.floor(ms));
}

function computeRetryDelayMs(baseBackoffMs: number, attempt: number): number {
  if (baseBackoffMs <= 0) return 0;
  const raw = baseBackoffMs * 2 ** attempt;
  if (!Number.isFinite(raw) || raw <= 0) return MAX_BACKOFF_DELAY_MS;
  return Math.min(MAX_BACKOFF_DELAY_MS, Math.floor(raw));
}

function extractUpdatedAt(res: unknown): string {
  if (res === null || typeof res !== 'object') return '';
  try {
    const value = (res as { updatedAt?: unknown }).updatedAt;
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

function snapshotLiveNoteEntry(entry: LiveNoteEntry): LiveNoteEntry {
  if (entry === null || typeof entry !== 'object') {
    return { elapsedSeconds: 0, isBookmark: false };
  }
  const rawElapsed = (entry as { elapsedSeconds?: unknown }).elapsedSeconds;
  const elapsedSeconds =
    typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed > 0 ? Math.floor(rawElapsed) : 0;
  const rawText = (entry as { text?: unknown }).text;
  let text: string | undefined;
  if (typeof rawText === 'string') {
    text = rawText;
  } else if (rawText !== undefined && rawText !== null) {
    try {
      text = String(rawText);
    } catch {
      text = '';
    }
  }
  const isBookmark = Boolean((entry as { isBookmark?: unknown }).isBookmark);
  return text !== undefined ? { elapsedSeconds, text, isBookmark } : { elapsedSeconds, isBookmark };
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (value === null || typeof value !== 'object') return false;
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return true;
  try {
    const candidate = value as {
      aborted?: unknown;
      addEventListener?: unknown;
      removeEventListener?: unknown;
    };
    return (
      typeof candidate.aborted === 'boolean' &&
      typeof candidate.addEventListener === 'function' &&
      typeof candidate.removeEventListener === 'function'
    );
  } catch {
    return false;
  }
}

function combineAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const noop = () => undefined;
  if (!secondary) {
    return { signal: primary, cleanup: noop };
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    try {
      return { signal: AbortSignal.any([primary, secondary]), cleanup: noop };
    } catch {
      // Fall back to a scoped AbortController for cross-realm or duck-typed AbortSignal inputs.
    }
  }
  const controller = new AbortController();
  const abortFromPrimary = () => controller.abort(primary.reason);
  const abortFromSecondary = () => controller.abort(secondary.reason);
  if (primary.aborted) {
    abortFromPrimary();
    return { signal: controller.signal, cleanup: noop };
  }
  if (secondary.aborted) {
    abortFromSecondary();
    return { signal: controller.signal, cleanup: noop };
  }
  primary.addEventListener('abort', abortFromPrimary, { once: true });
  try {
    secondary.addEventListener('abort', abortFromSecondary, { once: true });
  } catch {
    primary.removeEventListener('abort', abortFromPrimary);
    return { signal: primary, cleanup: noop };
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      primary.removeEventListener('abort', abortFromPrimary);
      try {
        secondary.removeEventListener('abort', abortFromSecondary);
      } catch {
        // Ignore cleanup errors from custom or duck-typed AbortSignal implementations.
      }
    },
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  const delayMs = clampSleepMs(ms);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface SendAttemptResult {
  outcome: LiveNoteOutcome;
  terminalSessionError: boolean;
}

export function createLiveNoteQueue(options: LiveNoteQueueOptions): LiveNoteQueue {
  const maxRetries = normalizeNonNegativeInt(options.maxRetries, DEFAULT_MAX_RETRIES, MAX_RETRIES_CAP);
  const baseBackoffMs = normalizeNonNegativeInt(options.baseBackoffMs, DEFAULT_BASE_BACKOFF_MS, MAX_BASE_BACKOFF_MS);
  const maxDeferred = normalizeNonNegativeInt(options.maxDeferred, DEFAULT_MAX_DEFERRED, MAX_DEFERRED_CAP);
  const sleep = options.sleep ?? defaultSleep;

  let cleared = false;
  let clearedDroppedCount = 0;
  let haltedErrorCode: string | null = null;
  let activeFlushInProgress = false;
  let inRetryDeferredPass = false;
  const queueAbort = new AbortController();
  let tail: Promise<void> = Promise.resolve();
  let inFlightCount = 0;
  const deferred: LiveNoteEntry[] = [];

  function consumeClearedDroppedCount(): number {
    const count = clearedDroppedCount;
    clearedDroppedCount = 0;
    return count;
  }

  function safeOnSaved(entry: LiveNoteEntry, updatedAt: string): void {
    try {
      options.onSaved?.({ ...entry }, updatedAt);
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
    if (maxDeferred <= 0 || cleared || haltedErrorCode !== null) return;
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
      if (haltedErrorCode !== null) {
        return {
          outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: haltedErrorCode, transient: false },
          terminalSessionError: true,
        };
      }
      let res: unknown;
      try {
        res = await options.send({ ...entry }, signal);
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
          const terminalSessionError = isTerminalSessionError(status);
          if (terminalSessionError && haltedErrorCode === null) {
            haltedErrorCode = code;
          }
          safeOnError(code, status);
          return {
            outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code, transient },
            terminalSessionError,
          };
        }
        try {
          await sleep(computeRetryDelayMs(baseBackoffMs, attempt), signal);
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
      const updatedAt = extractUpdatedAt(res);
      safeOnSaved(entry, updatedAt);
      return {
        outcome: { ok: true, elapsedSeconds: entry.elapsedSeconds, saved: true, updatedAt },
        terminalSessionError: false,
      };
    }
  }

  async function retryDeferredPass(
    retries: number,
    signal: AbortSignal | undefined,
    consumeCleared: boolean,
  ): Promise<{ flushed: number; dropped: number; lastTransientCode: string; terminalErrorCode: string | null }> {
    let flushed = 0;
    let dropped = 0;
    let lastTransientCode = 'NETWORK_ERROR';
    let terminalErrorCode: string | null = null;
    let stoppedOnOutage = false;
    let stoppedOnTerminalError = false;
    inRetryDeferredPass = true;
    try {
      while (deferred.length > 0 && !cleared && !signal?.aborted) {
        const next = deferred.shift()!;
        const { outcome, terminalSessionError } = await sendWithRetry(next, retries, signal);
        if (outcome.ok) {
          flushed += 1;
        } else if (terminalSessionError) {
          // Session revoked/expired (401/403) or meeting deleted (404): latch halt, drop current and remaining items.
          if (!cleared && haltedErrorCode === null) {
            haltedErrorCode = outcome.code;
          }
          dropped += 1 + (cleared ? (consumeCleared ? consumeClearedDroppedCount() : 0) : deferred.length);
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
        dropped += cleared ? (consumeCleared ? consumeClearedDroppedCount() : 0) : deferred.length;
      }
      return { flushed, dropped, lastTransientCode, terminalErrorCode };
    } finally {
      inRetryDeferredPass = false;
    }
  }

  function enqueue(entry: LiveNoteEntry): Promise<LiveNoteOutcome> {
    const safeEntry = snapshotLiveNoteEntry(entry);
    if (cleared) {
      return Promise.resolve({ ok: false, elapsedSeconds: safeEntry.elapsedSeconds, code: 'CANCELLED', transient: false });
    }
    if (haltedErrorCode !== null) {
      return Promise.resolve({
        ok: false,
        elapsedSeconds: safeEntry.elapsedSeconds,
        code: haltedErrorCode,
        transient: false,
      });
    }
    inFlightCount += 1;
    let resolveOutcome!: (outcome: LiveNoteOutcome) => void;
    const resultPromise = new Promise<LiveNoteOutcome>((resolve) => {
      resolveOutcome = resolve;
    });

    tail = tail.then(async () => {
      try {
        if (cleared) {
          resolveOutcome({ ok: false, elapsedSeconds: safeEntry.elapsedSeconds, code: 'CANCELLED', transient: false });
          return;
        }
        if (haltedErrorCode !== null) {
          resolveOutcome({
            ok: false,
            elapsedSeconds: safeEntry.elapsedSeconds,
            code: haltedErrorCode,
            transient: false,
          });
          return;
        }
        const signal = queueAbort.signal;
        // Drain older deferred items with retries BEFORE sending the new entry; if any deferred item still fails
        // transiently, queue the new entry behind it so strict FIFO chronological order is never violated.
        if (deferred.length > 0) {
          const drained = await retryDeferredPass(maxRetries, signal, false);
          if (cleared || signal.aborted) {
            resolveOutcome({ ok: false, elapsedSeconds: safeEntry.elapsedSeconds, code: 'CANCELLED', transient: false });
            return;
          }
          if (drained.terminalErrorCode !== null) {
            resolveOutcome({
              ok: false,
              elapsedSeconds: safeEntry.elapsedSeconds,
              code: drained.terminalErrorCode,
              transient: false,
            });
            return;
          }
          if (deferred.length > 0) {
            pushDeferred(safeEntry);
            resolveOutcome({
              ok: false,
              elapsedSeconds: safeEntry.elapsedSeconds,
              code: drained.lastTransientCode,
              transient: true,
            });
            return;
          }
        }
        const { outcome, terminalSessionError } = await sendWithRetry(safeEntry, maxRetries, signal);
        if (terminalSessionError) {
          if (!cleared && haltedErrorCode === null && !outcome.ok) {
            haltedErrorCode = outcome.code;
          }
          deferred.length = 0;
        } else if (!outcome.ok && outcome.transient && !cleared && haltedErrorCode === null) {
          pushDeferred(safeEntry);
        }
        resolveOutcome(outcome);
      } catch {
        resolveOutcome({ ok: false, elapsedSeconds: safeEntry.elapsedSeconds, code: 'NETWORK_ERROR', transient: false });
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
    if (haltedErrorCode !== null) {
      if (activeFlushInProgress || inRetryDeferredPass) {
        return Promise.resolve({ flushed: 0, dropped: 0 });
      }
      const dropped = deferred.length;
      deferred.length = 0;
      return Promise.resolve({ flushed: 0, dropped });
    }
    const callerSignal = isAbortSignal(signal) ? signal : undefined;
    if (callerSignal?.aborted) {
      return Promise.resolve({ flushed: 0, dropped: deferred.length });
    }
    const { signal: combinedSignal, cleanup: cleanupCombined } = combineAbortSignals(queueAbort.signal, callerSignal);
    let settled = false;
    let started = false;
    let resolveFlush!: (res: { flushed: number; dropped: number }) => void;

    const onAbortWhileWaiting = () => {
      if (!started && !settled) {
        const dropped = cleared
          ? activeFlushInProgress
            ? 0
            : consumeClearedDroppedCount()
          : haltedErrorCode !== null
            ? 0
            : deferred.length;
        resolveFlush({ flushed: 0, dropped });
      }
    };

    const removeWaitingListeners = () => {
      queueAbort.signal.removeEventListener('abort', onAbortWhileWaiting);
      if (callerSignal) {
        try {
          callerSignal.removeEventListener('abort', onAbortWhileWaiting);
        } catch {
          // Ignore cleanup errors from custom or duck-typed AbortSignal implementations.
        }
      }
    };

    const resultPromise = new Promise<{ flushed: number; dropped: number }>((resolve) => {
      resolveFlush = (res) => {
        if (settled) return;
        settled = true;
        removeWaitingListeners();
        try {
          cleanupCombined();
        } catch {
          // Never allow custom signal cleanup errors to prevent flush() from settling.
        }
        resolve(res);
      };
    });

    // Register directly on queueAbort.signal (and callerSignal if provided) so concurrent waiting flushes
    // always observe clear() in strict FIFO call order even when some calls pass a caller AbortSignal.
    queueAbort.signal.addEventListener('abort', onAbortWhileWaiting, { once: true });
    if (callerSignal) {
      try {
        callerSignal.addEventListener('abort', onAbortWhileWaiting, { once: true });
      } catch {
        // Fall back to queueAbort.signal alone if a custom signal rejects listener registration.
      }
    }

    // Chain flush onto the serialized FIFO tail so flushes never race with in-flight or subsequent enqueues.
    tail = tail.then(async () => {
      started = true;
      removeWaitingListeners();
      if (settled) {
        return;
      }
      if (cleared) {
        resolveFlush({ flushed: 0, dropped: consumeClearedDroppedCount() });
        return;
      }
      if (haltedErrorCode !== null) {
        const dropped = deferred.length;
        deferred.length = 0;
        resolveFlush({ flushed: 0, dropped });
        return;
      }
      if (combinedSignal.aborted) {
        resolveFlush({ flushed: 0, dropped: deferred.length });
        return;
      }
      if (deferred.length === 0) {
        resolveFlush({ flushed: 0, dropped: 0 });
        return;
      }
      activeFlushInProgress = true;
      try {
        const { flushed, dropped } = await retryDeferredPass(1, combinedSignal, true);
        resolveFlush({ flushed, dropped });
      } catch {
        resolveFlush({ flushed: 0, dropped: cleared ? consumeClearedDroppedCount() : deferred.length });
      } finally {
        activeFlushInProgress = false;
      }
    });

    return resultPromise;
  }

  function clear(): void {
    if (cleared) return;
    cleared = true;
    haltedErrorCode = null;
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
