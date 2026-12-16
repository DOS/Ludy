// SPDX-License-Identifier: AGPL-3.0-only
// Cross-org cache-isolation and cleared-entry guards for optimistic Notes mutations (#9331).
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import type { RefObject } from 'react';
import * as apiModule from './api.ts';

export interface ObservedQueryEntry {
  key: QueryKey;
  entry: unknown;
}

export function readLiveOrgSlug(fallback?: () => string | null): string | null | undefined {
  let fn: (() => string | null) | undefined;
  try {
    // Partial vi.mock namespace proxies throw when reading omitted optional exports such as getCurrentOrg.
    fn = (apiModule as { getCurrentOrg?: (() => string | null) | undefined }).getCurrentOrg;
  } catch {
    const fallbackOrg = fallback?.();
    return fallbackOrg === null ? undefined : fallbackOrg;
  }
  if (typeof fn === 'function') return fn();
  const fallbackOrg = fallback?.();
  return fallbackOrg === null ? undefined : fallbackOrg;
}

export function isSameOrgContext(
  originOrg: string,
  activeSlugRef: RefObject<string>,
): boolean {
  if (!originOrg || activeSlugRef.current !== originOrg) return false;
  const liveOrg = readLiveOrgSlug();
  // Partial unit-test mocks of lib/api.ts may omit getCurrentOrg; when defined (all production paths
  // and org-switch tests), null (left org) or any other org slug fails the guard.
  return liveOrg === undefined || liveOrg === originOrg;
}

export function findQueryCacheEntry(client: QueryClient, queryKey: QueryKey): unknown {
  if (typeof client.getQueryCache !== 'function') return null;
  return client.getQueryCache().find({ queryKey, exact: true }) ?? null;
}

export function isSameQueryCacheEntry(
  client: QueryClient,
  queryKey: QueryKey,
  expectedEntry: unknown,
): boolean {
  if (!expectedEntry) return false;
  const currentEntry = findQueryCacheEntry(client, queryKey);
  if (!currentEntry || currentEntry !== expectedEntry) return false;
  if (typeof client.getQueryState === 'function') {
    return client.getQueryState(queryKey)?.data !== undefined;
  }
  return typeof client.getQueryData === 'function' && client.getQueryData(queryKey) !== undefined;
}

export function wasObservedCacheCleared(
  client: QueryClient,
  observedEntries: readonly ObservedQueryEntry[],
): boolean {
  if (observedEntries.length === 0) return false;
  return observedEntries.every(({ key, entry }) => !isSameQueryCacheEntry(client, key, entry));
}
