// SPDX-License-Identifier: AGPL-3.0-only
// Root error boundary tests for ACCOUNT_NOT_ALLOWED (#13412): verifies dedicated VI/EN messaging,
// display of the rejected email decoded from local JWT claims (without exposing raw tokens),
// OAuth switch-account guidance, loop-free sign-out marker, and postLogoutUrl handling.
import { createLudyClient } from '@ludy/client';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { HostedStorage } from '../src/lib/hosted-login.ts';
import {
  OAUTH_ACCOUNT_NOT_ALLOWED_KEY,
  hasOauthAccountNotAllowedHold,
  setPostLogoutRedirectPending,
  type OauthSignInConfig,
} from '../src/lib/oauth-login.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  wipeQueryCache: vi.fn(async () => {}),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  LocaleSwitcher: () => null,
}));

vi.mock('../src/lib/query-cache-idb.ts', () => ({
  wipeQueryCache: state.wipeQueryCache,
}));

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  queryClient: {},
}));

vi.mock('../src/lib/auth.ts', () => ({
  accessToken: vi.fn(async () => null),
  getConfig: () => ({ signIn: 'form', oauthSignIn: null }),
}));

vi.mock('../src/lib/session-actions.ts', () => ({
  signOut: vi.fn(async () => {}),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AppErrorPage } = await import('../src/components/app-error-page.tsx');

const OAUTH_CONFIG: OauthSignInConfig = {
  clientId: '3f2b8a9e-6c1d-4e7a-9b5f-0d1c2e3f4a5b',
  authorizeUrl: 'https://id.example.test/auth/v1/oauth/authorize',
  tokenUrl: 'https://id.example.test/auth/v1/oauth/token',
  name: 'DOS ID',
};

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

function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.super-secret-signature-token`;
}

async function makeRpcAccountNotAllowedError(): Promise<unknown> {
  const client = createLudyClient({
    origin: 'https://api.example.test',
    headers: () => ({}),
    fetch: async () =>
      new Response(
        JSON.stringify({ code: 'ACCOUNT_NOT_ALLOWED', message: 'Tài khoản này chưa được phép dùng hệ thống này' }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      ),
  });
  try {
    await client.me.get();
  } catch (error) {
    return error;
  }
  throw new Error('expected rejection');
}

describe('AppErrorPage (#13412)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.wipeQueryCache.mockClear();
    setPostLogoutRedirectPending(false);
  });

  afterEach(async () => {
    setPostLogoutRedirectPending(false);
    delete (globalThis as Record<string, unknown>).sessionStorage;
    await domHarness.teardownScopedDom();
  });

  async function mount(
    locale: 'en' | 'vi',
    props: Parameters<typeof AppErrorPage>[0],
  ): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <AppErrorPage {...props} />
        </IntlProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return container;
  }

  it('shows the dedicated ACCOUNT_NOT_ALLOWED message, rejected email, and OAuth switch-account guidance in en and vi', async () => {
    const rpcError = await makeRpcAccountNotAllowedError();
    const jwt = fakeJwt({ sub: 'u1', email: 'blocked@personal.test' });

    const enContainer = await mount('en', {
      error: rpcError,
      readAccessToken: async () => jwt,
      readConfig: () => ({ signIn: 'oauth', oauthSignIn: OAUTH_CONFIG }),
    });
    expect(enContainer.textContent).toContain('Account not allowed');
    expect(enContainer.textContent).toContain('This account is not allowed to use this deployment. Ask its owner to add your email address.');
    expect(enContainer.textContent).not.toContain('You are not allowed to do this.');
    expect(enContainer.textContent).toContain('Signed-in account');
    expect(enContainer.textContent).toContain('blocked@personal.test');
    expect(enContainer.textContent).not.toContain('super-secret-signature-token');
    expect(enContainer.textContent).toContain('Signing out of Ludy may keep you signed in to DOS ID in this browser.');
    expect(enContainer.querySelector('[role="status"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    const viContainer = await mount('vi', {
      error: rpcError,
      readAccessToken: async () => jwt,
      readConfig: () => ({ signIn: 'oauth', oauthSignIn: OAUTH_CONFIG }),
    });
    expect(viContainer.textContent).toContain('Tài khoản chưa được cấp quyền');
    expect(viContainer.textContent).toContain('Tài khoản này chưa được phép dùng hệ thống này. Hãy nhờ chủ hệ thống thêm địa chỉ email của bạn');
    expect(viContainer.textContent).toContain('blocked@personal.test');
    expect(viContainer.textContent).not.toContain('super-secret-signature-token');
    expect(viContainer.textContent).toContain('Đăng xuất khỏi Ludy vẫn có thể giữ phiên DOS ID trên trình duyệt này.');
  });

  it('omits the email block when unavailable and uses generic OAuth or non-OAuth guidance appropriately', async () => {
    const rpcError = await makeRpcAccountNotAllowedError();

    // Generic OAuth provider name (null) + unavailable email.
    const oauthGeneric = await mount('en', {
      error: rpcError,
      readAccessToken: async () => null,
      readConfig: () => ({ signIn: 'oauth', oauthSignIn: { ...OAUTH_CONFIG, name: null } }),
    });
    expect(oauthGeneric.textContent).not.toContain('Signed-in account');
    expect(oauthGeneric.textContent).toContain('Signing out of Ludy may keep you signed in to your sign-in provider in this browser.');
    await domHarness.teardownScopedDom();

    // Non-OAuth deployment hides OAuth switch-account guidance.
    const formContainer = await mount('en', {
      error: rpcError,
      readAccessToken: async () => null,
      readConfig: () => ({ signIn: 'form', oauthSignIn: null }),
    });
    expect(formContainer.textContent).toContain('Account not allowed');
    expect(formContainer.querySelector('[role="status"]')).toBeNull();
  });

  it('marks ACCOUNT_NOT_ALLOWED hold on Sign out and navigates to /login only when postLogoutUrl redirect is not pending', async () => {
    const rpcError = await makeRpcAccountNotAllowedError();
    const storage = createMemoryStorage();
    const performSignOut = vi.fn(async () => {});
    const navigateToLogin = vi.fn();

    // Local sign-out (postLogoutUrl = null): sets marker and navigates to /login.
    const container1 = await mount('en', {
      error: rpcError,
      initialEmail: 'blocked@personal.test',
      readConfig: () => ({ signIn: 'oauth', oauthSignIn: OAUTH_CONFIG }),
      performSignOut,
      navigateToLogin,
    });
    (globalThis as Record<string, unknown>).sessionStorage = storage;
    const signOutBtn1 = container1.querySelectorAll('button')[0]!;
    expect(signOutBtn1.textContent).toBe('Sign out');
    expect(String(signOutBtn1.getAttribute('class') ?? '')).toMatch(/\bmin-h-11\b/);
    await act(async () => {
      signOutBtn1.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(storage.data.get(OAUTH_ACCOUNT_NOT_ALLOWED_KEY)).toBe('1');
    expect(hasOauthAccountNotAllowedHold(storage)).toBe(true);
    expect(performSignOut).toHaveBeenCalledTimes(1);
    expect(navigateToLogin).toHaveBeenCalledTimes(1);
    await domHarness.teardownScopedDom();

    // Configured postLogoutUrl: signOut sets postLogoutRedirectPending(true), so navigateToLogin is skipped.
    const storage2 = createMemoryStorage();
    const navigateToLogin2 = vi.fn();
    const performSignOutWithRedirect = vi.fn(async () => {
      setPostLogoutRedirectPending(true);
    });
    const container2 = await mount('en', {
      error: rpcError,
      initialEmail: 'blocked@personal.test',
      readConfig: () => ({
        signIn: 'oauth',
        oauthSignIn: { ...OAUTH_CONFIG, postLogoutUrl: 'https://id.example.test/logout' },
      }),
      performSignOut: performSignOutWithRedirect,
      navigateToLogin: navigateToLogin2,
    });
    (globalThis as Record<string, unknown>).sessionStorage = storage2;
    const signOutBtn2 = container2.querySelectorAll('button')[0]!;
    await act(async () => {
      signOutBtn2.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(hasOauthAccountNotAllowedHold(storage2)).toBe(true);
    expect(performSignOutWithRedirect).toHaveBeenCalledTimes(1);
    expect(navigateToLogin2).not.toHaveBeenCalled();
  });

  it('keeps the standard generic error view for non-ACCOUNT_NOT_ALLOWED errors', async () => {
    const container = await mount('en', {
      error: new Error('Unexpected failure'),
      readConfig: () => ({ signIn: 'oauth', oauthSignIn: OAUTH_CONFIG }),
    });
    expect(container.textContent).toContain('Something went wrong');
    expect(container.textContent).toContain('Unexpected failure');
    expect(container.textContent).not.toContain('Account not allowed');
    expect(state.wipeQueryCache).toHaveBeenCalledWith({ reason: 'manual', broadcast: false });
  });

  it('silently reloads once without flashing error UI or wiping cache on committed chunk-load errors (#14198)', async () => {
    const tryChunkReload = vi.fn(() => true);
    const container = await mount('en', {
      error: new TypeError('Failed to fetch dynamically imported module: https://app.ludy.vn/assets/h/page.js'),
      canAttemptChunkReload: () => true,
      tryChunkReload,
    });
    expect(tryChunkReload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('');
    expect(state.wipeQueryCache).not.toHaveBeenCalled();
  });

  it('falls back to the standard error screen when chunk reload is already on cooldown or blocked (#14198)', async () => {
    const tryChunkReload = vi.fn(() => false);
    const container = await mount('en', {
      error: new TypeError('Failed to fetch dynamically imported module: https://app.ludy.vn/assets/h/page.js'),
      canAttemptChunkReload: () => true,
      tryChunkReload,
    });
    expect(tryChunkReload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Something went wrong');
    expect(container.textContent).toContain('Reload');
    expect(state.wipeQueryCache).toHaveBeenCalledWith({ reason: 'manual', broadcast: false });
  });

  it('reveals the recovery screen if a requested reload does not unload the page (e.g. beforeunload Stay) (#14198)', async () => {
    const tryChunkReload = vi.fn(() => true);
    const container = await mount('en', {
      error: new Error('Unable to preload CSS for /assets/h/projects-abc123.css'),
      canAttemptChunkReload: () => true,
      tryChunkReload,
      chunkReloadFallbackMs: 15,
    });
    expect(tryChunkReload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toBe('');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(container.textContent).toContain('Something went wrong');
    expect(container.textContent).toContain('Reload');
    expect(state.wipeQueryCache).toHaveBeenCalledWith({ reason: 'manual', broadcast: false });
  });
});
