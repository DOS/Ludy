// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-channel prefetch helpers for Ludy Messenger (#14116).
// Strictly limited to read-only messageList page-1 prefetches with Save-Data and org guards.
import { hashKey, type InfiniteData, type QueryClient } from '@tanstack/react-query';
import type { MessengerMessageListResult } from '@ludy/kernel-contract';
import {
  ROUTE_PREFETCH_DELAY_MS,
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  isSaveDataEnabled,
} from './route-prefetch.ts';

export const MESSENGER_PAGE_LIMIT = 50;

export function messengerMessageListQueryKey(channelId: string) {
  return [
    ['messenger', 'messageList'],
    { type: 'infinite', input: { channelId, limit: MESSENGER_PAGE_LIMIT } },
  ] as const;
}

export interface MessengerChannelWarmCandidate {
  readonly id: string;
  readonly unreadCount?: number | null | undefined;
}

export function selectIdleWarmChannelIds(
  channels: ReadonlyArray<MessengerChannelWarmCandidate>,
  activeChannelId: string | null,
  maxCount = 2,
): string[] {
  if (maxCount <= 0) return [];
  const unreadIds: string[] = [];
  const readIds: string[] = [];
  const seen = new Set<string>();
  for (const channel of channels) {
    const id = channel.id;
    if (!id || !id.trim() || id === activeChannelId || seen.has(id)) continue;
    seen.add(id);
    if ((channel.unreadCount ?? 0) > 0) {
      unreadIds.push(id);
    } else {
      readIds.push(id);
    }
  }
  return [...unreadIds, ...readIds].slice(0, maxCount);
}

export interface HoverPrefetchScheduler {
  schedule: (id: string) => void;
  cancel: (id?: string) => void;
  dispose: () => void;
}

export function createHoverPrefetchScheduler(
  onTrigger: (id: string) => void,
  delayMs = ROUTE_PREFETCH_DELAY_MS,
): HoverPrefetchScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingId: string | null = null;
  let disposed = false;

  const cancel = (id?: string) => {
    if (id !== undefined && pendingId !== id) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pendingId = null;
  };

  const schedule = (id: string) => {
    cancel();
    if (disposed || !id || !id.trim()) return;
    const waitMs = Math.max(0, delayMs);
    pendingId = id;
    timer = setTimeout(() => {
      timer = null;
      pendingId = null;
      if (!disposed) {
        onTrigger(id);
      }
    }, waitMs);
  };

  const dispose = () => {
    disposed = true;
    cancel();
  };

  return { schedule, cancel, dispose };
}

export function isUnreadCacheStale(
  unreadCount: number,
  lastMessageAt: string | null | undefined,
  dataUpdatedAt: number,
): boolean {
  if (unreadCount <= 0 || !lastMessageAt) return false;
  const lastMessageMs = Date.parse(lastMessageAt);
  return Number.isFinite(lastMessageMs) && lastMessageMs > dataUpdatedAt;
}

export interface PrefetchMessengerChannelDeps {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  fetchPage: (channelId: string) => Promise<MessengerMessageListResult>;
  isSaveData?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  getEpoch?: (() => number) | undefined;
}

export async function prefetchMessengerChannel(
  deps: PrefetchMessengerChannelDeps,
  channelId: string,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (!channelId || !channelId.trim()) return;
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  if (checkSaveData()) return;

  const originEpoch = deps.getEpoch ? deps.getEpoch() : undefined;

  const queryKey = messengerMessageListQueryKey(channelId);
  const existing =
    deps.queryClient.getQueryData<InfiniteData<MessengerMessageListResult>>(queryKey);
  // Skip stale multi-page caches: prefetchInfiniteQuery has no getNextPageParam/pageParam
  // forwarding, so refetching >1 cached page would throw TypeError and set status='error'.
  if ((existing?.pages?.length ?? 0) > 1) return;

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
    const existingStaleTime =
      typeof deps.staleTime === 'number' && Number.isFinite(deps.staleTime) ? deps.staleTime : 0;
    const staleTime = Math.max(existingStaleTime, ROUTE_PREFETCH_MIN_STALE_TIME_MS);
    const prefetchPromise = deps.queryClient.prefetchInfiniteQuery({
      queryKey,
      initialPageParam: undefined as string | undefined,
      queryFn: () => deps.fetchPage(channelId),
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

  // Re-apply an invalidation that arrived mid-flight (or restore prior invalidation if the fetch failed),
  // because query completion otherwise clears `isInvalidated` on a potentially stale response.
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
