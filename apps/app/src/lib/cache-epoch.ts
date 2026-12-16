// SPDX-License-Identifier: AGPL-3.0-only
// Tracks per-QueryClient cache-clear epochs so delayed optimistic rollbacks/reconciliations never restore stale org data across org switches.
import type { QueryClient } from '@tanstack/react-query';

const epochs = new WeakMap<object, number>();
const patched = new WeakSet<object>();

export function bumpCacheEpoch(queryClient: QueryClient): number {
  const next = (epochs.get(queryClient) ?? 0) + 1;
  epochs.set(queryClient, next);
  return next;
}

export function ensureCacheEpochTracked(queryClient: QueryClient): void {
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
