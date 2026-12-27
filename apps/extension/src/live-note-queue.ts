// SPDX-License-Identifier: AGPL-3.0-only
// Sequential FIFO retry queue for live meeting moment markers and quick notes (#12817).
// Persisted ONLY in chrome.storage.session (never chrome.storage.local), capped at 50 items,
// with bounded backoff retries on network/429/5xx, terminal handling for 409 MEETING_CAPTURE_ENDED
// and 422 NOTES_TOO_LONG, bounded pre-stop flush (~4s), and full wipe on stop/org-switch/token-rotation/sign-out.
import { LudyError, type NotesAppended, type NotesAppendInput } from './api.ts';
import {
  cleanQuickNoteText,
  formatElapsedStamp,
  LIVE_NOTE_ELAPSED_MAX,
  type SessionStorageLike,
} from './live-notes-session.ts';
import type { LiveNoteSyncState, RecordingScope } from './messages.ts';

export const LIVE_NOTE_QUEUE_SESSION_KEY = 'ludy-extension-live-note-queue';
export const LIVE_NOTE_QUEUE_MAX = 50;
export const LIVE_NOTE_FLUSH_BEFORE_STOP_MS = 4_000;
export const LIVE_NOTE_ATTEMPT_TIMEOUT_MS = 3_500;
export const LIVE_NOTE_RETRY_DELAYS_MS: readonly number[] = Object.freeze([500, 1_000, 2_000, 4_000, 8_000]);

const MAX_RETRY_AFTER_CLAMP_MS = 10_000;
const MIN_RETRY_AFTER_CLAMP_MS = 250;
const FLUSH_RETRY_DELAY_MS = 250;
const MAX_MEETING_ID_LEN = 256;
const MAX_SCOPE_FIELD_LEN = 2048;
const DISALLOWED_ID_RE = /[\p{Cc}\p{Cf}\p{Cs}\s]/u;

export interface QueuedLiveNoteItem {
  id: string;
  elapsedSeconds: number;
  text?: string;
  isBookmark: boolean;
  enqueuedAt: string;
  attempts: number;
}

export interface PersistedLiveNoteQueue {
  meetingId: string;
  orgId: string;
  address: string;
  tokenId: string;
  items: QueuedLiveNoteItem[];
}

export interface LiveNoteQueueEnqueueInput {
  meetingId: string;
  scope: Required<RecordingScope>;
  elapsedSeconds: number;
  text?: string;
  isBookmark: boolean;
}

export type LiveNoteTerminalCode = 'MEETING_CAPTURE_ENDED' | 'NOTES_TOO_LONG' | 'QUEUE_FULL' | 'FAILED';

export type LiveNoteQueueEnqueueResult =
  | {
      ok: true;
      status: 'saved' | 'queued';
      elapsedSeconds: number;
      stamp: string;
      text: string;
      isBookmark: boolean;
      savedAt: string;
      pendingCount: number;
    }
  | {
      ok: false;
      code: LiveNoteTerminalCode;
      pendingCount: number;
    };

export interface LiveNoteQueueFlushResult {
  flushed: number;
  remaining: number;
  timedOut: boolean;
}

export interface LiveNoteQueueStatus {
  meetingId: string | null;
  pendingCount: number;
  syncState: LiveNoteSyncState;
  lastErrorCode: LiveNoteTerminalCode | null;
}

export interface LiveNoteQueueDeliveredEvent {
  meetingId: string;
  scope: Required<RecordingScope>;
  item: QueuedLiveNoteItem;
  stamp: string;
  savedAt: string;
  pendingCount: number;
}

export interface LiveNoteQueueDeps {
  getSessionArea: () => SessionStorageLike | null | undefined;
  sendNote: (
    scope: Required<RecordingScope>,
    input: NotesAppendInput,
    options?: { signal?: AbortSignal },
  ) => Promise<NotesAppended>;
  isScopeStillActive?: (meetingId: string, scope: Required<RecordingScope>) => Promise<boolean>;
  onDelivered?: (event: LiveNoteQueueDeliveredEvent) => Promise<void> | void;
  onStatusChange?: (status: LiveNoteQueueStatus) => void;
  now?: () => number;
  attemptTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
}

export interface LiveNoteQueueController {
  enqueue(input: LiveNoteQueueEnqueueInput): Promise<LiveNoteQueueEnqueueResult>;
  flushBeforeStop(meetingId: string, options?: { timeoutMs?: number }): Promise<LiveNoteQueueFlushResult>;
  peekPendingCount(meetingId?: string): Promise<number>;
  getStatus(meetingId?: string): Promise<LiveNoteQueueStatus>;
  wipe(): Promise<void>;
}

type ErrorClassification =
  | { kind: 'retryable'; retryAfterMs?: number }
  | { kind: 'terminal_meeting_ended'; code: 'MEETING_CAPTURE_ENDED' }
  | { kind: 'terminal_item'; code: 'NOTES_TOO_LONG' | 'FAILED' }
  | { kind: 'terminal_auth'; code: 'FAILED' };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function cleanId(value: unknown, maxLen: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) return '';
  if (DISALLOWED_ID_RE.test(value)) return '';
  return value;
}

function normalizeElapsed(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(LIVE_NOTE_ELAPSED_MAX, Math.floor(value));
}

function parseStoredItem(raw: unknown): QueuedLiveNoteItem | null {
  if (!isPlainRecord(raw)) return null;
  const id = cleanId(readOwn(raw, 'id'), 128);
  const rawElapsed = readOwn(raw, 'elapsedSeconds');
  const rawIsBookmark = readOwn(raw, 'isBookmark');
  const rawText = readOwn(raw, 'text');
  const rawEnqueuedAt = readOwn(raw, 'enqueuedAt');
  const rawAttempts = readOwn(raw, 'attempts');
  if (!id || typeof rawElapsed !== 'number' || !Number.isFinite(rawElapsed) || typeof rawIsBookmark !== 'boolean') {
    return null;
  }
  const cleanText = typeof rawText === 'string' ? cleanQuickNoteText(rawText) : undefined;
  if (!rawIsBookmark && (!cleanText || cleanText.length === 0)) {
    return null;
  }
  const attempts =
    typeof rawAttempts === 'number' && Number.isInteger(rawAttempts) && rawAttempts >= 0 ? rawAttempts : 0;
  const enqueuedAt =
    typeof rawEnqueuedAt === 'string' && rawEnqueuedAt.length > 0 && rawEnqueuedAt.length <= 64
      ? rawEnqueuedAt
      : new Date().toISOString();
  return {
    id,
    elapsedSeconds: normalizeElapsed(rawElapsed),
    ...(!rawIsBookmark && cleanText !== undefined ? { text: cleanText } : {}),
    isBookmark: rawIsBookmark,
    enqueuedAt,
    attempts,
  };
}

export function readPersistedLiveNoteQueue(raw: unknown): PersistedLiveNoteQueue | null {
  if (!isPlainRecord(raw)) return null;
  const meetingId = cleanId(readOwn(raw, 'meetingId'), MAX_MEETING_ID_LEN);
  const orgId = cleanId(readOwn(raw, 'orgId'), MAX_SCOPE_FIELD_LEN);
  const address = cleanId(readOwn(raw, 'address'), MAX_SCOPE_FIELD_LEN);
  const tokenId = cleanId(readOwn(raw, 'tokenId'), MAX_SCOPE_FIELD_LEN);
  const rawItems = readOwn(raw, 'items');
  if (!meetingId || !orgId || !address || !tokenId || !Array.isArray(rawItems)) return null;
  const items: QueuedLiveNoteItem[] = [];
  const limit = Math.min(rawItems.length, LIVE_NOTE_QUEUE_MAX);
  for (let i = 0; i < limit; i += 1) {
    const parsed = parseStoredItem(rawItems[i]);
    if (parsed) items.push(parsed);
  }
  return { meetingId, orgId, address, tokenId, items };
}

export function classifyLiveNoteSendError(error: unknown): ErrorClassification {
  if (error instanceof LudyError) {
    if (error.status === 409 && error.code === 'MEETING_CAPTURE_ENDED') {
      return { kind: 'terminal_meeting_ended', code: 'MEETING_CAPTURE_ENDED' };
    }
    if (error.status === 422 && error.code === 'NOTES_TOO_LONG') {
      return { kind: 'terminal_item', code: 'NOTES_TOO_LONG' };
    }
    if (error.status === 401 || error.status === 403) {
      return { kind: 'terminal_auth', code: 'FAILED' };
    }
    if (error.status === 429 || error.status >= 500 || error.status === 0) {
      const retryAfterMs =
        typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
          ? Math.min(MAX_RETRY_AFTER_CLAMP_MS, Math.max(MIN_RETRY_AFTER_CLAMP_MS, Math.round(error.retryAfterMs)))
          : undefined;
      return retryAfterMs !== undefined ? { kind: 'retryable', retryAfterMs } : { kind: 'retryable' };
    }
    return { kind: 'terminal_item', code: 'FAILED' };
  }
  if (error instanceof Error) {
    const rec = error as unknown as Record<string, unknown>;
    const rawStatus = Object.hasOwn(rec, 'status') ? rec.status : undefined;
    const rawRetryAfter = Object.hasOwn(rec, 'retryAfterMs') ? rec.retryAfterMs : undefined;
    if (rawStatus === 429 || (typeof rawStatus === 'number' && rawStatus >= 500)) {
      const retryAfterMs =
        typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
          ? Math.min(MAX_RETRY_AFTER_CLAMP_MS, Math.max(MIN_RETRY_AFTER_CLAMP_MS, Math.round(rawRetryAfter)))
          : undefined;
      return retryAfterMs !== undefined ? { kind: 'retryable', retryAfterMs } : { kind: 'retryable' };
    }
  }
  return { kind: 'retryable' };
}

function sameScope(queue: PersistedLiveNoteQueue, meetingId: string, scope: Required<RecordingScope>): boolean {
  return (
    queue.meetingId.toLowerCase() === meetingId.toLowerCase() &&
    queue.orgId === scope.orgId &&
    queue.address === scope.address &&
    queue.tokenId === scope.tokenId
  );
}

function composeAttemptSignal(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason ?? new DOMException('Aborted', 'AbortError'));
    return { signal: controller.signal, cleanup: () => undefined };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = () => {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };
  timer = setTimeout(() => {
    parentSignal?.removeEventListener('abort', onParentAbort);
    controller.abort(new DOMException('Timeout', 'TimeoutError'));
  }, Math.max(100, timeoutMs));
  parentSignal?.addEventListener('abort', onParentAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export function createLiveNoteQueue(deps: LiveNoteQueueDeps): LiveNoteQueueController {
  const now = deps.now ?? (() => Date.now());
  const attemptTimeoutMs = deps.attemptTimeoutMs ?? LIVE_NOTE_ATTEMPT_TIMEOUT_MS;
  const retryDelaysMs = deps.retryDelaysMs && deps.retryDelaysMs.length > 0 ? deps.retryDelaysMs : LIVE_NOTE_RETRY_DELAYS_MS;

  let generation = 0;
  let itemCounter = 0;
  let storageChain: Promise<void> = Promise.resolve();
  let cachedQueue: PersistedLiveNoteQueue | null = null;
  let hydrated = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let drainPromise: Promise<void> | null = null;
  let activeAttemptController: AbortController | null = null;
  let syncState: LiveNoteSyncState = 'idle';
  let lastErrorCode: LiveNoteTerminalCode | null = null;

  interface ItemWaiter {
    resolve: (result: LiveNoteQueueEnqueueResult) => void;
  }
  const itemWaiters = new Map<string, ItemWaiter>();

  function emitStatus(): void {
    try {
      deps.onStatusChange?.({
        meetingId: cachedQueue?.meetingId ?? null,
        pendingCount: cachedQueue?.items.length ?? 0,
        syncState,
        lastErrorCode,
      });
    } catch {
      // Never let UI listener errors break queue processing.
    }
  }

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function serializeStorage<T>(op: () => Promise<T>): Promise<T> {
    const run = storageChain.then(op, op);
    storageChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function loadFromSessionLocked(): Promise<PersistedLiveNoteQueue | null> {
    const area = deps.getSessionArea();
    if (!area || typeof area.get !== 'function') {
      hydrated = true;
      return cachedQueue;
    }
    try {
      const bag = await area.get(LIVE_NOTE_QUEUE_SESSION_KEY);
      const parsed = isPlainRecord(bag) ? readPersistedLiveNoteQueue(readOwn(bag, LIVE_NOTE_QUEUE_SESSION_KEY)) : null;
      cachedQueue = parsed;
      hydrated = true;
      return parsed;
    } catch {
      hydrated = true;
      return cachedQueue;
    }
  }

  async function persistLocked(queue: PersistedLiveNoteQueue | null, expectedGen: number): Promise<void> {
    if (expectedGen !== generation) return;
    cachedQueue = queue && queue.items.length > 0 ? queue : null;
    hydrated = true;
    const area = deps.getSessionArea();
    if (!area) return;
    try {
      if (!cachedQueue) {
        if (typeof area.remove === 'function') {
          await area.remove(LIVE_NOTE_QUEUE_SESSION_KEY);
        }
      } else if (typeof area.set === 'function') {
        await area.set({ [LIVE_NOTE_QUEUE_SESSION_KEY]: cachedQueue });
      }
    } catch {
      // Keep in-memory queue intact on transient session-storage errors.
    }
  }

  function resolveWaiter(itemId: string, result: LiveNoteQueueEnqueueResult): void {
    const waiter = itemWaiters.get(itemId);
    if (!waiter) return;
    itemWaiters.delete(itemId);
    waiter.resolve(result);
  }

  function rejectAllWaiters(code: LiveNoteTerminalCode, pendingCount: number): void {
    for (const [id, waiter] of itemWaiters.entries()) {
      itemWaiters.delete(id);
      waiter.resolve({ ok: false, code, pendingCount });
    }
  }

  function computeRetryDelay(attempts: number, retryAfterMs?: number): number {
    const index = Math.min(Math.max(0, attempts - 1), retryDelaysMs.length - 1);
    const base = retryDelaysMs[index] ?? 1_000;
    return retryAfterMs !== undefined ? Math.max(base, retryAfterMs) : base;
  }

  function scheduleRetry(delayMs: number, expectedGen: number): void {
    clearRetryTimer();
    if (expectedGen !== generation) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (expectedGen !== generation) return;
      void startDrain(expectedGen);
    }, Math.max(50, delayMs));
  }

  async function runDrain(
    expectedGen: number,
    flushOptions?: { deadlineMs: number; signal: AbortSignal; flushedRef: { count: number } },
  ): Promise<void> {
    while (expectedGen === generation) {
      if (flushOptions && (flushOptions.signal.aborted || now() >= flushOptions.deadlineMs)) {
        return;
      }
      const snapshot = await serializeStorage(async () => {
        if (expectedGen !== generation) return null;
        if (!hydrated) await loadFromSessionLocked();
        if (!cachedQueue || cachedQueue.items.length === 0) return null;
        return {
          meetingId: cachedQueue.meetingId,
          scope: {
            orgId: cachedQueue.orgId,
            address: cachedQueue.address,
            tokenId: cachedQueue.tokenId,
          } satisfies Required<RecordingScope>,
          head: { ...cachedQueue.items[0]! },
          pendingCount: cachedQueue.items.length,
        };
      });
      if (!snapshot || expectedGen !== generation) return;

      if (deps.isScopeStillActive) {
        const active = await deps.isScopeStillActive(snapshot.meetingId, snapshot.scope).catch(() => false);
        if (expectedGen !== generation) return;
        if (!active) {
          await wipeInternal();
          return;
        }
      }

      if (flushOptions) {
        clearRetryTimer();
      }
      const remainingBudget = flushOptions
        ? Math.max(100, flushOptions.deadlineMs - now())
        : attemptTimeoutMs;
      const effectiveTimeout = Math.min(attemptTimeoutMs, remainingBudget);
      const attemptCtrl = new AbortController();
      activeAttemptController = attemptCtrl;
      const onFlushAbort = () => attemptCtrl.abort(flushOptions?.signal.reason);
      if (flushOptions) {
        if (flushOptions.signal.aborted) {
          attemptCtrl.abort(flushOptions.signal.reason);
        } else {
          flushOptions.signal.addEventListener('abort', onFlushAbort, { once: true });
        }
      }
      const composed = composeAttemptSignal(attemptCtrl.signal, effectiveTimeout);

      try {
        const res = await deps.sendNote(
          snapshot.scope,
          {
            meetingId: snapshot.meetingId,
            elapsedSeconds: snapshot.head.elapsedSeconds,
            ...(!snapshot.head.isBookmark && snapshot.head.text !== undefined ? { text: snapshot.head.text } : {}),
          },
          { signal: composed.signal },
        );
        if (expectedGen !== generation) return;
        const remainingCount = await serializeStorage(async () => {
          if (expectedGen !== generation || !cachedQueue) return 0;
          const idx = cachedQueue.items.findIndex((entry) => entry.id === snapshot.head.id);
          if (idx !== -1) {
            cachedQueue = {
              ...cachedQueue,
              items: [...cachedQueue.items.slice(0, idx), ...cachedQueue.items.slice(idx + 1)],
            };
          }
          await persistLocked(cachedQueue, expectedGen);
          return cachedQueue?.items.length ?? 0;
        });
        if (expectedGen !== generation) return;
        if (flushOptions) flushOptions.flushedRef.count += 1;
        const stamp = formatElapsedStamp(snapshot.head.elapsedSeconds);
        lastErrorCode = null;
        syncState = remainingCount > 0 ? 'queued' : 'saved';
        resolveWaiter(snapshot.head.id, {
          ok: true,
          status: 'saved',
          elapsedSeconds: snapshot.head.elapsedSeconds,
          stamp,
          text: snapshot.head.isBookmark ? '★' : (snapshot.head.text ?? ''),
          isBookmark: snapshot.head.isBookmark,
          savedAt: res.updatedAt,
          pendingCount: remainingCount,
        });
        try {
          await deps.onDelivered?.({
            meetingId: snapshot.meetingId,
            scope: snapshot.scope,
            item: snapshot.head,
            stamp,
            savedAt: res.updatedAt,
            pendingCount: remainingCount,
          });
        } catch {
          // Isolate delivery hook failures from FIFO draining.
        }
        emitStatus();
      } catch (error) {
        if (expectedGen !== generation) return;
        const classified = classifyLiveNoteSendError(error);
        if (classified.kind === 'terminal_meeting_ended') {
          await serializeStorage(async () => {
            await persistLocked(null, expectedGen);
          });
          if (expectedGen !== generation) return;
          syncState = 'error';
          lastErrorCode = 'MEETING_CAPTURE_ENDED';
          rejectAllWaiters('MEETING_CAPTURE_ENDED', 0);
          emitStatus();
          return;
        }
        if (classified.kind === 'terminal_auth') {
          await serializeStorage(async () => {
            await persistLocked(null, expectedGen);
          });
          if (expectedGen !== generation) return;
          syncState = 'error';
          lastErrorCode = 'FAILED';
          rejectAllWaiters('FAILED', 0);
          emitStatus();
          return;
        }
        if (classified.kind === 'terminal_item') {
          const remainingCount = await serializeStorage(async () => {
            if (expectedGen !== generation || !cachedQueue) return 0;
            const idx = cachedQueue.items.findIndex((entry) => entry.id === snapshot.head.id);
            if (idx !== -1) {
              cachedQueue = {
                ...cachedQueue,
                items: [...cachedQueue.items.slice(0, idx), ...cachedQueue.items.slice(idx + 1)],
              };
            }
            await persistLocked(cachedQueue, expectedGen);
            return cachedQueue?.items.length ?? 0;
          });
          if (expectedGen !== generation) return;
          lastErrorCode = classified.code;
          syncState = remainingCount > 0 ? 'queued' : 'error';
          resolveWaiter(snapshot.head.id, {
            ok: false,
            code: classified.code,
            pendingCount: remainingCount,
          });
          emitStatus();
          continue;
        }

        // Retryable error (network, 429, 5xx, timeout): keep item at head of FIFO queue, bump attempt count, schedule backoff.
        const updated = await serializeStorage(async () => {
          if (expectedGen !== generation || !cachedQueue) return { attempts: snapshot.head.attempts + 1, count: 0 };
          const idx = cachedQueue.items.findIndex((entry) => entry.id === snapshot.head.id);
          if (idx === -1) return { attempts: snapshot.head.attempts + 1, count: cachedQueue.items.length };
          const nextAttempts = cachedQueue.items[idx]!.attempts + 1;
          const nextItems = [...cachedQueue.items];
          nextItems[idx] = { ...cachedQueue.items[idx]!, attempts: nextAttempts };
          cachedQueue = { ...cachedQueue, items: nextItems };
          await persistLocked(cachedQueue, expectedGen);
          return { attempts: nextAttempts, count: cachedQueue.items.length };
        });
        if (expectedGen !== generation) return;
        syncState = 'queued';
        lastErrorCode = null;
        const stamp = formatElapsedStamp(snapshot.head.elapsedSeconds);
        resolveWaiter(snapshot.head.id, {
          ok: true,
          status: 'queued',
          elapsedSeconds: snapshot.head.elapsedSeconds,
          stamp,
          text: snapshot.head.isBookmark ? '★' : (snapshot.head.text ?? ''),
          isBookmark: snapshot.head.isBookmark,
          savedAt: snapshot.head.enqueuedAt,
          pendingCount: updated.count,
        });
        emitStatus();

        if (flushOptions) {
          const leftMs = flushOptions.deadlineMs - now();
          if (flushOptions.signal.aborted || leftMs <= FLUSH_RETRY_DELAY_MS) {
            return;
          }
          const waitMs = Math.min(FLUSH_RETRY_DELAY_MS, leftMs - 50);
          await new Promise<void>((resolve) => {
            let t: ReturnType<typeof setTimeout> | undefined;
            const onAbort = () => {
              if (t !== undefined) clearTimeout(t);
              resolve();
            };
            t = setTimeout(() => {
              flushOptions.signal.removeEventListener('abort', onAbort);
              resolve();
            }, Math.max(10, waitMs));
            flushOptions.signal.addEventListener('abort', onAbort, { once: true });
          });
          continue;
        }

        const delayMs = computeRetryDelay(updated.attempts, classified.retryAfterMs);
        scheduleRetry(delayMs, expectedGen);
        return;
      } finally {
        composed.cleanup();
        if (flushOptions) {
          flushOptions.signal.removeEventListener('abort', onFlushAbort);
        }
        if (activeAttemptController === attemptCtrl) {
          activeAttemptController = null;
        }
      }
    }
  }

  function startDrain(expectedGen: number): Promise<void> {
    if (drainPromise) return drainPromise;
    clearRetryTimer();
    const task = runDrain(expectedGen).finally(() => {
      if (drainPromise === task) drainPromise = null;
    });
    drainPromise = task;
    return task;
  }

  async function wipeInternal(): Promise<void> {
    generation += 1;
    const targetGen = generation;
    clearRetryTimer();
    activeAttemptController?.abort();
    activeAttemptController = null;
    syncState = 'idle';
    lastErrorCode = null;
    rejectAllWaiters('FAILED', 0);
    await serializeStorage(async () => {
      cachedQueue = null;
      hydrated = true;
      const area = deps.getSessionArea();
      if (area && typeof area.remove === 'function') {
        try {
          await area.remove(LIVE_NOTE_QUEUE_SESSION_KEY);
        } catch {
          // Ignore storage removal errors during teardown.
        }
      }
    });
    if (targetGen === generation) {
      emitStatus();
    }
  }

  return {
    async enqueue(input: LiveNoteQueueEnqueueInput): Promise<LiveNoteQueueEnqueueResult> {
      const meetingId = cleanId(input.meetingId, MAX_MEETING_ID_LEN);
      const orgId = cleanId(input.scope?.orgId, MAX_SCOPE_FIELD_LEN);
      const address = cleanId(input.scope?.address, MAX_SCOPE_FIELD_LEN);
      const tokenId = cleanId(input.scope?.tokenId, MAX_SCOPE_FIELD_LEN);
      const cleanText = input.isBookmark ? undefined : cleanQuickNoteText(input.text ?? '');
      if (!meetingId || !orgId || !address || !tokenId || (!input.isBookmark && !cleanText)) {
        return { ok: false, code: 'FAILED', pendingCount: cachedQueue?.items.length ?? 0 };
      }
      const normalizedScope: Required<RecordingScope> = { orgId, address, tokenId };
      const elapsedSeconds = normalizeElapsed(input.elapsedSeconds);
      const stamp = formatElapsedStamp(elapsedSeconds);
      const expectedGen = generation;

      const added = await serializeStorage(async () => {
        if (expectedGen !== generation) {
          return { kind: 'aborted' as const };
        }
        if (!hydrated) await loadFromSessionLocked();
        const baseQueue: PersistedLiveNoteQueue =
          cachedQueue && sameScope(cachedQueue, meetingId, normalizedScope)
            ? cachedQueue
            : { meetingId, orgId, address, tokenId, items: [] };
        if (baseQueue.items.length >= LIVE_NOTE_QUEUE_MAX) {
          return { kind: 'full' as const, count: baseQueue.items.length };
        }
        itemCounter += 1;
        const item: QueuedLiveNoteItem = {
          id: `${now()}-${itemCounter}`,
          elapsedSeconds,
          ...(!input.isBookmark && cleanText !== undefined ? { text: cleanText } : {}),
          isBookmark: input.isBookmark,
          enqueuedAt: new Date(now()).toISOString(),
          attempts: 0,
        };
        const wasEmpty = baseQueue.items.length === 0;
        const nextQueue: PersistedLiveNoteQueue = {
          ...baseQueue,
          items: [...baseQueue.items, item],
        };
        await persistLocked(nextQueue, expectedGen);
        return { kind: 'added' as const, item, wasEmpty, count: nextQueue.items.length };
      });

      if (added.kind === 'aborted') {
        return { ok: false, code: 'FAILED', pendingCount: 0 };
      }
      if (added.kind === 'full') {
        syncState = 'error';
        lastErrorCode = 'QUEUE_FULL';
        emitStatus();
        return { ok: false, code: 'QUEUE_FULL', pendingCount: added.count };
      }

      if (expectedGen !== generation) {
        return { ok: false, code: 'FAILED', pendingCount: 0 };
      }

      if (added.wasEmpty && !drainPromise) {
        const resultPromise = new Promise<LiveNoteQueueEnqueueResult>((resolve) => {
          itemWaiters.set(added.item.id, { resolve });
        });
        void startDrain(expectedGen).finally(() => {
          resolveWaiter(added.item.id, {
            ok: false,
            code: 'FAILED',
            pendingCount: cachedQueue?.items.length ?? 0,
          });
        });
        return resultPromise;
      }

      syncState = 'queued';
      emitStatus();
      if (!drainPromise && retryTimer === null) {
        void startDrain(expectedGen);
      }
      return {
        ok: true,
        status: 'queued',
        elapsedSeconds,
        stamp,
        text: input.isBookmark ? '★' : (cleanText ?? ''),
        isBookmark: input.isBookmark,
        savedAt: added.item.enqueuedAt,
        pendingCount: added.count,
      };
    },

    async flushBeforeStop(
      meetingId: string,
      options?: { timeoutMs?: number },
    ): Promise<LiveNoteQueueFlushResult> {
      const normalizedId = cleanId(meetingId, MAX_MEETING_ID_LEN);
      if (!normalizedId) return { flushed: 0, remaining: 0, timedOut: false };
      const timeoutMs =
        typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
          ? Math.min(10_000, Math.max(200, Math.floor(options.timeoutMs)))
          : LIVE_NOTE_FLUSH_BEFORE_STOP_MS;
      const expectedGen = generation;

      const pendingBefore = await serializeStorage(async () => {
        if (!hydrated) await loadFromSessionLocked();
        if (!cachedQueue || cachedQueue.meetingId.toLowerCase() !== normalizedId.toLowerCase()) return 0;
        return cachedQueue.items.length;
      });
      if (pendingBefore === 0) {
        return { flushed: 0, remaining: 0, timedOut: false };
      }

      clearRetryTimer();
      const deadlineMs = now() + timeoutMs;
      const flushController = new AbortController();
      let timedOut = false;
      const flushTimer = setTimeout(() => {
        timedOut = true;
        flushController.abort(new DOMException('Flush timed out', 'TimeoutError'));
      }, timeoutMs);

      const flushedRef = { count: 0 };
      try {
        if (drainPromise) {
          // Wait briefly for any active in-flight drain attempt, bounded by flush deadline.
          await Promise.race([
            drainPromise,
            new Promise<void>((resolve) => {
              flushController.signal.addEventListener('abort', () => resolve(), { once: true });
            }),
          ]);
        }
        if (expectedGen === generation && !flushController.signal.aborted) {
          const remainingAfterActive = await serializeStorage(async () => {
            if (!cachedQueue || cachedQueue.meetingId.toLowerCase() !== normalizedId.toLowerCase()) return 0;
            return cachedQueue.items.length;
          });
          if (remainingAfterActive > 0) {
            clearRetryTimer();
            const flushTask = runDrain(expectedGen, {
              deadlineMs,
              signal: flushController.signal,
              flushedRef,
            }).finally(() => {
              if (drainPromise === flushTask) drainPromise = null;
            });
            drainPromise = flushTask;
            await flushTask;
          }
        }
      } finally {
        clearTimeout(flushTimer);
      }

      const remaining = await serializeStorage(async () => {
        if (!cachedQueue || cachedQueue.meetingId.toLowerCase() !== normalizedId.toLowerCase()) return 0;
        return cachedQueue.items.length;
      });
      // If items remain and the session was not wiped (e.g. capture-stop failed and recording stays active),
      // restore background retry scheduling so queued notes keep draining once connectivity returns.
      if (remaining > 0 && expectedGen === generation && retryTimer === null && !drainPromise) {
        scheduleRetry(computeRetryDelay(1), expectedGen);
      }
      return { flushed: flushedRef.count, remaining, timedOut: timedOut && remaining > 0 };
    },

    async peekPendingCount(meetingId?: string): Promise<number> {
      const normalizedId = meetingId !== undefined ? cleanId(meetingId, MAX_MEETING_ID_LEN) : '';
      return serializeStorage(async () => {
        if (!hydrated) await loadFromSessionLocked();
        if (!cachedQueue) return 0;
        if (normalizedId && cachedQueue.meetingId.toLowerCase() !== normalizedId.toLowerCase()) return 0;
        return cachedQueue.items.length;
      });
    },

    async getStatus(meetingId?: string): Promise<LiveNoteQueueStatus> {
      const pendingCount = await this.peekPendingCount(meetingId);
      const effectiveState: LiveNoteSyncState =
        pendingCount > 0 ? 'queued' : syncState === 'queued' ? 'saved' : syncState;
      return {
        meetingId: cachedQueue?.meetingId ?? null,
        pendingCount,
        syncState: effectiveState,
        lastErrorCode,
      };
    },

    async wipe(): Promise<void> {
      await wipeInternal();
    },
  };
}
