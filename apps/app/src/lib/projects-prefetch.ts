// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-project prefetch helpers for Ludy Projects (#14127).
// Strictly limited to read-only `projects.get` prefetches with Save-Data, visibility, org, and error-cooldown guards.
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

export const PROJECTS_IDLE_WARM_MAX = 2;
export const PROJECTS_IDLE_WARM_FALLBACK_MS = 300;
export const PROJECTS_IDLE_WARM_TIMEOUT_MS = 1_500;

const PROJECT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_DETAIL_PATH_RE = /^\/[^/]+\/projects\/([^/?#]+)\/?$/;

export function normalizeProjectId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || !PROJECT_UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export interface ProjectWarmCandidate {
  readonly id: string;
  readonly status?: string | null | undefined;
}

export function selectIdleWarmProjectIds(
  items: ReadonlyArray<ProjectWarmCandidate>,
  maxCount = PROJECTS_IDLE_WARM_MAX,
): string[] {
  if (maxCount <= 0) return [];
  const activeIds: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.status !== 'active') continue;
    const rawId = item.id;
    if (!rawId) continue;
    const id = rawId.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    activeIds.push(id);
    if (activeIds.length >= maxCount) break;
  }
  return activeIds;
}

export function extractProjectIdFromHref(href: string | null | undefined): string | null {
  if (!href || !href.trim()) return null;
  try {
    const url = new URL(href, 'http://localhost');
    const match = PROJECT_DETAIL_PATH_RE.exec(url.pathname);
    if (!match?.[1]) return null;
    return normalizeProjectId(decodeURIComponent(match[1]));
  } catch {
    return null;
  }
}

export interface PrefetchProjectDeps<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getQueryOptions: (
    projectId: string,
  ) => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchProject<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchProjectDeps<TQueryFnData, TError, TData, TQueryKey>,
  projectId: string,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  const normalizedId = projectId.trim().toLowerCase();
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
  if (state?.fetchStatus === 'fetching') return;
  if (
    state?.status === 'success' &&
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

  const targetHash = hashKey(queryKey);
  const cache =
    typeof deps.queryClient.getQueryCache === 'function'
      ? deps.queryClient.getQueryCache()
      : undefined;
  const queryBefore =
    cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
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
    // if a user opens the project and joins this in-flight fetch before it fails.
    const retry = (failureCount: number, error: TError): boolean => {
      const current =
        cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
      if (!current || typeof current.getObserversCount !== 'function' || current.getObserversCount() === 0) {
        return false;
      }
      if (baseRetry === false) return false;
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
    // Clear the flag immediately once our fetch starts so any mid-flight invalidation still dispatches.
    const activeQuery =
      cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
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
      cache && typeof cache.get === 'function' ? cache.get(targetHash) : undefined;
    fetchSucceeded = queryAfter ? queryAfter.state.status === 'success' : true;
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

export interface IdleProjectWarmHandle {
  cancel: () => void;
}

export interface ScheduleIdleProjectWarmOptions {
  projectIds: readonly string[];
  onWarm: (projectId: string) => Promise<void> | void;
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

export function scheduleIdleProjectWarm(
  options: ScheduleIdleProjectWarmOptions,
): IdleProjectWarmHandle {
  if (typeof window === 'undefined' || options.projectIds.length === 0) {
    return { cancel: () => undefined };
  }

  const checkVisible = options.isVisible ?? defaultIsVisible;
  const checkSaveData = options.isSaveData ?? isSaveDataEnabled;
  const checkCancelled = options.isCancelled;
  const timeoutMs = options.timeoutMs ?? PROJECTS_IDLE_WARM_TIMEOUT_MS;
  const fallbackMs = options.fallbackMs ?? PROJECTS_IDLE_WARM_FALLBACK_MS;
  const targets = options.projectIds.slice(0, PROJECTS_IDLE_WARM_MAX);
  const idleWin = window as IdleCallbackWindow;

  let cancelled = false;
  let idleHandle: number | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const runWarm = async () => {
    for (const targetId of targets) {
      if (cancelled || checkCancelled?.()) return;
      if (!checkVisible() || checkSaveData()) return;
      try {
        await options.onWarm(targetId);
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
