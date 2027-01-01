// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-document prefetch helpers for Ludy Documents (#14173).
// Strictly limited to read-only detail prefetches matching DocumentsPage's preview drawer:
// `files.batch`, `journal.get`, and `documents.exports` (when supported and IDs are present).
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

export const DOCUMENTS_IDLE_WARM_MAX = 2;
export const DOCUMENTS_IDLE_WARM_FALLBACK_MS = 300;
export const DOCUMENTS_IDLE_WARM_TIMEOUT_MS = 1_500;

const DOCUMENT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeDocumentId(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || !DOCUMENT_UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function defaultFilesBatchInput(sourceFileId: string): { ids: [string] } {
  return { ids: [sourceFileId.trim().toLowerCase()] };
}

export function defaultJournalGetInput(journalEntryId: string): { id: string } {
  return { id: journalEntryId.trim().toLowerCase() };
}

export function defaultDocumentExportsInput(documentId: string): { documentId: string } {
  return { documentId: documentId.trim().toLowerCase() };
}

export interface DocumentWarmCandidate {
  readonly id: string;
  readonly sourceFileId?: string | null | undefined;
  readonly journalEntryId?: string | null | undefined;
}

export interface NormalizedDocumentWarmTarget {
  readonly id: string;
  readonly sourceFileId: string | null;
  readonly journalEntryId: string | null;
}

export function normalizeDocumentWarmTarget(
  doc: DocumentWarmCandidate | null | undefined,
): NormalizedDocumentWarmTarget | null {
  if (!doc) return null;
  const id = normalizeDocumentId(doc.id);
  if (!id) return null;
  return {
    id,
    sourceFileId: normalizeDocumentId(doc.sourceFileId),
    journalEntryId: normalizeDocumentId(doc.journalEntryId),
  };
}

export function selectIdleWarmDocumentIds(
  items: ReadonlyArray<DocumentWarmCandidate>,
  maxCount = DOCUMENTS_IDLE_WARM_MAX,
): string[] {
  if (maxCount <= 0) return [];
  const selected: string[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item) continue;
    const id = normalizeDocumentId(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    selected.push(id);
    if (selected.length >= maxCount) break;
  }

  return selected;
}

export interface PrefetchDocumentQueryDeps<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getQueryOptions: () => FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isCancelled?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchDocumentQuery<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchDocumentQueryDeps<TQueryFnData, TError, TData, TQueryKey>,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (deps.isCancelled?.()) return;
  const checkVisible = deps.isVisible ?? defaultIsVisible;
  if (!checkVisible()) return;
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  if (checkSaveData()) return;

  const originEpoch = deps.getEpoch ? deps.getEpoch() : undefined;
  let options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>;
  try {
    options = deps.getQueryOptions();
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
    // if a user opens the document preview and joins this in-flight fetch before it fails.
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

export interface PrefetchDocumentDetailDeps<
  TFileFnData = unknown,
  TFileError = Error,
  TFileData = TFileFnData,
  TFileKey extends QueryKey = QueryKey,
  TJournalFnData = unknown,
  TJournalError = Error,
  TJournalData = TJournalFnData,
  TJournalKey extends QueryKey = QueryKey,
  TExportsFnData = unknown,
  TExportsError = Error,
  TExportsData = TExportsFnData,
  TExportsKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getFileBatchQueryOptions?:
    | ((sourceFileId: string) => FetchQueryOptions<TFileFnData, TFileError, TFileData, TFileKey>)
    | undefined;
  getJournalGetQueryOptions?:
    | ((journalEntryId: string) => FetchQueryOptions<TJournalFnData, TJournalError, TJournalData, TJournalKey>)
    | undefined;
  getExportsQueryOptions?:
    | ((documentId: string) => FetchQueryOptions<TExportsFnData, TExportsError, TExportsData, TExportsKey>)
    | undefined;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isCancelled?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

export async function prefetchDocumentDetail<
  TFileFnData = unknown,
  TFileError = Error,
  TFileData = TFileFnData,
  TFileKey extends QueryKey = QueryKey,
  TJournalFnData = unknown,
  TJournalError = Error,
  TJournalData = TJournalFnData,
  TJournalKey extends QueryKey = QueryKey,
  TExportsFnData = unknown,
  TExportsError = Error,
  TExportsData = TExportsFnData,
  TExportsKey extends QueryKey = QueryKey,
>(
  deps: PrefetchDocumentDetailDeps<
    TFileFnData,
    TFileError,
    TFileData,
    TFileKey,
    TJournalFnData,
    TJournalError,
    TJournalData,
    TJournalKey,
    TExportsFnData,
    TExportsError,
    TExportsData,
    TExportsKey
  >,
  doc: DocumentWarmCandidate,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (deps.isCancelled?.()) return;
  const target = normalizeDocumentWarmTarget(doc);
  if (!target) return;
  const checkVisible = deps.isVisible ?? defaultIsVisible;
  if (!checkVisible()) return;
  const checkSaveData = deps.isSaveData ?? isSaveDataEnabled;
  if (checkSaveData()) return;

  const baseDeps = {
    queryClient: deps.queryClient,
    orgSlug,
    getCurrentOrg: deps.getCurrentOrg,
    isSaveData: checkSaveData,
    isVisible: checkVisible,
    isCancelled: deps.isCancelled,
    staleTime: deps.staleTime,
    now: deps.now,
    getEpoch: deps.getEpoch,
    ignoreInvalidatedWithinStaleTime: deps.ignoreInvalidatedWithinStaleTime,
  };

  const tasks: Promise<void>[] = [];
  if (deps.getFileBatchQueryOptions && target.sourceFileId) {
    const getFileOpts = deps.getFileBatchQueryOptions;
    const sourceFileId = target.sourceFileId;
    tasks.push(
      prefetchDocumentQuery({
        ...baseDeps,
        getQueryOptions: () => getFileOpts(sourceFileId),
      }),
    );
  }
  if (deps.getJournalGetQueryOptions && target.journalEntryId) {
    const getJournalOpts = deps.getJournalGetQueryOptions;
    const journalEntryId = target.journalEntryId;
    tasks.push(
      prefetchDocumentQuery({
        ...baseDeps,
        getQueryOptions: () => getJournalOpts(journalEntryId),
      }),
    );
  }
  if (deps.getExportsQueryOptions) {
    const getExportsOpts = deps.getExportsQueryOptions;
    const documentId = target.id;
    tasks.push(
      prefetchDocumentQuery({
        ...baseDeps,
        getQueryOptions: () => getExportsOpts(documentId),
      }),
    );
  }

  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}

export interface IdleDocumentWarmHandle {
  cancel: () => void;
}

export interface ScheduleIdleDocumentWarmOptions {
  ids: readonly string[];
  onWarm: (id: string) => Promise<void> | void;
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

export function scheduleIdleDocumentWarm(
  options: ScheduleIdleDocumentWarmOptions,
): IdleDocumentWarmHandle {
  if (typeof window === 'undefined' || options.ids.length === 0) {
    return { cancel: () => undefined };
  }

  const checkVisible = options.isVisible ?? defaultIsVisible;
  const checkSaveData = options.isSaveData ?? isSaveDataEnabled;
  if (!checkVisible() || checkSaveData()) {
    return { cancel: () => undefined };
  }

  const checkCancelled = options.isCancelled;
  const timeoutMs = options.timeoutMs ?? DOCUMENTS_IDLE_WARM_TIMEOUT_MS;
  const fallbackMs = options.fallbackMs ?? DOCUMENTS_IDLE_WARM_FALLBACK_MS;
  const targets = options.ids.slice(0, DOCUMENTS_IDLE_WARM_MAX);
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
