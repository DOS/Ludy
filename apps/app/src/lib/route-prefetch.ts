// SPDX-License-Identifier: AGPL-3.0-only
// Hover-intent route data prefetch helpers for TanStack Router + React Query (#7905).
// Strictly limited to lightweight, read-only GET list/summary queries; never AI endpoints, mutations, or exports.
import type {
  FetchInfiniteQueryOptions,
  FetchQueryOptions,
  InfiniteData,
  QueryClient,
  QueryKey,
} from '@tanstack/react-query';

export const ROUTE_PREFETCH_DELAY_MS = 120;
export const ROUTE_PREFETCH_MIN_STALE_TIME_MS = 30_000;

interface NavigatorConnection {
  saveData?: boolean | undefined;
}

type NavigatorWithConnection = Navigator & {
  connection?: NavigatorConnection | undefined;
};

export function isSaveDataEnabled(): boolean {
  if (typeof navigator === 'undefined') return false;
  return (navigator as NavigatorWithConnection).connection?.saveData === true;
}

export async function prefetchOrgQuery<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  queryClient: QueryClient,
  orgId: string | null | undefined,
  options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!orgId || !orgId.trim()) return;
  if (isSaveDataEnabled()) return;

  try {
    const existingStaleTime = typeof options.staleTime === 'number' ? options.staleTime : 0;
    const staleTime = Math.max(existingStaleTime, ROUTE_PREFETCH_MIN_STALE_TIME_MS);
    await queryClient.prefetchQuery({
      ...options,
      staleTime,
    });
  } catch {
    // Opportunistic prefetch must never break navigation or surface unhandled rejections.
  }
}

export async function prefetchOrgInfiniteQuery<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
  TPageParam = unknown,
>(
  queryClient: QueryClient,
  orgId: string | null | undefined,
  options: FetchInfiniteQueryOptions<TQueryFnData, TError, TData, TQueryKey, TPageParam>,
): Promise<void> {
  if (typeof window === 'undefined') return;
  if (!orgId || !orgId.trim()) return;
  if (isSaveDataEnabled()) return;

  // Never refetch or truncate a multi-page infinite cache during opportunistic hover preload.
  const existing = queryClient.getQueryData<InfiniteData<TQueryFnData, TPageParam>>(options.queryKey);
  if ((existing?.pages?.length ?? 0) > 1) return;

  try {
    const existingStaleTime = typeof options.staleTime === 'number' ? options.staleTime : 0;
    const staleTime = Math.max(existingStaleTime, ROUTE_PREFETCH_MIN_STALE_TIME_MS);
    await queryClient.prefetchInfiniteQuery({
      ...options,
      staleTime,
    });
  } catch {
    // Opportunistic prefetch must never break navigation or surface unhandled rejections.
  }
}
