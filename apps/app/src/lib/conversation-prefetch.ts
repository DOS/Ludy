// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-conversation prefetch helpers for Ludy Social Inbox (#14123).
// Strictly limited to read-only full `conversations.get` prefetches with Save-Data, visibility, and org guards.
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

export const SOCIAL_IDLE_WARM_MAX = 2;
export const SOCIAL_IDLE_WARM_FALLBACK_MS = 300;
export const SOCIAL_IDLE_WARM_TIMEOUT_MS = 1_500;

export interface SocialConversationWarmCandidate {
  readonly id: string;
  readonly unread?: boolean | null | undefined;
}

export function selectIdleWarmConversationIds(
  items: ReadonlyArray<SocialConversationWarmCandidate>,
  activeConversationId: string | null | undefined,
  maxCount = SOCIAL_IDLE_WARM_MAX,
): string[] {
  if (maxCount <= 0) return [];
  const unreadIds: string[] = [];
  const readIds: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const id = item.id;
    if (!id || !id.trim() || id === activeConversationId || seen.has(id)) continue;
    seen.add(id);
    if (item.unread === true) {
      unreadIds.push(id);
    } else {
      readIds.push(id);
    }
  }
  return [...unreadIds, ...readIds].slice(0, maxCount);
}

export interface PrefetchSocialConversationDeps<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getQueryOptions: (
    conversationId: string,
  ) => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchSocialConversation<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchSocialConversationDeps<TQueryFnData, TError, TData, TQueryKey>,
  conversationId: string,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (!conversationId || !conversationId.trim()) return;
  const checkVisible = deps.isVisible ?? defaultIsVisible;
  if (!checkVisible()) return;
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  if (checkSaveData()) return;

  const originEpoch = deps.getEpoch ? deps.getEpoch() : undefined;
  let options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  try {
    options = deps.getQueryOptions(conversationId);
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
  if (state?.fetchStatus === 'fetching') return;
  if (
    state?.status === 'success' &&
    !state.isInvalidated &&
    state.data !== undefined &&
    nowMs - state.dataUpdatedAt < staleTime
  ) {
    return;
  }
  // Note: TanStack Query v5 unconditionally sets `isInvalidated: true` on `case 'error'`,
  // so gate opportunistic error retries solely on `errorUpdatedAt` within `staleTime`.
  if (
    state?.status === 'error' &&
    state.errorUpdatedAt > 0 &&
    nowMs - state.errorUpdatedAt < staleTime
  ) {
    return;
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
    const prefetchPromise = prefetchOrgQuery(deps.queryClient, orgSlug, {
      ...options,
      staleTime,
      retry: false,
    });
    // In query-core, Query.invalidate() is a no-op when state.isInvalidated is already true.
    // Clear the flag immediately once our fetch starts or pauses offline so any mid-flight
    // SSE hint still dispatches.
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
