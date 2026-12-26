// SPDX-License-Identifier: AGPL-3.0-only
// Local OAuth logout and AUTH_POST_LOGOUT_URL redirect behavior (#12672):
// - Always signs out locally ({ scope: 'local' }), never calling an IdP global logout/SLO endpoint.
// - When AUTH_SIGN_IN=oauth and postLogoutUrl is configured (and !keepInvite), clears signed-out hold & login
//   attempt, holds the post-logout redirect guard across auth().signOut so main.tsx does not bounce to /login,
//   and navigates cleanly to postLogoutUrl.
// - When postLogoutUrl is unset (self-hosted default) or keepInvite is true, preserves markOauthSignedOut() on /login.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  config: {
    signIn: 'oauth' as 'form' | 'oauth',
    oauthSignIn: {
      clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
      authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
      tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
      name: 'Example ID',
      postLogoutUrl: 'https://landing.example.test' as string | null,
    },
  },
  events: [] as string[],
  signOutScopes: [] as Array<{ scope?: string } | undefined>,
  signOutResult: { error: null as Error | null },
  pendingDuringSignOut: null as boolean | null,
}));

const sessionStore = new Map<string, string>();
const mockSessionStorage = {
  getItem: (k: string) => sessionStore.get(k) ?? null,
  setItem: (k: string, v: string) => void sessionStore.set(k, v),
  removeItem: (k: string) => void sessionStore.delete(k),
};

const localStore = new Map<string, string>();
const mockLocalStorage = {
  getItem: (k: string) => localStore.get(k) ?? null,
  setItem: (k: string, v: string) => void localStore.set(k, v),
  removeItem: (k: string) => void localStore.delete(k),
};

vi.stubGlobal('window', { sessionStorage: mockSessionStorage, localStorage: mockLocalStorage });

vi.mock('../src/lib/api.ts', () => ({
  client: { notifications: { push: { unsubscribe: vi.fn(async () => undefined) } } },
  orglessClient: {
    sessions: {
      revoke: vi.fn(async () => {
        state.events.push('revoke');
      }),
    },
  },
  orpc: { me: { get: { queryOptions: () => ({ queryKey: ['me'] }) } } },
  queryClient: { fetchQuery: vi.fn(async () => ({ userId: 'u-1' })), clear: vi.fn() },
}));

vi.mock('../src/lib/invite.ts', () => ({
  forgetInvite: () => {
    state.events.push('forgetInvite');
  },
}));
vi.mock('../src/lib/push.ts', () => ({ forgetPushDevice: async () => undefined }));
vi.mock('../src/lib/social-share.ts', () => ({ forgetShare: () => undefined }));
vi.mock('../src/lib/palette-recents.ts', () => ({ clearRecentItems: () => undefined }));
vi.mock('../src/lib/app-rail-pins.ts', () => ({ clearAppRailPins: () => undefined }));
vi.mock('../src/lib/meeting-hub-views.ts', () => ({ clearAllMeetingHubSavedViews: () => undefined }));
vi.mock('../src/lib/meeting-playbooks.ts', () => ({ clearAllMeetingPlaybooks: () => undefined }));
vi.mock('../src/lib/shell-cache.ts', () => ({ clearShellChromeCache: () => undefined }));
vi.mock('../src/lib/sign-docx-notices.ts', () => ({ clearAllCreatedDocxWarnings: () => undefined }));
vi.mock('../src/lib/recording-controller.ts', () => ({ stopAndSave: async () => undefined }));
vi.mock('../src/lib/sessions.ts', () => ({ sessionIdFromToken: () => 'sess-1' }));

const oauthLogin = await import('../src/lib/oauth-login.ts');

vi.mock('../src/lib/auth.ts', () => ({
  AUTH_STORAGE_KEY: 'ludy-auth',
  LEGACY_AUTH_STORAGE_KEY: 'crove-auth',
  getConfig: () => state.config,
  auth: () => ({
    getSession: async () => ({ data: { session: { access_token: 'tok' } } }),
    signOut: async (opts?: { scope?: string }) => {
      state.signOutScopes.push(opts);
      state.pendingDuringSignOut = oauthLogin.isPostLogoutRedirectPending();
      state.events.push('localSignOut');
      return state.signOutResult;
    },
  }),
}));

const { signOut } = await import('../src/lib/session-actions.ts');

beforeEach(() => {
  sessionStore.clear();
  localStore.clear();
  state.events.length = 0;
  state.signOutScopes.length = 0;
  state.signOutResult = { error: null };
  state.pendingDuringSignOut = null;
  oauthLogin.setPostLogoutRedirectPending(false);
  state.config = {
    signIn: 'oauth',
    oauthSignIn: {
      clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
      authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
      tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
      name: 'Example ID',
      postLogoutUrl: 'https://landing.example.test',
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  oauthLogin.setPostLogoutRedirectPending(false);
});

describe('signOut OAuth post-logout redirect (#12672)', () => {
  it('revokes locally, clears signed-out hold and login attempt, guards SIGNED_OUT, and redirects to postLogoutUrl', async () => {
    oauthLogin.markOauthSignedOut(mockSessionStorage);
    oauthLogin.markOauthLoginAttempt({ storage: mockSessionStorage });
    const assigned: string[] = [];

    await signOut({
      assign: (url) => {
        state.events.push(`assign:${url}`);
        assigned.push(url);
      },
    });

    expect(state.signOutScopes).toEqual([{ scope: 'local' }]);
    expect(state.pendingDuringSignOut).toBe(true);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(true);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(false);
    expect(oauthLogin.hasRecentOauthLoginAttempt({ storage: mockSessionStorage })).toBe(false);
    expect(assigned).toEqual(['https://landing.example.test']);
    expect(state.events).toEqual(['forgetInvite', 'revoke', 'localSignOut', 'assign:https://landing.example.test']);
  });

  it('keeps markOauthSignedOut() and skips external redirect when postLogoutUrl is unset (self-hosted default)', async () => {
    state.config.oauthSignIn.postLogoutUrl = null;
    const assign = vi.fn();

    await signOut({ assign });

    expect(state.signOutScopes).toEqual([{ scope: 'local' }]);
    expect(state.pendingDuringSignOut).toBe(false);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it('preserves pending invite and /login hold when keepInvite is true even if postLogoutUrl is configured', async () => {
    const assign = vi.fn();

    await signOut({ keepInvite: true, assign });

    expect(state.events).not.toContain('forgetInvite');
    expect(state.signOutScopes).toEqual([{ scope: 'local' }]);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(true);
    expect(assign).not.toHaveBeenCalled();
  });

  it('resets post-logout pending flag and sets signed-out hold if navigation throws', async () => {
    await signOut({
      assign: () => {
        throw new Error('navigation blocked');
      },
    });

    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(true);
  });

  it('clears remaining localStorage session if auth().signOut resolves with { error } before redirecting', async () => {
    localStore.set('ludy-auth', '{"refresh_token":"stale"}');
    localStore.set('crove-auth', '{"refresh_token":"legacy"}');
    state.signOutResult = { error: new Error('provider 503') };
    const assigned: string[] = [];

    await signOut({ assign: (url) => assigned.push(url) });

    expect(localStore.has('ludy-auth')).toBe(false);
    expect(localStore.has('crove-auth')).toBe(false);
    expect(assigned).toEqual(['https://landing.example.test']);
  });

  it('aborts post-logout redirect and marks signed-out hold if local auth storage cannot be cleared', async () => {
    state.signOutResult = { error: new Error('provider 503') };
    const assign = vi.fn();
    const stuckStorage = {
      getItem: (k: string) => (k === 'ludy-auth' ? '{"refresh_token":"stuck"}' : null),
      removeItem: () => {
        throw new Error('storage read-only');
      },
    };

    await signOut({ assign, storage: stuckStorage });

    expect(assign).not.toHaveBeenCalled();
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(true);
  });

  it('does not touch shared workspace localStorage tokens or redirect externally when in-person ceremony isolation is active (#4278)', async () => {
    localStore.set('ludy-auth', '{"refresh_token":"staff-session"}');
    localStore.set('crove-auth', '{"refresh_token":"staff-legacy"}');
    const assigned: string[] = [];

    await signOut({
      assign: (url) => assigned.push(url),
      isIsolated: () => true,
    });

    expect(localStore.get('ludy-auth')).toBe('{"refresh_token":"staff-session"}');
    expect(localStore.get('crove-auth')).toBe('{"refresh_token":"staff-legacy"}');
    expect(assigned).toEqual([]);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
  });

  it('waits past slow navigations (1.5s) and restores state after OAUTH_REDIRECT_SETTLE_MS without issuing a competing redirect', async () => {
    vi.useFakeTimers();
    const assigned: string[] = [];

    await signOut({
      assign: (url) => assigned.push(url),
    });

    expect(assigned).toEqual(['https://landing.example.test']);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(true);

    // Still pending on a slow network after 1.5s: does not cancel or interrupt the landing navigation.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(true);
    expect(assigned).toEqual(['https://landing.example.test']);

    // After the full OAUTH_REDIRECT_SETTLE_MS window (e.g. user clicked Stay on beforeunload), releases guard safely.
    await vi.advanceTimersByTimeAsync(oauthLogin.OAUTH_REDIRECT_SETTLE_MS - 1_500);
    expect(oauthLogin.isPostLogoutRedirectPending()).toBe(false);
    expect(oauthLogin.hasOauthSignedOutHold(mockSessionStorage)).toBe(true);
    expect(assigned).toEqual(['https://landing.example.test']);
  });
});
