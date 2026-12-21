// SPDX-License-Identifier: AGPL-3.0-only
// OAuth callback parameter parsing for direct providers and external OAuth hub callbacks (#8077).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberOAuthAttempt } from '../src/lib/oauth.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  errorMessage: (e: unknown) => String(e),
  queryClient: { invalidateQueries: async () => undefined },
  setCurrentOrg: () => undefined,
}));

import { readCallback } from '../src/routes/social-oauth.tsx';

function stubBrowser(href: string) {
  const url = new URL(href);
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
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
  };
  const history = {
    replaceState: (_state: unknown, _title: string, nextPath: string) => {
      const next = new URL(nextPath, url);
      url.pathname = next.pathname;
      url.search = next.search;
    },
  };
  vi.stubGlobal('window', { location, history, sessionStorage: storage });
  vi.stubGlobal('sessionStorage', storage);
  return { url, store };
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readCallback for OAuth hub and direct providers (#8077)', () => {
  const connId = '11111111-2222-4333-8444-555555555555';

  it('accepts connection_id returned by an external OAuth hub and verifies CSRF state', () => {
    const { url } = stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?connection_id=${connId}&state=st-hub-1`);
    rememberOAuthAttempt('st-hub-1', 'acme');

    const result = readCallback('meta_ads');
    expect(result).toEqual({ kind: 'finish', slug: 'acme', state: 'st-hub-1', code: connId });
    // Address bar query string is cleared right away to prevent replay.
    expect(url.search).toBe('');
  });

  it('accepts code, auth_code, and connection_id fallback for TikTok and standard providers', () => {
    stubBrowser(`https://app.example.test/channels/oauth/tiktok_ads/callback?connection_id=${connId}&state=st-tt-1`);
    rememberOAuthAttempt('st-tt-1', 'acme');
    expect(readCallback('tiktok_ads')).toEqual({ kind: 'finish', slug: 'acme', state: 'st-tt-1', code: connId });

    stubBrowser(`https://app.example.test/channels/oauth/tiktokwrite_ads/callback?auth_code=tt-auth-1&state=st-tt-2`);
    rememberOAuthAttempt('st-tt-2', 'acme');
    expect(readCallback('tiktokwrite_ads')).toEqual({ kind: 'finish', slug: 'acme', state: 'st-tt-2', code: 'tt-auth-1' });

    stubBrowser(`https://app.example.test/channels/oauth/google_ads/callback?code=direct-code-1&state=st-g-1`);
    rememberOAuthAttempt('st-g-1', 'acme');
    expect(readCallback('google_ads')).toEqual({ kind: 'finish', slug: 'acme', state: 'st-g-1', code: 'direct-code-1' });
  });

  it('returns lost when CSRF state is missing or unknown, and cancelled on error', () => {
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?connection_id=${connId}&state=unknown-state`);
    expect(readCallback('meta_ads')).toEqual({ kind: 'lost' });

    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=access_denied&state=st-cancel-1`);
    rememberOAuthAttempt('st-cancel-1', 'acme');
    expect(readCallback('meta_ads')).toEqual({ kind: 'cancelled', slug: 'acme' });
  });

  it('accepts connection_id callbacks across all 9 Social providers (#9255)', () => {
    const socialProviders = [
      'facebook_page',
      'instagram',
      'zalo_oa',
      'threads',
      'linkedin',
      'linkedin_page',
      'youtube',
      'tiktok',
      'x',
    ];
    for (const provider of socialProviders) {
      const state = `st-social-${provider}`;
      const { url } = stubBrowser(`https://app.example.test/channels/oauth/${provider}/callback?connection_id=${connId}&state=${state}`);
      rememberOAuthAttempt(state, 'acme');
      expect(readCallback(provider)).toEqual({ kind: 'finish', slug: 'acme', state, code: connId });
      expect(url.search).toBe('');
    }
  });
});
