// SPDX-License-Identifier: AGPL-3.0-only
// External OAuth hub client, sealed pointer codec, connector, refresher, and frozen adapter wrappers (#8077, ADR-0025).
import { describe, expect, it } from 'vitest';
import { ConnectorError, type Fetch, type Refresher } from '@ludy/channel';
import {
  AdPlatformError,
  DEFAULT_OAUTH_HUB_APP_HEADER,
  DEFAULT_OAUTH_HUB_APP_ID,
  GoogleAdsPlatform,
  LinkedInAdsPlatform,
  MetaAdWriter,
  MetaAdsPlatform,
  OAUTH_HUB_PROVIDER_SLUGS,
  OAuthHubClient,
  OAuthHubConnector,
  OAuthHubRefresher,
  XAdsPlatform,
  adActivators,
  adLaunchWriters,
  adManagers,
  adPausers,
  adPlatforms,
  adRevokers,
  adStateReaders,
  isValidOAuthHubAppHeader,
  normalizeOAuthHubBaseUrl,
  parseGoogleWriteSecret,
  parseOAuthHubRef,
  parseXWriteSecret,
  serializeOAuthHubRef,
  withOAuthHubActivator,
  withOAuthHubLaunchWriter,
  withOAuthHubManager,
  withOAuthHubPauser,
  withOAuthHubPlatform,
  withOAuthHubRevoker,
  withOAuthHubStateReader,
  type AdActivator,
  type AdManager,
  type AdPauser,
  type AdRevoker,
  type AdStateReader,
  type LaunchWriter,
} from '../src/index.ts';

const HUB_URL = 'https://oauth-hub.example.test';
const API_KEY = 'hub-secret-key-not-logged-0123456789';
const CONN_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-12T08:00:00Z');

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  redirect: RequestInit['redirect'] | undefined;
}

function mockHubFetch(
  answers: Array<{ status?: number; body?: unknown; headers?: Record<string, string>; throwError?: Error }>,
): { fetch: Fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let idx = 0;
  const fetchImpl: Fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
    });
    const next = answers[idx++];
    if (!next) throw new Error(`unexpected fetch call to ${String(input)}`);
    if (next.throwError) throw next.throwError;
    const status = next.status ?? 200;
    const body = status === 204 || status === 205 || status === 304 || next.body === undefined ? null : JSON.stringify(next.body);
    return new Response(body, {
      status,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  };
  return { fetch: fetchImpl, calls };
}

describe('OAuth hub pointer codec and URL/header helpers (#8077)', () => {
  it('passes non-hub secrets through as null and round-trips valid OAuthHubRef pointers', () => {
    expect(parseOAuthHubRef('not-json')).toBeNull();
    expect(parseOAuthHubRef(JSON.stringify({ accessToken: 'direct-token' }))).toBeNull();
    expect(parseOAuthHubRef(JSON.stringify({ refreshToken: 'r-1' }))).toBeNull();

    const ref = {
      kind: 'oauth_hub_ref' as const,
      version: 1 as const,
      hubSlug: 'meta-ads' as const,
      hubConnectionId: CONN_ID,
      externalAccountId: 'act_1001',
      metadata: { currency: 'VND', timezone: 'Asia/Ho_Chi_Minh' },
    };
    const serialized = serializeOAuthHubRef(ref);
    expect(parseOAuthHubRef(serialized)).toEqual(ref);
  });

  it('rejects malformed oauth_hub_ref payloads with BAD_SECRET', () => {
    const badPayloads = [
      { kind: 'oauth_hub_ref', version: 2, hubSlug: 'meta-ads', hubConnectionId: CONN_ID, externalAccountId: 'act_1' },
      { kind: 'oauth_hub_ref', version: 1, hubSlug: 'unknown-slug', hubConnectionId: CONN_ID, externalAccountId: 'act_1' },
      { kind: 'oauth_hub_ref', version: 1, hubSlug: 'meta-ads', hubConnectionId: '../escape', externalAccountId: 'act_1' },
      { kind: 'oauth_hub_ref', version: 1, hubSlug: 'meta-ads', hubConnectionId: CONN_ID, externalAccountId: '' },
      { kind: 'oauth_hub_ref', version: 1, hubSlug: 'meta-ads', hubConnectionId: CONN_ID, externalAccountId: 'act_1', metadata: { ok: 123 } },
    ];
    for (const payload of badPayloads) {
      expect(() => parseOAuthHubRef(JSON.stringify(payload))).toThrowError(AdPlatformError);
      try {
        parseOAuthHubRef(JSON.stringify(payload));
      } catch (err) {
        expect((err as AdPlatformError).code).toBe('BAD_SECRET');
      }
    }
  });

  it('validates base URL normalization and app header names', () => {
    expect(normalizeOAuthHubBaseUrl('https://oauth-hub.example.test///')).toBe('https://oauth-hub.example.test');
    expect(normalizeOAuthHubBaseUrl('http://localhost:4100/v1/')).toBe('http://localhost:4100/v1');
    expect(() => normalizeOAuthHubBaseUrl('ftp://oauth-hub.example.test')).toThrow();
    expect(() => normalizeOAuthHubBaseUrl('https://user:pass@oauth-hub.example.test')).toThrow();
    expect(() => normalizeOAuthHubBaseUrl('https://oauth-hub.example.test?a=1')).toThrow();
    expect(() => normalizeOAuthHubBaseUrl('https://oauth-hub.example.test#frag')).toThrow();

    expect(isValidOAuthHubAppHeader(DEFAULT_OAUTH_HUB_APP_HEADER)).toBe(true);
    expect(isValidOAuthHubAppHeader('X-Tenant-App-ID')).toBe(true);
    expect(isValidOAuthHubAppHeader('Authorization')).toBe(false);
    expect(isValidOAuthHubAppHeader('X-API-Key')).toBe(false);
    expect(isValidOAuthHubAppHeader('Bad Header')).toBe(false);
  });

  it('maps every read and isolated write Ads provider to its canonical hub slug', () => {
    expect(OAUTH_HUB_PROVIDER_SLUGS).toEqual({
      meta_ads: 'meta-ads',
      google_ads: 'google-ads',
      tiktok_ads: 'tiktok-ads',
      x_ads: 'x-ads',
      linkedin_ads: 'linkedin-ads',
      metawrite_ads: 'metawrite-ads',
      googlewrite_ads: 'googlewrite-ads',
      tiktokwrite_ads: 'tiktokwrite-ads',
      xwrite_ads: 'xwrite-ads',
    });
  });
});

describe('OAuthHubClient (#8077)', () => {
  it('validates constructor options', () => {
    expect(() => new OAuthHubClient({ baseUrl: HUB_URL, apiKey: '   ' })).toThrow();
    expect(() => new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, appId: 'Invalid App' })).toThrow();
    expect(() => new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, appHeader: 'Authorization' })).toThrow();
  });

  it('resolves credentials from pinned origin with configurable app header, redirect=error, and optional { data } envelope', async () => {
    const { fetch, calls } = mockHubFetch([
      {
        body: {
          data: {
            connectionId: CONN_ID,
            provider: 'meta-ads',
            access_token: 'EAAB-hub-ephemeral-token',
            expires_at: '2026-12-13T08:00:00Z',
            scopes: ['ads_read'],
            external_account_id: 'act_1001',
            metadata: { displayName: 'Store A', currency: 'VND' },
          },
        },
      },
    ]);
    const client = new OAuthHubClient({
      baseUrl: `${HUB_URL}/`,
      apiKey: API_KEY,
      appId: DEFAULT_OAUTH_HUB_APP_ID,
      appHeader: 'X-Custom-App-ID',
      fetch,
      now: () => NOW,
    });
    const cred = await client.resolveCredential('meta-ads', CONN_ID);
    expect(cred.access_token).toBe('EAAB-hub-ephemeral-token');
    expect(cred.scopes).toEqual(['ads_read']);
    expect(cred.external_account_id).toBe('act_1001');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(`${HUB_URL}/internal/meta-ads/connections/${CONN_ID}/credential`);
    expect(calls[0]?.redirect).toBe('error');
    expect(calls[0]?.headers.get('x-api-key')).toBe(API_KEY);
    expect(calls[0]?.headers.get('x-custom-app-id')).toBe('ludy');
  });

  it('maps HTTP and network errors cleanly without leaking secrets', async () => {
    const cases: Array<{ answer: { status?: number; body?: unknown; headers?: Record<string, string>; throwError?: Error }; kind: string }> = [
      { answer: { status: 401, body: { code: 'UNAUTHORIZED', message: API_KEY } }, kind: 'token_expired' },
      { answer: { status: 404, body: { code: 'NOT_FOUND' } }, kind: 'token_expired' },
      { answer: { status: 403, body: { code: 'needs_reauth' } }, kind: 'token_expired' },
      { answer: { status: 403, body: { code: 'FORBIDDEN_SCOPE' } }, kind: 'permission' },
      { answer: { status: 429, body: { code: 'TOO_MANY' }, headers: { 'retry-after': '120' } }, kind: 'rate_limited' },
      { answer: { status: 503, body: { code: 'UPSTREAM_DOWN' } }, kind: 'transient' },
      { answer: { throwError: new TypeError('fetch failed') }, kind: 'transient' },
    ];
    for (const c of cases) {
      const { fetch } = mockHubFetch([c.answer]);
      const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch, now: () => NOW });
      try {
        await client.resolveCredential('meta-ads', CONN_ID);
        expect.unreachable('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(AdPlatformError);
        expect((err as AdPlatformError).kind).toBe(c.kind);
        expect((err as Error).message).not.toContain(API_KEY);
        if (c.kind === 'rate_limited') {
          expect((err as AdPlatformError).retryAt?.toISOString()).toBe(new Date(NOW.getTime() + 120_000).toISOString());
        }
      }
    }
  });

  it('rejects connectionId mismatch, provider mismatch, and missing access_token from hub', async () => {
    const { fetch } = mockHubFetch([
      { body: { connectionId: '99999999-2222-4333-8444-555555555555', provider: 'meta-ads', access_token: 'tok' } },
      { body: { connectionId: CONN_ID, provider: 'google-ads', access_token: 'tok' } },
      { body: { connectionId: CONN_ID, provider: 'meta-ads', access_token: '' } },
    ]);
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    await expect(client.resolveCredential('meta-ads', CONN_ID)).rejects.toMatchObject({ code: 'CONNECTION_MISMATCH' });
    await expect(client.resolveCredential('meta-ads', CONN_ID)).rejects.toMatchObject({ kind: 'permission', code: 'PROVIDER_MISMATCH' });
    await expect(client.resolveCredential('meta-ads', CONN_ID)).rejects.toMatchObject({ code: 'NO_ACCESS_TOKEN' });
  });

  it('revokes connections with 2xx->revoked, 404->gone, and fail-closed NOT_REVOKED on 429/5xx/network', async () => {
    const { fetch, calls } = mockHubFetch([
      { status: 204 },
      { status: 404 },
      { status: 429, headers: { 'retry-after': '60' } },
      { status: 500 },
      { throwError: new TypeError('fetch failed') },
    ]);
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch, now: () => NOW });
    expect(await client.revokeConnection('metawrite-ads', CONN_ID)).toEqual({ how: 'revoked' });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${HUB_URL}/internal/metawrite-ads/connections/${CONN_ID}/revoke`);
    expect(await client.revokeConnection('metawrite-ads', CONN_ID)).toEqual({ how: 'gone' });
    await expect(client.revokeConnection('metawrite-ads', CONN_ID)).rejects.toMatchObject({ kind: 'rate_limited', code: 'NOT_REVOKED' });
    await expect(client.revokeConnection('metawrite-ads', CONN_ID)).rejects.toMatchObject({ kind: 'transient', code: 'NOT_REVOKED' });
    await expect(client.revokeConnection('metawrite-ads', CONN_ID)).rejects.toMatchObject({ kind: 'transient', code: 'NOT_REVOKED' });
  });
});

describe('OAuthHubConnector and OAuthHubRefresher (#8077)', () => {
  it('builds hub authorizeUrl with app_id, redirect_uri, and state (pkce=false)', () => {
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, appId: 'ludy-staging', fetch: mockHubFetch([]).fetch });
    const connector = new OAuthHubConnector('meta_ads', client);
    expect(connector.pkce).toBe(false);
    const url = new URL(
      connector.authorizeUrl({
        state: 'state-123',
        redirectUri: 'https://app.example.test/channels/oauth/meta_ads/callback',
        codeChallenge: null,
      }),
    );
    expect(url.origin).toBe(HUB_URL);
    expect(url.pathname).toBe('/oauth/meta-ads/connect');
    expect(url.searchParams.get('app_id')).toBe('ludy-staging');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/channels/oauth/meta_ads/callback');
    expect(url.searchParams.get('state')).toBe('state-123');
  });

  it('exchanges a UUID connection id into sealed OAuthHubRef pointers with zero raw provider tokens', async () => {
    const { fetch } = mockHubFetch([
      {
        body: {
          connectionId: CONN_ID,
          provider: 'meta-ads',
          access_token: 'RAW-ACCESS-TOKEN-MUST-NOT-BE-STORED',
          expires_at: '2027-01-01T00:00:00Z',
          scopes: ['ads_read'],
          metadata: {
            grantedByHash: 'hash-user-1',
            accounts: [
              { externalAccountId: 'act_1001', displayName: 'Shop A', currency: 'VND', timezone: 'Asia/Ho_Chi_Minh' },
              { externalAccountId: 'act_1002', displayName: 'Shop B', currency: 'USD', timezone: 'UTC' },
            ],
          },
        },
      },
    ]);
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new OAuthHubConnector('meta_ads', client);
    const accounts = await connector.exchange({
      code: CONN_ID,
      redirectUri: 'https://app.example.test/channels/oauth/meta_ads/callback',
      codeVerifier: null,
    });
    expect(accounts).toHaveLength(2);
    expect(accounts[0]?.externalAccountId).toBe('act_1001');
    expect(accounts[0]?.grantedByHash).toBe('hash-user-1');
    expect(accounts[0]?.secret).not.toContain('RAW-ACCESS-TOKEN');
    expect(parseOAuthHubRef(accounts[0]?.secret ?? '')).toEqual({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'meta-ads',
      hubConnectionId: CONN_ID,
      externalAccountId: 'act_1001',
      metadata: { currency: 'VND', timezone: 'Asia/Ho_Chi_Minh' },
    });
    // When hub metadata omits billing fields, hasPaymentMethod stays undefined (no false missing-payment lock).
    expect(accounts[0]?.hasPaymentMethod).toBeUndefined();
    expect(accounts[0]?.billingWarning).toBeUndefined();
  });

  it('maps explicit and raw Meta billing status from OAuth hub account metadata (#9890)', async () => {
    const { fetch } = mockHubFetch([
      {
        body: {
          connectionId: CONN_ID,
          provider: 'meta-ads',
          access_token: 'RAW-TOKEN',
          expires_at: '2027-01-01T00:00:00Z',
          scopes: ['ads_read'],
          metadata: {
            accounts: [
              { externalAccountId: 'act_1001', displayName: 'Explicit Unfunded', hasPaymentMethod: false },
              { externalAccountId: 'act_1002', displayName: 'Raw Funded Unsettled', funding_source: '1234', account_status: 3 },
              { externalAccountId: 'act_1003', displayName: 'Raw Missing', funding_source: '', account_status: 1 },
            ],
          },
        },
      },
    ]);
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new OAuthHubConnector('meta_ads', client);
    const accounts = await connector.exchange({
      code: CONN_ID,
      redirectUri: 'https://app.example.test/channels/oauth/meta_ads/callback',
      codeVerifier: null,
    });
    expect(accounts.map((a) => [a.externalAccountId, a.hasPaymentMethod, a.billingWarning])).toEqual([
      ['act_1001', false, 'missing_payment_method'],
      ['act_1002', true, 'payment_unsettled'],
      ['act_1003', false, 'missing_payment_method'],
    ]);
    // Raw funding source is never copied into sealed ref metadata.
    expect(JSON.stringify(accounts)).not.toContain('funding_source');
  });

  it('rejects non-UUID callback codes with BAD_CODE', async () => {
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: mockHubFetch([]).fetch });
    const connector = new OAuthHubConnector('meta_ads', client);
    await expect(connector.exchange({ code: 'not-a-uuid', redirectUri: 'https://app.example.test/cb', codeVerifier: null })).rejects.toMatchObject({
      kind: 'invalid_grant',
      code: 'BAD_CODE',
    });
  });

  it('enforces ADR-0043 scope separation for write providers (fail-closed) and read providers (case-insensitive)', async () => {
    const writeCases: Array<{ provider: 'metawrite_ads' | 'googlewrite_ads' | 'tiktokwrite_ads' | 'xwrite_ads'; badScopes: string[]; goodScopes: string[] }> = [
      { provider: 'metawrite_ads', badScopes: ['ads_read'], goodScopes: ['ads_read', 'ads_management'] },
      { provider: 'metawrite_ads', badScopes: ['ads_management'], goodScopes: ['ads_read', 'ads_management'] },
      { provider: 'googlewrite_ads', badScopes: ['openid'], goodScopes: ['https://www.googleapis.com/auth/adwords'] },
      { provider: 'tiktokwrite_ads', badScopes: ['reporting'], goodScopes: ['ad.manage'] },
      { provider: 'xwrite_ads', badScopes: ['ads.read'], goodScopes: ['ads.write'] },
    ];
    for (const wc of writeCases) {
      const { fetch } = mockHubFetch([
        { body: { connectionId: CONN_ID, access_token: 'tok', scopes: wc.badScopes, external_account_id: 'acct-1' } },
        { body: { connectionId: CONN_ID, access_token: 'tok', scopes: wc.goodScopes, external_account_id: 'acct-1' } },
      ]);
      const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
      const connector = new OAuthHubConnector(wc.provider, client);
      await expect(connector.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null })).rejects.toMatchObject({
        kind: 'denied',
        code: 'MISSING_PERMISSION',
      });
      const ok = await connector.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null });
      expect(ok).toHaveLength(1);
    }

    // Read provider refuses write scopes (including mixed/upper case) when spendScopesAllowed is false, allows when true.
    const { fetch: readFetch } = mockHubFetch([
      { body: { connectionId: CONN_ID, access_token: 'tok', scopes: ['ads_read', 'ADS_MANAGEMENT'], external_account_id: 'act_1' } },
      { body: { connectionId: CONN_ID, access_token: 'tok', scopes: ['ads_read', 'ads_management'], external_account_id: 'act_1' } },
      { body: { connectionId: CONN_ID, access_token: 'tok', scopes: ['r_ads', 'RW_ADS'], external_account_id: '5001' } },
    ]);
    const readClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: readFetch });
    const readConnector = new OAuthHubConnector('meta_ads', readClient);
    await expect(readConnector.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, spendScopesAllowed: false })).rejects.toBeInstanceOf(
      ConnectorError,
    );
    const allowed = await readConnector.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, spendScopesAllowed: true });
    expect(allowed).toHaveLength(1);
    const linkedInRead = new OAuthHubConnector('linkedin_ads', readClient);
    await expect(linkedInRead.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, spendScopesAllowed: false })).rejects.toMatchObject({
      kind: 'denied',
      code: 'WRITE_PERMISSION_GRANTED',
    });
  });

  it('refreshes hub pointers without persisting raw tokens, maps revoked->refused, and passes direct secrets to directRefresher', async () => {
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'x-ads',
      hubConnectionId: CONN_ID,
      externalAccountId: '18ce54d4x5t',
    });
    const { fetch } = mockHubFetch([
      { body: { connectionId: CONN_ID, access_token: 'fresh-raw-token', expires_at: '2099-12-15T00:00:00Z' } },
      { status: 403, body: { code: 'revoked' } },
      { status: 503 },
    ]);
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const directCalls: string[] = [];
    const directRefresher: Refresher = {
      provider: 'x_ads',
      horizonSeconds: 3600,
      async refresh(secret) {
        directCalls.push(secret);
        return { secret: JSON.stringify({ accessToken: 'direct-refreshed' }), expiresAt: null };
      },
    };
    const refresher = new OAuthHubRefresher('x_ads', client, { directRefresher });

    const ok = await refresher.refresh(refSecret);
    expect(ok).toEqual({ secret: refSecret, expiresAt: new Date('2099-12-15T00:00:00Z') });
    expect(await refresher.refresh(refSecret)).toEqual({ refused: 'revoked' });
    expect(await refresher.refresh(refSecret)).toEqual({ failed: '503' });

    const directSecret = JSON.stringify({ refreshToken: 'r-direct' });
    const directOut = await refresher.refresh(directSecret);
    expect(directCalls).toEqual([directSecret]);
    expect(directOut).toEqual({ secret: JSON.stringify({ accessToken: 'direct-refreshed' }), expiresAt: null });
  });
});

describe('Hub-aware provider adapter wrappers (#8077)', () => {
  it('resolves hub refs for MetaAdsPlatform without appsecret_proof when hub-backed and passes direct secrets through', async () => {
    const hubFetch = mockHubFetch([
      { body: { connectionId: CONN_ID, access_token: 'EAAB-hub-token', scopes: ['ads_read'] } },
    ]);
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: hubFetch.fetch });

    const metaCalls: URL[] = [];
    const metaFetch: Fetch = async (input) => {
      metaCalls.push(new URL(String(input)));
      return new Response(
        JSON.stringify({ data: [{ id: 'act_1001', name: 'Hub Shop', currency: 'VND', timezone_name: 'Asia/Ho_Chi_Minh' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    const directMeta = new MetaAdsPlatform({ appSecret: 'local-app-secret', fetch: metaFetch, now: () => NOW });
    const hubMeta = new MetaAdsPlatform({ appSecret: '', fetch: metaFetch, now: () => NOW });
    const wrapped = withOAuthHubPlatform(directMeta, hubClient, 'meta_ads', hubMeta);

    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'meta-ads',
      hubConnectionId: CONN_ID,
      externalAccountId: 'act_1001',
    });
    const hubAccounts = await wrapped.accounts(refSecret);
    expect(hubAccounts[0]?.externalAccountId).toBe('act_1001');
    // Hub-backed Meta call omits appsecret_proof because Ludy holds no local appSecret for hub tokens.
    expect(metaCalls[0]?.searchParams.get('appsecret_proof')).toBeNull();

    const directAccounts = await wrapped.accounts(JSON.stringify({ accessToken: 'EAAB-direct-token' }));
    expect(directAccounts[0]?.externalAccountId).toBe('act_1001');
    // Direct Meta call keeps appsecret_proof intact.
    expect(metaCalls[1]?.searchParams.get('appsecret_proof')).toMatch(/^[0-9a-f]{64}$/);
    expect(hubFetch.calls).toHaveLength(1);
  });

  it('resolves hub refs for GoogleAdsPlatform, LinkedInAdsPlatform, and XAdsPlatform without local client secrets', async () => {
    const { fetch: hubFetch } = mockHubFetch([
      { body: { connectionId: CONN_ID, access_token: 'ya29-hub-google' } },
      { body: { connectionId: CONN_ID, access_token: 'li-hub-token' } },
      { body: { connectionId: CONN_ID, access_token: 'x-hub-token' } },
    ]);
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: hubFetch });

    // Google Ads hub-backed read
    const googleAuthHeaders: Array<string | null> = [];
    const googleFetch: Fetch = async (input, init) => {
      googleAuthHeaders.push(new Headers(init?.headers).get('authorization'));
      const url = String(input);
      if (url.includes('listAccessibleCustomers')) {
        return new Response(JSON.stringify({ resourceNames: ['customers/1234567890'] }), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ results: [{ customer: { id: '1234567890', descriptiveName: 'Hub Google', currencyCode: 'USD', timeZone: 'UTC', status: 'ENABLED', manager: false } }] }]),
        { status: 200 },
      );
    };
    const googlePlatform = withOAuthHubPlatform(new GoogleAdsPlatform({ hubBacked: true, fetch: googleFetch }), hubClient, 'google_ads');
    const googleRef = serializeOAuthHubRef({ kind: 'oauth_hub_ref', version: 1, hubSlug: 'google-ads', hubConnectionId: CONN_ID, externalAccountId: '1234567890' });
    const gAccounts = await googlePlatform.accounts(googleRef, '1234567890');
    expect(gAccounts[0]?.externalAccountId).toBe('1234567890');
    expect(googleAuthHeaders[0]).toBe('Bearer ya29-hub-google');

    // LinkedIn Ads hub-backed read
    const liFetch: Fetch = async () =>
      new Response(
        JSON.stringify({ elements: [{ id: 5001, name: 'Hub LinkedIn', currency: 'USD', status: 'ACTIVE' }] }),
        { status: 200 },
      );
    const liPlatform = withOAuthHubPlatform(new LinkedInAdsPlatform({ hubBacked: true, fetch: liFetch }), hubClient, 'linkedin_ads');
    const liRef = serializeOAuthHubRef({ kind: 'oauth_hub_ref', version: 1, hubSlug: 'linkedin-ads', hubConnectionId: CONN_ID, externalAccountId: '5001' });
    const liAccounts = await liPlatform.accounts(liRef);
    expect(liAccounts[0]?.externalAccountId).toBe('5001');

    // X Ads hub-backed read
    const xFetch: Fetch = async () =>
      new Response(
        JSON.stringify({ data: [{ id: '18ce54d4x5t', name: 'Hub X', currency: 'USD', timezone: 'UTC', approval_status: 'ACCEPTED' }] }),
        { status: 200 },
      );
    const xPlatform = withOAuthHubPlatform(new XAdsPlatform({ hubBacked: true, fetch: xFetch }), hubClient, 'x_ads');
    const xRef = serializeOAuthHubRef({ kind: 'oauth_hub_ref', version: 1, hubSlug: 'x-ads', hubConnectionId: CONN_ID, externalAccountId: '18ce54d4x5t' });
    const xAccounts = await xPlatform.accounts(xRef);
    expect(xAccounts[0]?.externalAccountId).toBe('18ce54d4x5t');
  });

  it('wires frozen hub wrappers across adPlatforms, adRevokers, adLaunchWriters, adPausers, adActivators, adManagers, and adStateReaders', async () => {
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: mockHubFetch([]).fetch });
    const oauthHub = {
      client: hubClient,
      providers: ['meta_ads', 'google_ads', 'metawrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads'] as const,
      googleDeveloperToken: 'dev-token-123',
    };

    const platforms = adPlatforms({ sandbox: false, oauthHub });
    expect(Object.keys(platforms).sort()).toEqual(['google_ads', 'meta_ads']);
    // Write providers never appear in adPlatforms (read registry).
    expect(platforms.metawrite_ads).toBeUndefined();

    const revokers = adRevokers({ sandbox: false, oauthHub });
    expect(Object.keys(revokers).sort()).toEqual(['google_ads', 'googlewrite_ads', 'meta_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);

    const writers = adLaunchWriters({ sandbox: false, oauthHub });
    expect(Object.keys(writers).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.isFrozen(writers.metawrite_ads)).toBe(true);

    const pausers = adPausers({ sandbox: false, oauthHub });
    expect(Object.keys(pausers).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.isFrozen(pausers.metawrite_ads)).toBe(true);

    const activators = adActivators({ sandbox: false, oauthHub });
    expect(Object.keys(activators).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.isFrozen(activators.metawrite_ads)).toBe(true);

    const managers = adManagers({ sandbox: false, oauthHub });
    expect(Object.keys(managers).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.isFrozen(managers.metawrite_ads)).toBe(true);

    const stateReaders = adStateReaders({ sandbox: false, oauthHub });
    expect(Object.keys(stateReaders).sort()).toEqual(['googlewrite_ads', 'metawrite_ads', 'tiktokwrite_ads', 'xwrite_ads']);
    expect(Object.isFrozen(stateReaders.metawrite_ads)).toBe(true);
  });

  it('handles hub revoker (revoked, already_invalid, NOT_REVOKED), fail-closed pauser/stateReader, and MetaAdWriter without local appSecret', async () => {
    const { fetch: hubFetch } = mockHubFetch([
      { status: 204 },
      { status: 404 },
      { status: 503 },
      { status: 401 },
      { status: 503 },
    ]);
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: hubFetch });
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'metawrite-ads',
      hubConnectionId: CONN_ID,
      externalAccountId: 'act_1001',
    });

    const directRevoked: string[] = [];
    const directRevoker: AdRevoker = {
      async revokeToken(secret) {
        directRevoked.push(secret);
        return { how: 'revoked' };
      },
      async pauseLaunch() {
        throw new Error('should not be reached');
      },
    };
    const revoker = withOAuthHubRevoker(directRevoker, hubClient, 'metawrite_ads');
    expect(await revoker.revokeToken(refSecret)).toEqual({ how: 'revoked' });
    expect(await revoker.revokeToken(refSecret)).toEqual({ how: 'already_invalid' });
    await expect(revoker.revokeToken(refSecret)).rejects.toMatchObject({ kind: 'transient', code: 'NOT_REVOKED' });
    expect(await revoker.revokeToken(JSON.stringify({ accessToken: 'direct' }))).toEqual({ how: 'revoked' });
    expect(directRevoked).toHaveLength(1);

    // Pauser returns fail-closed PauseResult when hub reports 401 (never throws)
    const noopPauser: AdPauser = {
      async pauseLaunch() {
        throw new Error('should not be reached');
      },
    };
    const wrappedPauser = withOAuthHubPauser(noopPauser, hubClient, 'metawrite_ads');
    const pauseResult = await wrappedPauser.pauseLaunch(
      refSecret,
      { externalAccountId: 'act_1001', currency: 'VND' },
      { tag: 'ludy:0123456789', known: [{ level: 'campaign', id: 'c1' }] },
    );
    expect(pauseResult.tokenRefused).toBe(true);
    expect(pauseResult.notTried).toEqual([{ level: 'campaign', id: 'c1' }]);

    // StateReader returns fail-closed StateReadResult when hub reports 503 (never throws)
    const noopReader: AdStateReader = {
      async readStates() {
        throw new Error('should not be reached');
      },
    };
    const wrappedReader = withOAuthHubStateReader(noopReader, hubClient, 'metawrite_ads');
    const stateResult = await wrappedReader.readStates(refSecret, [{ level: 'campaign', id: 'c1' }]);
    expect(stateResult.states).toEqual([]);
    expect(stateResult.failed[0]).toMatchObject({ id: 'c1', level: 'campaign', kind: 'transient' });

    // MetaAdWriter instantiates cleanly with optional appSecret='' for hub-backed usage
    const writer = new MetaAdWriter({ appSecret: '' });
    expect(writer.provider).toBe('metawrite_ads');

    // Sanity check frozen wrappers on launch writer, activator, manager
    const fakeWriter: LaunchWriter = {
      capabilities: writer.capabilities,
      verify: async () => ({ canRunAds: true, scopes: ['ads_management'] }),
      createCampaign: async () => ({ id: 'c1' }),
      createAdSet: async () => ({ id: 'as1' }),
      createCreative: async () => ({ id: 'cr1' }),
      createAd: async () => ({ id: 'a1' }),
      findByTag: async () => [],
      resolveTargeting: async () => ({ regions: [], interests: [], unknown: [] }),
    };
    const fakeActivator: AdActivator = { activate: async () => undefined, readStatus: async () => ({ status: 'paused' }) };
    const fakeManager: AdManager = {
      changeStatus: async () => undefined,
      setBudget: async () => undefined,
      setEndTime: async () => undefined,
      read: async () => ({ status: 'paused', dailyBudget: null, endTime: null }),
    };
    expect(Object.isFrozen(withOAuthHubLaunchWriter(fakeWriter, hubClient, 'metawrite_ads'))).toBe(true);
    expect(Object.isFrozen(withOAuthHubActivator(fakeActivator, hubClient, 'metawrite_ads'))).toBe(true);
    expect(Object.isFrozen(withOAuthHubManager(fakeManager, hubClient, 'metawrite_ads'))).toBe(true);

    // Malformed oauth_hub_ref in withOAuthHubRevoker.pauseLaunch returns fail-closed PauseResult (never throws)
    const malformedRef = JSON.stringify({ kind: 'oauth_hub_ref', version: 1, hubSlug: 'metawrite-ads', hubConnectionId: 'not-a-uuid', externalAccountId: 'act_1001' });
    const badPauseResult = await revoker.pauseLaunch(
      malformedRef,
      { externalAccountId: 'act_1001', currency: 'VND' },
      { tag: 'ludy:0123456789', known: [{ level: 'campaign', id: 'c1' }] },
    );
    expect(badPauseResult.paused).toEqual([]);
    expect(badPauseResult.notTried).toEqual([{ level: 'campaign', id: 'c1' }]);
  });

  it('rejects in-band hubResolved/accessToken/developerToken overrides in direct-mode parsers', async () => {
    // Direct GoogleAdsPlatform rejects { accessToken, hubResolved: true } with BAD_SECRET
    const directGoogle = new GoogleAdsPlatform({ clientId: '123456-abcdefghij.apps.googleusercontent.com', clientSecret: 'direct-secret', fetch: mockHubFetch([]).fetch });
    await expect(directGoogle.accounts(JSON.stringify({ accessToken: 'spoofed', hubResolved: true }))).rejects.toMatchObject({
      kind: 'token_expired',
      code: 'BAD_SECRET',
    });

    // Direct parseGoogleWriteSecret rejects access-token-only secrets even with hubResolved: true, and ignores developerToken/accessToken overrides
    expect(() =>
      parseGoogleWriteSecret(JSON.stringify({ accessToken: 'spoofed', hubResolved: true, customerId: '1234567890' })),
    ).toThrowError(AdPlatformError);
    const directGoogleWrite = parseGoogleWriteSecret(
      JSON.stringify({ refreshToken: 'r-direct', accessToken: 'ignored', developerToken: 'evil-dev-token-1234', customerId: '1234567890' }),
    );
    expect(directGoogleWrite).toEqual({ refreshToken: 'r-direct', customerId: '1234567890' });

    // Direct XAdsPlatform and parseXWriteSecret reject { accessToken, hubResolved: true } with BAD_SECRET
    const directX = new XAdsPlatform({ clientId: 'x-client-id-0123456789', clientSecret: 'x-secret', fetch: mockHubFetch([]).fetch });
    await expect(directX.accounts(JSON.stringify({ accessToken: 'spoofed', hubResolved: true }))).rejects.toMatchObject({
      kind: 'token_expired',
      code: 'BAD_SECRET',
    });
    expect(() => parseXWriteSecret(JSON.stringify({ accessToken: 'spoofed', hubResolved: true }))).toThrowError(AdPlatformError);
  });

  it('forwards AbortSignal from withOAuthHubStateReader to hub resolveCredential', async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const hubFetch: Fetch = async (_input, init) => {
      seenSignal = init?.signal ?? undefined;
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    };
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: hubFetch });
    const noopReader: AdStateReader = {
      async readStates() {
        throw new Error('should not be reached');
      },
    };
    const wrappedReader = withOAuthHubStateReader(noopReader, hubClient, 'metawrite_ads');
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'metawrite-ads',
      hubConnectionId: CONN_ID,
      externalAccountId: 'act_1001',
    });
    const res = await wrappedReader.readStates(refSecret, [{ level: 'campaign', id: 'c1' }], controller.signal);
    expect(seenSignal).toBeDefined();
    expect(res.failed[0]).toMatchObject({ id: 'c1', level: 'campaign', kind: 'transient', code: 'TIMEOUT' });
  });
});
