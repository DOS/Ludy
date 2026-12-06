// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the /login OAuth auto-redirect decision and tab-scoped loop/sign-out guards (#6961).
import { describe, expect, it } from 'vitest';
import type { HostedStorage } from '../src/lib/hosted-login.ts';
import {
  OAUTH_LOGIN_ATTEMPT_KEY,
  OAUTH_LOGIN_ATTEMPT_TTL_MS,
  OAUTH_SIGNED_OUT_KEY,
  clearOauthLoginAttempt,
  clearOauthSignedOut,
  hasOauthSignedOutHold,
  hasRecentOauthLoginAttempt,
  markOauthLoginAttempt,
  markOauthSignedOut,
  shouldAutoRedirectOauthLogin,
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
  });
});
