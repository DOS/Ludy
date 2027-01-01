// SPDX-License-Identifier: AGPL-3.0-only
// Hover/focus-intent and idle top-voucher prefetch helpers for Ludy Cash & Bank Vouchers (#14236).
// Strictly limited to read-only `vouchers.printPayload`, `vouchers.get`, and `journal.get` prefetches
// matching VoucherPrintSheet (`apps/app/src/components/voucher-print-sheet.tsx`), VoucherPrintPage
// (`apps/app/src/routes/voucher-print.tsx`), and VoucherCopyPanel (`apps/app/src/routes/vouchers.tsx`).
import { hashKey, type FetchQueryOptions, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { defaultJournalGetInput } from './documents-prefetch.ts';
import {
  createHoverPrefetchScheduler,
  type HoverPrefetchScheduler,
} from './messenger-prefetch.ts';
import {
  ROUTE_PREFETCH_MIN_STALE_TIME_MS,
  isSaveDataEnabled,
  prefetchOrgQuery,
} from './route-prefetch.ts';
import { PRINTABLE_VOUCHER_TYPES } from './voucher-print.ts';

export { createHoverPrefetchScheduler, defaultJournalGetInput, type HoverPrefetchScheduler };

export const VOUCHERS_IDLE_WARM_MAX = 2;
export const VOUCHERS_IDLE_WARM_FALLBACK_MS = 300;
export const VOUCHERS_IDLE_WARM_TIMEOUT_MS = 1_500;

const VOUCHER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeVoucherUuid(id: string | null | undefined): string | null {
  if (!id) return null;
  const trimmed = id.trim();
  if (!trimmed || !VOUCHER_UUID_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export function defaultVoucherGetInput(id: string): { id: string } {
  return { id: id.trim().toLowerCase() };
}

export function defaultVoucherPrintPayloadInput(id: string): { id: string } {
  return { id: id.trim().toLowerCase() };
}

export type VoucherHoverKind = 'copy' | 'print';

export function voucherHoverKey(
  kind: VoucherHoverKind,
  id: string | null | undefined,
): string | null {
  const normalized = normalizeVoucherUuid(id);
  return normalized ? `${kind}:${normalized}` : null;
}

function isPrintableType(type: string | null | undefined): boolean {
  return typeof type === 'string' && (PRINTABLE_VOUCHER_TYPES as readonly string[]).includes(type);
}

export interface VoucherWarmCandidate {
  readonly id: string;
  readonly type?: string | null | undefined;
  readonly journalEntryId?: string | null | undefined;
  readonly isPrintable?: boolean | undefined;
  readonly isReversed?: boolean | undefined;
  readonly reversal?: unknown;
  readonly version?: number | undefined;
}

export interface VoucherWarmTarget {
  readonly voucherId: string;
  readonly journalEntryId: string | null;
  readonly warmPrintPayload: boolean;
  readonly warmJournal: boolean;
  readonly expectedVersion: number | undefined;
  readonly expectedReversed: boolean | undefined;
}

export interface SelectIdleWarmVoucherOptions {
  readonly maxCount?: number | undefined;
  readonly allowCopy?: boolean | undefined;
}

export function selectIdleWarmVoucherTargets(
  items: ReadonlyArray<VoucherWarmCandidate>,
  options: SelectIdleWarmVoucherOptions = {},
): VoucherWarmTarget[] {
  const maxCount = options.maxCount ?? VOUCHERS_IDLE_WARM_MAX;
  const allowCopy = options.allowCopy ?? true;
  if (maxCount <= 0) return [];

  const selected: VoucherWarmTarget[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!item) continue;
    const voucherId = normalizeVoucherUuid(item.id);
    if (!voucherId || seen.has(voucherId)) continue;

    const journalEntryId = normalizeVoucherUuid(item.journalEntryId);
    if (!journalEntryId) continue;

    const warmPrintPayload =
      item.isPrintable !== undefined
        ? item.isPrintable
        : item.type !== undefined
          ? isPrintableType(item.type)
          : true;
    const warmJournal = allowCopy;
    if (!warmPrintPayload && !warmJournal) continue;

    const expectedReversed =
      item.isReversed !== undefined
        ? item.isReversed
        : item.reversal !== undefined
          ? Boolean(item.reversal)
          : undefined;

    seen.add(voucherId);
    selected.push({
      voucherId,
      journalEntryId,
      warmPrintPayload,
      warmJournal,
      expectedVersion: typeof item.version === 'number' ? item.version : undefined,
      expectedReversed,
    });
    if (selected.length >= maxCount) break;
  }

  return selected;
}

export interface PrefetchVoucherQueryDeps<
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
  expectedReversed?: boolean | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

function defaultIsVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

export async function prefetchVoucherQuery<
  TQueryFnData = unknown,
  TError = Error,
  TData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
>(
  deps: PrefetchVoucherQueryDeps<TQueryFnData, TError, TData, TQueryKey>,
  entityId: string,
): Promise<void> {
  if (typeof window === 'undefined') return;
  const orgSlug = deps.orgSlug;
  if (!orgSlug || !orgSlug.trim()) return;
  if (orgSlug !== deps.getCurrentOrg()) return;
  if (deps.isCancelled?.()) return;
  const normalizedId = normalizeVoucherUuid(entityId);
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
  const rawData =
    state?.data && typeof state.data === 'object'
      ? (state.data as {
          version?: unknown;
          reversal?: unknown;
          watermarkKind?: unknown;
          draftWatermark?: unknown;
        })
      : undefined;
  const cachedVersion = typeof rawData?.version === 'number' ? rawData.version : undefined;
  const versionMismatch =
    state?.status === 'success' &&
    state.data !== undefined &&
    deps.expectedVersion !== undefined &&
    typeof cachedVersion === 'number' &&
    cachedVersion < deps.expectedVersion;
  const cachedIsNewer =
    deps.expectedVersion !== undefined &&
    typeof cachedVersion === 'number' &&
    cachedVersion > deps.expectedVersion;
  const hasReversalShape =
    rawData !== undefined &&
    ('reversal' in rawData || 'watermarkKind' in rawData || 'draftWatermark' in rawData);
  const cachedReversed =
    rawData !== undefined && 'reversal' in rawData
      ? Boolean(rawData.reversal)
      : rawData?.watermarkKind === 'reversed';
  const reversedMismatch =
    state?.status === 'success' &&
    state.data !== undefined &&
    !cachedIsNewer &&
    deps.expectedReversed !== undefined &&
    hasReversalShape &&
    cachedReversed !== deps.expectedReversed;

  if (state?.fetchStatus === 'fetching') return;
  if (
    state?.status === 'success' &&
    !versionMismatch &&
    !reversedMismatch &&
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

  if (versionMismatch || reversedMismatch) {
    try {
      // Mark the outdated cached entry invalidated so prefetchOrgQuery refetches even within staleTime.
      await deps.queryClient.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
    } catch {
      // Opportunistic prefetch must never break navigation or surface unhandled rejections.
    }
    if (
      deps.isCancelled?.() ||
      orgSlug !== deps.getCurrentOrg() ||
      (originEpoch !== undefined && deps.getEpoch && deps.getEpoch() !== originEpoch) ||
      !checkVisible() ||
      checkSaveData()
    ) {
      return;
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
    // if a user opens the voucher print/copy view and joins this in-flight fetch before it fails.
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

export interface PrefetchVoucherDetailDeps<
  TPrintFnData = unknown,
  TPrintError = Error,
  TPrintData = TPrintFnData,
  TPrintKey extends QueryKey = QueryKey,
  TJournalFnData = unknown,
  TJournalError = Error,
  TJournalData = TJournalFnData,
  TJournalKey extends QueryKey = QueryKey,
> {
  queryClient: QueryClient;
  orgSlug: string | null | undefined;
  getCurrentOrg: () => string | null | undefined;
  getPrintPayloadQueryOptions?:
    | ((id: string) => FetchQueryOptions<TPrintFnData, TPrintError, TPrintData, TPrintKey>)
    | undefined;
  getJournalGetQueryOptions?:
    | ((journalEntryId: string) => FetchQueryOptions<TJournalFnData, TJournalError, TJournalData, TJournalKey>)
    | undefined;
  isSaveData?: (() => boolean) | undefined;
  isVisible?: (() => boolean) | undefined;
  isCancelled?: (() => boolean) | undefined;
  staleTime?: number | undefined;
  now?: (() => number) | undefined;
  getEpoch?: (() => number) | undefined;
  ignoreInvalidatedWithinStaleTime?: boolean | undefined;
}

export async function prefetchVoucherDetail<
  TPrintFnData = unknown,
  TPrintError = Error,
  TPrintData = TPrintFnData,
  TPrintKey extends QueryKey = QueryKey,
  TJournalFnData = unknown,
  TJournalError = Error,
  TJournalData = TJournalFnData,
  TJournalKey extends QueryKey = QueryKey,
>(
  deps: PrefetchVoucherDetailDeps<
    TPrintFnData,
    TPrintError,
    TPrintData,
    TPrintKey,
    TJournalFnData,
    TJournalError,
    TJournalData,
    TJournalKey
  >,
  target: VoucherWarmTarget,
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

  const voucherId = normalizeVoucherUuid(target.voucherId);
  const journalEntryId = normalizeVoucherUuid(target.journalEntryId);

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
  if (target.warmPrintPayload && voucherId && deps.getPrintPayloadQueryOptions) {
    tasks.push(
      prefetchVoucherQuery(
        {
          ...baseDeps,
          getQueryOptions: deps.getPrintPayloadQueryOptions,
          expectedVersion: target.expectedVersion,
          expectedReversed: target.expectedReversed,
        },
        voucherId,
      ),
    );
  }
  if (target.warmJournal && journalEntryId && deps.getJournalGetQueryOptions) {
    tasks.push(
      prefetchVoucherQuery(
        {
          ...baseDeps,
          getQueryOptions: deps.getJournalGetQueryOptions,
        },
        journalEntryId,
      ),
    );
  }

  if (tasks.length === 0) return;
  await Promise.allSettled(tasks);
}

export interface IdleVoucherWarmHandle {
  cancel: () => void;
}

export interface ScheduleIdleVoucherWarmOptions {
  targets: readonly VoucherWarmTarget[];
  onWarm: (target: VoucherWarmTarget) => Promise<void> | void;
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

export function scheduleIdleVoucherWarm(
  options: ScheduleIdleVoucherWarmOptions,
): IdleVoucherWarmHandle {
  if (typeof window === 'undefined' || options.targets.length === 0) {
    return { cancel: () => undefined };
  }

  const checkVisible = options.isVisible ?? defaultIsVisible;
  const checkSaveData = options.isSaveData ?? isSaveDataEnabled;
  if (!checkVisible() || checkSaveData()) {
    return { cancel: () => undefined };
  }

  const checkCancelled = options.isCancelled;
  const timeoutMs = options.timeoutMs ?? VOUCHERS_IDLE_WARM_TIMEOUT_MS;
  const fallbackMs = options.fallbackMs ?? VOUCHERS_IDLE_WARM_FALLBACK_MS;
  const targets = options.targets.slice(0, VOUCHERS_IDLE_WARM_MAX);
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
