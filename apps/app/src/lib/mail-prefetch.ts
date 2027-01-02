// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-2 thread detail prefetch helpers for Ludy Mail (#14292).
// Strictly limited to read-only `mail.threadGet` structured metadata/text payloads matching
// MailPage (`orpc.mail.threadGet.queryOptions({ input: { threadId } })`).
// Never prefetches HTML preview tickets (`/api/mail/message-preview`), remote images,
// external trackers, or attachment bodies/downloads.
import {
  hashKey,
  type FetchQueryOptions,
  type Query,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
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

// Per-QueryClient registry bridging strict (orgSlug, userId, epoch, mailboxId, threadId) LRU,
// error backoff, and cancellation tracking with TanStack Query's live `mail.threadGet` cache.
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
  readonly dataUpdatedAt: number;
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
  cancelled: boolean;
}

interface ClientPrefetchState {
  epoch: number;
  nextToken: number;
  lru: Map<string, RegistryLruMeta>;
  byThreadId: Map<string, RegistryLruMeta>;
  inFlight: Map<string, RegistryInFlightMeta>;
  errorBackoffByScope: Map<string, number>;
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
      errorBackoffByScope: new Map(),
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
  state.errorBackoffByScope.clear();
  const flights = Array.from(state.inFlight.values());
  state.inFlight.clear();
  for (const flight of flights) {
    flight.cancelled = true;
    flight.controller.abort();
  }
}

function queryHasObservers(
  queryClient: QueryClient,
  queryHash: string,
): boolean {
  const cache =
    typeof queryClient.getQueryCache === 'function' ? queryClient.getQueryCache() : undefined;
  const q = cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
  return Boolean(q && typeof q.getObserversCount === 'function' && q.getObserversCount() > 0);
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
  for (const [scopeKey, meta] of state.lru) {
    if (!matches(meta)) continue;
    state.lru.delete(scopeKey);
    state.errorBackoffByScope.delete(scopeKey);
    if (state.byThreadId.get(meta.threadId)?.scopeKey === scopeKey) {
      state.byThreadId.delete(meta.threadId);
    }
    let removed = false;
    if (options?.removeUnobserved && !queryHasObservers(queryClient, meta.queryHash)) {
      queryClient.removeQueries({ queryKey: meta.queryKey, exact: true });
      removed = true;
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
    flight.cancelled = true;
    state.inFlight.delete(scopeKey);
    state.errorBackoffByScope.delete(scopeKey);
    if (queryHasObservers(queryClient, flight.queryHash)) {
      // A user already opened this thread and joined the in-flight fetch.
      // Never abort their promise; mark invalidated so TanStack Query refreshes cleanly.
      if (typeof queryClient.invalidateQueries === 'function') {
        void queryClient.invalidateQueries({ queryKey: flight.queryKey, exact: true });
      }
    } else {
      if (typeof queryClient.cancelQueries === 'function') {
        void queryClient.cancelQueries(
          { queryKey: flight.queryKey, exact: true },
          { revert: true },
        );
      }
      flight.controller.abort();
    }
  }
}

function pruneAndEvictRegistry(
  queryClient: QueryClient,
  state: ClientPrefetchState,
  nowMs: number,
  maxEntries: number,
): void {
  for (const [scopeKey, expiresAt] of state.errorBackoffByScope) {
    if (nowMs >= expiresAt) {
      state.errorBackoffByScope.delete(scopeKey);
    }
  }
  const evicted: Array<{ meta: RegistryLruMeta; isExpired: boolean }> = [];
  for (const [scopeKey, meta] of state.lru) {
    if (nowMs >= meta.expiresAt) {
      state.lru.delete(scopeKey);
      if (state.byThreadId.get(meta.threadId)?.scopeKey === scopeKey) {
        state.byThreadId.delete(meta.threadId);
      }
      evicted.push({ meta, isExpired: true });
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
      evicted.push({ meta: oldest, isExpired: false });
    }
  }
  if (evicted.length === 0) return;
  const activeHashes = new Set<string>();
  for (const entry of state.lru.values()) activeHashes.add(entry.queryHash);
  for (const flight of state.inFlight.values()) activeHashes.add(flight.queryHash);
  const cache =
    typeof queryClient.getQueryCache === 'function' ? queryClient.getQueryCache() : undefined;
  for (const { meta, isExpired } of evicted) {
    if (activeHashes.has(meta.queryHash)) continue;
    const q = cache && typeof cache.get === 'function' ? cache.get(meta.queryHash) : undefined;
    if (!q) continue;
    const hasObservers =
      typeof q.getObserversCount === 'function' && q.getObserversCount() > 0;
    const refreshedAfterPrefetch =
      isExpired &&
      typeof q.state?.dataUpdatedAt === 'number' &&
      q.state.dataUpdatedAt > meta.dataUpdatedAt;
    if (
      !hasObservers &&
      q.state?.fetchStatus !== 'fetching' &&
      q.state?.fetchStatus !== 'paused' &&
      !refreshedAfterPrefetch
    ) {
      queryClient.removeQueries({ queryKey: meta.queryKey, exact: true });
    }
  }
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

  // Gate opportunistic retries on registry backoff (cleared on cancellation/invalidation)
  // rather than leaving errorUpdateCount > 0 on the shared QueryClient entry.
  const errorBackoffUntil = clientState.errorBackoffByScope.get(scopeKey);
  if (!crossScopeCached && errorBackoffUntil !== undefined && nowMs < errorBackoffUntil) {
    return;
  }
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
  const dataUpdateCountBefore = queryBefore?.state.dataUpdateCount ?? 0;
  let invalidatedDuringFetch = false;
  let fetchSucceeded = false;
  let queryAfterIsInvalidated = false;
  let queryStarted: Query | undefined;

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
  const flight: RegistryInFlightMeta = {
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
    cancelled: false,
  };
  clientState.inFlight.set(scopeKey, flight);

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
    // Capture the exact Query instance started by this prefetch so stale-scope cleanup
    // never removes a replacement query created after an epoch bump or org switch.
    queryStarted = cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
    // In query-core, Query.invalidate() is a no-op when state.isInvalidated is already true.
    // Clear the flag immediately once our fetch starts or pauses offline so any mid-flight
    // invalidation still dispatches.
    if (
      queryStarted &&
      (queryStarted.state.fetchStatus === 'fetching' ||
        queryStarted.state.fetchStatus === 'paused') &&
      queryStarted.state.isInvalidated &&
      typeof queryStarted.setState === 'function'
    ) {
      queryStarted.setState({ isInvalidated: false });
    }
    await prefetchPromise;
    const queryAfter =
      cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
    fetchSucceeded = queryAfter
      ? queryAfter.state.status === 'success' &&
        (typeof queryAfter.state.dataUpdateCount !== 'number' ||
          queryAfter.state.dataUpdateCount > dataUpdateCountBefore)
      : true;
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
  const queryAfter =
    cache && typeof cache.get === 'function' ? cache.get(queryHash) : undefined;
  const hasObservers = Boolean(
    queryAfter &&
      typeof queryAfter.getObserversCount === 'function' &&
      queryAfter.getObserversCount() > 0,
  );

  // Stale org or epoch (e.g., bumpCacheEpoch / org switch mid-flight): remove only the exact
  // unobserved Query instance this prefetch started so old data cannot linger in memory.
  if (!sameOrg || !sameEpoch) {
    if (queryAfter && queryAfter === queryStarted && !hasObservers) {
      deps.queryClient.removeQueries({ queryKey, exact: true });
    }
    return;
  }

  if (!flight.cancelled && !controller.signal.aborted) {
    if (fetchSucceeded && !invalidatedDuringFetch && !queryAfterIsInvalidated) {
      const doneMs = (deps.now ?? Date.now)();
      clientState.errorBackoffByScope.delete(scopeKey);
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
        dataUpdatedAt: queryAfter?.state.dataUpdatedAt ?? 0,
      };
      clientState.lru.delete(scopeKey);
      clientState.lru.set(scopeKey, meta);
      clientState.byThreadId.set(threadId, meta);
      pruneAndEvictRegistry(deps.queryClient, clientState, doneMs, maxEntries);
      return;
    }

    if (
      !fetchSucceeded &&
      !hasObservers &&
      queryAfter?.state.status === 'error' &&
      queryAfter.state.data === undefined
    ) {
      // Remove empty errored query so a subsequent open shows loading instead of a dead link
      // (`errorUpdateCount > 0 && data === undefined`), while throttling opportunistic retries.
      const doneMs = (deps.now ?? Date.now)();
      clientState.errorBackoffByScope.set(scopeKey, doneMs + staleTime);
      deps.queryClient.removeQueries({ queryKey, exact: true });
      return;
    }

    try {
      if (invalidatedDuringFetch) {
        await deps.queryClient.invalidateQueries({ queryKey, exact: true });
      } else if (wasInvalidated && !fetchSucceeded && !queryAfterIsInvalidated) {
        await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      }
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
    }
    return;
  }

  // Cancelled or aborted during flight: never record error backoff or leave an empty error state.
  if (!hasObservers && queryAfter?.state.data === undefined) {
    if (queryAfter && queryAfter === queryStarted) {
      deps.queryClient.removeQueries({ queryKey, exact: true });
    }
    return;
  }

  const hasNewerFlight = Array.from(clientState.inFlight.values()).some(
    (entry) => entry.queryHash === queryHash,
  );
  const hasNewerEntry = clientState.byThreadId.get(threadId)?.queryHash === queryHash;
  if (!hasNewerFlight && !hasNewerEntry) {
    try {
      await deps.queryClient.invalidateQueries({
        queryKey,
        exact: true,
        refetchType: hasObservers ? 'active' : 'none',
      });
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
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
