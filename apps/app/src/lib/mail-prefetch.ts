// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-2 thread detail prefetch helpers for Ludy Mail (#14292).
// Strictly limited to read-only `mail.threadGet` structured metadata/text payloads matching
// MailPage (`orpc.mail.threadGet.queryOptions({ input: { threadId } })`).
// Never prefetches HTML preview tickets (`/api/mail/message-preview`), remote images,
// external trackers, or attachment bodies/downloads.
import { hashKey, type FetchQueryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { getCacheEpoch } from './cache-epoch.ts';
import {
  createHoverPrefetchScheduler,
  type HoverPrefetchScheduler,
} from './messenger-prefetch.ts';
import {
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  isSaveDataEnabled,
} from './route-prefetch.ts';

export { createHoverPrefetchScheduler, type HoverPrefetchScheduler };

export const MAIL_IDLE_WARM_MAX = 2;
export const MAIL_IDLE_WARM_FALLBACK_MS = 300;
export const MAIL_IDLE_WARM_TIMEOUT_MS = 1_500;
export const MAIL_PREFETCH_TTL_MS = ROUTE_PREFETCH_MIN_STALE_TIME_MS;
export const MAIL_PREFETCH_MAX_ENTRIES = 20;

const MAIL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOW_EFFECTIVE_TYPES: ReadonlySet<string> = new Set(['slow-2g', '2g']);

interface NavigatorNetworkInfo {
  saveData?: boolean | undefined;
  effectiveType?: string | undefined;
}

type NavigatorWithNetworkInfo = Navigator & {
  connection?: NavigatorNetworkInfo | undefined;
};

export function shouldSkipMailPrefetchForConnection(): boolean {
  if (isSaveDataEnabled()) return true;
  if (typeof navigator === 'undefined') return false;
  const effectiveType = (navigator as NavigatorWithNetworkInfo).connection?.effectiveType;
  return typeof effectiveType === 'string' && SLOW_EFFECTIVE_TYPES.has(effectiveType.toLowerCase());
}

export function normalizeMailUuid(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || !MAIL_UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function defaultMailThreadGetInput(threadId: string): { threadId: string } {
  return { threadId: threadId.trim().toLowerCase() };
}

export function mailThreadHoverKey(
  mailboxId: string | null | undefined,
  threadId: string | null | undefined,
): string | null {
  const normMailbox = normalizeMailUuid(mailboxId);
  const normThread = normalizeMailUuid(threadId);
  if (!normMailbox || !normThread) return null;
  return `mail:${normMailbox}:${normThread}`;
}

export interface MailThreadPrefetchScope {
  readonly orgId: string;
  readonly userId?: string | null | undefined;
  readonly mailboxId: string;
  readonly threadId: string;
  readonly sessionEpoch?: number | undefined;
}

function normalizeOrgScope(orgId: string | null | undefined): string {
  return typeof orgId === 'string' ? orgId.trim() : '';
}

function normalizeUserScope(userId: string | null | undefined): string {
  return typeof userId === 'string' ? userId.trim() : '';
}

function normalizeEpochScope(epoch: number | undefined): number {
  return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : 0;
}

export function mailThreadScopeKey(scope: MailThreadPrefetchScope): string {
  return JSON.stringify([
    normalizeOrgScope(scope.orgId),
    normalizeUserScope(scope.userId),
    normalizeEpochScope(scope.sessionEpoch),
    scope.mailboxId.trim().toLowerCase(),
    scope.threadId.trim().toLowerCase(),
  ]);
}

function parseNormalizedScope(scope: MailThreadPrefetchScope): {
  orgId: string;
  userId: string;
  mailboxId: string;
  threadId: string;
  sessionEpoch: number;
  key: string;
} | null {
  const orgId = normalizeOrgScope(scope.orgId);
  const mailboxId = normalizeMailUuid(scope.mailboxId);
  const threadId = normalizeMailUuid(scope.threadId);
  if (!orgId || !mailboxId || !threadId) return null;
  const userId = normalizeUserScope(scope.userId);
  const sessionEpoch = normalizeEpochScope(scope.sessionEpoch);
  const key = mailThreadScopeKey({ orgId, userId, mailboxId, threadId, sessionEpoch });
  return { orgId, userId, mailboxId, threadId, sessionEpoch, key };
}

interface ScopedCacheEntry<TValue> {
  readonly orgId: string;
  readonly userId: string;
  readonly mailboxId: string;
  readonly threadId: string;
  readonly sessionEpoch: number;
  readonly value: TValue;
  readonly expiresAt: number;
}

interface ScopedInFlightEntry<TValue> {
  readonly orgId: string;
  readonly userId: string;
  readonly mailboxId: string;
  readonly threadId: string;
  readonly sessionEpoch: number;
  readonly controller: AbortController;
  readonly token: number;
  readonly promise: Promise<TValue | undefined>;
}

export interface MailThreadPrefetchCacheOptions {
  readonly maxEntries?: number | undefined;
  readonly ttlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface MailThreadPrefetchCache<TValue = unknown> {
  get: (scope: MailThreadPrefetchScope) => TValue | undefined;
  has: (scope: MailThreadPrefetchScope) => boolean;
  set: (scope: MailThreadPrefetchScope, value: TValue) => void;
  getOrFetch: (
    scope: MailThreadPrefetchScope,
    fetcher: (signal: AbortSignal) => Promise<TValue>,
  ) => Promise<TValue | undefined>;
  abort: (scope: MailThreadPrefetchScope) => boolean;
  invalidateThread: (orgId: string, mailboxId: string, threadId: string, userId?: string | null) => void;
  invalidateMailbox: (orgId: string, mailboxId: string, userId?: string | null) => void;
  invalidateOrg: (orgId: string) => void;
  invalidateUser: (userId: string) => void;
  invalidateAll: () => void;
  size: () => number;
  inFlightCount: () => number;
}

export function createMailThreadPrefetchCache<TValue = unknown>(
  options: MailThreadPrefetchCacheOptions = {},
): MailThreadPrefetchCache<TValue> {
  const maxEntries = Math.max(1, options.maxEntries ?? MAIL_PREFETCH_MAX_ENTRIES);
  const ttlMs = Math.max(0, options.ttlMs ?? MAIL_PREFETCH_TTL_MS);
  const now = options.now ?? Date.now;

  const entries = new Map<string, ScopedCacheEntry<TValue>>();
  const inFlight = new Map<string, ScopedInFlightEntry<TValue>>();
  const keyVersions = new Map<string, number>();
  let globalEpoch = 0;
  let nextToken = 1;

  const bumpKeyVersion = (key: string) => {
    keyVersions.set(key, (keyVersions.get(key) ?? 0) + 1);
  };

  const pruneExpired = (nowMs: number) => {
    for (const [key, entry] of entries) {
      if (nowMs >= entry.expiresAt) {
        entries.delete(key);
      }
    }
  };

  const evictOverflow = () => {
    while (entries.size > maxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
  };

  const deleteByPredicate = (
    matches: (entry: {
      orgId: string;
      userId: string;
      mailboxId: string;
      threadId: string;
      sessionEpoch: number;
    }) => boolean,
  ) => {
    for (const [key, entry] of entries) {
      if (matches(entry)) {
        entries.delete(key);
        bumpKeyVersion(key);
      }
    }
    for (const [key, flight] of inFlight) {
      if (matches(flight)) {
        inFlight.delete(key);
        bumpKeyVersion(key);
        flight.controller.abort();
      }
    }
  };

  const get = (scope: MailThreadPrefetchScope): TValue | undefined => {
    const norm = parseNormalizedScope(scope);
    if (!norm) return undefined;
    const entry = entries.get(norm.key);
    if (!entry) return undefined;
    if (now() >= entry.expiresAt) {
      entries.delete(norm.key);
      return undefined;
    }
    // Refresh LRU recency.
    entries.delete(norm.key);
    entries.set(norm.key, entry);
    return entry.value;
  };

  const has = (scope: MailThreadPrefetchScope): boolean => {
    const norm = parseNormalizedScope(scope);
    if (!norm) return false;
    const entry = entries.get(norm.key);
    if (!entry) return false;
    if (now() >= entry.expiresAt) {
      entries.delete(norm.key);
      return false;
    }
    return true;
  };

  const set = (scope: MailThreadPrefetchScope, value: TValue): void => {
    const norm = parseNormalizedScope(scope);
    if (!norm || ttlMs <= 0) return;
    const nowMs = now();
    pruneExpired(nowMs);
    entries.delete(norm.key);
    entries.set(norm.key, {
      orgId: norm.orgId,
      userId: norm.userId,
      mailboxId: norm.mailboxId,
      threadId: norm.threadId,
      sessionEpoch: norm.sessionEpoch,
      value,
      expiresAt: nowMs + ttlMs,
    });
    evictOverflow();
  };

  const getOrFetch = (
    scope: MailThreadPrefetchScope,
    fetcher: (signal: AbortSignal) => Promise<TValue>,
  ): Promise<TValue | undefined> => {
    const norm = parseNormalizedScope(scope);
    if (!norm) return Promise.resolve(undefined);

    const cached = get(scope);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    const existing = inFlight.get(norm.key);
    if (existing) {
      return existing.promise;
    }

    const startEpoch = globalEpoch;
    const startVersion = keyVersions.get(norm.key) ?? 0;
    const token = nextToken++;
    const controller = new AbortController();

    const promise = (async (): Promise<TValue | undefined> => {
      try {
        const value = await fetcher(controller.signal);
        if (
          controller.signal.aborted ||
          globalEpoch !== startEpoch ||
          (keyVersions.get(norm.key) ?? 0) !== startVersion
        ) {
          return undefined;
        }
        set(scope, value);
        return value;
      } catch {
        // Opportunistic prefetch must never surface unhandled rejections.
        return undefined;
      } finally {
        const current = inFlight.get(norm.key);
        if (current && current.token === token) {
          inFlight.delete(norm.key);
        }
      }
    })();

    inFlight.set(norm.key, {
      orgId: norm.orgId,
      userId: norm.userId,
      mailboxId: norm.mailboxId,
      threadId: norm.threadId,
      sessionEpoch: norm.sessionEpoch,
      controller,
      token,
      promise,
    });
    return promise;
  };

  const abort = (scope: MailThreadPrefetchScope): boolean => {
    const norm = parseNormalizedScope(scope);
    if (!norm) return false;
    const flight = inFlight.get(norm.key);
    if (!flight) return false;
    inFlight.delete(norm.key);
    bumpKeyVersion(norm.key);
    flight.controller.abort();
    return true;
  };

  const invalidateThread = (
    orgId: string,
    mailboxId: string,
    threadId: string,
    userId?: string | null,
  ): void => {
    const normOrg = normalizeOrgScope(orgId);
    const normMailbox = normalizeMailUuid(mailboxId);
    const normThread = normalizeMailUuid(threadId);
    if (!normOrg || !normMailbox || !normThread) return;
    const filterUser = userId === undefined ? undefined : normalizeUserScope(userId);
    deleteByPredicate(
      (entry) =>
        entry.orgId === normOrg &&
        entry.mailboxId === normMailbox &&
        entry.threadId === normThread &&
        (filterUser === undefined || entry.userId === filterUser),
    );
  };

  const invalidateMailbox = (
    orgId: string,
    mailboxId: string,
    userId?: string | null,
  ): void => {
    const normOrg = normalizeOrgScope(orgId);
    const normMailbox = normalizeMailUuid(mailboxId);
    if (!normOrg || !normMailbox) return;
    const filterUser = userId === undefined ? undefined : normalizeUserScope(userId);
    deleteByPredicate(
      (entry) =>
        entry.orgId === normOrg &&
        entry.mailboxId === normMailbox &&
        (filterUser === undefined || entry.userId === filterUser),
    );
  };

  const invalidateOrg = (orgId: string): void => {
    const normOrg = normalizeOrgScope(orgId);
    if (!normOrg) return;
    deleteByPredicate((entry) => entry.orgId === normOrg);
  };

  const invalidateUser = (userId: string): void => {
    const normUser = normalizeUserScope(userId);
    deleteByPredicate((entry) => entry.userId === normUser);
  };

  const invalidateAll = (): void => {
    globalEpoch += 1;
    entries.clear();
    keyVersions.clear();
    const flights = Array.from(inFlight.values());
    inFlight.clear();
    for (const flight of flights) {
      flight.controller.abort();
    }
  };

  return {
    get,
    has,
    set,
    getOrFetch,
    abort,
    invalidateThread,
    invalidateMailbox,
    invalidateOrg,
    invalidateUser,
    invalidateAll,
    size: () => {
      pruneExpired(now());
      return entries.size;
    },
    inFlightCount: () => inFlight.size,
  };
}

// Per-QueryClient registry bridging strict (orgId, userId, epoch, mailboxId, threadId) LRU + AbortController
// tracking with TanStack Query's live `mail.threadGet` cache entries.
interface RegistryLruMeta {
  readonly scopeKey: string;
  readonly orgSlug: string;
  readonly userId: string;
  readonly mailboxId: string;
  readonly threadId: string;
  readonly epoch: number;
  readonly queryKey: QueryKey;
  readonly queryHash: string;
  readonly expiresAt: number;
}

interface RegistryInFlightMeta {
  readonly scopeKey: string;
  readonly orgSlug: string;
  readonly userId: string;
  readonly mailboxId: string;
  readonly threadId: string;
  readonly epoch: number;
  readonly controller: AbortController;
  readonly token: number;
  readonly queryKey: QueryKey;
  readonly queryHash: string;
}

interface ClientPrefetchState {
  epoch: number;
  nextToken: number;
  lru: Map<string, RegistryLruMeta>;
  byThreadId: Map<string, RegistryLruMeta>;
  inFlight: Map<string, RegistryInFlightMeta>;
}

const activeClients = new Map<QueryClient, ClientPrefetchState>();

function getOrCreateClientState(queryClient: QueryClient): ClientPrefetchState {
  const currentEpoch = getCacheEpoch(queryClient);
  let state = activeClients.get(queryClient);
  if (!state) {
    state = {
      epoch: currentEpoch,
      nextToken: 1,
      lru: new Map(),
      byThreadId: new Map(),
      inFlight: new Map(),
    };
    activeClients.set(queryClient, state);
    return state;
  }
  if (state.epoch !== currentEpoch) {
    clearClientState(state);
    state.epoch = currentEpoch;
  }
  return state;
}

function clearClientState(state: ClientPrefetchState): void {
  state.lru.clear();
  state.byThreadId.clear();
  const flights = Array.from(state.inFlight.values());
  state.inFlight.clear();
  for (const flight of flights) {
    flight.controller.abort();
  }
}

function deleteRegistryEntry(
  queryClient: QueryClient,
  state: ClientPrefetchState,
  matches: (entry: {
    orgSlug: string;
    userId: string;
    mailboxId: string;
    threadId: string;
  }) => boolean,
  options?: { removeUnobserved?: boolean },
): void {
  const cache =
    typeof queryClient.getQueryCache === 'function' ? queryClient.getQueryCache() : undefined;
  for (const [scopeKey, meta] of state.lru) {
    if (!matches(meta)) continue;
    state.lru.delete(scopeKey);
    if (state.byThreadId.get(meta.threadId)?.scopeKey === scopeKey) {
      state.byThreadId.delete(meta.threadId);
    }
    let removed = false;
    if (options?.removeUnobserved && cache && typeof cache.get === 'function') {
      const q = cache.get(meta.queryHash);
      if (q && typeof q.getObserversCount === 'function' && q.getObserversCount() === 0) {
        queryClient.removeQueries({ queryKey: meta.queryKey, exact: true });
        removed = true;
      }
    }
    if (!removed && typeof queryClient.invalidateQueries === 'function') {
      void queryClient.invalidateQueries({
        queryKey: meta.queryKey,
        exact: true,
        refetchType: 'none',
      });
    }
  }
  for (const [scopeKey, flight] of state.inFlight) {
    if (!matches(flight)) continue;
    state.inFlight.delete(scopeKey);
    flight.controller.abort();
  }
}

function pruneAndEvictRegistry(
  queryClient: QueryClient,
  state: ClientPrefetchState,
  nowMs: number,
  maxEntries: number,
): void {
  const cache =
    typeof queryClient.getQueryCache === 'function' ? queryClient.getQueryCache() : undefined;
  for (const [scopeKey, meta] of state.lru) {
    if (nowMs >= meta.expiresAt) {
      state.lru.delete(scopeKey);
      if (state.byThreadId.get(meta.threadId)?.scopeKey === scopeKey) {
        state.byThreadId.delete(meta.threadId);
      }
    }
  }
  while (state.lru.size > maxEntries) {
    const oldestKey = state.lru.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = state.lru.get(oldestKey);
    state.lru.delete(oldestKey);
    if (oldest) {
      if (state.byThreadId.get(oldest.threadId)?.scopeKey === oldestKey) {
        state.byThreadId.delete(oldest.threadId);
      }
      if (cache && typeof cache.get === 'function') {
        const q = cache.get(oldest.queryHash);
        if (q && typeof q.getObserversCount === 'function' && q.getObserversCount() === 0) {
          queryClient.removeQueries({ queryKey: oldest.queryKey, exact: true });
        }
      }
    }
  }
}

export function invalidateMailPrefetchThread(
  queryClient: QueryClient,
  orgSlug: string,
  mailboxId: string,
  threadId: string,
): void {
  const state = activeClients.get(queryClient);
  if (!state) return;
  const normOrg = normalizeOrgScope(orgSlug);
  const normMailbox = normalizeMailUuid(mailboxId);
  const normThread = normalizeMailUuid(threadId);
  if (!normOrg || !normMailbox || !normThread) return;
  deleteRegistryEntry(
    queryClient,
    state,
    (entry) =>
      entry.orgSlug === normOrg &&
      entry.mailboxId === normMailbox &&
      entry.threadId === normThread,
  );
}

export function invalidateMailPrefetchMailbox(
  queryClient: QueryClient,
  orgSlug: string | null | undefined,
  mailboxId: string | null | undefined,
): void {
  const state = activeClients.get(queryClient);
  if (!state) return;
  const normOrg = normalizeOrgScope(orgSlug);
  const normMailbox = normalizeMailUuid(mailboxId);
  if (!normOrg) return;
  if (!normMailbox) {
    invalidateMailPrefetchOrg(queryClient, normOrg);
    return;
  }
  deleteRegistryEntry(
    queryClient,
    state,
    (entry) => entry.orgSlug === normOrg && entry.mailboxId === normMailbox,
  );
}

export function invalidateMailPrefetchOrg(
  queryClient: QueryClient,
  orgSlug: string | null | undefined,
): void {
  const state = activeClients.get(queryClient);
  if (!state) return;
  const normOrg = normalizeOrgScope(orgSlug);
  if (!normOrg) return;
  deleteRegistryEntry(queryClient, state, (entry) => entry.orgSlug === normOrg, {
    removeUnobserved: true,
  });
}

export function invalidateAllMailPrefetch(queryClient?: QueryClient): void {
  if (queryClient) {
    const state = activeClients.get(queryClient);
    if (!state) return;
    clearClientState(state);
    activeClients.delete(queryClient);
    return;
  }
  for (const state of activeClients.values()) {
    clearClientState(state);
  }
  activeClients.clear();
}

export interface MailStreamEventLike {
  readonly type: string;
  readonly mailboxId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
}

/**
 * Invalidate prefetched Mail thread entries for a realtime `mail.*` SSE event.
 * Non-mail events are ignored.
 */
export function invalidateMailPrefetchForEvent(
  queryClient: QueryClient,
  orgSlug: string | null | undefined,
  event: MailStreamEventLike,
): boolean {
  if (!event || typeof event.type !== 'string' || !event.type.startsWith('mail.')) return false;
  const normOrg = normalizeOrgScope(orgSlug);
  if (!normOrg) return false;
  const normMailbox = normalizeMailUuid(event.mailboxId);
  const normThread = normalizeMailUuid(event.threadId);
  if (normMailbox && normThread) {
    invalidateMailPrefetchThread(queryClient, normOrg, normMailbox, normThread);
    return true;
  }
  if (normMailbox) {
    invalidateMailPrefetchMailbox(queryClient, normOrg, normMailbox);
    return true;
  }
  invalidateMailPrefetchOrg(queryClient, normOrg);
  return true;
}

export interface MailThreadWarmCandidate {
  readonly id: string;
  readonly mailboxId: string;
  readonly unreadCount?: number | undefined;
  readonly isFlagged?: boolean | undefined;
  readonly isImportant?: boolean | undefined;
  readonly messageCount?: number | undefined;
  readonly lastMessageAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

export interface MailThreadWarmTarget {
  readonly threadId: string;
  readonly mailboxId: string;
  readonly unreadCount: number | undefined;
  readonly isFlagged: boolean | undefined;
  readonly isImportant: boolean | undefined;
  readonly messageCount: number | undefined;
  readonly lastMessageAt: string | undefined;
  readonly updatedAt: string | undefined;
}

export function selectIdleWarmMailTargets(
  items: ReadonlyArray<MailThreadWarmCandidate>,
  activeThreadId: string | null | undefined,
  maxCount = MAIL_IDLE_WARM_MAX,
): MailThreadWarmTarget[] {
  if (maxCount <= 0) return [];
  const normActive = normalizeMailUuid(activeThreadId);
  const selected: MailThreadWarmTarget[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item) continue;
    const threadId = normalizeMailUuid(item.id);
    const mailboxId = normalizeMailUuid(item.mailboxId);
    if (!threadId || !mailboxId) continue;
    if (normActive && threadId === normActive) continue;
    const dedupeKey = `${mailboxId}:${threadId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    selected.push({
      threadId,
      mailboxId,
      unreadCount: typeof item.unreadCount === 'number' ? item.unreadCount : undefined,
      isFlagged: typeof item.isFlagged === 'boolean' ? item.isFlagged : undefined,
      isImportant: typeof item.isImportant === 'boolean' ? item.isImportant : undefined,
      messageCount: typeof item.messageCount === 'number' ? item.messageCount : undefined,
      lastMessageAt: typeof item.lastMessageAt === 'string' ? item.lastMessageAt : undefined,
      updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : undefined,
    });
    if (selected.length >= maxCount) break;
  }

  return selected;
}

function combineAbortSignals(
  primary: AbortSignal,
  secondary?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!secondary) {
    return { signal: primary, cleanup: () => undefined };
  }
  const combined = new AbortController();
  const onAbort = () => {
    combined.abort();
  };
  if (primary.aborted || secondary.aborted) {
    combined.abort();
    return { signal: combined.signal, cleanup: () => undefined };
  }
  primary.addEventListener('abort', onAbort, { once: true });
  secondary.addEventListener('abort', onAbort, { once: true });
  return {
    signal: combined.signal,
    cleanup: () => {
      primary.removeEventListener('abort', onAbort);
      secondary.removeEventListener('abort', onAbort);
    },
  };
}

function hasCachedThreadMetadataMismatch(
  data: unknown,
  target: MailThreadWarmTarget,
): boolean {
  if (!data || typeof data !== 'object') return false;
  const thread = (data as { thread?: unknown }).thread;
  if (!thread || typeof thread !== 'object') return false;
  const cached = thread as {
    mailboxId?: unknown;
    unreadCount?: unknown;
    isFlagged?: unknown;
    isImportant?: unknown;
    messageCount?: unknown;
    lastMessageAt?: unknown;
    updatedAt?: unknown;
  };
  if (
    typeof cached.mailboxId === 'string' &&
    cached.mailboxId.trim().toLowerCase() !== target.mailboxId
  ) {
    return true;
  }
  if (
    target.unreadCount !== undefined &&
    typeof cached.unreadCount === 'number' &&
    cached.unreadCount !== target.unreadCount
  ) {
    return true;
  }
  if (
    target.isFlagged !== undefined &&
    typeof cached.isFlagged === 'boolean' &&
    cached.isFlagged !== target.isFlagged
  ) {
    return true;
  }
  if (
    target.isImportant !== undefined &&
    typeof cached.isImportant === 'boolean' &&
    cached.isImportant !== target.isImportant
  ) {
    return true;
  }
  if (
    target.messageCount !== undefined &&
    typeof cached.messageCount === 'number' &&
    cached.messageCount !== target.messageCount
  ) {
    return true;
  }
  if (
    target.lastMessageAt !== undefined &&
    typeof cached.lastMessageAt === 'string' &&
    cached.lastMessageAt !== target.lastMessageAt
  ) {
    return true;
  }
  if (
    target.updatedAt !== undefined &&
    typeof cached.updatedAt === 'string' &&
    cached.updatedAt !== target.updatedAt
  ) {
    return true;
  }
  return false;
}

export interface PrefetchMailThreadDeps<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  userId?: string | null | undefined;
  mailboxId: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getQueryOptions: (
    threadId: string,
  ) => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  isSkipConnection?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isCancelled?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  maxEntries?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchMailThread<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchMailThreadDeps<TQueryFnData, TError, TData, TQueryKey>,
  target: MailThreadWarmTarget,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = normalizeOrgScope(deps.orgSlug);
  if (!orgSlug) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (deps.isCancelled?.()) return;

  const mailboxId = normalizeMailUuid(deps.mailboxId);
  const targetMailboxId = normalizeMailUuid(target.mailboxId);
  const threadId = normalizeMailUuid(target.threadId);
  if (!mailboxId || !targetMailboxId || !threadId) return;
  if (mailboxId !== targetMailboxId) return;

  const checkVisible = deps.isVisible ?? defaultIsVisible;
  if (!checkVisible()) return;
  const checkSkipConnection = deps.isSkipConnection ?? shouldSkipMailPrefetchForConnection;
  if (checkSkipConnection()) return;

  const clientState = getOrCreateClientState(deps.queryClient);
  const originEpoch = deps.getEpoch ? deps.getEpoch() : getCacheEpoch(deps.queryClient);
  const userId = normalizeUserScope(deps.userId);
  const scopeKey = mailThreadScopeKey({
    orgId: orgSlug,
    userId,
    mailboxId,
    threadId,
    sessionEpoch: originEpoch,
  });

  if (clientState.inFlight.has(scopeKey)) return;

  let options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  try {
    options = deps.getQueryOptions(threadId);
  } catch {
    return;
  }

  const queryKey = options.queryKey;
  const queryHash = hashKey(queryKey);
  const existingStaleTime =
    typeof deps.staleTime === 'number' && Number.isFinite(deps.staleTime)
      ? deps.staleTime
      : typeof options.staleTime === 'number' && Number.isFinite(options.staleTime)
        ? options.staleTime
        : 0;
  const staleTime = Math.max(existingStaleTime, MAIL_PREFETCH_TTL_MS);
  const maxEntries = Math.max(1, deps.maxEntries ?? MAIL_PREFETCH_MAX_ENTRIES);
  const nowMs = (deps.now ?? Date.now)();

  const priorScopeMeta = clientState.byThreadId.get(threadId);
  const crossScopeCached =
    priorScopeMeta !== undefined &&
    (priorScopeMeta.orgSlug !== orgSlug ||
      priorScopeMeta.userId !== userId ||
      priorScopeMeta.mailboxId !== mailboxId ||
      priorScopeMeta.epoch !== originEpoch);

  const state =
    typeof deps.queryClient.getQueryState === 'function'
      ? deps.queryClient.getQueryState<TQueryFnData, TError>(queryKey)
      : undefined;

  const metadataMismatch =
    state?.status === 'success' &&
    state.data !== undefined &&
    hasCachedThreadMetadataMismatch(state.data, target);

  if (state?.fetchStatus === 'fetching' && !crossScopeCached) return;

  if (
    !crossScopeCached &&
    !metadataMismatch &&
    state?.status === 'success' &&
    !state.isInvalidated &&
    state.data !== undefined &&
    nowMs - state.dataUpdatedAt < staleTime
  ) {
    // Refresh LRU recency for cache hit within the same scope.
    const existingMeta = clientState.lru.get(scopeKey);
    if (existingMeta) {
      clientState.lru.delete(scopeKey);
      clientState.lru.set(scopeKey, existingMeta);
    }
    return;
  }

  // TanStack Query v5 unconditionally sets `isInvalidated: true` on `case 'error'`,
  // so gate opportunistic error retries solely on `errorUpdatedAt` within `staleTime`.
  if (
    !crossScopeCached &&
    state?.status === 'error' &&
    state.errorUpdatedAt > 0 &&
    nowMs - state.errorUpdatedAt < staleTime
  ) {
    return;
  }

  if (crossScopeCached || metadataMismatch) {
    try {
      await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
    }
    if (
      deps.isCancelled?.() ||
      orgSlug !== deps.getCurrentOrg() ||
      (deps.getEpoch ? deps.getEpoch() : getCacheEpoch(deps.queryClient)) !== originEpoch ||
      !checkVisible() ||
      checkSkipConnection()
    ) {
      return;
    }
  }

  const cache =
    typeof deps.queryClient.getQueryCache === 'function'
      ? deps.queryClient.getQueryCache()
      : undefined;
  const queryBefore =
    cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
  const wasInvalidated = Boolean(queryBefore?.state.isInvalidated);
  let invalidatedDuringFetch = false;
  let fetchSucceeded = false;
  let queryAfterIsInvalidated = false;

  const unsubscribe =
    cache && typeof cache.subscribe === 'function'
      ? cache.subscribe((event) => {
          if (
            event.type === 'updated' &&
            event.action.type === 'invalidate' &&
            event.query.queryHash === queryHash
          ) {
            invalidatedDuringFetch = true;
          }
        })
      : undefined;

  const controller = new AbortController();
  const token = clientState.nextToken++;
  clientState.inFlight.set(scopeKey, {
    scopeKey,
    orgSlug,
    userId,
    mailboxId,
    threadId,
    epoch: originEpoch,
    controller,
    token,
    queryKey,
    queryHash,
  });

  try {
    const defaultRetry =
      typeof deps.queryClient.getDefaultOptions === 'function'
        ? deps.queryClient.getDefaultOptions().queries?.retry
        : undefined;
    const baseRetry = options.retry ?? defaultRetry;
    // Skip retries while opportunistic (0 observers), but honor the client/query retry policy
    // if a user opens the thread and joins this in-flight fetch before it fails.
    const retry = (failureCount: number, error: TError): boolean => {
      if (controller.signal.aborted) return false;
      const current =
        cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
      if (
        !current ||
        typeof current.getObserversCount !== 'function' ||
        current.getObserversCount() === 0
      ) {
        return false;
      }
      if (baseRetry === false) return false;
      if (baseRetry === true) return true;
      if (typeof baseRetry === 'function') {
        return Boolean((baseRetry as (count: number, err: unknown) => boolean)(failureCount, error));
      }
      if (typeof baseRetry === 'number') return failureCount < baseRetry;
      return failureCount < 3;
    };

    const originalQueryFn = options.queryFn;
    const wrappedQueryFn: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>['queryFn'] =
      typeof originalQueryFn === 'function'
        ? async (ctx) => {
            const { signal: combinedSignal, cleanup } = combineAbortSignals(
              controller.signal,
              ctx.signal,
            );
            try {
              return await originalQueryFn({ ...ctx, signal: combinedSignal });
            } finally {
              cleanup();
            }
          }
        : originalQueryFn;

    const prefetchPromise = deps.queryClient.prefetchQuery({
      ...options,
      ...(wrappedQueryFn !== undefined ? { queryFn: wrappedQueryFn } : {}),
      staleTime,
      retry,
    });
    // In query-core, Query.invalidate() is a no-op when state.isInvalidated is already true.
    // Clear the flag immediately once our fetch starts so any mid-flight invalidation still dispatches.
    const activeQuery =
      cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
    if (
      activeQuery &&
      activeQuery.state.fetchStatus === 'fetching' &&
      activeQuery.state.isInvalidated &&
      typeof activeQuery.setState === 'function'
    ) {
      activeQuery.setState({ isInvalidated: false });
    }
    await prefetchPromise;
    const queryAfter =
      cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
    fetchSucceeded = queryAfter ? queryAfter.state.status === 'success' : true;
    queryAfterIsInvalidated = Boolean(queryAfter?.state.isInvalidated);
  } catch {
    // Opportunistic prefetch must never break navigation or surface unhandled rejections.
  } finally {
    unsubscribe?.();
    const currentFlight = clientState.inFlight.get(scopeKey);
    if (currentFlight && currentFlight.token === token) {
      clientState.inFlight.delete(scopeKey);
    }
  }

  const sameOrg = orgSlug === deps.getCurrentOrg();
  const currentEpochNow = deps.getEpoch ? deps.getEpoch() : getCacheEpoch(deps.queryClient);
  const sameEpoch = currentEpochNow === originEpoch;

  if (sameOrg && sameEpoch && !controller.signal.aborted) {
    if (fetchSucceeded && !invalidatedDuringFetch && !queryAfterIsInvalidated) {
      const doneMs = (deps.now ?? Date.now)();
      const meta: RegistryLruMeta = {
        scopeKey,
        orgSlug,
        userId,
        mailboxId,
        threadId,
        epoch: originEpoch,
        queryKey,
        queryHash,
        expiresAt: doneMs + staleTime,
      };
      clientState.lru.delete(scopeKey);
      clientState.lru.set(scopeKey, meta);
      clientState.byThreadId.set(threadId, meta);
      pruneAndEvictRegistry(deps.queryClient, clientState, doneMs, maxEntries);
    } else {
      try {
        if (invalidatedDuringFetch) {
          await deps.queryClient.invalidateQueries({ queryKey, exact: true });
        } else if (wasInvalidated && !fetchSucceeded && !queryAfterIsInvalidated) {
          await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
        }
      } catch {
        // Opportunistic prefetch must never break navigation or surface unhandled rejections.
      }
    }
  } else if (sameOrg && sameEpoch && controller.signal.aborted) {
    const hasNewerFlight = Array.from(clientState.inFlight.values()).some(
      (flight) => flight.queryHash === queryHash,
    );
    const hasNewerEntry = clientState.byThreadId.get(threadId)?.queryHash === queryHash;
    if (!hasNewerFlight && !hasNewerEntry) {
      try {
        await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      } catch {
        // Opportunistic prefetch must never break navigation or surface unhandled rejections.
      }
    }
  }
}

export interface IdleMailWarmHandle {
  cancel: () => void;
}

export interface ScheduleIdleMailWarmOptions {
  targets: readonly MailThreadWarmTarget[];
  onWarm: (target: MailThreadWarmTarget) => Promise<void> | void;
  isCancelled?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isSkipConnection?: (() => boolean) | undefined;
  timeoutMs?: number | undefined;
  fallbackMs?: number | undefined;
}

type IdleCallbackWindow = Omit<Window, 'requestIdleCallback' | 'cancelIdleCallback'> & {
  requestIdleCallback?: ((callback: () => void, options?: { timeout: number }) => number) | undefined;
  cancelIdleCallback?: ((handle: number) => void) | undefined;
};

export function scheduleIdleMailWarm(
  options: ScheduleIdleMailWarmOptions,
): IdleMailWarmHandle {
  if (typeof window === 'undefined' || options.targets.length === 0) {
    return { cancel: () => undefined };
  }

  const checkVisible = options.isVisible ?? defaultIsVisible;
  const checkSkipConnection = options.isSkipConnection ?? shouldSkipMailPrefetchForConnection;
  if (!checkVisible() || checkSkipConnection()) {
    return { cancel: () => undefined };
  }

  const checkCancelled = options.isCancelled;
  const timeoutMs = options.timeoutMs ?? MAIL_IDLE_WARM_TIMEOUT_MS;
  const fallbackMs = options.fallbackMs ?? MAIL_IDLE_WARM_FALLBACK_MS;
  const targets = options.targets.slice(0, MAIL_IDLE_WARM_MAX);
  const idleWin = window as IdleCallbackWindow;

  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const runWarm = async () => {
    for (const target of targets) {
      if (cancelled || checkCancelled?.()) return;
      if (!checkVisible() || checkSkipConnection()) return;
      try {
        await options.onWarm(target);
      } catch {
        // Opportunistic idle warming must never surface unhandled rejections.
      }
    }
  };

  if (typeof idleWin.requestIdleCallback === 'function') {
    idleHandle = idleWin.requestIdleCallback(
      () => {
        idleHandle = null;
        void runWarm();
      },
      { timeout: timeoutMs },
    );
  } else {
    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      void runWarm();
    }, fallbackMs);
  }

  return {
    cancel: () => {
      cancelled = true;
      if (idleHandle !== null && typeof idleWin.cancelIdleCallback === 'function') {
        idleWin.cancelIdleCallback(idleHandle);
        idleHandle = null;
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    },
  };
}
