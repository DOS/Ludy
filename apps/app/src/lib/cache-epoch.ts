// SPDX-License-Identifier: AGPL-3.0-only
// Tracks per-QueryClient cache-clear epochs and a replayable concurrent optimistic transaction log (#9215, Refs #9213).
import type { QueryClient, QueryKey } from '@tanstack/react-query';

const epochs = new WeakMap<object, number>();
const patched = new WeakSet<object>();

export function bumpCacheEpoch(queryClient: QueryClient): number {
  const next = (epochs.get(queryClient) ?? 0) + 1;
  epochs.set(queryClient, next);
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
  if (typeof queryClient.getQueryState !== 'function') return true;
  return queryClient.getQueryState(queryKey)?.status !== 'error';
}

interface OptimisticSnapshotEntry {
  queryKey: QueryKey;
  data: unknown;
  capturedAtTxId: number;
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
  ops: OptimisticOp[];
  inFlightIds: Set<number>;
  dirtyKeysByTx: Map<number, readonly string[]>;
  dirtyCounts: Map<string, number>;
  settledCallbacks: Set<() => void>;
}

export function createOptimisticTxStore() {
  const states = new WeakMap<object, ClientTxState>();

  const ensureState = (queryClient: QueryClient): ClientTxState => {
    const epoch = getCacheEpoch(queryClient);
    const existing = states.get(queryClient);
    if (existing && existing.epoch === epoch) return existing;
    const fresh: ClientTxState = {
      epoch,
      nextTxId: 0,
      baseEntries: new Map(),
      ops: [],
      inFlightIds: new Set(),
      dirtyKeysByTx: new Map(),
      dirtyCounts: new Map(),
      settledCallbacks: new Set(),
    };
    states.set(queryClient, fresh);
    return fresh;
  };

  const releaseDirtyKeys = (state: ClientTxState, txId: number): void => {
    const dirtyKeys = state.dirtyKeysByTx.get(txId);
    if (!dirtyKeys) return;
    state.dirtyKeysByTx.delete(txId);
    for (const key of dirtyKeys) {
      const next = (state.dirtyCounts.get(key) ?? 0) - 1;
      if (next <= 0) state.dirtyCounts.delete(key);
      else state.dirtyCounts.set(key, next);
    }
  };

  const resetIfEmpty = (queryClient: QueryClient, state: ClientTxState): void => {
    if (state.inFlightIds.size > 0) return;
    state.baseEntries.clear();
    state.ops.length = 0;
    state.dirtyCounts.clear();
    state.dirtyKeysByTx.clear();
    state.settledCallbacks.clear();
    if (states.get(queryClient) === state) {
      states.delete(queryClient);
    }
  };

  const drainIfEmpty = (queryClient: QueryClient, state: ClientTxState): void => {
    if (state.inFlightIds.size > 0) return;
    const callbacks = state.epoch === getCacheEpoch(queryClient) ? [...state.settledCallbacks] : [];
    resetIfEmpty(queryClient, state);
    for (const cb of callbacks) {
      cb();
    }
  };

  return {
    isDirty(queryClient: QueryClient, key: string): boolean {
      const epoch = getCacheEpoch(queryClient);
      const state = states.get(queryClient);
      if (!state || state.epoch !== epoch) return false;
      return (state.dirtyCounts.get(key) ?? 0) > 0;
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
      const dirtyKeys = options.dirtyKeys ?? [];
      if (dirtyKeys.length > 0) {
        state.dirtyKeysByTx.set(txId, dirtyKeys);
        for (const key of dirtyKeys) {
          state.dirtyCounts.set(key, (state.dirtyCounts.get(key) ?? 0) + 1);
        }
      }
      state.inFlightIds.add(txId);

      try {
        if (typeof queryClient.cancelQueries === 'function') {
          await Promise.all(options.cancelKeys.map((queryKey) => queryClient.cancelQueries({ queryKey })));
        }
      } catch (err) {
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(state, txId);
        drainIfEmpty(queryClient, state);
        throw err;
      }

      const epochAfter = getCacheEpoch(queryClient);
      if (epochAfter !== epochBefore || state.epoch !== epochAfter) {
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(state, txId);
        resetIfEmpty(queryClient, state);
        return null;
      }

      if (typeof queryClient.getQueriesData === 'function') {
        for (const rootKey of options.rootKeys) {
          for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: rootKey })) {
            if (data === undefined || !isQueryWritable(queryClient, queryKey)) continue;
            const sig = JSON.stringify(queryKey);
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
          const sig = JSON.stringify(queryKey);
          if (!state.baseEntries.has(sig)) {
            state.baseEntries.set(sig, { queryKey, data, capturedAtTxId: txId });
          }
        }
      }

      state.ops.push({ id: txId, apply: options.apply });
      try {
        options.apply();
      } catch (err) {
        const idx = state.ops.findIndex((entry) => entry.id === txId);
        if (idx >= 0) state.ops.splice(idx, 1);
        state.inFlightIds.delete(txId);
        releaseDirtyKeys(state, txId);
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
      reconcile();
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

      for (const entry of state.baseEntries.values()) {
        if (isQueryWritable(queryClient, entry.queryKey)) {
          queryClient.setQueryData(entry.queryKey, entry.data);
        }
      }

      let activeReplayTxId: number | null = null;
      const hasOwnSet = Object.prototype.hasOwnProperty.call(queryClient, 'setQueryData');
      const rawOwnSet = queryClient.setQueryData;
      const origSetQueryData = queryClient.setQueryData.bind(queryClient);
      queryClient.setQueryData = ((queryKey: QueryKey, updater: unknown, options?: unknown) => {
        const entry = state.baseEntries.get(JSON.stringify(queryKey));
        // Only replay ops onto queries whose baseline was restored and captured at or before this op.
        if (!entry || (activeReplayTxId !== null && entry.capturedAtTxId > activeReplayTxId)) {
          return undefined;
        }
        return origSetQueryData(queryKey, updater as never, options as never);
      }) as typeof queryClient.setQueryData;

      try {
        for (const op of state.ops) {
          activeReplayTxId = op.id;
          op.apply();
        }
      } finally {
        if (hasOwnSet) {
          queryClient.setQueryData = rawOwnSet;
        } else {
          delete (queryClient as unknown as { setQueryData?: unknown }).setQueryData;
        }
      }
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
      releaseDirtyKeys(state, handle.txId);
      state.settledCallbacks.add(onAllSettled);
      drainIfEmpty(queryClient, state);
    },
  };
}
