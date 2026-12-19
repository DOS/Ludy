// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, encrypted, (serverUrl, orgId, userId)-scoped offline quick-capture queue for mobile Teamwork (issue #10091).
// Stores private to-do and private note drafts in Keychain-safe UTF-8 chunks with client-generated RFC 4122 v4
// idempotency keys, automatic cold-start recovery, idempotent server flush, and complete wipe on sign-out or org switch.

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { KeyValue } from '../../auth/vault.ts';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type { CachedTodoPriority } from './cache.ts';

const META_KEY = 'ludy.teamwork.queue.meta.v1';
const STAGE_KEY = 'ludy.teamwork.queue.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.queue.v1.';

const QUEUE_VERSION = 1;
const MAX_CHUNKS = 32;
const MAX_CHUNK_BYTES = 1600;

export const MAX_OFFLINE_CAPTURE_ITEMS = 30;
export const MAX_OFFLINE_TODO_TITLE_LEN = 300;
export const MAX_OFFLINE_NOTE_TITLE_LEN = 200;
export const MAX_OFFLINE_CAPTURE_BODY_LEN = 4000;
export const MAX_AUTO_SYNC_ATTEMPTS = 5;
export const BASE_SYNC_BACKOFF_MS = 5_000;
export const MAX_SYNC_BACKOFF_MS = 300_000;

export type OfflineCaptureKind = 'todo' | 'note';
export type OfflineCaptureStatus = 'pending' | 'syncing' | 'failed';

export interface TeamworkQueueScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface QueuedTeamworkCaptureItem {
  id: string;
  /** Stable RFC 4122 v4 UUID preserved across retries and app restarts for server-side idempotency. */
  idempotencyKey: string;
  kind: OfflineCaptureKind;
  title: string;
  body: string;
  dueOn: string | null;
  timeZone: string;
  priority: CachedTodoPriority;
  status: OfflineCaptureStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface EnqueueTeamworkCaptureInput {
  kind: OfflineCaptureKind;
  title: string;
  body?: string;
  dueOn?: string | null;
  timeZone?: string;
  priority?: CachedTodoPriority;
}

export interface EnqueueTeamworkCaptureResult {
  ok: true;
  item: QueuedTeamworkCaptureItem;
  items: QueuedTeamworkCaptureItem[];
}

export interface EnqueueTeamworkCaptureFailure {
  ok: false;
  reason: 'invalid_scope' | 'queue_full' | 'too_large' | 'stale_epoch' | 'storage_error';
}

export interface QueueWriteGuard {
  expectedEpoch?: number;
  isScopeStillActive?: () => boolean;
}

export interface TeamworkCaptureQueue {
  epoch(): number;
  load(scope: TeamworkQueueScope): Promise<QueuedTeamworkCaptureItem[]>;
  enqueue(
    scope: TeamworkQueueScope,
    input: EnqueueTeamworkCaptureInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: QueueWriteGuard,
  ): Promise<EnqueueTeamworkCaptureResult | EnqueueTeamworkCaptureFailure>;
  remove(
    scope: TeamworkQueueScope,
    itemId: string,
    guard?: QueueWriteGuard,
  ): Promise<QueuedTeamworkCaptureItem[]>;
  update(
    scope: TeamworkQueueScope,
    updater: (current: QueuedTeamworkCaptureItem[]) => {
      items: QueuedTeamworkCaptureItem[];
      write: boolean;
    },
    guard?: QueueWriteGuard,
  ): Promise<{ saved: boolean; items: QueuedTeamworkCaptureItem[] }>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

export interface FlushTeamworkQueueParams {
  queue: TeamworkCaptureQueue;
  scope: TeamworkQueueScope;
  client: Pick<LudyClient, 'notes'>;
  now?: () => number;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export interface FlushTeamworkQueueResult {
  syncedCount: number;
  syncedTodos: number;
  syncedNotes: number;
  remainingCount: number;
  stoppedReason: 'done' | 'empty' | 'busy' | 'offline' | 'auth' | 'mfa' | 'stale' | 'module_off';
  items: QueuedTeamworkCaptureItem[];
}

const encoder = new TextEncoder();
const DATE_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidPriority(value: unknown): value is CachedTodoPriority {
  return value === 1 || value === 2 || value === 3 || value === 4;
}

function isValidKind(value: unknown): value is OfflineCaptureKind {
  return value === 'todo' || value === 'note';
}

function isValidStatus(value: unknown): value is OfflineCaptureStatus {
  return value === 'pending' || value === 'syncing' || value === 'failed';
}

function truncateText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}...`;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75));
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function computeSyncBackoffMs(attempt: number): number {
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  return Math.min(MAX_SYNC_BACKOFF_MS, BASE_SYNC_BACKOFF_MS * Math.pow(2, safeAttempt - 1));
}

interface QueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface QueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isQueueMeta(raw: unknown): raw is QueueMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === QUEUE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isQueueStage(raw: unknown): raw is QueueStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS
  );
}

function parseQueuedItem(raw: unknown): QueuedTeamworkCaptureItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.idempotencyKey) ||
    !UUID_RE.test(item.idempotencyKey.trim()) ||
    !isValidKind(item.kind) ||
    !isNonEmptyString(item.title) ||
    !isValidStatus(item.status) ||
    typeof item.attempts !== 'number' ||
    !Number.isInteger(item.attempts) ||
    item.attempts < 0 ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt) ||
    typeof item.updatedAt !== 'number' ||
    !Number.isFinite(item.updatedAt)
  ) {
    return null;
  }

  const maxTitle = item.kind === 'note' ? MAX_OFFLINE_NOTE_TITLE_LEN : MAX_OFFLINE_TODO_TITLE_LEN;
  const rawBody = typeof item.body === 'string' ? item.body : '';
  const dueOn =
    item.kind === 'todo' && typeof item.dueOn === 'string' && DATE_YMD_RE.test(item.dueOn.trim())
      ? item.dueOn.trim()
      : null;

  return {
    id: item.id.trim().slice(0, 128),
    idempotencyKey: item.idempotencyKey.trim().toLowerCase(),
    kind: item.kind,
    title: item.title.trim().slice(0, maxTitle),
    body: rawBody.slice(0, MAX_OFFLINE_CAPTURE_BODY_LEN),
    dueOn,
    timeZone: isNonEmptyString(item.timeZone) ? item.timeZone.trim().slice(0, 80) : 'Asia/Ho_Chi_Minh',
    priority: isValidPriority(item.priority) ? item.priority : 4,
    status: item.status,
    attempts: item.attempts,
    nextRetryAt:
      typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt) ? item.nextRetryAt : null,
    retryable: item.retryable !== false,
    lastErrorCode: truncateText(item.lastErrorCode as string | null | undefined, 64),
    lastErrorMessage: truncateText(item.lastErrorMessage as string | null | undefined, 240),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function sanitizeItems(items: readonly QueuedTeamworkCaptureItem[]): QueuedTeamworkCaptureItem[] {
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  const out: QueuedTeamworkCaptureItem[] = [];
  for (const raw of items) {
    if (out.length >= MAX_OFFLINE_CAPTURE_ITEMS) break;
    const parsed = parseQueuedItem(raw);
    if (!parsed || seenIds.has(parsed.id) || seenKeys.has(parsed.idempotencyKey)) continue;
    seenIds.add(parsed.id);
    seenKeys.add(parsed.idempotencyKey);
    out.push(parsed);
  }
  return out;
}

function encodeQueueChunks(items: readonly QueuedTeamworkCaptureItem[]): {
  fits: true;
  chunks: string[];
} | {
  fits: false;
} {
  const json = JSON.stringify({ items });
  const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
  if (chunks.length > MAX_CHUNKS) {
    return { fits: false };
  }
  return { fits: true, chunks };
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function hasValidScope(scope: { serverUrl: string; orgId: string; userId: string }): boolean {
  return isNonEmptyString(scope.serverUrl) && isNonEmptyString(scope.orgId) && isNonEmptyString(scope.userId);
}

function scopeKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
  return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
}

export function createTeamworkCaptureQueue(store: KeyValue): TeamworkCaptureQueue {
  let clearEpoch = 0;
  let highestGen = 0;
  let lock = Promise.resolve();
  const recoveredScopes = new Set<string>();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isGuardStale(guard?: QueueWriteGuard): boolean {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== clearEpoch) return true;
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) return true;
    return false;
  }

  async function readMeta(): Promise<QueueMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isQueueMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<QueueStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isQueueStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(chunkKey(gen, i));
    }
  }

  async function clearUnlocked(): Promise<void> {
    recoveredScopes.clear();
    const meta = await readMeta();
    const staged = await readStage();
    await store.remove(META_KEY);
    if (meta) {
      highestGen = Math.max(highestGen, meta.gen);
      await removeChunks(meta.gen, meta.chunks);
    }
    if (staged) {
      highestGen = Math.max(highestGen, staged.gen);
      if (!meta || staged.gen !== meta.gen) {
        await removeChunks(staged.gen, staged.chunks);
      }
    }
    await store.remove(STAGE_KEY);
  }

  async function saveUnlocked(
    scope: TeamworkQueueScope,
    items: readonly QueuedTeamworkCaptureItem[],
    guard?: QueueWriteGuard,
  ): Promise<{ saved: true; items: QueuedTeamworkCaptureItem[] } | { saved: false; reason: 'stale' | 'too_large' }> {
    if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug) || isGuardStale(guard)) {
      return { saved: false, reason: 'stale' };
    }

    const sanitized = sanitizeItems(items);
    const encoded = encodeQueueChunks(sanitized);
    if (!encoded.fits) {
      return { saved: false, reason: 'too_large' };
    }
    const { chunks } = encoded;

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
    highestGen = nextGen;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    if (isGuardStale(guard)) {
      await store.remove(STAGE_KEY);
      return { saved: false, reason: 'stale' };
    }

    const nextStage: QueueStage = { v: QUEUE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isGuardStale(guard)) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return { saved: false, reason: 'stale' };
    }

    const meta: QueueMeta = {
      v: QUEUE_VERSION,
      gen: nextGen,
      serverUrl: scope.serverUrl.trim(),
      orgId: scope.orgId.trim(),
      orgSlug: scope.orgSlug.trim(),
      userId: scope.userId.trim(),
      chunks: chunks.length,
      updatedAt: Date.now(),
    };
    await store.set(META_KEY, JSON.stringify(meta));
    await store.remove(STAGE_KEY);

    if (previous && previous.gen !== nextGen) {
      await removeChunks(previous.gen, previous.chunks);
    }
    return { saved: true, items: sanitized };
  }

  async function loadUnlocked(scope: TeamworkQueueScope): Promise<QueuedTeamworkCaptureItem[]> {
    if (!hasValidScope(scope)) return [];
    const sKey = scopeKey(scope);
    const isColdLoad = !recoveredScopes.has(sKey);
    const meta = await readMeta();
    if (
      !meta ||
      meta.serverUrl !== scope.serverUrl.trim() ||
      meta.orgId !== scope.orgId.trim() ||
      meta.userId !== scope.userId.trim()
    ) {
      recoveredScopes.add(sKey);
      return [];
    }

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) {
        recoveredScopes.add(sKey);
        return [];
      }
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { items?: unknown }).items)) {
        recoveredScopes.add(sKey);
        return [];
      }
      const items = (parsed as { items: unknown[] }).items
        .map(parseQueuedItem)
        .filter((item): item is QueuedTeamworkCaptureItem => item !== null);
      if (isColdLoad && items.some((item) => item.status === 'syncing')) {
        // Recover interrupted mid-flight sync entries back to 'pending' while preserving their idempotencyKey.
        const recovered = items.map((item) =>
          item.status === 'syncing'
            ? { ...item, status: 'pending' as const, nextRetryAt: null }
            : item,
        );
        const persisted = await saveUnlocked(scope, recovered);
        recoveredScopes.add(sKey);
        return persisted.saved ? persisted.items : recovered;
      }
      recoveredScopes.add(sKey);
      return items;
    } catch {
      recoveredScopes.add(sKey);
      return [];
    }
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    enqueue(scope, input, deps, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug)) {
        return Promise.resolve({ ok: false, reason: 'invalid_scope' });
      }
      return serialize(async () => {
        if (isGuardStale(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        try {
          const current = await loadUnlocked(scope);
          if (current.length >= MAX_OFFLINE_CAPTURE_ITEMS) {
            return { ok: false, reason: 'queue_full' };
          }
          const nowMs = (deps.now ?? (() => Date.now()))();
          const maxTitle = input.kind === 'note' ? MAX_OFFLINE_NOTE_TITLE_LEN : MAX_OFFLINE_TODO_TITLE_LEN;
          const id = createIdempotencyKey(deps.crypto);
          const idempotencyKey = createIdempotencyKey(deps.crypto);
          const dueOn =
            input.kind === 'todo' && typeof input.dueOn === 'string' && DATE_YMD_RE.test(input.dueOn.trim())
              ? input.dueOn.trim()
              : null;
          const item: QueuedTeamworkCaptureItem = {
            id,
            idempotencyKey,
            kind: input.kind,
            title: input.title.trim().slice(0, maxTitle),
            body: (input.body ?? '').slice(0, MAX_OFFLINE_CAPTURE_BODY_LEN),
            dueOn,
            timeZone: isNonEmptyString(input.timeZone) ? input.timeZone.trim() : 'Asia/Ho_Chi_Minh',
            priority: isValidPriority(input.priority) ? input.priority : 4,
            status: 'pending',
            attempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          const nextItems = [item, ...current];
          const persisted = await saveUnlocked(scope, nextItems, guard);
          if (!persisted.saved) {
            return { ok: false, reason: persisted.reason === 'too_large' ? 'too_large' : 'stale_epoch' };
          }
          return { ok: true, item, items: persisted.items };
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
      });
    },

    remove(scope, itemId, guard) {
      return serialize(async () => {
        if (isGuardStale(guard)) return [];
        const current = await loadUnlocked(scope);
        const filtered = current.filter((item) => item.id !== itemId);
        const persisted = await saveUnlocked(scope, filtered, guard);
        return persisted.saved ? persisted.items : current;
      });
    },

    update(scope, updater, guard) {
      return serialize(async () => {
        if (isGuardStale(guard)) return { saved: false, items: [] };
        const current = await loadUnlocked(scope);
        const next = updater(current);
        if (!next.write) {
          return { saved: false, items: current };
        }
        const persisted = await saveUnlocked(scope, next.items, guard);
        return { saved: persisted.saved, items: persisted.saved ? persisted.items : current };
      });
    },

    clearScope(scope) {
      return serialize(async () => {
        const meta = await readMeta();
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          clearEpoch += 1;
          await clearUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(() => clearUnlocked());
    },
  };
}

const activeFlushes = new WeakSet<TeamworkCaptureQueue>();

function isDueForSync(item: QueuedTeamworkCaptureItem, nowMs: number, forceRetry: boolean): boolean {
  if (item.status === 'syncing') return false;
  if (forceRetry) {
    return item.status === 'pending' || (item.status === 'failed' && item.retryable);
  }
  if (item.status !== 'pending') return false;
  if (item.nextRetryAt !== null && item.nextRetryAt > nowMs) return false;
  return true;
}

/**
 * Flushes queued offline quick-capture items to the kernel idempotently in FIFO order (oldest first).
 * Uses `client.notes.todos.create` (with `idempotencyKey` and untainted private ownership) for to-dos
 * and `client.notes.create` (`visibility: 'private'`, with `idempotencyKey`) for notes so reconnect retries
 * never create duplicates.
 */
export async function flushTeamworkCaptureQueue(
  params: FlushTeamworkQueueParams,
): Promise<FlushTeamworkQueueResult> {
  const { queue, scope, client, forceRetry = false, isScopeStillActive, onKernelError } = params;
  const now = params.now ?? (() => Date.now());

  if (activeFlushes.has(queue)) {
    const snapshot = await queue.load(scope);
    return {
      syncedCount: 0,
      syncedTodos: 0,
      syncedNotes: 0,
      remainingCount: snapshot.length,
      stoppedReason: 'busy',
      items: snapshot,
    };
  }

  activeFlushes.add(queue);
  const startEpoch = queue.epoch();
  const guard: QueueWriteGuard = { expectedEpoch: startEpoch, isScopeStillActive };

  const isStale = (): boolean => {
    if (queue.epoch() !== startEpoch) return true;
    if (isScopeStillActive && !isScopeStillActive()) return true;
    return false;
  };

  let syncedCount = 0;
  let syncedTodos = 0;
  let syncedNotes = 0;

  try {
    let current = await queue.load(scope);
    if (isStale()) {
      return {
        syncedCount: 0,
        syncedTodos: 0,
        syncedNotes: 0,
        remainingCount: 0,
        stoppedReason: 'stale',
        items: [],
      };
    }

    // Because activeFlushes enforces single-flight per queue, any item still in 'syncing' here
    // was orphaned by an earlier storage error or interruption; recover it to 'pending' preserving idempotencyKey.
    if (current.some((item) => item.status === 'syncing')) {
      const recovered = await queue.update(
        scope,
        (items) => ({
          write: items.some((i) => i.status === 'syncing'),
          items: items.map((i) =>
            i.status === 'syncing'
              ? { ...i, status: 'pending' as const, nextRetryAt: null, updatedAt: now() }
              : i,
          ),
        }),
        guard,
      );
      if (isStale()) {
        return {
          syncedCount: 0,
          syncedTodos: 0,
          syncedNotes: 0,
          remainingCount: 0,
          stoppedReason: 'stale',
          items: [],
        };
      }
      current = recovered.items;
    }

    const candidates = [...current]
      .reverse()
      .filter((item) => isDueForSync(item, now(), forceRetry));
    if (candidates.length === 0) {
      return {
        syncedCount: 0,
        syncedTodos: 0,
        syncedNotes: 0,
        remainingCount: current.length,
        stoppedReason: current.length === 0 ? 'empty' : 'done',
        items: current,
      };
    }

    for (const candidate of candidates) {
      if (isStale()) {
        return {
          syncedCount,
          syncedTodos,
          syncedNotes,
          remainingCount: 0,
          stoppedReason: 'stale',
          items: [],
        };
      }

      const markSyncing = await queue.update(
        scope,
        (items) => {
          const exists = items.some((i) => i.id === candidate.id);
          if (!exists) return { items, write: false };
          return {
            write: true,
            items: items.map((i) =>
              i.id === candidate.id
                ? { ...i, status: 'syncing' as const, updatedAt: now() }
                : i,
            ),
          };
        },
        guard,
      );
      if (!markSyncing.saved) {
        if (isStale()) {
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: 0,
            stoppedReason: 'stale',
            items: [],
          };
        }
        // Candidate was concurrently removed by the user while flushing: skip and continue.
        current = markSyncing.items;
        continue;
      }
      current = markSyncing.items;

      try {
        if (candidate.kind === 'todo') {
          await client.notes.todos.create({
            title: candidate.title,
            details: candidate.body,
            dueOn: candidate.dueOn,
            dueTime: null,
            timeZone: candidate.timeZone,
            priority: candidate.priority,
            reminder: 'auto',
            idempotencyKey: candidate.idempotencyKey,
          });
        } else {
          await client.notes.create({
            title: candidate.title,
            body: candidate.body,
            tags: [],
            visibility: 'private',
            idempotencyKey: candidate.idempotencyKey,
          });
        }
      } catch (error) {
        if (isStale()) {
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: 0,
            stoppedReason: 'stale',
            items: [],
          };
        }

        const { code, status, message } = readErrorCodeAndStatus(error);
        if (isMfaRequired(error) || isStepUpRequired(error)) {
          onKernelError?.(error);
          const reverted = await queue.update(
            scope,
            (items) => ({
              write: true,
              items: items.map((i) =>
                i.id === candidate.id
                  ? {
                      ...i,
                      status: 'pending' as const,
                      retryable: true,
                      nextRetryAt: now() + MAX_SYNC_BACKOFF_MS,
                      lastErrorCode: code ?? 'MFA_REQUIRED',
                      lastErrorMessage: message || null,
                      updatedAt: now(),
                    }
                  : i,
              ),
            }),
            guard,
          );
          current = reverted.items;
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: current.length,
            stoppedReason: 'mfa',
            items: current,
          };
        }

        if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
          onKernelError?.(error);
          const reverted = await queue.update(
            scope,
            (items) => ({
              write: true,
              items: items.map((i) =>
                i.id === candidate.id
                  ? {
                      ...i,
                      status: 'pending' as const,
                      retryable: true,
                      nextRetryAt: null,
                      lastErrorCode: code ?? 'UNAUTHENTICATED',
                      lastErrorMessage: message || null,
                      updatedAt: now(),
                    }
                  : i,
              ),
            }),
            guard,
          );
          current = reverted.items;
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: current.length,
            stoppedReason: 'auth',
            items: current,
          };
        }

        const isTransient = isLikelyNetworkError(error) || status === 429 || status === 408 || (status !== null && status >= 500);
        if (isTransient) {
          const nextAttempts = candidate.attempts + 1;
          const exhaustedAuto = nextAttempts >= MAX_AUTO_SYNC_ATTEMPTS;
          const nextRetryAt = exhaustedAuto ? null : now() + computeSyncBackoffMs(nextAttempts);
          const updated = await queue.update(
            scope,
            (items) => ({
              write: true,
              items: items.map((i) =>
                i.id === candidate.id
                  ? {
                      ...i,
                      status: exhaustedAuto ? ('failed' as const) : ('pending' as const),
                      attempts: nextAttempts,
                      nextRetryAt,
                      retryable: true,
                      lastErrorCode: code ?? (status ? `HTTP_${status}` : 'NETWORK_ERROR'),
                      lastErrorMessage: message || null,
                      updatedAt: now(),
                    }
                  : i,
              ),
            }),
            guard,
          );
          current = updated.items;
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: current.length,
            stoppedReason: 'offline',
            items: current,
          };
        }

        const isModuleOff = code === 'MODULE_OFF';
        const updated = await queue.update(
          scope,
          (items) => ({
            write: true,
            items: items.map((i) =>
              i.id === candidate.id
                ? {
                    ...i,
                    status: 'failed' as const,
                    attempts: candidate.attempts + 1,
                    nextRetryAt: null,
                    retryable: isModuleOff,
                    lastErrorCode: code ?? (status ? `HTTP_${status}` : 'SYNC_REFUSED'),
                    lastErrorMessage: message || null,
                    updatedAt: now(),
                  }
                : i,
            ),
          }),
          guard,
        );
        current = updated.items;
        if (isModuleOff) {
          return {
            syncedCount,
            syncedTodos,
            syncedNotes,
            remainingCount: current.length,
            stoppedReason: 'module_off',
            items: current,
          };
        }
        continue;
      }

      if (isStale()) {
        return {
          syncedCount,
          syncedTodos,
          syncedNotes,
          remainingCount: 0,
          stoppedReason: 'stale',
          items: [],
        };
      }

      const removed = await queue.update(
        scope,
        (items) => ({
          write: true,
          items: items.filter((i) => i.id !== candidate.id),
        }),
        guard,
      );
      current = removed.items;
      syncedCount += 1;
      if (candidate.kind === 'todo') {
        syncedTodos += 1;
      } else {
        syncedNotes += 1;
      }
    }

    return {
      syncedCount,
      syncedTodos,
      syncedNotes,
      remainingCount: current.length,
      stoppedReason: 'done',
      items: current,
    };
  } finally {
    activeFlushes.delete(queue);
  }
}
