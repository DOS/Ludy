// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the /login OAuth auto-redirect decision and tab-scoped loop/sign-out guards (#6961).
import { describe, expect, it, vi } from 'vitest';
import type { HostedStorage } from '../src/lib/hosted-login.ts';
import {
  OAUTH_ACCOUNT_NOT_ALLOWED_KEY,
  OAUTH_LOGIN_ATTEMPT_KEY,
  OAUTH_LOGIN_ATTEMPT_TTL_MS,
  OAUTH_MFA_ATTEMPT_KEY,
  OAUTH_SIGNED_OUT_KEY,
  OAUTH_STORAGE_KEY,
  clearOauthAccountNotAllowed,
  clearOauthLoginAttempt,
  clearOauthSignedOut,
  emailFromAccessToken,
  handlePostLogoutPageShow,
  hasOauthAccountNotAllowedHold,
  hasOauthSignedOutHold,
  hasRecentOauthLoginAttempt,
  isForcedAutoOauthSearch,
  isOauthSignupSearch,
  isPostLogoutRedirectPending,
  markOauthAccountNotAllowed,
  markOauthLoginAttempt,
  markOauthMfaAttempt,
  markOauthSignedOut,
  maybeRedirectOauthLoginBeforeLoad,
  setPostLogoutRedirectPending,
  shouldAutoRedirectOauthLogin,
  stripAutoQueryParam,
  type OauthSignInConfig,
} from '../src/lib/oauth-login.ts';

function createMemoryStorage(): HostedStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function createThrowingStorage(): HostedStorage {
  return {
    getItem: () => {
      throw new Error('storage blocked');
    },
    setItem: () => {
      throw new Error('storage blocked');
    },
    removeItem: () => {
      throw new Error('storage blocked');
    },
  };
}

describe('OAuth /login auto-redirect guards (#6961)', () => {
  it('tracks login attempt state with a 2-minute TTL and cleans up expired, future-skewed, or corrupt entries', () => {
    const storage = createMemoryStorage();
    const start = 1_700_000_000_000;

    expect(hasRecentOauthLoginAttempt({ storage, now: () => start })).toBe(false);

    markOauthLoginAttempt({ storage, now: () => start });
    expect(storage.data.get(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(String(start));
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start + 1_000 })).toBe(true);
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start + OAUTH_LOGIN_ATTEMPT_TTL_MS - 1 })).toBe(true);

    // Expired at TTL boundary: returns false and removes the stale key.
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start + OAUTH_LOGIN_ATTEMPT_TTL_MS })).toBe(false);
    expect(storage.data.has(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(false);

    // Corrupt value is ignored and removed.
    storage.setItem(OAUTH_LOGIN_ATTEMPT_KEY, 'not-a-timestamp');
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start })).toBe(false);
    expect(storage.data.has(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(false);

    // Far-future timestamp (>60s skew) is treated as invalid and removed.
    storage.setItem(OAUTH_LOGIN_ATTEMPT_KEY, String(start + 61_000));
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start })).toBe(false);
    expect(storage.data.has(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(false);

    // Explicit clear removes a fresh attempt.
    markOauthLoginAttempt({ storage, now: () => start });
    clearOauthLoginAttempt(storage);
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start + 1_000 })).toBe(false);
  });

  it('tracks explicit sign-out hold state in sessionStorage', () => {
    const storage = createMemoryStorage();

    expect(hasOauthSignedOutHold(storage)).toBe(false);

    markOauthSignedOut(storage);
    expect(storage.data.get(OAUTH_SIGNED_OUT_KEY)).toBe('1');
    expect(hasOauthSignedOutHold(storage)).toBe(true);

    clearOauthSignedOut(storage);
    expect(storage.data.has(OAUTH_SIGNED_OUT_KEY)).toBe(false);
    expect(hasOauthSignedOutHold(storage)).toBe(false);
  });

  it('degrades safely when storage is null or throws in restricted browsing modes', () => {
    const throwing = createThrowingStorage();

    expect(hasRecentOauthLoginAttempt({ storage: null })).toBe(false);
    expect(hasOauthSignedOutHold(null)).toBe(false);
    expect(() => markOauthLoginAttempt({ storage: null })).not.toThrow();
    expect(() => clearOauthLoginAttempt(null)).not.toThrow();
    expect(() => markOauthSignedOut(null)).not.toThrow();
    expect(() => clearOauthSignedOut(null)).not.toThrow();

    expect(hasRecentOauthLoginAttempt({ storage: throwing })).toBe(false);
    expect(hasOauthSignedOutHold(throwing)).toBe(false);
    expect(() => markOauthLoginAttempt({ storage: throwing })).not.toThrow();
    expect(() => clearOauthLoginAttempt(throwing)).not.toThrow();
    expect(() => markOauthSignedOut(throwing)).not.toThrow();
    expect(() => clearOauthSignedOut(throwing)).not.toThrow();
  });

  it('evaluates every branch of shouldAutoRedirectOauthLogin', () => {
    const storage = createMemoryStorage();
    const start = 1_700_000_000_000;

    // Fresh arrival with OAuth enabled and no callback/guards -> redirects.
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start })).toBe(true);

    // OAuth disabled -> does not redirect.
    expect(shouldAutoRedirectOauthLogin({ hasOauth: false, hasCallback: false, storage, now: () => start })).toBe(false);

    // Callback notice present (error or info) -> does not redirect.
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: true, storage, now: () => start })).toBe(false);

    // Explicit sign-out hold -> does not redirect until cleared.
    markOauthSignedOut(storage);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start })).toBe(false);
    clearOauthSignedOut(storage);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start })).toBe(true);

    // Recent login attempt within TTL -> does not redirect until TTL expires or cleared.
    markOauthLoginAttempt({ storage, now: () => start });
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start + 1_000 })).toBe(false);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start + OAUTH_LOGIN_ATTEMPT_TTL_MS })).toBe(true);

    // Explicit ?auto=1 click overrides stale sign-out and recent-attempt holds unless a callback notice is present.
    markOauthSignedOut(storage);
    markOauthLoginAttempt({ storage, now: () => start });
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, search: '?auto=1', storage, now: () => start + 1_000 })).toBe(true);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: true, search: '?auto=1', storage, now: () => start + 1_000 })).toBe(false);

    // mode=signup never auto-redirects so the Ludy sign-up card and LegalConsent are shown first (#13150).
    clearOauthSignedOut(storage);
    clearOauthLoginAttempt(storage);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, search: '?mode=signup', storage, now: () => start })).toBe(false);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, search: '?mode=signup&auto=1', storage, now: () => start })).toBe(false);

    // ACCOUNT_NOT_ALLOWED hold blocks auto-redirect even with ?auto=1 until explicitly cleared (#13412).
    markOauthAccountNotAllowed(storage);
    expect(storage.data.get(OAUTH_ACCOUNT_NOT_ALLOWED_KEY)).toBe('1');
    expect(hasOauthAccountNotAllowedHold(storage)).toBe(true);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start })).toBe(false);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, search: '?auto=1', storage, now: () => start })).toBe(false);
    clearOauthAccountNotAllowed(storage);
    expect(hasOauthAccountNotAllowedHold(storage)).toBe(false);
    expect(shouldAutoRedirectOauthLogin({ hasOauth: true, hasCallback: false, storage, now: () => start })).toBe(true);
  });

  it('extracts a safe display email from local JWT claims and ignores malformed or unsafe tokens (#13412)', () => {
    const jwt = (payload: unknown) => {
      const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
      return `${header}.${body}.sig-secret-value`;
    };

    const valid = jwt({ sub: 'u1', email: '  blocked+user@example.vn  ' });
    expect(emailFromAccessToken(valid)).toBe('blocked+user@example.vn');
    expect(emailFromAccessToken(valid)).not.toContain('sig-secret-value');

    expect(emailFromAccessToken(null)).toBeNull();
    expect(emailFromAccessToken(undefined)).toBeNull();
    expect(emailFromAccessToken('')).toBeNull();
    expect(emailFromAccessToken('not-a-jwt')).toBeNull();
    expect(emailFromAccessToken('a.!!!.c')).toBeNull();
    expect(emailFromAccessToken(jwt({ sub: 'u1' }))).toBeNull();
    expect(emailFromAccessToken(jwt({ email: 123 }))).toBeNull();
    expect(emailFromAccessToken(jwt({ email: 'not-an-email' }))).toBeNull();
    expect(emailFromAccessToken(jwt({ email: 'bad user@example.vn' }))).toBeNull();
    expect(emailFromAccessToken(jwt({ email: 'bad\n@example.vn' }))).toBeNull();
    expect(emailFromAccessToken(jwt({ email: `${'a'.repeat(250)}@b.vn` }))).toBeNull();

    // Storage safety for the ACCOUNT_NOT_ALLOWED marker.
    const throwing = createThrowingStorage();
    expect(hasOauthAccountNotAllowedHold(null)).toBe(false);
    expect(hasOauthAccountNotAllowedHold(throwing)).toBe(false);
    expect(() => markOauthAccountNotAllowed(null)).not.toThrow();
    expect(() => markOauthAccountNotAllowed(throwing)).not.toThrow();
    expect(() => clearOauthAccountNotAllowed(null)).not.toThrow();
    expect(() => clearOauthAccountNotAllowed(throwing)).not.toThrow();
  });

  it('parses signup/auto search flags and strips only the one-shot auto param (#13150)', () => {
    expect(isOauthSignupSearch('?mode=signup')).toBe(true);
    expect(isOauthSignupSearch('?utm_source=landing&mode=signup')).toBe(true);
    expect(isOauthSignupSearch('?mode=login')).toBe(false);
    expect(isOauthSignupSearch('')).toBe(false);

    expect(isForcedAutoOauthSearch('?auto=1')).toBe(true);
    expect(isForcedAutoOauthSearch('?mode=login&auto=1')).toBe(true);
    expect(isForcedAutoOauthSearch('?mode=signup&auto=1')).toBe(false);
    expect(isForcedAutoOauthSearch('?auto=0')).toBe(false);
    expect(isForcedAutoOauthSearch('')).toBe(false);

    expect(stripAutoQueryParam('/login', '?auto=1')).toBe('/login');
    expect(stripAutoQueryParam('/login', '?auto=1&utm_source=landing', '#top')).toBe('/login?utm_source=landing#top');
    expect(stripAutoQueryParam('/login', '?mode=login')).toBeNull();
    expect(stripAutoQueryParam('/login', '')).toBeNull();
  });
});

const OAUTH_CONFIG: OauthSignInConfig = {
  clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
  authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
  tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
  name: 'DOS ID',
};

describe('maybeRedirectOauthLoginBeforeLoad (#7064)', () => {
  it('redirects on a fresh visit, marks attempt, clears stale mfa attempt, and awaits navigation', async () => {
    const storage = createMemoryStorage();
    const start = 1_700_000_000_000;
    markOauthMfaAttempt({ storage, now: () => start });

    const assigned: string[] = [];
    let waited = false;
    const onFailure = vi.fn();

    const outcome = await maybeRedirectOauthLoginBeforeLoad({
      oauth: OAUTH_CONFIG,
      hasCallback: false,
      hasSession: async () => false,
      origin: 'https://app.example.test',
      returnPath: '/',
      storage,
      now: () => start,
      assign: (url) => assigned.push(url),
      waitForNavigation: async () => {
        waited = true;
      },
      onFailure,
    });

    expect(outcome).toBe('redirected');
    expect(waited).toBe(true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(storage.data.get(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(String(start));
    expect(storage.data.has(OAUTH_MFA_ATTEMPT_KEY)).toBe(false);
    expect(storage.data.has(OAUTH_SIGNED_OUT_KEY)).toBe(false);
    expect(storage.data.has(OAUTH_STORAGE_KEY)).toBe(true);
    expect(assigned).toHaveLength(1);

    const target = new URL(assigned[0]!);
    expect(`${target.origin}${target.pathname}`).toBe(OAUTH_CONFIG.authorizeUrl);
    expect(target.searchParams.get('response_type')).toBe('code');
    expect(target.searchParams.get('client_id')).toBe(OAUTH_CONFIG.clientId);
    expect(target.searchParams.get('redirect_uri')).toBe('https://app.example.test/oauth-login/callback');
    expect(target.searchParams.get('code_challenge_method')).toBe('S256');
    expect(target.searchParams.get('code_challenge')).toBeTruthy();
    expect(target.searchParams.get('state')).toBeTruthy();
  });

  it('skips when oauth is null, a session exists, a callback notice is present, signed-out hold is set, or an attempt is recent', async () => {
    const start = 1_700_000_000_000;
    const assign = vi.fn();
    const waitForNavigation = vi.fn(async () => {});
    const onFailure = vi.fn();

    // oauth is null
    const hasSessionUnused = vi.fn(async () => false);
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: null,
        hasCallback: false,
        hasSession: hasSessionUnused,
        origin: 'https://app.example.test',
        storage: createMemoryStorage(),
        now: () => start,
        assign,
        waitForNavigation,
        onFailure,
      }),
    ).toBe('skipped');
    expect(hasSessionUnused).not.toHaveBeenCalled();

    // existing session
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: false,
        hasSession: async () => true,
        origin: 'https://app.example.test',
        storage: createMemoryStorage(),
        now: () => start,
        assign,
        waitForNavigation,
        onFailure,
      }),
    ).toBe('skipped');

    // callback notice present
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: true,
        hasSession: async () => false,
        origin: 'https://app.example.test',
        storage: createMemoryStorage(),
        now: () => start,
        assign,
        waitForNavigation,
        onFailure,
      }),
    ).toBe('skipped');

    // explicit sign-out hold
    const signedOutStorage = createMemoryStorage();
    markOauthSignedOut(signedOutStorage);
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: false,
        hasSession: async () => false,
        origin: 'https://app.example.test',
        storage: signedOutStorage,
        now: () => start,
        assign,
        waitForNavigation,
        onFailure,
      }),
    ).toBe('skipped');

    // recent login attempt
    const recentStorage = createMemoryStorage();
    markOauthLoginAttempt({ storage: recentStorage, now: () => start });
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: false,
        hasSession: async () => false,
        origin: 'https://app.example.test',
        storage: recentStorage,
        now: () => start + 1_000,
        assign,
        waitForNavigation,
        onFailure,
      }),
    ).toBe('skipped');

    expect(assign).not.toHaveBeenCalled();
    expect(waitForNavigation).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();

    // post-logout redirect in flight (#12672)
    setPostLogoutRedirectPending(true);
    try {
      expect(
        await maybeRedirectOauthLoginBeforeLoad({
          oauth: OAUTH_CONFIG,
          hasCallback: false,
          hasSession: async () => false,
          origin: 'https://app.example.test',
          storage: createMemoryStorage(),
          now: () => start,
          assign,
          waitForNavigation,
          onFailure,
        }),
      ).toBe('skipped');
    } finally {
      setPostLogoutRedirectPending(false);
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it('returns failed and notifies onFailure without waiting when storage is null or assign throws', async () => {
    const start = 1_700_000_000_000;
    const waitForNavigation = vi.fn(async () => {});
    const onMissingStorage = vi.fn();
    const assignNeverCalled = vi.fn();

    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: false,
        hasSession: async () => false,
        origin: 'https://app.example.test',
        storage: null,
        now: () => start,
        assign: assignNeverCalled,
        waitForNavigation,
        onFailure: onMissingStorage,
      }),
    ).toBe('failed');
    expect(onMissingStorage).toHaveBeenCalledOnce();
    expect(assignNeverCalled).not.toHaveBeenCalled();
    expect(waitForNavigation).not.toHaveBeenCalled();

    const storage = createMemoryStorage();
    const onAssignThrow = vi.fn();
    expect(
      await maybeRedirectOauthLoginBeforeLoad({
        oauth: OAUTH_CONFIG,
        hasCallback: false,
        hasSession: async () => false,
        origin: 'https://app.example.test',
        storage,
        now: () => start,
        assign: () => {
          throw new Error('navigation blocked');
        },
        waitForNavigation,
        onFailure: onAssignThrow,
      }),
    ).toBe('failed');
    expect(onAssignThrow).toHaveBeenCalledOnce();
    expect(hasRecentOauthLoginAttempt({ storage, now: () => start + 1_000 })).toBe(false);
    expect(waitForNavigation).not.toHaveBeenCalled();
  });

  it('recovers safely on bfcache pageshow restore after a post-logout redirect (#12672)', () => {
    const storage = createMemoryStorage();
    const replaced: string[] = [];

    // No-op when not pending or not persisted.
    setPostLogoutRedirectPending(false);
    expect(handlePostLogoutPageShow({ persisted: true }, { replace: (url) => replaced.push(url), storage })).toBe(false);
    setPostLogoutRedirectPending(true);
    expect(handlePostLogoutPageShow({ persisted: false }, { replace: (url) => replaced.push(url), storage })).toBe(false);
    expect(replaced).toEqual([]);

    // Persisted bfcache restore while pending: resets flag, marks signed out, replaces with /login.
    expect(handlePostLogoutPageShow({ persisted: true }, { replace: (url) => replaced.push(url), storage })).toBe(true);
    expect(isPostLogoutRedirectPending()).toBe(false);
    expect(hasOauthSignedOutHold(storage)).toBe(true);
    expect(replaced).toEqual(['/login']);
  });

  it('clears stale sign-out and attempt holds on ?auto=1, strips auto before navigating, and preserves the Back-button loop guard', async () => {
    const storage = createMemoryStorage();
    const start = 1_700_000_000_000;
    markOauthSignedOut(storage);
    markOauthLoginAttempt({ storage, now: () => start });

    const events: string[] = [];
    const replacedUrls: string[] = [];
    const assignedUrls: string[] = [];

    const outcome = await maybeRedirectOauthLoginBeforeLoad({
      oauth: OAUTH_CONFIG,
      hasCallback: false,
      hasSession: async () => false,
      origin: 'https://app.example.test',
      pathname: '/login',
      search: '?auto=1&utm_source=landing',
      hash: '#top',
      replaceUrl: (nextUrl) => {
        events.push('replace');
        replacedUrls.push(nextUrl);
      },
      storage,
      now: () => start + 5_000,
      assign: (url) => {
        events.push('assign');
        assignedUrls.push(url);
      },
      waitForNavigation: async () => {},
    });

    expect(outcome).toBe('redirected');
    expect(events).toEqual(['replace', 'assign']);
    expect(replacedUrls).toEqual(['/login?utm_source=landing#top']);
    expect(assignedUrls).toHaveLength(1);
    expect(hasOauthSignedOutHold(storage)).toBe(false);
    expect(storage.data.get(OAUTH_LOGIN_ATTEMPT_KEY)).toBe(String(start + 5_000));

    // Pressing browser Back lands on the stripped URL (without auto=1): the fresh attempt guard stops any loop.
    const backOutcome = await maybeRedirectOauthLoginBeforeLoad({
      oauth: OAUTH_CONFIG,
      hasCallback: false,
      hasSession: async () => false,
      origin: 'https://app.example.test',
      pathname: '/login',
      search: '?utm_source=landing',
      storage,
      now: () => start + 6_000,
      assign: (url) => assignedUrls.push(url),
      waitForNavigation: async () => {},
    });
    expect(backOutcome).toBe('skipped');
    expect(assignedUrls).toHaveLength(1);
  });

  it('skips auto-redirect on ?mode=signup (even with auto=1) so the Ludy sign-up card is shown first (#13150)', async () => {
    const storage = createMemoryStorage();
    const assign = vi.fn();
    const replaceUrl = vi.fn();

    for (const search of ['?mode=signup', '?mode=signup&auto=1']) {
      expect(
        await maybeRedirectOauthLoginBeforeLoad({
          oauth: OAUTH_CONFIG,
          hasCallback: false,
          hasSession: async () => false,
          origin: 'https://app.example.test',
          pathname: '/login',
          search,
          replaceUrl,
          storage,
          assign,
          waitForNavigation: async () => {},
        }),
      ).toBe('skipped');
    }
    expect(assign).not.toHaveBeenCalled();
    expect(replaceUrl).not.toHaveBeenCalled();
  });

  it('still completes ?auto=1 redirect when replaceUrl throws in restricted browsing modes', async () => {
    const storage = createMemoryStorage();
    const assigned: string[] = [];
    const outcome = await maybeRedirectOauthLoginBeforeLoad({
      oauth: OAUTH_CONFIG,
      hasCallback: false,
      hasSession: async () => false,
      origin: 'https://app.example.test',
      pathname: '/login',
      search: '?auto=1',
      replaceUrl: () => {
        throw new Error('history blocked');
      },
      storage,
      assign: (url) => assigned.push(url),
      waitForNavigation: async () => {},
    });
    expect(outcome).toBe('redirected');
    expect(assigned).toHaveLength(1);
  });

  it('skips auto-redirect (even with ?auto=1) when ACCOUNT_NOT_ALLOWED hold is active (#13412)', async () => {
    const storage = createMemoryStorage();
    markOauthAccountNotAllowed(storage);
    const assign = vi.fn();
    const replaceUrl = vi.fn();

    for (const search of ['', '?auto=1']) {
      expect(
        await maybeRedirectOauthLoginBeforeLoad({
          oauth: OAUTH_CONFIG,
          hasCallback: false,
          hasSession: async () => false,
          origin: 'https://app.example.test',
          pathname: '/login',
          search,
          replaceUrl,
          storage,
          assign,
          waitForNavigation: async () => {},
        }),
      ).toBe('skipped');
    }
    expect(assign).not.toHaveBeenCalled();
    expect(replaceUrl).not.toHaveBeenCalled();
    expect(hasOauthAccountNotAllowedHold(storage)).toBe(true);
  });
});
