// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for hover-intent route data prefetch guards (#7905).
import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROUTE_PREFETCH_MIN_STALE_TIME_MS, isSaveDataEnabled, prefetchOrgQuery } from '../src/lib/route-prefetch.ts';

function stubBrowserEnv(options: { hasWindow?: boolean; saveData?: boolean } = {}) {
  const { hasWindow = true, saveData = false } = options;
  if (hasWindow) {
    vi.stubGlobal('window', {});
  } else {
    vi.stubGlobal('window', undefined);
  }
  vi.stubGlobal('navigator', {
    connection: { saveData },
  });
}

describe('prefetchOrgQuery (#7905)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bails early during SSR when window is undefined', async () => {
    stubBrowserEnv({ hasWindow: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue(['ok']);

    await prefetchOrgQuery(qc, 'acme', { queryKey: ['overview'], queryFn });

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('bails early when orgId is missing or blank', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue(['ok']);

    await prefetchOrgQuery(qc, null, { queryKey: ['overview'], queryFn });
    await prefetchOrgQuery(qc, undefined, { queryKey: ['overview'], queryFn });
    await prefetchOrgQuery(qc, '', { queryKey: ['overview'], queryFn });
    await prefetchOrgQuery(qc, '   ', { queryKey: ['overview'], queryFn });

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('bails early when navigator.connection.saveData is true', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: true });
    expect(isSaveDataEnabled()).toBe(true);

    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery');
    const queryFn = vi.fn().mockResolvedValue(['ok']);

    await prefetchOrgQuery(qc, 'acme', { queryKey: ['overview'], queryFn });

    expect(spy).not.toHaveBeenCalled();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('enforces staleTime >= 30_000 ms while preserving longer staleTime values', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'prefetchQuery').mockResolvedValue(undefined);
    const queryFn = vi.fn().mockResolvedValue(['ok']);

    await prefetchOrgQuery(qc, 'acme', { queryKey: ['k1'], queryFn });
    expect(spy).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        queryKey: ['k1'],
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
      }),
    );

    await prefetchOrgQuery(qc, 'acme', { queryKey: ['k2'], queryFn, staleTime: 5_000 });
    expect(spy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        queryKey: ['k2'],
        staleTime: ROUTE_PREFETCH_MIN_STALE_TIME_MS,
      }),
    );

    await prefetchOrgQuery(qc, 'acme', { queryKey: ['k3'], queryFn, staleTime: 120_000 });
    expect(spy).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        queryKey: ['k3'],
        staleTime: 120_000,
      }),
    );
  });

  it('silently swallows errors thrown by prefetchQuery or queryFn', async () => {
    stubBrowserEnv({ hasWindow: true, saveData: false });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    await expect(
      prefetchOrgQuery(qc, 'acme', {
        queryKey: ['failing-query'],
        queryFn: async () => {
          throw new Error('403 Forbidden');
        },
      }),
    ).resolves.toBeUndefined();

    vi.spyOn(qc, 'prefetchQuery').mockRejectedValueOnce(new Error('network boom'));
    await expect(
      prefetchOrgQuery(qc, 'acme', {
        queryKey: ['throwing-prefetch'],
        queryFn: async () => 'never',
      }),
    ).resolves.toBeUndefined();
  });
});
