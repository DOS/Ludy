// SPDX-License-Identifier: AGPL-3.0-only
// Regression test (#13280): a dead session (401) on a mounted query observer must trigger a single
// IndexedDB wipe and a single local sign-out without clearing in-memory QueryClient inside
// QueryCache.onError (which would cause a 401 refetch storm while auth().signOut is still pending).
import { QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../src/lib/errors.ts';

const authMocks = vi.hoisted(() => ({
  signOut: vi.fn(),
}));

const cacheMocks = vi.hoisted(() => ({
  wipeQueryCache: vi.fn(),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  serverOrigin: () => 'http://localhost:8080',
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: vi.fn(async () => null),
  afterMfaRefusal: vi.fn(async () => undefined),
  auth: () => ({ signOut: authMocks.signOut }),
  getConfig: () => ({ apiBase: '', modules: ['kernel'], authMode: 'supabase' }),
  secondFactorStillOwed: vi.fn(async () => false),
}));

vi.mock('../src/lib/query-cache-idb.ts', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/query-cache-idb.ts')>(
    '../src/lib/query-cache-idb.ts',
  );
  return {
    ...actual,
    wipeQueryCache: cacheMocks.wipeQueryCache,
  };
});

import { queryClient } from '../src/lib/api.ts';

describe('api.ts 401 session-expired handling (#13280)', () => {
  beforeEach(() => {
    queryClient.clear();
    authMocks.signOut.mockReset();
    cacheMocks.wipeQueryCache.mockReset();
  });

  afterEach(async () => {
    await queryClient.cancelQueries();
    queryClient.clear();
  });

  it('fetches me.get once and invokes local sign-out + IDB wipe once when 401 arrives during a slow signOut', async () => {
    let resolveSignOut!: () => void;
    authMocks.signOut.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSignOut = resolve;
        }),
    );
    cacheMocks.wipeQueryCache.mockResolvedValue(undefined);

    const fetchMe = vi.fn(async () => {
      throw new ApiError('UNAUTHENTICATED', 401, null);
    });

    const observer = new QueryObserver(queryClient, {
      queryKey: [['me', 'get'], { type: 'query' }],
      queryFn: fetchMe,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => undefined);

    // Wait across multiple ticks while auth().signOut is still unresolved.
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Mounted observer must NOT refetch in a 401 storm while signOut is pending.
    expect(fetchMe).toHaveBeenCalledTimes(1);
    expect(authMocks.signOut).toHaveBeenCalledTimes(1);
    expect(authMocks.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(cacheMocks.wipeQueryCache).toHaveBeenCalledTimes(1);
    // Wipe call inside QueryCache.onError must omit queryClient so the failed query stays in error state.
    expect(cacheMocks.wipeQueryCache).toHaveBeenCalledWith({ reason: 'session_expired' });
    expect(queryClient.getQueryState([['me', 'get'], { type: 'query' }])?.status).toBe('error');

    resolveSignOut();
    await new Promise((resolve) => setTimeout(resolve, 10));
    unsubscribe();
  });
});
