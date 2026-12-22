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
export const LIVE_NOTE_ELAPSED_MAX = 3_599_999;
export const LIVE_NOTE_TEXT_MAX_CODE_POINTS = 500;
export const LIVE_NOTE_ERROR_CODE_MAX = 64;
export const LIVE_NOTE_UPDATED_AT_MAX = 64;

const UNSAFE_UNICODE_RE =
  /(?:[\p{Cc}\p{Cf}\u00AD\u061C\u115F\u1160\u180B-\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)+/gu;

type PropertyReadResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function readPropertySafe(obj: object, key: string): PropertyReadResult {
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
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
  return start === 0 ? raw : out + raw.slice(start);
}

function clampCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) return '';
  // Fast path: UTF-16 code-unit length is always >= Unicode code-point count.
  if (text.length <= maxCodePoints) return text;
  let count = 0;
  let i = 0;
  while (i < text.length && count < maxCodePoints) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  return i >= text.length ? text : text.slice(0, i);
}

function sanitizeLiveNoteText(raw: string): string {
  const cleaned = stripLoneSurrogates(raw).replace(UNSAFE_UNICODE_RE, '').normalize('NFC');
  return clampCodePoints(cleaned, LIVE_NOTE_TEXT_MAX_CODE_POINTS);
}

function sanitizeBoundedToken(raw: string, maxCodePoints: number): string {
  const cleaned = stripLoneSurrogates(raw).replace(UNSAFE_UNICODE_RE, '').normalize('NFC').trim();
  return clampCodePoints(cleaned, maxCodePoints).trimEnd();
}

function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const nameRead = readPropertySafe(error, 'name');
  if (nameRead.ok && nameRead.value === 'AbortError') return true;
  const codeRead = readPropertySafe(error, 'code');
  return codeRead.ok && codeRead.value === 'ABORT_ERR';
}

function isTimeoutError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const nameRead = readPropertySafe(error, 'name');
  return nameRead.ok && nameRead.value === 'TimeoutError';
}

interface ApiErrorInfo {
  status: number;
  code: string;
}

interface ClassifiedLiveNoteError {
  transient: boolean;
  code: string;
  status: number | null;
}

function isDesktopApiErrorInstance(error: unknown): error is DesktopApiError {
  try {
    return error instanceof DesktopApiError;
  } catch {
    return false;
  }
}

function isValidApiStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && (value === 0 || (value >= 100 && value <= 599));
}

function isTransientApiStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function fallbackApiErrorCode(status: number): string {
  return status >= 100 && status <= 599 ? 'HTTP_ERROR' : 'NETWORK_ERROR';
}

function readApiErrorInfo(error: unknown): ApiErrorInfo | null {
  if (error === null || typeof error !== 'object') return null;

  if (isDesktopApiErrorInstance(error)) {
    const statusRead = readPropertySafe(error, 'status');
    const codeRead = readPropertySafe(error, 'code');
    const status =
      statusRead.ok && typeof statusRead.value === 'number' && Number.isFinite(statusRead.value)
        ? statusRead.value
        : -1;
    const sanitizedCode =
      codeRead.ok && typeof codeRead.value === 'string'
        ? sanitizeBoundedToken(codeRead.value, LIVE_NOTE_ERROR_CODE_MAX)
        : '';
    return { status, code: sanitizedCode.length > 0 ? sanitizedCode : fallbackApiErrorCode(status) };
  }

  if (isAbortError(error)) return null;

  const nameRead = readPropertySafe(error, 'name');
  const name = nameRead.ok && typeof nameRead.value === 'string' ? nameRead.value : null;
  if (name === 'TypeError' || name === 'TimeoutError') {
    return null;
  }

  const statusRead = readPropertySafe(error, 'status');
  if (!statusRead.ok || !isValidApiStatus(statusRead.value)) {
    return null;
  }

  const codeRead = readPropertySafe(error, 'code');
  const sanitizedCode =
    codeRead.ok && typeof codeRead.value === 'string'
      ? sanitizeBoundedToken(codeRead.value, LIVE_NOTE_ERROR_CODE_MAX)
      : '';
  if (name === 'DesktopApiError') {
    return {
      status: statusRead.value,
      code: sanitizedCode.length > 0 ? sanitizedCode : fallbackApiErrorCode(statusRead.value),
    };
  }
  if (sanitizedCode.length > 0) {
    return { status: statusRead.value, code: sanitizedCode };
  }
  return null;
}

function classifyLiveNoteError(error: unknown): ClassifiedLiveNoteError {
  const apiInfo = readApiErrorInfo(error);
  if (apiInfo !== null) {
    return {
      transient: isTransientApiStatus(apiInfo.status),
      code: apiInfo.code,
      status: apiInfo.status >= 0 ? apiInfo.status : null,
    };
  }
  if (isAbortError(error)) {
    return { transient: false, code: 'NETWORK_ERROR', status: null };
  }
  if (isTimeoutError(error)) {
    return { transient: true, code: 'TIMEOUT', status: null };
  }
  return { transient: true, code: 'NETWORK_ERROR', status: null };
}

export function isTransientLiveNoteError(error: unknown): boolean {
  return classifyLiveNoteError(error).transient;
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
  const read = readPropertySafe(res, 'updatedAt');
  if (!read.ok || typeof read.value !== 'string') return '';
  return sanitizeBoundedToken(read.value, LIVE_NOTE_UPDATED_AT_MAX);
}

function snapshotLiveNoteEntry(entry: LiveNoteEntry): LiveNoteEntry {
  if (entry === null || typeof entry !== 'object') {
    return { elapsedSeconds: 0, isBookmark: false };
  }
  const elapsedRead = readPropertySafe(entry, 'elapsedSeconds');
  const rawElapsed = elapsedRead.ok ? elapsedRead.value : undefined;
  const elapsedSeconds =
    typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed > 0
      ? Math.min(LIVE_NOTE_ELAPSED_MAX, Math.floor(rawElapsed))
      : 0;
  const textRead = readPropertySafe(entry, 'text');
  let text: string | undefined;
  if (textRead.ok) {
    const rawText = textRead.value;
    if (typeof rawText === 'string') {
      text = sanitizeLiveNoteText(rawText);
    } else if (rawText !== undefined && rawText !== null) {
      try {
        text = sanitizeLiveNoteText(String(rawText));
      } catch {
        text = '';
      }
    }
  }
  const bookmarkRead = readPropertySafe(entry, 'isBookmark');
  const isBookmark = bookmarkRead.ok ? Boolean(bookmarkRead.value) : false;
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
  const optionsObj = options !== null && typeof options === 'object' ? (options as object) : null;
  const readOption = (key: string): unknown => {
    if (!optionsObj) return undefined;
    const read = readPropertySafe(optionsObj, key);
    return read.ok ? read.value : undefined;
  };

  const rawMaxRetries = readOption('maxRetries');
  const rawBaseBackoffMs = readOption('baseBackoffMs');
  const rawMaxDeferred = readOption('maxDeferred');
  const rawSend = readOption('send');
  const rawSleep = readOption('sleep');
  const rawOnSaved = readOption('onSaved');
  const rawOnError = readOption('onError');

  const maxRetries = normalizeNonNegativeInt(
    typeof rawMaxRetries === 'number' ? rawMaxRetries : undefined,
    DEFAULT_MAX_RETRIES,
    MAX_RETRIES_CAP,
  );
  const baseBackoffMs = normalizeNonNegativeInt(
    typeof rawBaseBackoffMs === 'number' ? rawBaseBackoffMs : undefined,
    DEFAULT_BASE_BACKOFF_MS,
    MAX_BASE_BACKOFF_MS,
  );
  const maxDeferred = normalizeNonNegativeInt(
    typeof rawMaxDeferred === 'number' ? rawMaxDeferred : undefined,
    DEFAULT_MAX_DEFERRED,
    MAX_DEFERRED_CAP,
  );
  const sendFn: LiveNoteQueueOptions['send'] | null =
    typeof rawSend === 'function' ? (rawSend as LiveNoteQueueOptions['send']) : null;
  const sleep: NonNullable<LiveNoteQueueOptions['sleep']> =
    typeof rawSleep === 'function' ? (rawSleep as NonNullable<LiveNoteQueueOptions['sleep']>) : defaultSleep;
  const onSavedFn: NonNullable<LiveNoteQueueOptions['onSaved']> | null =
    typeof rawOnSaved === 'function' ? (rawOnSaved as NonNullable<LiveNoteQueueOptions['onSaved']>) : null;
  const onErrorFn: NonNullable<LiveNoteQueueOptions['onError']> | null =
    typeof rawOnError === 'function' ? (rawOnError as NonNullable<LiveNoteQueueOptions['onError']>) : null;

  let cleared = false;
  let clearedDroppedCount = 0;
  let haltedErrorCode: string | null = null;
  let activeFlushInProgress = false;
  let inRetryDeferredPass = false;
  let drainingDeferredCount = 0;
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
    if (!onSavedFn) return;
    try {
      onSavedFn({ ...entry }, updatedAt);
    } catch {
      // Isolate UI listener errors so a callback throw never retries a saved note or aborts the queue.
    }
  }

  function safeOnError(code: string, status: number | null): void {
    if (!onErrorFn) return;
    try {
      onErrorFn(code, status);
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
      if (!sendFn) {
        safeOnError('INVALID_CONFIG', null);
        return {
          outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'INVALID_CONFIG', transient: false },
          terminalSessionError: false,
        };
      }
      let res: unknown;
      try {
        res = await sendFn({ ...entry }, signal);
      } catch (error) {
        if (cleared || signal?.aborted) {
          return {
            outcome: { ok: false, elapsedSeconds: entry.elapsedSeconds, code: 'CANCELLED', transient: false },
            terminalSessionError: false,
          };
        }
        const { transient, code, status } = classifyLiveNoteError(error);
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
        drainingDeferredCount += 1;
        let shouldBreak = false;
        try {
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
            shouldBreak = true;
          } else if (outcome.transient && !cleared && !signal?.aborted) {
            // Put remaining items back in order and stop this pass on persistent outage.
            deferred.unshift(next);
            lastTransientCode = outcome.code;
            dropped += deferred.length;
            stoppedOnOutage = true;
            shouldBreak = true;
          } else if (!cleared && signal?.aborted) {
            // Flush signal aborted mid-request: keep unconfirmed item in deferred and report remaining items as un-flushed.
            deferred.unshift(next);
            shouldBreak = true;
          } else {
            dropped += 1;
          }
        } finally {
          drainingDeferredCount = Math.max(0, drainingDeferredCount - 1);
        }
        if (shouldBreak) break;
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
    return inFlightCount + deferred.length + drainingDeferredCount;
  }

  return { enqueue, flush, clear, pendingCount };
}
