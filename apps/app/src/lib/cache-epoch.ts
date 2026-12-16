// SPDX-License-Identifier: AGPL-3.0-only
// Tracks per-QueryClient cache-clear epochs and a replayable concurrent optimistic transaction log (#9215, Refs #9213).
import {
  hashKey,
  partialMatchKey,
  type DefaultError,
  type InvalidateQueryFilters,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';

const epochs = new WeakMap<object, number>();
const patched = new WeakSet<object>();
const activeReplayCheck = new WeakMap<object, (queryKey: QueryKey) => boolean>();
const preBumpQueryUpdateCounts = new WeakMap<object, number>();

interface ActiveStoreRegistration {
  epoch: number;
  matchesQuery: (queryKey: QueryKey) => boolean;
  watchedRoots: () => readonly QueryKey[];
  addDeferred: (fn: () => void) => void;
  deactivate: () => void;
}

const activeClientStores = new WeakMap<object, Set<ActiveStoreRegistration>>();

export function matchesQueryKeyPrefix(prefix: QueryKey, queryKey: QueryKey): boolean {
  if (prefix.length === 0 || queryKey.length < prefix.length) return false;
  return partialMatchKey(queryKey, prefix);
}

function queryKeysOverlap(a: QueryKey, b: QueryKey): boolean {
  return matchesQueryKeyPrefix(a, b) || matchesQueryKeyPrefix(b, a);
}

export function bumpCacheEpoch(queryClient: QueryClient): number {
  const next = (epochs.get(queryClient) ?? 0) + 1;
  epochs.set(queryClient, next);
  if (typeof queryClient.getQueryCache === 'function') {
    for (const query of queryClient.getQueryCache().getAll()) {
      preBumpQueryUpdateCounts.set(query, query.state.dataUpdateCount);
    }
  }
  const stores = activeClientStores.get(queryClient);
  if (stores) {
    activeClientStores.delete(queryClient);
    for (const store of stores) {
      store.deactivate();
    }
  }
  return next;
}

function ensureCacheEpochTracked(queryClient: QueryClient): void {
  if (patched.has(queryClient)) return;
  patched.add(queryClient);
  if (typeof queryClient.clear === 'function') {
    const originalClear = queryClient.clear.bind(queryClient);
    queryClient.clear = () => {
      bumpCacheEpoch(queryClient);
      originalClear();
    };
  }
}

export function getCacheEpoch(queryClient: QueryClient): number {
  ensureCacheEpochTracked(queryClient);
  return epochs.get(queryClient) ?? 0;
}

export type OrgScopedKeepPreviousDataFn = <
  TData = unknown,
  TQueryFnData = unknown,
  TError = DefaultError,
  TQueryData = unknown,
  TQueryKey extends QueryKey = QueryKey,
>(
  previousData: TData | undefined,
  previousQuery: Query<TQueryFnData, TError, TQueryData, TQueryKey> | undefined,
) => TData | undefined;

/**
 * Org- and epoch-scoped replacement for TanStack Query's `keepPreviousData`.
 * Prevents cross-org placeholder leaks if a QueryObserver survives `queryClient.clear()` or `bumpCacheEpoch()`.
 */
export function createOrgScopedKeepPreviousData(
  queryClient: QueryClient,
  slug: string,
  getLiveOrg?: () => string | null | undefined,
): OrgScopedKeepPreviousDataFn {
  const originEpoch = getCacheEpoch(queryClient);
  const originLiveOrg = getLiveOrg?.();
  return (previousData, previousQuery) => {
    if (previousData === undefined || !previousQuery) return undefined;
    if (typeof slug !== 'string' || slug.length === 0) return undefined;
    if (getCacheEpoch(queryClient) !== originEpoch) return undefined;
    const liveOrg = getLiveOrg?.();
    if (liveOrg !== undefined) {
      if (liveOrg !== null && liveOrg !== slug) return undefined;
      if (originLiveOrg !== undefined && originLiveOrg !== null && liveOrg === null) return undefined;
    }
    const dataUpdatedAt = previousQuery.state?.dataUpdatedAt;
    if (typeof dataUpdatedAt === 'number' && dataUpdatedAt <= 0 && previousQuery.state?.data === undefined) {
      return undefined;
    }
    const bumpedUpdateCount = preBumpQueryUpdateCounts.get(previousQuery);
    if (bumpedUpdateCount !== undefined && bumpedUpdateCount === previousQuery.state.dataUpdateCount) {
      return undefined;
    }
    if (typeof queryClient.getQueryCache === 'function') {
      const cache = queryClient.getQueryCache();
      const cachedQuery =
        typeof previousQuery.queryHash === 'string' && typeof cache.get === 'function'
          ? cache.get(previousQuery.queryHash)
          : typeof cache.find === 'function'
            ? cache.find({ queryKey: previousQuery.queryKey, exact: true })
            : undefined;
      if (cachedQuery !== previousQuery) return undefined;
    }
    return previousData;
  };
}

export function invalidateQueriesWithOptimisticGuard(
  queryClient: QueryClient,
  filters: InvalidateQueryFilters = {},
): Promise<void> {
  if (typeof queryClient.invalidateQueries !== 'function') return Promise.resolve();
  const currentEpoch = getCacheEpoch(queryClient);
  const stores = activeClientStores.get(queryClient);
  const activeStoresSnapshot = stores ? Array.from(stores).filter((store) => store.epoch === currentEpoch) : [];
  if (activeStoresSnapshot.length === 0) {
    return queryClient.invalidateQueries(filters);
  }
  const prePassRoots = new Map<ActiveStoreRegistration, readonly QueryKey[]>(
    activeStoresSnapshot.map((store) => [store, store.watchedRoots()]),
  );
  const originalPredicate = filters.predicate;
  const blockedQuerySigs = new Set<string>();
  const blockingStores = new Set<ActiveStoreRegistration>();
  const promise = queryClient.invalidateQueries({
    ...filters,
    predicate: (query: Query) => {
      if (originalPredicate && !originalPredicate(query)) return false;
      let blocked = false;
      for (const store of activeStoresSnapshot) {
        if (store.matchesQuery(query.queryKey)) {
          blockingStores.add(store);
          blocked = true;
        }
      }
      if (blocked) blockedQuerySigs.add(hashKey(query.queryKey));
      return !blocked;
    },
  });
  if (filters.exact !== true) {
    const filterKey = filters.queryKey;
    for (const store of activeStoresSnapshot) {
      if (blockingStores.has(store)) continue;
      const roots = prePassRoots.get(store) ?? [];
      if (
        roots.length > 0 &&
        (filterKey === undefined || filterKey.length === 0 || roots.some((root) => queryKeysOverlap(filterKey, root)))
      ) {
        blockingStores.add(store);
      }
    }
  }
  if (blockingStores.size > 0) {
    const blockedRootPrefixes = Array.from(blockingStores).flatMap((store) => prePassRoots.get(store) ?? []);
    const remaining = new Set(blockingStores);
    for (const store of blockingStores) {
      store.addDeferred(() => {
        remaining.delete(store);
        if (remaining.size === 0 && getCacheEpoch(queryClient) === currentEpoch) {
          void queryClient.invalidateQueries({
            ...filters,
            predicate: (query: Query) => {
              const matchesBlocked =
                blockedQuerySigs.has(hashKey(query.queryKey)) ||
                blockedRootPrefixes.some((root) => matchesQueryKeyPrefix(root, query.queryKey));
              if (!matchesBlocked) return false;
              return originalPredicate ? originalPredicate(query) : true;
            },
          });
        }
      });
    }
  }
  return promise;
}

export function extractOrpcQueryInput(queryKey: QueryKey): Record<string, unknown> | null {
  for (let i = queryKey.length - 1; i >= 0; i -= 1) {
    const part = queryKey[i];
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
    const obj = part as Record<string, unknown>;
    if (obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)) {
      return obj.input as Record<string, unknown>;
    }
    return obj;
  }
  return null;
}

export function isQueryWritable(queryClient: QueryClient, queryKey: QueryKey): boolean {
  if (typeof queryClient.getQueryState === 'function' && queryClient.getQueryState(queryKey)?.status === 'error') {
    return false;
  }
  const replayFilter = activeReplayCheck.get(queryClient);
  return replayFilter ? replayFilter(queryKey) : true;
}

interface OptimisticSnapshotEntry {
  queryKey: QueryKey;
  data: unknown;
  capturedAtTxId: number;
  replayTxIdsAtCapture?: ReadonlySet<number> | undefined;
}

function canReplayOnEntry(entry: OptimisticSnapshotEntry, opId: number): boolean {
  return entry.capturedAtTxId <= opId || Boolean(entry.replayTxIdsAtCapture?.has(opId));
}

export interface OptimisticTxHandle {
  epoch: number;
  txId: number;
}

interface OptimisticOp {
  id: number;
  apply: () => void;
}

interface ClientTxState {
  epoch: number;
  nextTxId: number;
  baseEntries: Map<string, OptimisticSnapshotEntry>;
  watchedRootKeys: Map<string, QueryKey>;
  ops: OptimisticOp[];
  inFlightIds: Set<number>;
  dirtyKeysByTx: Map<number, readonly string[]>;
  dirtyCounts: Map<string, number>;
  settledCallbacks: Set<() => void>;
  deferredInvalidations: Set<() => void>;
  mutatingDepth: number;
  registration: ActiveStoreRegistration | null;
  unsubscribeCache?: (() => void) | undefined;
}

export function createOptimisticTxStore() {
  const states = new WeakMap<object, ClientTxState>();
  const dirtyListeners = new WeakMap<object, Set<() => void>>();

  const notifyDirtyListeners = (queryClient: QueryClient): void => {
    const listeners = dirtyListeners.get(queryClient);
    if (!listeners || listeners.size === 0) return;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const matchesStateQueries = (state: ClientTxState, queryKey: QueryKey): boolean => {
    for (const rootKey of state.watchedRootKeys.values()) {
      if (matchesQueryKeyPrefix(rootKey, queryKey)) return true;
    }
    return false;
  };

  const withMutationGuard = (state: ClientTxState, fn: () => void): void => {
    state.mutatingDepth += 1;
    try {
      fn();
    } finally {
      state.mutatingDepth -= 1;
    }
  };

  const deactivateCacheHooks = (queryClient: QueryClient, state: ClientTxState): void => {
    if (state.registration) {
      const regSet = activeClientStores.get(queryClient);
      regSet?.delete(state.registration);
      if (regSet && regSet.size === 0) {
        activeClientStores.delete(queryClient);
      }
      state.registration = null;
    }
    if (state.unsubscribeCache) {
      state.unsubscribeCache();
      state.unsubscribeCache = undefined;
    }
  };

  const activateCacheHooks = (queryClient: QueryClient, state: ClientTxState): void => {
    if (!state.registration) {
      const reg: ActiveStoreRegistration = {
        epoch: state.epoch,
        matchesQuery: (queryKey) =>
          state.epoch === getCacheEpoch(queryClient) &&
          state.inFlightIds.size > 0 &&
          matchesStateQueries(state, queryKey),
        watchedRoots: () => Array.from(state.watchedRootKeys.values()),
        addDeferred: (fn) => {
          state.deferredInvalidations.add(fn);
        },
        deactivate: () => {
          const hadDirty = state.dirtyCounts.size > 0;
          deactivateCacheHooks(queryClient, state);
          state.inFlightIds.clear();
          state.baseEntries.clear();
          state.watchedRootKeys.clear();
          state.ops.length = 0;
          state.dirtyCounts.clear();
          state.dirtyKeysByTx.clear();
          state.settledCallbacks.clear();
          state.deferredInvalidations.clear();
          if (states.get(queryClient) === state) {
            states.delete(queryClient);
          }
          if (hadDirty) {
            notifyDirtyListeners(queryClient);
          }
        },
      };
      state.registration = reg;
      let regSet = activeClientStores.get(queryClient);
      if (!regSet) {
        regSet = new Set();
        activeClientStores.set(queryClient, regSet);
      }
      regSet.add(reg);
    }
    if (!state.unsubscribeCache && typeof queryClient.getQueryCache === 'function') {
      state.unsubscribeCache = queryClient.getQueryCache().subscribe((event: QueryCacheNotifyEvent) => {
        if (state.mutatingDepth > 0) return;
        if (state.epoch !== getCacheEpoch(queryClient) || state.inFlightIds.size === 0) return;
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const query = event.query;
        if (query.state.status !== 'success' || query.state.data === undefined) return;
        if (!matchesStateQueries(state, query.queryKey)) return;

        const sig = hashKey(query.queryKey);
        state.baseEntries.set(sig, {
          queryKey: query.queryKey,
          data: query.state.data,
          capturedAtTxId: state.nextTxId + 1,
          replayTxIdsAtCapture: new Set(state.inFlightIds),
        });
        withMutationGuard(state, () => {
          activeReplayCheck.set(queryClient, (candidateKey) => hashKey(candidateKey) === sig);
          try {
            for (const op of state.ops) {
              if (state.inFlightIds.has(op.id)) {
                op.apply();
              }
            }
          } finally {
            activeReplayCheck.delete(queryClient);
          }
        });
      });
    }
  };

  const ensureState = (queryClient: QueryClient): ClientTxState => {
    const epoch = getCacheEpoch(queryClient);
    const existing = states.get(queryClient);
    if (existing && existing.epoch === epoch) return existing;
    if (existing) {
      deactivateCacheHooks(queryClient, existing);
    }
    const fresh: ClientTxState = {
      epoch,
      nextTxId: 0,
      baseEntries: new Map(),
      watchedRootKeys: new Map(),
      ops: [],
      inFlightIds: new Set(),
      dirtyKeysByTx: new Map(),
      dirtyCounts: new Map(),
      settledCallbacks: new Set(),
      deferredInvalidations: new Set(),
      mutatingDepth: 0,
      registration: null,
    };
    states.set(queryClient, fresh);
    return fresh;
  };

  const releaseDirtyKeys = (queryClient: QueryClient, state: ClientTxState, txId: number): void => {
    const dirtyKeys = state.dirtyKeysByTx.get(txId);
    if (!dirtyKeys || dirtyKeys.length === 0) return;
    state.dirtyKeysByTx.delete(txId);
    for (const key of dirtyKeys) {
      const next = (state.dirtyCounts.get(key) ?? 0) - 1;
      if (next <= 0) state.dirtyCounts.delete(key);
      else state.dirtyCounts.set(key, next);
    }
    notifyDirtyListeners(queryClient);
  };

  const resetIfEmpty = (queryClient: QueryClient, state: ClientTxState): void => {
    if (state.inFlightIds.size > 0) return;
    deactivateCacheHooks(queryClient, state);
    state.baseEntries.clear();
    state.watchedRootKeys.clear();
    state.ops.length = 0;
    state.dirtyCounts.clear();
    state.dirtyKeysByTx.clear();
    state.settledCallbacks.clear();
    state.deferredInvalidations.clear();
    if (states.get(queryClient) === state) {
      states.delete(queryClient);
    }
  };

  const drainIfEmpty = (queryClient: QueryClient, state: ClientTxState): void => {
    if (state.inFlightIds.size > 0) return;
    const sameEpoch = state.epoch === getCacheEpoch(queryClient);
    const callbacks = sameEpoch ? [...state.settledCallbacks] : [];
    const deferred = sameEpoch ? [...state.deferredInvalidations] : [];
    resetIfEmpty(queryClient, state);
    for (const cb of callbacks) {
      cb();
    }
    for (const fn of deferred) {
      fn();
    }
  };

  return {
    isDirty(queryClient: QueryClient, key: string): boolean {
      const epoch = getCacheEpoch(queryClient);
      const state = states.get(queryClient);
      if (!state || state.epoch !== epoch) return false;
      return (state.dirtyCounts.get(key) ?? 0) > 0;
    },

    subscribeDirty(queryClient: QueryClient, listener: () => void): () => void {
      if (!queryClient || typeof queryClient !== 'object') return () => undefined;
      let listeners = dirtyListeners.get(queryClient);
      if (!listeners) {
        listeners = new Set();
        dirtyListeners.set(queryClient, listeners);
      }
      listeners.add(listener);
      return () => {
        const current = dirtyListeners.get(queryClient);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) dirtyListeners.delete(queryClient);
      };
    },

    async snapshotAndEnqueue(
      queryClient: QueryClient,
      options: {
        cancelKeys: readonly QueryKey[];
        rootKeys: readonly QueryKey[];
        exactKeys?: readonly QueryKey[] | undefined;
        dirtyKeys?: readonly string[] | undefined;
        apply: () => void;
      },
    ): Promise<OptimisticTxHandle | null> {
      const epochBefore = getCacheEpoch(queryClient);
      const state = ensureState(queryClient);
      const txId = ++state.nextTxId;
      for (const rootKey of options.rootKeys) {
        state.watchedRootKeys.set(hashKey(rootKey), rootKey);
      }
      if (options.exactKeys) {
        for (const exactKey of options.exactKeys) {
          state.watchedRootKeys.set(hashKey(exactKey), exactKey);
        }
      }
      const dirtyKeys = options.dirtyKeys ?? [];
      if (dirtyKeys.length > 0) {
        state.dirtyKeysByTx.set(txId, dirtyKeys);
        for (const key of dirtyKeys) {
          state.dirtyCounts.set(key, (state.dirtyCounts.get(key) ?? 0) + 1);
        }
        notifyDirtyListeners(queryClient);
      }
      state.inFlightIds.add(txId);
      activateCacheHooks(queryClient, state);

      try {
        if (typeof queryClient.cancelQueries === 'function') {
          await Promise.all(options.cancelKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
        }
      } catch (err) {
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(queryClient, state, txId);
        drainIfEmpty(queryClient, state);
        throw err;
      }

      const epochAfter = getCacheEpoch(queryClient);
      if (epochAfter !== epochBefore || state.epoch !== epochAfter) {
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(queryClient, state, txId);
        resetIfEmpty(queryClient, state);
        return null;
      }

      if (typeof queryClient.getQueriesData === 'function') {
        for (const rootKey of options.rootKeys) {
          for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: rootKey })) {
            if (data === undefined || !isQueryWritable(queryClient, queryKey)) continue;
            const sig = hashKey(queryKey);
            if (!state.baseEntries.has(sig)) {
              state.baseEntries.set(sig, { queryKey, data, capturedAtTxId: txId });
            }
          }
        }
      }
      if (options.exactKeys && typeof queryClient.getQueryData === 'function') {
        for (const queryKey of options.exactKeys) {
          const data = queryClient.getQueryData(queryKey);
          if (data === undefined || !isQueryWritable(queryClient, queryKey)) continue;
          const sig = hashKey(queryKey);
          if (!state.baseEntries.has(sig)) {
            state.baseEntries.set(sig, { queryKey, data, capturedAtTxId: txId });
          }
        }
      }

      state.ops.push({ id: txId, apply: options.apply });
      try {
        withMutationGuard(state, options.apply);
      } catch (err) {
        const idx = state.ops.findIndex((entry) => entry.id === txId);
        if (idx >= 0) state.ops.splice(idx, 1);
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(queryClient, state, txId);
        drainIfEmpty(queryClient, state);
        throw err;
      }
      return { epoch: epochAfter, txId };
    },

    updateOp(queryClient: QueryClient, handle: OptimisticTxHandle | null | undefined, reconcile: () => void): void {
      if (!handle) return;
      const epoch = getCacheEpoch(queryClient);
      if (epoch !== handle.epoch) return;
      const state = states.get(queryClient);
      if (!state || state.epoch !== epoch) return;
      const op = state.ops.find((entry) => entry.id === handle.txId);
      if (op) {
        const prevApply = op.apply;
        op.apply = () => {
          prevApply();
          reconcile();
        };
      }
      withMutationGuard(state, reconcile);
    },

    rollback(queryClient: QueryClient, handle: OptimisticTxHandle | null | undefined): boolean {
      if (!handle || typeof queryClient.setQueryData !== 'function') return false;
      const epoch = getCacheEpoch(queryClient);
      if (epoch !== handle.epoch) return false;
      const state = states.get(queryClient);
      if (!state || state.epoch !== epoch) return false;

      const idx = state.ops.findIndex((entry) => entry.id === handle.txId);
      if (idx < 0) return false;
      state.ops.splice(idx, 1);

      let activeReplayTxId: number | null = null;
      withMutationGuard(state, () => {
        for (const entry of state.baseEntries.values()) {
          if (isQueryWritable(queryClient, entry.queryKey)) {
            queryClient.setQueryData(entry.queryKey, entry.data);
          }
        }

        activeReplayCheck.set(queryClient, (queryKey) => {
          const entry = state.baseEntries.get(hashKey(queryKey));
          // Replay ops only onto queries whose baseline was restored and that predate (or were still in flight for) this op.
          return Boolean(entry && (activeReplayTxId === null || canReplayOnEntry(entry, activeReplayTxId)));
        });
        try {
          for (const op of state.ops) {
            activeReplayTxId = op.id;
            op.apply();
          }
        } finally {
          activeReplayCheck.delete(queryClient);
        }
      });
      return true;
    },

    settle(
      queryClient: QueryClient,
      handle: OptimisticTxHandle | null | undefined,
      onAllSettled: () => void,
    ): void {
      if (!handle) return;
      const epoch = getCacheEpoch(queryClient);
      if (epoch !== handle.epoch) return;
      const state = states.get(queryClient);
      if (!state || state.epoch !== epoch) return;

      state.inFlightIds.delete(handle.txId);
      releaseDirtyKeys(queryClient, state, handle.txId);
      state.settledCallbacks.add(onAllSettled);
      drainIfEmpty(queryClient, state);
    },
  };
}
