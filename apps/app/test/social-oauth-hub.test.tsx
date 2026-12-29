// SPDX-License-Identifier: AGPL-3.0-only
// OAuth callback parameter parsing for direct providers and external OAuth hub callbacks (#8077).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractOAuthBounceState,
  isSafeOAuthBounceOrigin,
  maybeBounceOAuthCallbackOrigin,
  oauthBounceProviderForSurface,
  rememberOAuthAttempt,
} from '../src/lib/oauth.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  orglessClient: { channels: { oauthResolveAttempt: async () => ({ orgSlug: null }) } },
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

  it('returns lost when CSRF state is missing or unknown, and cancelled on user access_denied', () => {
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?connection_id=${connId}&state=unknown-state`);
    expect(readCallback('meta_ads')).toEqual({ kind: 'lost' });

    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=access_denied&state=st-cancel-1`);
    rememberOAuthAttempt('st-cancel-1', 'acme');
    expect(readCallback('meta_ads')).toEqual({ kind: 'cancelled', slug: 'acme' });

    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=access_denied&error_reason=user_denied&state=st-cancel-2`);
    rememberOAuthAttempt('st-cancel-2', 'acme');
    expect(readCallback('meta_ads')).toEqual({ kind: 'cancelled', slug: 'acme' });

    // Meta includes error_code=200 & error_description=Permissions error even on user Cancel with error_reason=user_denied
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=access_denied&error_code=200&error_description=Permissions+error&error_reason=user_denied&state=st-cancel-3`);
    rememberOAuthAttempt('st-cancel-3', 'acme');
    expect(readCallback('meta_ads')).toEqual({ kind: 'cancelled', slug: 'acme' });

    // LinkedIn direct OAuth reports user cancel as user_cancelled_login or user_cancelled_authorize
    stubBrowser(`https://app.example.test/channels/oauth/linkedin_ads/callback?error=user_cancelled_login&state=st-cancel-4`);
    rememberOAuthAttempt('st-cancel-4', 'acme');
    expect(readCallback('linkedin_ads')).toEqual({ kind: 'cancelled', slug: 'acme' });

    stubBrowser(`https://app.example.test/channels/oauth/linkedin_page/callback?error=user_cancelled_authorize&state=st-cancel-5`);
    rememberOAuthAttempt('st-cancel-5', 'acme');
    expect(readCallback('linkedin_page')).toEqual({ kind: 'cancelled', slug: 'acme' });
  });

  it('preserves sanitized structured diagnostics for non-cancellation OAuth callback errors without leaking raw descriptions (#13206)', () => {
    const secretLikeDesc = encodeURIComponent('Can\'t Load URL: https://internal-secret.example/token=SENTINEL_RAW_TOKEN_999 redirect_uri mismatch');
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=redirect_uri_mismatch&error_code=191&error_description=${secretLikeDesc}&state=st-err-1`);
    rememberOAuthAttempt('st-err-1', 'acme');
    const redirectErr = readCallback('meta_ads');
    expect(redirectErr).toEqual({
      kind: 'oauth_error',
      slug: 'acme',
      callbackError: { category: 'redirect_uri_mismatch', code: 'redirect_uri_mismatch', providerCode: '191' },
    });
    expect(JSON.stringify(redirectErr)).not.toContain('SENTINEL_RAW_TOKEN_999');
    expect(JSON.stringify(redirectErr)).not.toContain('internal-secret.example');

    // Meta app configuration error (development mode / app not active)
    stubBrowser(`https://app.example.test/channels/oauth/metawrite_ads/callback?error=invalid_request&error_code=1349174&error_description=App+not+active&state=st-err-2`);
    rememberOAuthAttempt('st-err-2', 'acme');
    expect(readCallback('metawrite_ads')).toEqual({
      kind: 'oauth_error',
      slug: 'acme',
      callbackError: { category: 'app_configuration', code: 'invalid_request', providerCode: '1349174' },
    });

    // Scope/permission rejection
    stubBrowser(`https://app.example.test/channels/oauth/metawrite_ads/callback?error=invalid_scope&error_code=200&state=st-err-3`);
    rememberOAuthAttempt('st-err-3', 'acme');
    expect(readCallback('metawrite_ads')).toEqual({
      kind: 'oauth_error',
      slug: 'acme',
      callbackError: { category: 'scope_permission', code: 'invalid_scope', providerCode: '200' },
    });

    // Access denied with non-user-cancel reason is surfaced as an error, not collapsed into user cancel
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=access_denied&error_reason=unauthorized&state=st-err-4`);
    rememberOAuthAttempt('st-err-4', 'acme');
    expect(readCallback('meta_ads')).toEqual({
      kind: 'oauth_error',
      slug: 'acme',
      callbackError: { category: 'access_denied', code: 'access_denied' },
    });

    // Unrecognized error strings (hostnames, phishing text, non-numeric error_code) are collapsed to oauth_error and never reflected
    stubBrowser(`https://app.example.test/channels/oauth/meta_ads/callback?error=${encodeURIComponent('internal.private.local')}&error_code=${encodeURIComponent('SECRET_TOKEN_123')}&state=st-err-5`);
    rememberOAuthAttempt('st-err-5', 'acme');
    const sanitized = readCallback('meta_ads');
    expect(sanitized).toEqual({
      kind: 'oauth_error',
      slug: 'acme',
      callbackError: { category: 'unknown', code: 'oauth_error' },
    });
    expect(JSON.stringify(sanitized)).not.toContain('internal.private.local');
    expect(JSON.stringify(sanitized)).not.toContain('SECRET_TOKEN_123');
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

  it('returns recover for well-formed 43-char state when sessionStorage is missing while still stripping query params (#13286)', () => {
    const validState = 'A'.repeat(43);
    const { url } = stubBrowser(`https://app.ludy.so/channels/oauth/meta_ads/callback?connection_id=${connId}&state=${validState}`);
    expect(readCallback('meta_ads')).toEqual({ kind: 'recover', state: validState, code: connId });
    expect(url.search).toBe('');
  });
});

describe('dual-domain OAuth callback bounce (#13286)', () => {
  const validState = 'B'.repeat(43);

  it('bounces from canonical APP_URL to allowlisted alias returnOrigin preserving pathname and query params', async () => {
    const replaced: string[] = [];
    const requests: Array<{ url: string; body: string }> = [];
    const bounced = await maybeBounceOAuthCallbackOrigin('meta_ads', {
      location: {
        origin: 'https://app.ludy.vn',
        protocol: 'https:',
        pathname: '/channels/oauth/meta_ads/callback',
        search: `?code=meta-code-1&state=${validState}`,
      },
      endpointUrl: 'https://api.ludy.vn/api/channels/oauth/return-origin',
      fetchImpl: (async (input, init) => {
        requests.push({ url: String(input), body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ returnOrigin: 'https://app.ludy.so' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
      replace: (url) => replaced.push(url),
    });

    expect(bounced).toBe(true);
    expect(requests).toEqual([
      {
        url: 'https://api.ludy.vn/api/channels/oauth/return-origin',
        body: JSON.stringify({ provider: 'meta_ads', state: validState }),
      },
    ]);
    expect(replaced).toEqual([`https://app.ludy.so/channels/oauth/meta_ads/callback?code=meta-code-1&state=${validState}`]);
  });

  it('skips bounce when already on returnOrigin, when state is invalid, or when server returns null/downgrade/malformed origin', async () => {
    const replaced: string[] = [];
    let fetchCount = 0;

    // Invalid/missing state skips network call completely.
    expect(
      await maybeBounceOAuthCallbackOrigin('meta_ads', {
        location: { origin: 'https://app.ludy.vn', protocol: 'https:', pathname: '/channels/oauth/meta_ads/callback', search: '?code=x&state=short' },
        fetchImpl: (async () => {
          fetchCount += 1;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
        replace: (url) => replaced.push(url),
      }),
    ).toBe(false);
    expect(fetchCount).toBe(0);

    // Same-origin response must NOT loop.
    expect(
      await maybeBounceOAuthCallbackOrigin('meta_ads', {
        location: { origin: 'https://app.ludy.so', protocol: 'https:', pathname: '/channels/oauth/meta_ads/callback', search: `?code=x&state=${validState}` },
        endpointUrl: 'https://api.ludy.so/api/channels/oauth/return-origin',
        fetchImpl: (async () => new Response(JSON.stringify({ returnOrigin: 'https://app.ludy.so' }), { status: 200 })) as typeof fetch,
        replace: (url) => replaced.push(url),
      }),
    ).toBe(false);

    // Client-side guard blocks https -> http downgrades and non-origin strings.
    expect(isSafeOAuthBounceOrigin('http://app.ludy.so', { origin: 'https://app.ludy.vn', protocol: 'https:' })).toBe(false);
    expect(isSafeOAuthBounceOrigin('https://app.ludy.so/evil', { origin: 'https://app.ludy.vn', protocol: 'https:' })).toBe(false);
    expect(isSafeOAuthBounceOrigin('javascript:alert(1)', { origin: 'https://app.ludy.vn', protocol: 'https:' })).toBe(false);
    expect(isSafeOAuthBounceOrigin('https://app.ludy.so', { origin: 'https://app.ludy.vn', protocol: 'https:' })).toBe(true);
    expect(replaced).toEqual([]);
  });

  it('bounces calendar, mail, CRM rep mailbox, meetings, GoCardless ref, and Shopee double-? callbacks across APP_URL_ALIASES (#13595)', async () => {
    expect(oauthBounceProviderForSurface('calendar', 'google_calendar')).toBe('google_calendar');
    expect(oauthBounceProviderForSurface('mail', 'gmail')).toBe('mail_gmail');
    expect(oauthBounceProviderForSurface('mail', 'outlook')).toBe('mail_outlook');
    expect(oauthBounceProviderForSurface('crm_mailbox', 'gmail')).toBe('rep_mailbox_gmail');
    expect(oauthBounceProviderForSurface('crm_mailbox', 'outlook')).toBe('rep_mailbox_outlook');
    expect(oauthBounceProviderForSurface('meetings', 'zoom')).toBe('zoom');
    expect(oauthBounceProviderForSurface('bank_feed', 'bank_gocardless')).toBe('bank_gocardless');
    expect(oauthBounceProviderForSurface('marketplace', 'shopee')).toBe('marketplace_shopee');
    expect(oauthBounceProviderForSurface('mail', 'unknown')).toBeNull();
    expect(oauthBounceProviderForSurface('marketplace', 'evil')).toBeNull();

    const cases = [
      {
        surface: 'calendar' as const,
        routeProvider: 'google_calendar',
        expectedProvider: 'google_calendar',
        pathname: '/calendar/oauth/google_calendar/callback',
        search: `?code=cal-1&state=${validState}`,
      },
      {
        surface: 'mail' as const,
        routeProvider: 'gmail',
        expectedProvider: 'mail_gmail',
        pathname: '/mail/oauth/gmail/callback',
        search: `?code=mail-1&state=${validState}`,
      },
      {
        surface: 'crm_mailbox' as const,
        routeProvider: 'outlook',
        expectedProvider: 'rep_mailbox_outlook',
        pathname: '/crm/mailbox/oauth/outlook/callback',
        search: `?code=crm-1&state=${validState}`,
      },
      {
        surface: 'meetings' as const,
        routeProvider: 'zoom',
        expectedProvider: 'zoom',
        pathname: '/meetings/oauth/zoom/callback',
        search: `?code=zoom-1&state=${validState}`,
      },
      {
        surface: 'bank_feed' as const,
        routeProvider: 'bank_gocardless',
        expectedProvider: 'bank_gocardless',
        pathname: '/bank-feed/oauth/bank_gocardless/callback',
        search: `?state=&ref=${validState}`,
      },
      {
        surface: 'marketplace' as const,
        routeProvider: 'shopee',
        expectedProvider: 'marketplace_shopee',
        pathname: '/marketplace/oauth/shopee/callback',
        search: `?state=${validState}?code=sp-1&shop_id=99`,
      },
    ];

    for (const c of cases) {
      const provider = oauthBounceProviderForSurface(c.surface, c.routeProvider);
      expect(provider).toBe(c.expectedProvider);
      expect(extractOAuthBounceState(c.pathname, c.search)).toBe(validState);
      const replaced: string[] = [];
      const requests: Array<{ body: string }> = [];
      const bounced = await maybeBounceOAuthCallbackOrigin(provider!, {
        location: {
          origin: 'https://app.ludy.vn',
          protocol: 'https:',
          pathname: c.pathname,
          search: c.search,
        },
        endpointUrl: 'https://api.ludy.vn/api/channels/oauth/return-origin',
        fetchImpl: (async (_input, init) => {
          requests.push({ body: String(init?.body ?? '') });
          return new Response(JSON.stringify({ returnOrigin: 'https://app.ludy.so' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
        replace: (url) => replaced.push(url),
      });
      expect(bounced, c.pathname).toBe(true);
      expect(requests).toEqual([{ body: JSON.stringify({ provider: c.expectedProvider, state: validState }) }]);
      expect(replaced).toEqual([`https://app.ludy.so${c.pathname}${c.search}`]);
    }

    // Non-callback paths never call return-origin.
    let called = 0;
    expect(
      await maybeBounceOAuthCallbackOrigin('mail_gmail', {
        location: { origin: 'https://app.ludy.vn', protocol: 'https:', pathname: '/acme/mail', search: `?state=${validState}` },
        fetchImpl: (async () => {
          called += 1;
          return new Response('{}', { status: 200 });
        }) as typeof fetch,
      }),
    ).toBe(false);
    expect(called).toBe(0);
  });
});
