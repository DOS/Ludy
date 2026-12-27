// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for root org URLs (/<slug>/...), legacy /o/<slug>/* redirects, and non-shadowing of static routes (#8760).
import { MODULE_IDS } from '@ludy/kernel-contract';
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parseOrgPathname } from '../src/lib/org-path.ts';

const session = vi.hoisted(() => ({ modules: ['kernel'] as string[], token: 'token' as string | null }));
vi.mock('../src/lib/auth.ts', async (original) => ({
  ...(await original<typeof import('../src/lib/auth.ts')>()),
  accessToken: async () => session.token,
  needsSecondFactor: async () => false,
  getConfig: () => ({ modules: session.modules }),
}));

type Router = (typeof import('../src/router.tsx'))['router'];
type ApiMod = typeof import('../src/lib/api.ts');
let appRouter: Router;
let appOrpc: ApiMod['orpc'];
let appQueryClient: ApiMod['queryClient'];
let appSetCurrentOrg: ApiMod['setCurrentOrg'];
let originalQueryDefaults: ReturnType<ApiMod['queryClient']['getDefaultOptions']> | undefined;

beforeAll(async () => {
  session.modules = [...MODULE_IDS];
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost', hash: '', pathname: '/', search: '' },
    addEventListener() {},
    removeEventListener() {},
    localStorage: storage,
    sessionStorage: storage,
  });
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('sessionStorage', storage);
  // Keep offline router tests isolated from real localhost sockets (#13341).
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('fetch failed');
    }),
  );
  ({ router: appRouter } = await import('../src/router.tsx'));
  ({ orpc: appOrpc, queryClient: appQueryClient, setCurrentOrg: appSetCurrentOrg } = await import('../src/lib/api.ts'));
  // Disable background retry timers on the shared queryClient so fire-and-forget orgRoute prefetches settle
  // immediately instead of firing 1000ms later and invalidating seeded me.get cache entries mid-test (#13341).
  originalQueryDefaults = appQueryClient.getDefaultOptions();
  appQueryClient.setDefaultOptions({
    ...originalQueryDefaults,
    queries: {
      ...originalQueryDefaults.queries,
      retry: false,
    },
  });
}, 30_000);

afterEach(async () => {
  if (appQueryClient) {
    await appQueryClient.cancelQueries();
    appQueryClient.clear();
  }
  appSetCurrentOrg?.(null);
});

afterAll(async () => {
  if (appQueryClient) {
    await appQueryClient.cancelQueries();
    appQueryClient.clear();
    if (originalQueryDefaults) {
      appQueryClient.setDefaultOptions(originalQueryDefaults);
    }
  }
  appSetCurrentOrg?.(null);
  vi.unstubAllGlobals();
});

type MeData = Awaited<ReturnType<ApiMod['client']['me']['get']>>;

async function seedMe(data: MeData) {
  const meKey = appOrpc.me.get.queryOptions().queryKey;
  await appQueryClient.cancelQueries({ queryKey: meKey, exact: true });
  appQueryClient.setQueryData(meKey, data);
}

async function navigateTo(initialUrl: string) {
  const testRouter = createRouter({
    routeTree: appRouter.routeTree,
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
    isServer: false,
  });
  await testRouter.load();
  return testRouter;
}

describe('parseOrgPathname (#8760)', () => {
  it('parses root org URLs and legacy /o/ URLs', () => {
    expect(parseOrgPathname('/acme/overview')).toEqual({
      slug: 'acme',
      segments: ['overview'],
      screen: 'overview',
      legacy: false,
    });
    expect(parseOrgPathname('/$slug/print/social-plan')).toEqual({
      slug: '$slug',
      segments: ['print', 'social-plan'],
      screen: 'print/social-plan',
      legacy: false,
    });
    expect(parseOrgPathname('/o/acme/social/inbox')).toEqual({
      slug: 'acme',
      segments: ['social', 'inbox'],
      screen: 'social/inbox',
      legacy: true,
    });
    expect(parseOrgPathname('/acme')).toEqual({
      slug: 'acme',
      segments: [],
      screen: '',
      legacy: false,
    });
  });

  it('returns null for static top-level non-org routes', () => {
    for (const path of [
      '/',
      '/login',
      '/clients',
      '/mfa',
      '/reset-password',
      '/onboarding',
      '/careers/acme',
      '/-/sign/p/acme',
      '/-/invite',
      '/api/config',
      '/oauth/interaction/123',
      '/channels/oauth/meta/callback',
      '/calendar/oauth/google/callback',
      '/meetings/oauth/zoom/callback',
      '/marketplace/oauth/lazada/callback',
      '/connect',
      '/connect/done',
      '/kiosk',
    ]) {
      expect(parseOrgPathname(path), path).toBeNull();
    }
  });
});

describe('root org URL routing and legacy /o/ redirects (#8760)', () => {
  it('resolves /<slug>/overview directly under orgRoute', async () => {
    const r = await navigateTo('/acme/overview');
    expect(r.state.location.pathname).toBe('/acme/overview');
    expect(r.state.matches.map((m) => m.routeId)).toContain('/$slug/overview');
  });

  it('redirects /o/<slug>/overview?tab=x#y to /<slug>/overview?tab=x#y preserving search and hash', async () => {
    const r = await navigateTo('/o/acme/overview?tab=x#y');
    expect(r.state.location.pathname).toBe('/acme/overview');
    expect(r.state.location.searchStr).toBe('?tab=x');
    expect(r.state.location.hash).toBe('y');
  });

  it('redirects /<slug> to /<slug>/vy (#10889)', async () => {
    const r = await navigateTo('/acme');
    expect(r.state.location.pathname).toBe('/acme/vy');
  });

  it('redirects /o/<slug>?tab=x#y to /<slug>/vy?tab=x#y (#10889)', async () => {
    const r = await navigateTo('/o/acme?tab=x#y');
    expect(r.state.location.pathname).toBe('/acme/vy');
    expect(r.state.location.searchStr).toBe('?tab=x');
    expect(r.state.location.hash).toBe('y');
  });

  it('redirects nested legacy /o/<slug>/social/inbox?status=new#top preserving full subpath, query, and hash', async () => {
    const r = await navigateTo('/o/acme/social/inbox?status=new#top');
    expect(r.state.location.pathname).toBe('/acme/social/inbox');
    expect(r.state.location.searchStr).toBe('?status=new');
    expect(r.state.location.hash).toBe('top');
  });

  it('never lets dynamic /$slug shadow static top-level routes', async () => {
    session.token = null;
    try {
      const login = await navigateTo('/login');
      expect(login.state.matches.at(-1)?.routeId).toBe('/login');
    } finally {
      session.token = 'token';
    }

    const careers = await navigateTo('/careers/acme');
    expect(careers.state.matches.at(-1)?.routeId).toBe('/careers/$orgSlug');

    const signHub = await navigateTo('/-/sign/p/acme');
    expect(signHub.state.matches.at(-1)?.routeId).toBe('/-/sign/p/$orgSlug');

    const onboarding = await navigateTo('/onboarding');
    expect(onboarding.state.matches.at(-1)?.routeId).toBe('/onboarding');
  });

  it('redirects already-signed-in users away from /login straight into their workspace (#13150)', async () => {
    const acmeMe = {
      userId: '00000000-0000-4000-8000-000000000010',
      email: 'owner@example.com',
      displayName: null,
      orgs: [{ orgId: '00000000-0000-4000-8000-000000000001', slug: 'acme', name: 'Acme', role: 'owner' as const }],
      activeOrgId: '00000000-0000-4000-8000-000000000001',
    };
    for (const entry of ['/login', '/login?auto=1', '/login?mode=signup']) {
      await seedMe(acmeMe);
      const result = await navigateTo(entry);
      expect(result.state.location.pathname, entry).toBe('/acme/vy');
    }
  });

  it('redirects retired /clients through / to the active or first org Vy workspace without matching /$slug (#11001)', async () => {
    const baseMe = {
      userId: '00000000-0000-4000-8000-000000000010',
      email: 'owner@example.com',
      displayName: null,
    };
    const orgs = [
      { orgId: '00000000-0000-4000-8000-000000000001', slug: 'acme', name: 'Acme', role: 'owner' as const },
      { orgId: '00000000-0000-4000-8000-000000000002', slug: 'beta', name: 'Beta', role: 'owner' as const },
    ];
    await seedMe({ ...baseMe, orgs, activeOrgId: null });
    const firstOrg = await navigateTo('/clients');
    expect(firstOrg.state.location.pathname).toBe('/acme/vy');

    await seedMe({ ...baseMe, orgs, activeOrgId: '00000000-0000-4000-8000-000000000002' });
    const activeOrg = await navigateTo('/clients');
    expect(activeOrg.state.location.pathname).toBe('/beta/vy');

    await seedMe({ ...baseMe, orgs: [], activeOrgId: null });
    const empty = await navigateTo('/clients');
    expect(empty.state.location.pathname).toBe('/onboarding');
  });
});
