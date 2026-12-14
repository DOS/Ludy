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

export function createLiveNoteQueue(options: LiveNoteQueueOptions): LiveNoteQueue {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxDeferred = options.maxDeferred ?? DEFAULT_MAX_DEFERRED;
  const sleep = options.sleep ?? defaultSleep;

  let cleared = false;
  const queueAbort = new AbortController();
  let tail: Promise<void> = Promise.resolve();
  let inFlightCount = 0;
  const deferred: LiveNoteEntry[] = [];

  async function sendWithRetry(
    entry: LiveNoteEntry,
    retries: number,
    signal?: AbortSignal,
  ): Promise<LiveNoteOutcome> {
    for (let attempt = 0; ; attempt += 1) {
      if (cleared || signal?.aborted) {
        return { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false };
      }
      try {
        const res = await options.send(entry, signal);
        if (cleared) {
          return { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false };
        }
        options.onSaved?.(entry, res.updatedAt);
        return { ok: true, elapsedSeconds: entry.elapsedSeconds, saved: true, updatedAt: res.updatedAt };
      } catch (error) {
        if (cleared || signal?.aborted) {
          return { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false };
        }
        const transient = isTransientLiveNoteError(error);
        const code = errorCodeOf(error);
        if (!transient || attempt >= retries) {
          options.onError?.(code, errorStatusOf(error));
          return { ok: false, elapsedSeconds: entry.elapsedSeconds, code, transient };
        }
        try {
          await sleep(baseBackoffMs * 2 ** attempt, signal);
        } catch {
          return { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false };
        }
      }
    }
  }

  async function retryDeferredPass(
    retries: number,
    signal?: AbortSignal,
  ): Promise<{ flushed: number; dropped: number; lastTransientCode: string }> {
    let flushed = 0;
    let dropped = 0;
    let lastTransientCode = 'NETWORK_ERROR';
    while (deferred.length > 0 && !cleared && !signal?.aborted) {
      const next = deferred.shift()!;
      const outcome = await sendWithRetry(next, retries, signal);
      if (outcome.ok) {
        flushed += 1;
      } else if (outcome.transient && !cleared && !signal?.aborted) {
        // Put remaining items back in order and stop this pass on persistent outage.
        deferred.unshift(next);
        lastTransientCode = outcome.code;
        dropped = deferred.length;
        break;
      } else {
        dropped += 1;
      }
    }
    return { flushed, dropped, lastTransientCode };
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
          if (deferred.length > 0) {
            if (deferred.length >= maxDeferred) deferred.shift();
            deferred.push(entry);
            resolveOutcome({ ok: false, elapsedSeconds: entry.elapsedSeconds, code: drained.lastTransientCode, transient: true });
            return;
          }
        }
        const outcome = await sendWithRetry(entry, maxRetries, signal);
        if (!outcome.ok && outcome.transient && !cleared) {
          if (deferred.length >= maxDeferred) deferred.shift();
          deferred.push(entry);
        }
        resolveOutcome(outcome);
      } finally {
        inFlightCount = Math.max(0, inFlightCount - 1);
      }
    });

    return resultPromise;
  }

  async function waitForTail(signal?: AbortSignal): Promise<boolean> {
    if (!signal) {
      await tail.catch(() => undefined);
      return true;
    }
    if (signal.aborted) return false;
    return await new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
      void tail.catch(() => undefined).then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(!signal.aborted);
      });
    });
  }

  async function flush(signal?: AbortSignal): Promise<{ flushed: number; dropped: number }> {
    if (cleared || signal?.aborted) return { flushed: 0, dropped: deferred.length };
    const combinedSignal = signal ? AbortSignal.any([queueAbort.signal, signal]) : queueAbort.signal;
    // Wait for any already-queued items to finish their sequential run, bounded by flush signal.
    const drained = await waitForTail(combinedSignal);
    if (!drained || cleared || combinedSignal.aborted) {
      return { flushed: 0, dropped: deferred.length };
    }
    if (deferred.length === 0) return { flushed: 0, dropped: 0 };
    const { flushed, dropped } = await retryDeferredPass(1, combinedSignal);
    return { flushed, dropped };
  }

  function clear(): void {
    cleared = true;
    deferred.length = 0;
    queueAbort.abort();
  }

  function pendingCount(): number {
    return inFlightCount + deferred.length;
  }

  return { enqueue, flush, clear, pendingCount };
}
