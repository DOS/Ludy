// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-quote prefetch helpers for Ludy Quotes (#14217).
// Strictly limited to read-only `crm.quotes.get`, `crm.deals.get`, and `crm.contacts.get`
// prefetches matching DealQuotes, DealDetailPage, and ContactDetailPage/router.tsx query options.
import { hashKey, type FetchQueryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';
import {
  createHoverPrefetchScheduler,
  type HoverPrefetchScheduler,
} from './messenger-prefetch.ts';
import {
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  isSaveDataEnabled,
  prefetchOrgQuery,
} from './route-prefetch.ts';

export { createHoverPrefetchScheduler, type HoverPrefetchScheduler };

export const QUOTES_IDLE_WARM_MAX = 2;
export const QUOTES_IDLE_WARM_FALLBACK_MS = 300;
export const QUOTES_IDLE_WARM_TIMEOUT_MS = 1_500;

const QUOTE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeQuoteUuid(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || !QUOTE_UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function defaultQuoteGetInput(quoteId: string): { quoteId: string } {
  return { quoteId: quoteId.trim().toLowerCase() };
}

export function defaultDealGetInput(dealId: string): { dealId: string } {
  return { dealId: dealId.trim().toLowerCase() };
}

export function defaultContactGetInput(partyId: string): { partyId: string } {
  return { partyId: partyId.trim().toLowerCase() };
}

export function quoteHoverKey(quoteId: string | null | undefined): string | null {
  const normalized = normalizeQuoteUuid(quoteId);
  return normalized ? `quote:${normalized}` : null;
}

export function contactHoverKey(partyId: string | null | undefined): string | null {
  const normalized = normalizeQuoteUuid(partyId);
  return normalized ? `contact:${normalized}` : null;
}

export interface QuoteWarmCandidate {
  readonly id: string;
  readonly dealId?: string | null | undefined;
  readonly partyId?: string | null | undefined;
  readonly version?: number | undefined;
}

export interface QuoteWarmTarget {
  readonly quoteId: string;
  readonly dealId: string | null;
  readonly partyId: string | null;
  readonly version: number | undefined;
}

export function selectIdleWarmQuoteTargets(
  items: ReadonlyArray<QuoteWarmCandidate>,
  maxCount = QUOTES_IDLE_WARM_MAX,
): QuoteWarmTarget[] {
  if (maxCount <= 0) return [];
  const selected: QuoteWarmTarget[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item) continue;
    const quoteId = normalizeQuoteUuid(item.id);
    if (!quoteId || seen.has(quoteId)) continue;
    seen.add(quoteId);
    selected.push({
      quoteId,
      dealId: normalizeQuoteUuid(item.dealId),
      partyId: normalizeQuoteUuid(item.partyId),
      version: typeof item.version === 'number' ? item.version : undefined,
    });
    if (selected.length >= maxCount) break;
  }

  return selected;
}

export interface PrefetchQuoteEntityDeps<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getQueryOptions: (
    entityId: string,
  ) => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isCancelled?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
  expectedVersion?: number | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchQuoteEntity<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchQuoteEntityDeps<TQueryFnData, TError, TData, TQueryKey>,
  entityId: string,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (deps.isCancelled?.()) return;
  const normalizedId = normalizeQuoteUuid(entityId);
  if (!normalizedId) return;
  const checkVisible = deps.isVisible ?? defaultIsVisible;
  if (!checkVisible()) return;
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  if (checkSaveData()) return;

  const originEpoch = deps.getEpoch ? deps.getEpoch() : undefined;
  let options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  try {
    options = deps.getQueryOptions(normalizedId);
  } catch {
    return;
  }

  const queryKey = options.queryKey;
  const existingStaleTime =
    typeof deps.staleTime === 'number' && Number.isFinite(deps.staleTime)
      ? deps.staleTime
      : typeof options.staleTime === 'number' && Number.isFinite(options.staleTime)
        ? options.staleTime
        : 0;
  const staleTime = Math.max(existingStaleTime, ROUTE_PREFETCH_MIN_STALE_TIME_MS);
  const nowMs = (deps.now ?? Date.now)();

  const state =
    typeof deps.queryClient.getQueryState === 'function'
      ? deps.queryClient.getQueryState<TQueryFnData, TError>(queryKey)
      : undefined;
  const cachedVersion =
    state?.data && typeof state.data === 'object'
      ? (state.data as { version?: unknown }).version
      : undefined;
  const versionMismatch =
    state?.status === 'success' &&
    state.data !== undefined &&
    deps.expectedVersion !== undefined &&
    typeof cachedVersion === 'number' &&
    cachedVersion < deps.expectedVersion;
  if (state?.fetchStatus === 'fetching') return;
  if (
    state?.status === 'success' &&
    !versionMismatch &&
    (!state.isInvalidated || deps.ignoreInvalidatedWithinStaleTime === true) &&
    state.data !== undefined &&
    nowMs - state.dataUpdatedAt < staleTime
  ) {
    return;
  }
  // TanStack Query v5 unconditionally sets `isInvalidated: true` on `case 'error'`,
  // so gate opportunistic error retries solely on `errorUpdatedAt` within `staleTime`.
  if (
    state?.status === 'error' &&
    state.errorUpdatedAt > 0 &&
    nowMs - state.errorUpdatedAt < staleTime
  ) {
    return;
  }

  if (versionMismatch) {
    try {
      // Mark the outdated cached version invalidated so prefetchOrgQuery refetches even within staleTime.
      await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
    }
  }

  const targetHash = hashKey(queryKey);
  const cache =
    typeof deps.queryClient.getQueryCache === 'function'
      ? deps.queryClient.getQueryCache()
      : undefined;
  const queryBefore =
    cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
  const wasInvalidated = Boolean(queryBefore?.state.isInvalidated);
  const dataUpdateCountBefore = queryBefore?.state.dataUpdateCount ?? 0;
  let invalidatedDuringFetch = false;
  let fetchSucceeded = false;
  let queryAfterIsInvalidated = false;

  const unsubscribe =
    cache && typeof cache.subscribe === 'function'
      ? cache.subscribe((event) => {
          if (
            event.type === 'updated' &&
            event.action.type === 'invalidate' &&
            event.query.queryHash === targetHash
          ) {
            invalidatedDuringFetch = true;
          }
        })
      : undefined;

  try {
    const defaultRetry =
      typeof deps.queryClient.getDefaultOptions === 'function'
        ? deps.queryClient.getDefaultOptions().queries?.retry
        : undefined;
    const baseRetry = options.retry ?? defaultRetry;
    // Skip retries while opportunistic (0 observers), but honor the client/query retry policy
    // if a user opens the destination screen and joins this in-flight fetch before it fails.
    const retry = (failureCount: number, error: TError): boolean => {
      const current =
        cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
      if (!current || typeof current.getObserversCount !== 'function' || current.getObserversCount() === 0) {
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
    const prefetchPromise = prefetchOrgQuery(deps.queryClient, orgSlug, {
      ...options,
      staleTime,
      retry,
    });
    // In query-core, Query.invalidate() is a no-op when state.isInvalidated is already true.
    // Clear the flag immediately once our fetch starts or pauses offline so any mid-flight
    // invalidation still dispatches.
    const activeQuery =
      cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
    if (
      activeQuery &&
      (activeQuery.state.fetchStatus === 'fetching' ||
        activeQuery.state.fetchStatus === 'paused') &&
      activeQuery.state.isInvalidated &&
      typeof activeQuery.setState === 'function'
    ) {
      activeQuery.setState({ isInvalidated: false });
    }
    await prefetchPromise;
    const queryAfter =
      cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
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
  }

  const sameOrg = orgSlug === deps.getCurrentOrg();
  const sameEpoch = originEpoch === undefined || !deps.getEpoch || deps.getEpoch() === originEpoch;
  if (sameOrg && sameEpoch) {
    try {
      if (invalidatedDuringFetch) {
        await deps.queryClient.invalidateQueries({ queryKey, exact: true });
      } else if (wasInvalidated && !fetchSucceeded && !queryAfterIsInvalidated) {
        // Restore prior invalidation mark without triggering an immediate active refetch on failure.
        await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
      }
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
    }
  }
}

export interface IdleQuoteWarmHandle {
  cancel: () => void;
}

export interface ScheduleIdleQuoteWarmOptions {
  targets: readonly QuoteWarmTarget[];
  onWarm: (target: QuoteWarmTarget) => Promise<void> | void;
  isCancelled?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isSaveData?: (() => boolean) | undefined;
  timeoutMs?: number | undefined;
  fallbackMs?: number | undefined;
}

type IdleCallbackWindow = Omit<Window, 'requestIdleCallback' | 'cancelIdleCallback'> & {
  requestIdleCallback?: ((callback: () => void, options?: { timeout: number }) => number) | undefined;
  cancelIdleCallback?: ((handle: number) => void) | undefined;
};

export function scheduleIdleQuoteWarm(
  options: ScheduleIdleQuoteWarmOptions,
): IdleQuoteWarmHandle {
  if (typeof window === 'undefined' || options.targets.length === 0) {
    return { cancel: () => undefined };
  }

  const checkVisible = options.isVisible ?? defaultIsVisible;
  const checkSaveData = options.isSaveData ?? isSaveDataEnabled;
  if (!checkVisible() || checkSaveData()) {
    return { cancel: () => undefined };
  }

  const checkCancelled = options.isCancelled;
  const timeoutMs = options.timeoutMs ?? QUOTES_IDLE_WARM_TIMEOUT_MS;
  const fallbackMs = options.fallbackMs ?? QUOTES_IDLE_WARM_FALLBACK_MS;
  const targets = options.targets.slice(0, QUOTES_IDLE_WARM_MAX);
  const idleWin = window as IdleCallbackWindow;

  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const runWarm = async () => {
    for (const target of targets) {
      if (cancelled || checkCancelled?.()) return;
      if (!checkVisible() || checkSaveData()) return;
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
