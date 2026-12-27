// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for per-tab workspace auth isolation on in-person ceremony tabs (#4278, #4394).
import { afterEach, describe, expect, it, vi } from 'vitest';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    get length() {
      return data.size;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
    clear() {
      data.clear();
    },
  };
}

function setupBrowser(href: string, initialLocal: Record<string, string> = {}, initialSession: Record<string, string> = {}) {
  const url = new URL(href);
  const localStorage = createMemoryStorage(initialLocal);
  const sessionStorage = createMemoryStorage(initialSession);
  const location = {
    get href() {
      return url.href;
    },
    get pathname() {
      return url.pathname;
    },
    get search() {
      return url.search;
    },
    get hash() {
      return url.hash;
    },
    get origin() {
      return url.origin;
    },
  };
  const history = {
    state: null,
    replaceState: (_s: unknown, _t: string, to: string) => {
      const next = new URL(to, url);
      url.pathname = next.pathname;
      url.search = next.search;
      url.hash = next.hash;
    },
  };
  vi.stubGlobal('window', { location, history, localStorage, sessionStorage });
  vi.stubGlobal('document', {});
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const target = String(input);
      if (target.endsWith('/api/config')) {
        return new Response(
          JSON.stringify({
            authUrl: 'https://auth.example.test/auth/v1',
            authAnonKey: 'anon-key',
            aiEnabled: false,
            inboundEnabled: false,
            mailEnabled: false,
            modules: ['kernel', 'sign'],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch in isolation test: ${target}`);
    }),
  );
  return { url, localStorage, sessionStorage };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const SAMPLE_SESSION = JSON.stringify({
  access_token: 'workspace-host-secret-jwt',
  refresh_token: 'workspace-refresh-token',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user: { id: '01900000-0000-7000-8000-000000000011', email: 'staff@example.com' },
});

describe('In-person ceremony per-tab workspace auth isolation (#4278, #4394)', () => {
  it('marks sessionStorage from /-/sign?in_person=1 and isolates auth() from host localStorage without breaking normal tabs', async () => {
    const { url, localStorage, sessionStorage } = setupBrowser('https://app.ludy.vn/-/sign?in_person=1#token123', {
      'ludy-auth': SAMPLE_SESSION,
      'crove-auth-code-verifier': 'legacy-pkce-verifier',
    });

    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);
    expect(sessionStorage.getItem(signHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY)).toBe('1');

    // Navigating away in the same tab keeps isolation sticky in sessionStorage.
    url.pathname = '/acme/overview';
    url.search = '';
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);

    // Host workspace session and legacy keys in localStorage are never read or deleted.
    await authMod.settleCallback();
    authMod.migrateAuthStorage();
    expect(await authMod.accessToken()).toBeNull();
    expect(await authMod.needsSecondFactor()).toBe(false);
    expect((await authMod.auth().getSession()).data.session).toBeNull();
    expect(localStorage.getItem('ludy-auth')).toBe(SAMPLE_SESSION);
    expect(localStorage.getItem('crove-auth-code-verifier')).toBe('legacy-pkce-verifier');

    // A separate normal workspace tab (fresh sessionStorage) still reads localStorage as before.
    vi.resetModules();
    const normalEnv = setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const normalHash = await import('../src/lib/sign-hash.ts');
    const normalAuth = await import('../src/lib/auth.ts');
    await normalAuth.loadConfig();
    expect(normalHash.isInPersonCeremonyIsolated()).toBe(false);
    expect(await normalAuth.accessToken()).toBe('workspace-host-secret-jwt');
    expect(normalEnv.sessionStorage.getItem(normalHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY)).toBeNull();
  });

  it('switches to an isolated client if markInPersonCeremonyIsolated() runs dynamically after load', async () => {
    const { localStorage, sessionStorage } = setupBrowser('https://app.ludy.vn/-/sign#tokenWithoutQueryFlag', {
      'ludy-auth': SAMPLE_SESSION,
    });

    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    const initialClient = authMod.auth();
    const disposeSpy = vi.spyOn(initialClient, 'dispose');
    expect(await authMod.accessToken()).toBe('workspace-host-secret-jwt');

    // API responds with view.inPerson = true -> ceremony marks this tab isolated and disposes the prior client immediately.
    signHash.markInPersonCeremonyIsolated();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(signHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY)).toBe('1');
    expect(await authMod.accessToken()).toBeNull();
    const isolatedClient = authMod.auth();
    expect(isolatedClient).not.toBe(initialClient);
    expect((await isolatedClient.getSession()).data.session).toBeNull();
    // Signing out in the isolated tab never removes the host's localStorage session.
    await isolatedClient.signOut({ scope: 'local' });
    expect(localStorage.getItem('ludy-auth')).toBe(SAMPLE_SESSION);
  });

  it('does not isolate unrelated direct links unless explicitly marked', async () => {
    setupBrowser('https://app.ludy.vn/-/sign/d?in_person=1');
    const signHash = await import('../src/lib/sign-hash.ts');
    expect(signHash.isSignCeremonyPathname('/-/sign/d')).toBe(false);
    expect(signHash.isInPersonCeremonyIsolated()).toBe(false);
  });

  it('keeps isolation sticky in memory when sessionStorage throws SecurityError or QuotaExceededError', async () => {
    const { url, localStorage } = setupBrowser('https://app.ludy.vn/-/sign#tokenWithoutQueryFlag', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const throwingSessionStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    vi.stubGlobal('sessionStorage', throwingSessionStorage);
    (globalThis as unknown as { window: { sessionStorage: unknown } }).window.sessionStorage = throwingSessionStorage;

    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    const initialClient = authMod.auth();
    const disposeSpy = vi.spyOn(initialClient, 'dispose');
    expect(await authMod.accessToken()).toBe('workspace-host-secret-jwt');

    signHash.markInPersonCeremonyIsolated();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);

    // Navigating away from /-/sign still remains isolated despite failing sessionStorage.
    url.pathname = '/acme/overview';
    url.search = '';
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);
    expect(await authMod.accessToken()).toBeNull();
    expect((await authMod.auth().getSession()).data.session).toBeNull();
    expect(localStorage.getItem('ludy-auth')).toBe(SAMPLE_SESSION);

    // URL auto-detection (?in_person=1) also latches in memory when sessionStorage throws.
    vi.resetModules();
    const urlEnv = setupBrowser('https://app.ludy.vn/-/sign?in_person=1#token123', {
      'ludy-auth': SAMPLE_SESSION,
    });
    vi.stubGlobal('sessionStorage', throwingSessionStorage);
    (globalThis as unknown as { window: { sessionStorage: unknown } }).window.sessionStorage = throwingSessionStorage;
    const nextHash = await import('../src/lib/sign-hash.ts');
    expect(nextHash.isInPersonCeremonyIsolated()).toBe(true);
    urlEnv.url.pathname = '/acme/overview';
    urlEnv.url.search = '';
    expect(nextHash.isInPersonCeremonyIsolated()).toBe(true);
  });

  it('fires ceremonyIsolationListeners and disposes prior non-isolated AuthClient on /-/sign?in_person=1 URL detection', async () => {
    const { url, sessionStorage } = setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });

    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    const initialClient = authMod.auth();
    const disposeSpy = vi.spyOn(initialClient, 'dispose');
    const listenerSpy = vi.fn();
    signHash.subscribeToCeremonyIsolation(listenerSpy);
    expect(await authMod.accessToken()).toBe('workspace-host-secret-jwt');

    // Navigating client-side to /-/sign?in_person=1 triggers URL detection cleanly.
    url.pathname = '/-/sign';
    url.search = '?in_person=1';
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);
    expect(listenerSpy).toHaveBeenCalledTimes(1);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(signHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY)).toBe('1');
    expect(await authMod.accessToken()).toBeNull();
    const isolatedClient = authMod.auth();
    expect(isolatedClient).not.toBe(initialClient);
    expect((await isolatedClient.getSession()).data.session).toBeNull();
  });

  it('guards needsSecondFactorNow, captureHostedCallback, invite tokens, and in-flight initializePromise disposal', async () => {
    const inviteToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_abcd12';
    const seenHeaders: Array<Record<string, string>> = [];
    const { url } = setupBrowser(
      `https://app.ludy.vn/-/sign?in_person=1#tok`,
      {
        'ludy-auth': SAMPLE_SESSION,
        'ludy-pending-invite': JSON.stringify({ token: inviteToken, savedAt: Date.now() }),
      },
    );
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const target = String(input);
        if (target.endsWith('/signup')) {
          const hdrs = new Headers(init?.headers);
          const obj: Record<string, string> = {};
          hdrs.forEach((v, k) => {
            obj[k.toLowerCase()] = v;
          });
          seenHeaders.push(obj);
          return new Response(JSON.stringify({ msg: 'blocked' }), { status: 400 });
        }
        return origFetch(input, init);
      }),
    );
    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');

    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);
    // Isolated tabs return false from needsSecondFactorNow() before loadConfig() and never invoke clientArg spies.
    expect(await authMod.needsSecondFactorNow()).toBe(false);
    const isolatedMfaSpy = vi.fn(async () => ({
      data: { currentLevel: 'aal1' as const, nextLevel: 'aal2' as const, currentAuthenticationMethods: [] },
      error: null,
    }));
    expect(
      await authMod.needsSecondFactorNow({
        mfa: {
          getAuthenticatorAssuranceLevel: isolatedMfaSpy,
          listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }),
        },
      } as unknown as Parameters<typeof authMod.needsSecondFactorNow>[0]),
    ).toBe(false);
    expect(isolatedMfaSpy).not.toHaveBeenCalled();

    await authMod.loadConfig();

    // Isolated tabs ignore hosted callback URL parameters and never rewrite /hosted-login/callback history.
    url.pathname = '/hosted-login/callback';
    url.search = '?code=hosted-code-123&state=state-1';
    authMod.captureHostedCallback();
    expect(url.pathname).toBe('/hosted-login/callback');
    expect(url.search).toContain('code=hosted-code-123');
    // Distinct storageKey avoids GoTrueClient multi-instance collision with host workspace storage.
    expect((authMod.auth() as unknown as { storageKey: string }).storageKey).toBe('ludy-auth-ceremony-isolated');
    // Isolated auth client skips withInviteToken so pending invite tokens in localStorage are never read or sent.
    await authMod.auth().signUp({ email: 'guest@example.com', password: 'password-123!' });
    expect(seenHeaders).toHaveLength(1);
    expect(seenHeaders[0]!['x-ludy-invite']).toBeUndefined();

    // Verify normal workspace tab control captures /hosted-login/callback and resolves MFA, then disposes on isolation.
    vi.resetModules();
    const normalEnv = setupBrowser('https://app.ludy.vn/hosted-login/callback?code=hosted-code-123&state=state-2', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const normalHash = await import('../src/lib/sign-hash.ts');
    const normalAuth = await import('../src/lib/auth.ts');
    await normalAuth.loadConfig();

    expect(normalHash.isInPersonCeremonyIsolated()).toBe(false);
    normalAuth.captureHostedCallback();
    expect(normalEnv.url.pathname).toBe('/');
    expect(normalEnv.url.search).toBe('');
    expect(
      await normalAuth.needsSecondFactorNow({
        mfa: {
          getAuthenticatorAssuranceLevel: async () => ({
            data: { currentLevel: 'aal1', nextLevel: 'aal2', currentAuthenticationMethods: [] },
            error: null,
          }),
          listFactors: async () => ({ data: { all: [], totp: [], phone: [] }, error: null }),
        },
      } as unknown as Parameters<typeof normalAuth.needsSecondFactorNow>[0]),
    ).toBe(true);

    const activeClient = normalAuth.auth();
    const disposeSpy = vi.spyOn(activeClient, 'dispose');
    let resolveInit!: () => void;
    const inflight = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    (activeClient as unknown as { initializePromise: Promise<void> | null }).initializePromise = inflight;

    normalHash.markInPersonCeremonyIsolated();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    resolveInit();
    await inflight;
    await Promise.resolve();
    expect(disposeSpy).toHaveBeenCalledTimes(2);
  });

  it('catches rejected initializePromise and async dispose rejections without unhandledRejection events', async () => {
    setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const signHash = await import('../src/lib/sign-hash.ts');
    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    const activeClient = authMod.auth();
    await activeClient.initialize();
    const origDispose = activeClient.dispose.bind(activeClient);
    const disposeSpy = vi.spyOn(activeClient, 'dispose').mockImplementation(async () => {
      await origDispose();
      throw new Error('dispose failure');
    });
    let rejectInit!: (reason: Error) => void;
    const rejectedInit = new Promise<void>((_resolve, reject) => {
      rejectInit = reject;
    });
    (activeClient as unknown as { initializePromise: Promise<void> | null }).initializePromise = rejectedInit;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      signHash.markInPersonCeremonyIsolated();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      rejectInit(new Error('init failure'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(disposeSpy).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('latches in-memory isolation on default sessionStorage hit without leaking custom-storage test calls', async () => {
    const { url, sessionStorage } = setupBrowser('https://app.ludy.vn/acme/overview');
    const signHash = await import('../src/lib/sign-hash.ts');
    const listenerSpy = vi.fn();
    signHash.subscribeToCeremonyIsolation(listenerSpy);

    // Custom storage containing '1' or URL detection must not mutate default in-memory latch or notify listeners.
    const customStoreWithFlag = createMemoryStorage({ [signHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY]: '1' });
    expect(signHash.isInPersonCeremonyIsolated(customStoreWithFlag)).toBe(true);
    const customEmptyStore = createMemoryStorage();
    expect(
      signHash.isInPersonCeremonyIsolated(customEmptyStore, { pathname: '/-/sign', search: '?in_person=1' }),
    ).toBe(true);
    expect(listenerSpy).not.toHaveBeenCalled();
    expect(signHash.isInPersonCeremonyIsolated()).toBe(false);

    // Default !storage call reading '1' from sessionStorage latches inPersonCeremonyIsolatedInMemory for this realm.
    sessionStorage.setItem(signHash.SIGN_IN_PERSON_ISOLATED_SESSION_KEY, '1');
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);

    // Subsequent throwing sessionStorage still evaluates true from the latched in-memory boolean.
    const throwingSessionStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    vi.stubGlobal('sessionStorage', throwingSessionStorage);
    (globalThis as unknown as { window: { sessionStorage: unknown } }).window.sessionStorage = throwingSessionStorage;
    url.pathname = '/acme/settings';
    url.search = '';
    expect(signHash.isInPersonCeremonyIsolated()).toBe(true);
  });

  it('skips settleCallback and auth() on /-/sign boot without ?in_person=1 and attaches SIGNED_OUT listener idempotently elsewhere', async () => {
    setupBrowser('https://app.ludy.vn/-/sign#ceremonyTokenWithoutQueryFlag', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const ceremonyBoot = await import('../src/lib/ceremony-boot.ts');

    // Run before loadConfig(): calling auth() or settleCallback() would throw "config not loaded".
    expect(await ceremonyBoot.bootWorkspaceAuthSession()).toBe(false);

    const authMod = await import('../src/lib/auth.ts');
    await authMod.loadConfig();

    const settleSpy = vi.fn(async () => {});
    const attachSpy = vi.fn();
    expect(
      await ceremonyBoot.bootWorkspaceAuthSession({
        runSettleCallback: settleSpy,
        attachListener: attachSpy,
      }),
    ).toBe(false);
    expect(settleSpy).not.toHaveBeenCalled();
    expect(attachSpy).not.toHaveBeenCalled();

    // Non-ceremony boot settles callback and attaches SIGNED_OUT listener once (idempotently).
    vi.resetModules();
    setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const workspaceBoot = await import('../src/lib/ceremony-boot.ts');
    const workspaceAuth = await import('../src/lib/auth.ts');
    await workspaceAuth.loadConfig();

    let registeredHandler: ((event: string) => void) | null = null;
    const subscribeSpy = vi.fn((cb: (event: string) => void) => {
      registeredHandler = cb;
    });
    const cleanupSpy = vi.fn();
    const navSpy = vi.fn();
    const workspaceSettleSpy = vi.fn(async () => {});

    expect(
      await workspaceBoot.bootWorkspaceAuthSession({
        runSettleCallback: workspaceSettleSpy,
        attachListener: () =>
          workspaceBoot.ensureSignedOutListener({
            subscribeAuthState: subscribeSpy,
            onSignedOutCleanup: cleanupSpy,
            navigateToLogin: navSpy,
          }),
      }),
    ).toBe(true);
    expect(workspaceSettleSpy).toHaveBeenCalledTimes(1);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    // Calling ensureSignedOutListener again is a no-op and does not double-subscribe.
    expect(
      workspaceBoot.ensureSignedOutListener({
        subscribeAuthState: subscribeSpy,
        onSignedOutCleanup: cleanupSpy,
        navigateToLogin: navSpy,
      }),
    ).toBe(false);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    // SIGNED_OUT triggers cleanup + login redirect on normal workspace tabs, but is ignored once isolated.
    expect(registeredHandler).not.toBeNull();
    registeredHandler!('SIGNED_OUT');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(navSpy).toHaveBeenCalledTimes(1);

    const workspaceSignHash = await import('../src/lib/sign-hash.ts');
    workspaceSignHash.markInPersonCeremonyIsolated();
    registeredHandler!('SIGNED_OUT');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(navSpy).toHaveBeenCalledTimes(1);
  });

  it('skips subscribing in ensureSignedOutListener() when already isolated and retries cleanly if subscribe throws', async () => {
    setupBrowser('https://app.ludy.vn/-/sign?in_person=1#token123', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const ceremonyBoot = await import('../src/lib/ceremony-boot.ts');
    const subscribeSpy = vi.fn();

    expect(
      ceremonyBoot.ensureSignedOutListener({
        subscribeAuthState: subscribeSpy,
      }),
    ).toBe(false);
    expect(subscribeSpy).not.toHaveBeenCalled();

    // Explicit isIsolated: () => true also short-circuits before subscribe in a fresh module.
    vi.resetModules();
    setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const freshBoot = await import('../src/lib/ceremony-boot.ts');
    expect(
      freshBoot.ensureSignedOutListener({
        isIsolated: () => true,
        subscribeAuthState: subscribeSpy,
      }),
    ).toBe(false);
    expect(subscribeSpy).not.toHaveBeenCalled();

    // If subscribe throws, signedOutListenerAttached remains false so a later attach succeeds.
    const throwingSubscribe = vi.fn(() => {
      throw new Error('subscribe transient failure');
    });
    expect(() =>
      freshBoot.ensureSignedOutListener({
        subscribeAuthState: throwingSubscribe,
      }),
    ).toThrow('subscribe transient failure');
    expect(
      freshBoot.ensureSignedOutListener({
        subscribeAuthState: subscribeSpy,
      }),
    ).toBe(true);
    expect(subscribeSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects session guard and skips auth listener if isolation flips true while accessToken() is pending', async () => {
    setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const ceremonyBoot = await import('../src/lib/ceremony-boot.ts');
    const signHash = await import('../src/lib/sign-hash.ts');
    const onAuthenticated = vi.fn();

    await expect(
      ceremonyBoot.enforceSessionGuard({
        getAccessToken: async () => {
          // Simulate tab transitioning into in-person isolation mid-check.
          signHash.markInPersonCeremonyIsolated();
          return 'workspace-host-secret-jwt';
        },
        onAuthenticated,
        onRedirectToLogin: () => {
          throw new Error('REDIRECT_LOGIN');
        },
      }),
    ).rejects.toThrow('REDIRECT_LOGIN');
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it('catches synchronous dispose() stub errors, scrubs stray auth params on /-/sign, and clears caches on cross-tab storage sign-out (#4682)', async () => {
    const storageListeners = new Set<(event: StorageEvent) => void>();
    const { url } = setupBrowser('https://app.ludy.vn/-/sign?code=leaked-code&error=access_denied&keep=1#ceremonyTok99', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const winObj = (globalThis as unknown as { window: Record<string, unknown> }).window;
    winObj.addEventListener = (type: string, cb: (event: StorageEvent) => void) => {
      if (type === 'storage') storageListeners.add(cb);
    };

    const authMod = await import('../src/lib/auth.ts');
    authMod.captureHostedCallback();
    expect(url.pathname).toBe('/-/sign');
    expect(url.search).toBe('?keep=1');
    expect(url.hash).toBe('#ceremonyTok99');

    // Non-isolated /-/sign boot still skips settleCallback/auth() while attaching storage sign-out listener.
    const ceremonyBoot = await import('../src/lib/ceremony-boot.ts');
    const apiMod = await import('../src/lib/api.ts');
    apiMod.queryClient.setQueryData(['sign', 'test-key'], { ok: true });

    const settleSpy = vi.fn(async () => {});
    expect(await ceremonyBoot.bootWorkspaceAuthSession({ runSettleCallback: settleSpy })).toBe(false);
    expect(settleSpy).not.toHaveBeenCalled();
    expect(storageListeners.size).toBe(1);

    for (const cb of storageListeners) {
      cb({ key: authMod.AUTH_STORAGE_KEY, newValue: null } as unknown as StorageEvent);
    }
    expect(apiMod.queryClient.getQueryData(['sign', 'test-key'])).toBeUndefined();

    // Sync-throwing dispose() stub must not throw when switching to isolated mode.
    vi.resetModules();
    setupBrowser('https://app.ludy.vn/acme/overview', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const nextHash = await import('../src/lib/sign-hash.ts');
    const nextAuth = await import('../src/lib/auth.ts');
    await nextAuth.loadConfig();
    const activeClient = nextAuth.auth();
    const throwingDispose = vi.spyOn(activeClient, 'dispose').mockImplementation(() => {
      throw new Error('sync dispose failure');
    });
    expect(() => nextHash.markInPersonCeremonyIsolated()).not.toThrow();
    expect(throwingDispose).toHaveBeenCalledTimes(1);
    expect(nextHash.isInPersonCeremonyIsolated()).toBe(true);

    // Isolated /-/sign?in_person=1 tabs ALSO scrub leaked code/error query params while preserving in_person=1 & #<token>.
    vi.resetModules();
    const inPersonUrlEnv = setupBrowser('https://app.ludy.vn/-/sign?in_person=1&code=leaked-in-person-code&error=access_denied#inPersonTok77', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const isoAuth = await import('../src/lib/auth.ts');
    isoAuth.captureHostedCallback();
    expect(inPersonUrlEnv.url.pathname).toBe('/-/sign');
    expect(inPersonUrlEnv.url.search).toBe('?in_person=1');
    expect(inPersonUrlEnv.url.hash).toBe('#inPersonTok77');
  });

  it('obscures mounted UI immediately and awaits bounded local recording flush before reload on cross-tab account switch (#13315)', async () => {
    setupBrowser('https://app.ludy.vn/acme/meetings/record', {
      'ludy-auth': SAMPLE_SESSION,
    });
    const ceremonyBoot = await import('../src/lib/ceremony-boot.ts');

    // Idle recorder reloads immediately with zero delay.
    const idleReload = vi.fn();
    const idleHide = vi.fn();
    const idleClear = vi.fn(async () => {});
    ceremonyBoot.handleCrossTabSessionSwitch({
      clearState: idleClear,
      getPhase: () => 'idle',
      reload: idleReload,
      hideUi: idleHide,
    });
    expect(idleClear).toHaveBeenCalledTimes(1);
    expect(idleHide).not.toHaveBeenCalled();
    expect(idleReload).toHaveBeenCalledTimes(1);

    // Active recorder hides UI synchronously and waits for local save completion before reloading.
    let finishSave!: () => void;
    const savePromise = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const activeReload = vi.fn();
    const activeHide = vi.fn();
    ceremonyBoot.handleCrossTabSessionSwitch({
      clearState: () => savePromise,
      getPhase: () => 'recording',
      reload: activeReload,
      hideUi: activeHide,
      timeoutMs: 500,
    });
    expect(activeHide).toHaveBeenCalledTimes(1);
    expect(activeReload).not.toHaveBeenCalled();

    finishSave();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(activeReload).toHaveBeenCalledTimes(1);

    // Hung save still reloads once the bounded timeout elapses.
    const timeoutReload = vi.fn();
    const timeoutHide = vi.fn();
    ceremonyBoot.handleCrossTabSessionSwitch({
      clearState: () => new Promise<void>(() => {}),
      getPhase: () => 'recording',
      reload: timeoutReload,
      hideUi: timeoutHide,
      timeoutMs: 25,
    });
    expect(timeoutHide).toHaveBeenCalledTimes(1);
    expect(timeoutReload).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(timeoutReload).toHaveBeenCalledTimes(1);
  });
});
