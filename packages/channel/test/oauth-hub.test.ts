// SPDX-License-Identifier: AGPL-3.0-only
// External OAuth hub connector, refresher, and on-demand Social adapter wrappers (ADR-0025, #9255).
import { describe, expect, it, vi } from 'vitest';
import {
  ConnectorError,
  FacebookPagePublisher,
  Graph,
  GraphError,
  INSTAGRAM_SCOPES,
  InstagramPublisher,
  OAuthHubClient,
  OAuthHubError,
  OAuthHubRefresher,
  OAUTH_HUB_SOCIAL_PROVIDERS,
  OAUTH_HUB_SOCIAL_PROVIDER_SLUGS,
  SocialOAuthHubConnector,
  THREADS_REPLY_SCOPES,
  THREADS_SCOPES,
  TikTokPublisher,
  XPublisher,
  YouTubePublisher,
  ZaloOaPublisher,
  hasFacebookInboxScopes,
  isHubFacebookReauthError,
  oauthHubSlugOf,
  parseOAuthHubRef,
  resolveMetaPageAccessToken,
  serializeOAuthHubRef,
  tiktokSecretOf,
  withOAuthHubConversationAdapter,
  withOAuthHubPublisher,
  xSecretOf,
  youtubeSecretOf,
  zaloSecretOf,
  type ConversationAdapter,
  type Fetch,
  type OAuthHubAdapterOptions,
  type OAuthHubSocialProviderId,
  type PublishInput,
  type Publisher,
  type Refresher,
  type SocialOAuthHubConnectorOptions,
  type TokenRefresher,
} from '../src/index.ts';

const HUB_URL = 'https://oauth-hub.example.test';
const API_KEY = 'hub-secret-key-not-logged-0123456789';
const CONN_ID = '11111111-2222-4333-8444-555555555555';
const NOW = new Date('2026-12-16T04:00:00Z');

interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: string | null;
}

function mockFetch(
  responder: (url: URL, init?: RequestInit) => { status?: number; body?: unknown; headers?: Record<string, string>; throwError?: Error },
): { fetch: Fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const rawUrl = String(input);
    const parsed = new URL(rawUrl);
    calls.push({
      method: init?.method ?? 'GET',
      url: rawUrl,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const res = responder(parsed, init);
    if (res.throwError) throw res.throwError;
    const status = res.status ?? 200;
    const payload = status === 204 || res.body === undefined ? null : JSON.stringify(res.body);
    return new Response(payload, {
      status,
      headers: { 'content-type': 'application/json', ...res.headers },
    });
  };
  return { fetch: fetchImpl, calls };
}

function makePublishInput(secret: string, externalAccountId = '1001'): PublishInput {
  return {
    externalAccountId,
    secret,
    content: { body: 'Xin chao', title: 'Tieu de', linkUrl: null, media: [] },
    readMedia: async () => new Uint8Array(),
    mediaUrl: async () => null,
    settings: {},
    callKey: 'call-key-1',
    contentHash: `sha256:${'a'.repeat(64)}`,
  };
}

describe('SocialOAuthHubConnector (#9255)', () => {
  it('maps all 9 Social providers to hub slugs and builds authorizeUrl with pkce=false and optional comments=true', () => {
    expect(OAUTH_HUB_SOCIAL_PROVIDERS).toEqual([
      'facebook_page',
      'instagram',
      'zalo_oa',
      'threads',
      'linkedin',
      'linkedin_page',
      'youtube',
      'tiktok',
      'x',
    ]);
    expect(OAUTH_HUB_SOCIAL_PROVIDER_SLUGS).toEqual({
      facebook_page: 'facebook-page',
      instagram: 'instagram',
      zalo_oa: 'zalo-oa',
      threads: 'threads',
      linkedin: 'linkedin',
      linkedin_page: 'linkedin-page',
      youtube: 'youtube',
      tiktok: 'tiktok',
      x: 'x',
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, appId: 'ludy-hosted', fetch: mockFetch(() => ({ body: {} })).fetch });
    const opts: SocialOAuthHubConnectorOptions = { graphVersion: 'v24.0' };
    for (const provider of OAUTH_HUB_SOCIAL_PROVIDERS) {
      const connector = new SocialOAuthHubConnector(provider, client, opts);
      expect(connector.pkce).toBe(false);
      const url = new URL(
        connector.authorizeUrl({
          state: `state-${provider}`,
          redirectUri: `https://app.example.test/channels/oauth/${provider}/callback`,
          codeChallenge: null,
          ...(provider === 'threads' ? { comments: true } : {}),
        }),
      );
      expect(url.origin).toBe(HUB_URL);
      expect(url.pathname).toBe(`/oauth/${OAUTH_HUB_SOCIAL_PROVIDER_SLUGS[provider]}/connect`);
      expect(url.searchParams.get('app_id')).toBe('ludy-hosted');
      expect(url.searchParams.get('redirect_uri')).toBe(`https://app.example.test/channels/oauth/${provider}/callback`);
      expect(url.searchParams.get('state')).toBe(`state-${provider}`);
      expect(url.searchParams.get('comments')).toBe(provider === 'threads' ? 'true' : null);
    }
  });

  it('rejects non-UUID callback codes with BAD_CODE without contacting the hub', async () => {
    const { fetch, calls } = mockFetch(() => ({ body: {} }));
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('youtube', client);
    const err = await connector.exchange({ code: 'not-a-uuid', redirectUri: 'https://app.example.test/cb', codeVerifier: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).toMatchObject({ kind: 'invalid_grant', code: 'BAD_CODE' });
    expect(calls).toHaveLength(0);
  });

  it('handles facebook_page hub metadata accounts, CREATE_CONTENT filtering, deferSubscribe, and post-select subscribe()', async () => {
    const validHash = 'a'.repeat(64);
    const { fetch, calls } = mockFetch((url, init) => {
      if (url.origin === HUB_URL && url.pathname === `/internal/facebook-page/connections/${CONN_ID}/credential`) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-FB-USER-TOKEN-NEVER-SEALED',
            expires_at: null,
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_metadata', 'pages_messaging'],
            metadata: {
              grantedByHash: validHash,
              accounts: [
                { id: '111', name: 'Quan Ca Phe', tasks: ['CREATE_CONTENT', 'MANAGE'], access_token: 'RAW-PAGE-TOKEN-111', picture: { data: { url: 'https://cdn.example.test/p1.png' } } },
                { id: '222', name: 'Readonly Page', tasks: ['MODERATE'], access_token: 'RAW-PAGE-TOKEN-222' },
              ],
            },
          },
        };
      }
      if (url.host === 'graph.facebook.com' && url.pathname === '/v24.0/111/subscribed_apps' && init?.method === 'POST') {
        return { body: { success: true } };
      }
      throw new Error(`unexpected request: ${url.toString()}`);
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('facebook_page', client, { fetch });
    const accounts = await connector.exchange({
      code: CONN_ID,
      redirectUri: 'https://app.example.test/channels/oauth/facebook_page/callback',
      codeVerifier: null,
      deferSubscribe: true,
    });

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.externalAccountId).toBe('111');
    expect(accounts[0]?.displayName).toBe('Quan Ca Phe');
    expect(accounts[0]?.avatarUrl).toBe('https://cdn.example.test/p1.png');
    expect(accounts[0]?.grantedByHash).toBe(validHash);
    expect(accounts[0]?.secret).not.toContain('RAW-FB-USER-TOKEN');
    expect(accounts[0]?.secret).not.toContain('RAW-PAGE-TOKEN-111');
    expect(parseOAuthHubRef(accounts[0]?.secret ?? '')).toEqual({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'facebook-page',
      hubConnectionId: CONN_ID,
      externalAccountId: '111',
    });
    // deferSubscribe skipped webhook subscription during exchange.
    expect(calls.some((c) => c.url.includes('subscribed_apps'))).toBe(false);

    await connector.subscribe(accounts[0]!);
    const subCall = calls.find((c) => c.url.includes('/111/subscribed_apps'));
    expect(subCall).toBeDefined();
    expect(subCall?.url).not.toContain('appsecret_proof');
    expect(subCall?.headers.get('authorization')).toBe('Bearer RAW-PAGE-TOKEN-111');
  });

  it('discovers Instagram Business accounts live when hub omits metadata.accounts and subscribes via stored pageId', async () => {
    const { fetch, calls } = mockFetch((url, init) => {
      if (url.origin === HUB_URL && url.pathname === `/internal/instagram/connections/${CONN_ID}/credential`) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'instagram',
            access_token: 'RAW-IG-USER-TOKEN',
            expires_at: null,
            scopes: [...INSTAGRAM_SCOPES, 'pages_manage_metadata', 'instagram_manage_comments'],
            metadata: {},
          },
        };
      }
      if (url.host === 'graph.facebook.com' && url.pathname === '/v24.0/me/accounts') {
        return {
          body: {
            data: [
              {
                id: '501',
                name: 'Brand Page',
                access_token: 'RAW-PAGE-501-TOKEN',
                tasks: ['CREATE_CONTENT'],
                instagram_business_account: {
                  id: '9001',
                  username: 'ludy_shop',
                  profile_picture_url: 'https://cdn.example.test/ig9001.jpg',
                },
              },
            ],
          },
        };
      }
      if (url.host === 'graph.facebook.com' && url.pathname === '/v24.0/501' && (!init?.method || init.method === 'GET')) {
        return { body: { access_token: 'RAW-PAGE-501-TOKEN' } };
      }
      if (url.host === 'graph.facebook.com' && url.pathname === '/v24.0/501/subscribed_apps' && init?.method === 'POST') {
        return { body: { success: true } };
      }
      throw new Error(`unexpected request: ${url.toString()}`);
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('instagram', client, { fetch });
    const accounts = await connector.exchange({
      code: CONN_ID,
      redirectUri: 'https://app.example.test/channels/oauth/instagram/callback',
      codeVerifier: null,
      deferSubscribe: true,
    });

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.externalAccountId).toBe('9001');
    expect(accounts[0]?.displayName).toBe('@ludy_shop');
    expect(accounts[0]?.secret).not.toContain('RAW-');
    expect(parseOAuthHubRef(accounts[0]?.secret ?? '')).toEqual({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'instagram',
      hubConnectionId: CONN_ID,
      externalAccountId: '9001',
      metadata: { pageId: '501' },
    });

    await connector.subscribe(accounts[0]!);
    const igSubCall = calls.find((c) => c.url.includes('/501/subscribed_apps'));
    expect(igSubCall).toBeDefined();
    expect(igSubCall?.url).not.toContain('appsecret_proof');
    expect(igSubCall?.headers.get('authorization')).toBe('Bearer RAW-PAGE-501-TOKEN');
  });

  it('discovers live single-account Social providers and linkedin_page without storing raw tokens', async () => {
    const channelId = 'UCabcdefghijklmnopqrstuv';
    const providerAnswers: Record<Exclude<OAuthHubSocialProviderId, 'facebook_page' | 'instagram'>, { expectedId: string; expectedName: string; hostMock: () => { status?: number; body?: unknown } }> = {
      linkedin_page: {
        expectedId: '7701',
        expectedName: 'Ludy Company Page',
        hostMock: () => ({
          body: { elements: [{ organization: 'urn:li:organization:7701', role: 'ADMINISTRATOR', state: 'APPROVED' }], results: { '7701': { id: 7701, localizedName: 'Ludy Company Page' } } },
        }),
      },
      linkedin: {
        expectedId: 'member_abc',
        expectedName: 'Nguyen Van A',
        hostMock: () => ({ body: { sub: 'member_abc', name: 'Nguyen Van A' } }),
      },
      youtube: {
        expectedId: channelId,
        expectedName: 'Tiem Banh Youtube',
        hostMock: () => ({ body: { items: [{ id: channelId, snippet: { title: 'Tiem Banh Youtube' } }] } }),
      },
      zalo_oa: {
        expectedId: '579745863508352884',
        expectedName: 'OA Tiem Banh',
        hostMock: () => ({ body: { error: 0, message: 'Success', data: { oa_id: '579745863508352884', name: 'OA Tiem Banh' } } }),
      },
      tiktok: {
        expectedId: 'tt-open-1',
        expectedName: 'TikTok Shop',
        hostMock: () => ({ body: { data: { user: { open_id: 'tt-open-1', display_name: 'TikTok Shop' } }, error: { code: 'ok' } } }),
      },
      threads: {
        expectedId: '88001',
        expectedName: '@ludythreads',
        hostMock: () => ({ body: { id: '88001', username: 'ludythreads' } }),
      },
      x: {
        expectedId: '99001',
        expectedName: 'Ludy X (@ludyx)',
        hostMock: () => ({ body: { data: { id: '99001', name: 'Ludy X', username: 'ludyx' } } }),
      },
    };

    for (const [provider, cfg] of Object.entries(providerAnswers) as [keyof typeof providerAnswers, (typeof providerAnswers)[keyof typeof providerAnswers]][]) {
      const slug = oauthHubSlugOf(provider);
      const { fetch } = mockFetch((url) => {
        if (url.origin === HUB_URL && url.pathname === `/internal/${slug}/connections/${CONN_ID}/credential`) {
          return {
            body: {
              connectionId: CONN_ID,
              provider: slug,
              access_token: `RAW-TOKEN-${provider}`,
              expires_at: '2027-01-01T00:00:00Z',
              scopes: [],
              metadata: {},
            },
          };
        }
        if (url.host === 'api.linkedin.com' && url.pathname === '/rest/organizations') {
          return { body: { results: { '7701': { id: 7701, localizedName: 'Ludy Company Page' } } } };
        }
        return cfg.hostMock();
      });
      const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
      const connector = new SocialOAuthHubConnector(provider, client, { fetch });
      const accounts = await connector.exchange({
        code: CONN_ID,
        redirectUri: `https://app.example.test/channels/oauth/${provider}/callback`,
        codeVerifier: null,
      });
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.externalAccountId).toBe(cfg.expectedId);
      expect(accounts[0]?.displayName).toBe(cfg.expectedName);
      expect(accounts[0]?.secret).not.toContain(`RAW-TOKEN-${provider}`);
      expect(parseOAuthHubRef(accounts[0]?.secret ?? '')).toMatchObject({
        kind: 'oauth_hub_ref',
        version: 1,
        hubSlug: slug,
        hubConnectionId: CONN_ID,
        externalAccountId: cfg.expectedId,
      });
    }
  });

  it('enforces #3140 Threads reply scope opt-in: strips threads_read_replies when comments is false and probes when true', async () => {
    const noCommentsFetch = mockFetch((url) => {
      if (url.origin === HUB_URL) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'threads',
            access_token: 'RAW-THREADS-TOK',
            expires_at: null,
            scopes: [...THREADS_SCOPES, 'threads_read_replies'],
            external_account_id: '88001',
            metadata: { displayName: '@ludythreads' },
          },
        };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const connector1 = new SocialOAuthHubConnector('threads', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: noCommentsFetch.fetch }), {
      fetch: noCommentsFetch.fetch,
    });
    const [withoutComments] = await connector1.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, comments: false });
    expect(withoutComments?.scopes).not.toContain('threads_read_replies');

    const withProbeFetch = mockFetch((url) => {
      if (url.origin === HUB_URL) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'threads',
            access_token: 'RAW-THREADS-TOK',
            expires_at: null,
            scopes: [...THREADS_SCOPES],
            external_account_id: '88001',
            metadata: { displayName: '@ludythreads' },
          },
        };
      }
      if (url.host === 'graph.threads.net' && url.pathname.endsWith('/me/replies')) {
        return { body: { data: [] } };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const connector2 = new SocialOAuthHubConnector('threads', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: withProbeFetch.fetch }), {
      fetch: withProbeFetch.fetch,
    });
    const [withComments] = await connector2.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, comments: true });
    for (const scope of THREADS_REPLY_SCOPES) {
      expect(withComments?.scopes).toContain(scope);
    }

    // Even when cred.scopes pre-lists threads_read_replies, comments: true must still verify /me/replies live (#3133).
    const deniedProbeFetch = mockFetch((url) => {
      if (url.origin === HUB_URL) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'threads',
            access_token: 'RAW-THREADS-TOK',
            expires_at: null,
            scopes: [...THREADS_SCOPES, 'threads_read_replies'],
            external_account_id: '88001',
            metadata: { displayName: '@ludythreads' },
          },
        };
      }
      if (url.host === 'graph.threads.net' && url.pathname.endsWith('/me/replies')) {
        return { status: 403, body: { error: { message: 'Missing scope', code: 10 } } };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const connector3 = new SocialOAuthHubConnector('threads', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: deniedProbeFetch.fetch }), {
      fetch: deniedProbeFetch.fetch,
    });
    const [withoutVerifiedReplies] = await connector3.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null, comments: true });
    expect(withoutVerifiedReplies?.scopes).not.toContain('threads_read_replies');
  });

  it('rejects partial hub scope grants, enforces LinkedIn Pages ADMINISTRATOR/APPROVED ACL, and dedupes subscribeSession()', async () => {
    // 1. Missing required scopes fails closed with MISSING_PERMISSION.
    const partialYt = mockFetch(() => ({
      body: {
        connectionId: CONN_ID,
        provider: 'youtube',
        access_token: 'YT-TOK',
        expires_at: '2027-01-01T00:00:00Z',
        scopes: ['https://www.googleapis.com/auth/youtube.upload'],
        external_account_id: 'UCabcdefghijklmnopqrstuv',
        metadata: { displayName: 'Channel' },
      },
    }));
    const ytConnector = new SocialOAuthHubConnector('youtube', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: partialYt.fetch }), {
      fetch: partialYt.fetch,
    });
    const ytErr = await ytConnector.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null }).catch((e: unknown) => e);
    expect(ytErr).toBeInstanceOf(ConnectorError);
    expect(ytErr).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });

    // 2. LinkedIn Pages: filters out CONTENT_ADMIN / PENDING in verified metadata AND falls back to live ACL when role/state omitted.
    const liVerified = mockFetch(() => ({
      body: {
        connectionId: CONN_ID,
        provider: 'linkedin-page',
        access_token: 'LI-TOK',
        expires_at: null,
        scopes: ['w_organization_social', 'r_organization_admin'],
        metadata: {
          accounts: [
            { id: '101', name: 'Editor Only', role: 'CONTENT_ADMIN', state: 'APPROVED' },
            { id: '102', name: 'Pending Admin', role: 'ADMINISTRATOR', state: 'PENDING' },
            { id: '103', name: 'Approved Admin', role: 'ADMINISTRATOR', state: 'APPROVED' },
          ],
        },
      },
    }));
    const liConn1 = new SocialOAuthHubConnector('linkedin_page', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: liVerified.fetch }), {
      fetch: liVerified.fetch,
    });
    const liPages1 = await liConn1.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null });
    expect(liPages1.map((p) => p.externalAccountId)).toEqual(['103']);

    const liUnverified = mockFetch((url) => {
      if (url.origin === HUB_URL) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'linkedin-page',
            access_token: 'LI-TOK',
            expires_at: null,
            scopes: [],
            metadata: { accounts: [{ id: '999', name: 'Spoofed Org' }] },
          },
        };
      }
      if (url.host === 'api.linkedin.com' && url.pathname === '/rest/organizationAcls') {
        return { body: { elements: [{ organization: 'urn:li:organization:888', role: 'ADMINISTRATOR', state: 'APPROVED' }] } };
      }
      if (url.host === 'api.linkedin.com' && url.pathname === '/rest/organizations') {
        return { body: { results: { '888': { id: 888, localizedName: 'Live Verified Org' } } } };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const liConn2 = new SocialOAuthHubConnector('linkedin_page', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: liUnverified.fetch }), {
      fetch: liUnverified.fetch,
    });
    const liPages2 = await liConn2.exchange({ code: CONN_ID, redirectUri: 'https://app.example.test/cb', codeVerifier: null });
    expect(liPages2).toHaveLength(1);
    expect(liPages2[0]).toMatchObject({ externalAccountId: '888', displayName: 'Live Verified Org' });

    // 3. subscribeSession() deduplicates GET .../credential across multi-Page selections.
    let credFetchCount = 0;
    const subCalls: string[] = [];
    const batchFetch = mockFetch((url) => {
      if (url.origin === HUB_URL && url.pathname.endsWith('/credential')) {
        credFetchCount += 1;
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'USER-TOK',
            expires_at: null,
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_metadata', 'pages_messaging'],
            metadata: {
              accounts: [
                { id: '111', name: 'Page One', tasks: ['CREATE_CONTENT'], access_token: 'PAGE-111' },
                { id: '222', name: 'Page Two', tasks: ['CREATE_CONTENT'], access_token: 'PAGE-222' },
              ],
            },
          },
        };
      }
      if (url.host === 'graph.facebook.com' && url.pathname.endsWith('/subscribed_apps')) {
        subCalls.push(url.pathname);
        return { body: { success: true } };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const fbConn = new SocialOAuthHubConnector('facebook_page', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: batchFetch.fetch }), {
      fetch: batchFetch.fetch,
    });
    const fbAccounts = await fbConn.exchange({
      code: CONN_ID,
      redirectUri: 'https://app.example.test/cb',
      codeVerifier: null,
      deferSubscribe: true,
    });
    expect(fbAccounts).toHaveLength(2);
    expect(credFetchCount).toBe(1);
    const subscribe = fbConn.subscribeSession();
    await subscribe(fbAccounts[0]!);
    await subscribe(fbAccounts[1]!);
    expect(credFetchCount).toBe(2); // Only 1 extra credential resolution for the whole batch!
    expect(subCalls).toEqual(['/v24.0/111/subscribed_apps', '/v24.0/222/subscribed_apps']);
  });
});

describe('OAuthHubRefresher for Social & Ads (#9255)', () => {
  it('keeps pointer secret unchanged without raw tokens and forwards non-hub secrets to directRefresher', async () => {
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'zalo-oa',
      hubConnectionId: CONN_ID,
      externalAccountId: '579745863508352884',
    });
    const { fetch } = mockFetch((url) => {
      if (url.pathname.endsWith('/credential')) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'zalo-oa',
            access_token: 'FRESH-ZALO-TOKEN',
            expires_at: '2027-02-01T00:00:00Z',
            scopes: ['oa'],
            metadata: {},
          },
        };
      }
      return { status: 500, body: {} };
    });

    const directRefresher: Refresher = {
      provider: 'zalo_oa',
      horizonSeconds: 3600,
      refresh: vi.fn(async () => ({ secret: 'renewed-direct-secret', expiresAt: NOW })),
    };
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const refresher: TokenRefresher = new OAuthHubRefresher('zalo_oa', client, { directRefresher });
    expect(refresher.horizonSeconds).toBe(3600);

    const hubRes = await refresher.refresh(refSecret);
    expect(hubRes).toEqual({ secret: refSecret, expiresAt: new Date('2027-02-01T00:00:00Z') });

    // Hub returning an already-expired timestamp triggers backoff failure rather than tight looping.
    const expiredMock = mockFetch(() => ({
      body: {
        connectionId: CONN_ID,
        provider: 'zalo-oa',
        access_token: 'STALE-ZALO-TOKEN',
        expires_at: '2020-01-01T00:00:00Z',
        scopes: ['oa'],
        metadata: {},
      },
    }));
    const expiredRefresher = new OAuthHubRefresher('zalo_oa', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: expiredMock.fetch }));
    expect(await expiredRefresher.refresh(refSecret)).toEqual({ failed: 'TOKEN_EXPIRED' });

    const directRes = await refresher.refresh(JSON.stringify({ accessToken: 'old', refreshToken: 'r-1' }));
    expect(directRes).toEqual({ secret: 'renewed-direct-secret', expiresAt: NOW });
    expect(directRefresher.refresh).toHaveBeenCalledTimes(1);

    // Without directRefresher, direct secrets skip safely.
    const hubOnlyRefresher = new OAuthHubRefresher('youtube', client, { horizonSeconds: 900 });
    expect(hubOnlyRefresher.horizonSeconds).toBe(900);
    expect(await hubOnlyRefresher.refresh(JSON.stringify({ accessToken: 'a', refreshToken: 'r' }))).toEqual({ skipped: 'recent' });
  });

  it('maps revoked/403/503/mismatch/malformed hub pointers to refused vs failed cleanly', async () => {
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'tiktok',
      hubConnectionId: CONN_ID,
      externalAccountId: 'tt-1',
    });
    const wrongProviderRef = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'x',
      hubConnectionId: CONN_ID,
      externalAccountId: 'x-1',
    });
    const responses = [
      { status: 401, body: { code: 'UNAUTHORIZED' } },
      { status: 403, body: { code: 'FORBIDDEN' } },
      { status: 503, body: { code: 'HUB_DOWN' } },
    ];
    let idx = 0;
    const { fetch } = mockFetch(() => responses[idx++] ?? { status: 500, body: {} });
    const refresher = new OAuthHubRefresher('tiktok', new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch }));

    expect(await refresher.refresh(refSecret)).toEqual({ refused: 'UNAUTHORIZED' });
    expect(await refresher.refresh(refSecret)).toEqual({ refused: 'FORBIDDEN' });
    expect(await refresher.refresh(refSecret)).toEqual({ failed: 'HUB_DOWN' });
    expect(await refresher.refresh(wrongProviderRef)).toEqual({ refused: 'PROVIDER_MISMATCH' });
    expect(await refresher.refresh(JSON.stringify({ kind: 'oauth_hub_ref', version: 99 }))).toEqual({ refused: 'BAD_SECRET' });
  });
});

describe('withOAuthHubPublisher & withOAuthHubConversationAdapter (#9255)', () => {
  it('routes Meta hub calls without appsecret_proof while preserving direct calls with appsecret_proof', async () => {
    const hubCalls: string[] = [];
    const directCalls: string[] = [];
    const adapterOpts: OAuthHubAdapterOptions = {
      graphVersion: 'v24.0',
      fetch: mockFetch((url) => {
        if (url.origin === HUB_URL) {
          return {
            body: {
              connectionId: CONN_ID,
              provider: 'facebook-page',
              access_token: 'HUB-USER-TOKEN',
              expires_at: null,
              scopes: [],
              metadata: { accounts: [{ id: '111', access_token: 'HUB-PAGE-111-TOKEN' }] },
            },
          };
        }
        throw new Error(`unexpected adapter graph call: ${url.toString()}`);
      }).fetch,
    };
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: adapterOpts.fetch! });
    const directPublisher = new FacebookPagePublisher(
      { appSecret: 'DIRECT-APP-SECRET', graphVersion: 'v24.0' },
      mockFetch((url) => {
        directCalls.push(url.toString());
        return { body: { id: '111_post_direct' } };
      }).fetch,
    );
    const hubPublisher = new FacebookPagePublisher(
      { hubBacked: true, graphVersion: 'v24.0' },
      mockFetch((url) => {
        hubCalls.push(url.toString());
        return { body: { id: '111_post_hub' } };
      }).fetch,
    );

    const wrapped = withOAuthHubPublisher(directPublisher, hubClient, 'facebook_page', hubPublisher, adapterOpts);
    const fbHubRef = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'facebook-page',
      hubConnectionId: CONN_ID,
      externalAccountId: '111',
    });

    const hubRes = await wrapped.publish(makePublishInput(fbHubRef, '111'));
    expect(hubRes).toMatchObject({ kind: 'accepted', externalId: '111_post_hub' });
    expect(hubCalls[0]).not.toContain('appsecret_proof');

    const directRes = await wrapped.publish(makePublishInput(JSON.stringify({ accessToken: 'DIRECT-PAGE-TOKEN' }), '111'));
    expect(directRes).toMatchObject({ kind: 'accepted', externalId: '111_post_direct' });
    expect(directCalls[0]).toContain('appsecret_proof=');
  });

  it('resolves Instagram { accessToken, pageId } from hub ref metadata and passes both hub and direct through conversations', async () => {
    const receivedHubSecrets: string[] = [];
    const { fetch } = mockFetch((url) => {
      if (url.origin === HUB_URL && url.pathname === `/internal/instagram/connections/${CONN_ID}/credential`) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'instagram',
            access_token: 'HUB-IG-USER-TOK',
            expires_at: null,
            scopes: [],
            metadata: { accounts: [{ id: '501', access_token: 'HUB-PAGE-501-TOK', instagram_business_account: { id: '9001' } }] },
          },
        };
      }
      if (url.host === 'graph.facebook.com' && url.pathname === '/v24.0/9001') {
        return { body: { profile_picture_url: 'https://cdn.example.test/avatar9001.jpg' } };
      }
      throw new Error(`unexpected ${url.toString()}`);
    });
    const hubClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const hubTarget = new InstagramPublisher({ hubBacked: true, graphVersion: 'v24.0' }, fetch);
    const directTarget = new InstagramPublisher({ appSecret: 'IG-SECRET', graphVersion: 'v24.0' }, fetch);
    const wrapped = withOAuthHubPublisher(directTarget, hubClient, 'instagram', hubTarget, { fetch, graphVersion: 'v24.0' });

    const igRef = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'instagram',
      hubConnectionId: CONN_ID,
      externalAccountId: '9001',
      metadata: { pageId: '501' },
    });
    expect(await wrapped.avatarUrl?.({ externalAccountId: '9001', secret: igRef })).toBe('https://cdn.example.test/avatar9001.jpg');

    const fakeConvTarget: ConversationAdapter = {
      provider: 'instagram',
      reply: async (input) => {
        receivedHubSecrets.push(input.secret);
        return { kind: 'accepted', externalId: 'reply-1' };
      },
      fetchLead: async () => ({ kind: 'failed', retry: true, code: 'NO_LEADS' }),
    };
    const wrappedConv = withOAuthHubConversationAdapter(null, hubClient, 'instagram', fakeConvTarget, { fetch });
    expect(
      await wrappedConv.reply({
        externalAccountId: '9001',
        secret: igRef,
        threadId: 't1',
        postId: null,
        contactId: 'c1',
        kind: 'direct',
        text: 'Hi',
        callKey: 'k1',
      }),
    ).toEqual({
      kind: 'accepted',
      externalId: 'reply-1',
    });
    expect(JSON.parse(receivedHubSecrets[0] ?? '{}')).toEqual({ accessToken: 'HUB-PAGE-501-TOK', pageId: '501' });

    // Standalone conversation wrapper fails closed when direct is null and non-hub secret is supplied.
    expect(
      await wrappedConv.reply({
        externalAccountId: '9001',
        secret: JSON.stringify({ accessToken: 'direct', pageId: '501' }),
        threadId: 't1',
        postId: null,
        contactId: 'c1',
        kind: 'direct',
        text: 'Hi',
        callKey: 'k2',
      }),
    ).toMatchObject({ kind: 'rejected', error: 'token_expired', code: 'NO_HUB_REF' });
  });

  it('fails closed in hub-only mode on direct secret and maps hub errors across Publisher & Zalo methods', async () => {
    let statusToReturn = 503;
    const { fetch } = mockFetch(() => ({ status: statusToReturn, body: { code: 'HUB_ERR' } }));
    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const receivedSecrets: string[] = [];
    const target: Publisher = {
      provider: 'zalo_oa',
      publishSafety: 'reconcile_only',
      publish: async (i) => {
        receivedSecrets.push(i.secret);
        return { kind: 'accepted', externalId: 'p1', url: null };
      },
      status: async () => ({ kind: 'accepted', externalId: 'p1', url: null }),
      reconcile: async () => ({ found: false }),
      metrics: async () => ({ metrics: { impressions: 5 } }),
      lateId: async () => ({ kind: 'waiting' }),
      accountMetrics: async () => ({ followers: 10 }),
      listRecentPosts: async () => ({ posts: [] }),
      comment: async () => ({ kind: 'accepted', externalId: 'c1' }),
      repost: async () => ({ kind: 'accepted', externalId: 'r1' }),
      pin: async () => ({ kind: 'accepted', externalId: 'pin1' }),
      sendZnsTemplate: async () => ({ kind: 'sent', msgId: 'zns1' }),
      sendBroadcast: async () => ({ kind: 'sent', externalBroadcastId: 'b1', sentCount: 1, failedCount: 0 }),
      gate: async () => ({ kind: 'accepted', externalId: 'g1' }),
      playlist: async () => ({ kind: 'accepted', externalId: 'pl1' }),
      remove: async () => ({ kind: 'removed' }),
      edit: async () => ({ kind: 'edited' }),
      options: async () => ({ options: [] }),
      avatarUrl: async () => null,
    };

    const wrapped = withOAuthHubPublisher(null, client, 'zalo_oa', target);
    const zaloHubRef = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'zalo-oa',
      hubConnectionId: CONN_ID,
      externalAccountId: '579745863508352884',
    });

    // Direct secret rejected with NO_HUB_REF when direct adapter is null.
    expect(await wrapped.publish(makePublishInput(JSON.stringify({ accessToken: 'a', refreshToken: 'r' })))).toMatchObject({
      kind: 'rejected',
      error: 'token_expired',
      code: 'NO_HUB_REF',
    });
    expect(receivedSecrets).toHaveLength(0);

    // 503 transient maps to pending on status(), rejected/transient on publish/ZNS/broadcast, unknown on reconcile.
    expect(await wrapped.publish(makePublishInput(zaloHubRef))).toMatchObject({ kind: 'rejected', error: 'transient', code: 'HUB_ERR' });
    expect(await wrapped.status?.({ externalAccountId: '1', secret: zaloHubRef, externalRef: 'ref1' })).toMatchObject({ kind: 'pending', externalRef: 'ref1' });
    expect(await wrapped.reconcile?.({ externalAccountId: '1', secret: zaloHubRef, callKey: 'k', contentHash: 'h', content: { body: '', title: null, linkUrl: null, media: [] }, after: NOW, before: NOW })).toEqual({ found: 'unknown' });
    expect(await wrapped.sendZnsTemplate?.({ secret: zaloHubRef, phone: '84901234567', templateId: 't1', templateData: { customer_name: 'A', booking_title: 'B', booking_time: 'C', business_name: 'D' }, trackingId: 'tr1' })).toMatchObject({ kind: 'failed', code: 'HUB_ERR' });
    expect(await wrapped.sendBroadcast?.({ secret: zaloHubRef, recipientUserIds: ['u1'], body: 'Hello' })).toMatchObject({ kind: 'failed', code: 'HUB_ERR', sentCount: 0, failedCount: 0 });

    // 401 token_expired maps to refused on metrics/lateId/accountMetrics/listRecentPosts/options.
    statusToReturn = 401;
    expect(await wrapped.metrics?.({ externalAccountId: '1', secret: zaloHubRef, externalId: 'e1' })).toEqual({ refused: 'token_expired' });
    expect(await wrapped.lateId?.({ externalAccountId: '1', secret: zaloHubRef, externalRef: 'ref1', scopes: [] })).toEqual({ kind: 'refused' });
    expect(await wrapped.accountMetrics?.({ externalAccountId: '1', secret: zaloHubRef })).toEqual({ refused: 'token_expired' });
    expect(await wrapped.listRecentPosts?.({ externalAccountId: '1', secret: zaloHubRef, since: NOW })).toEqual({ refused: 'token_expired' });
    expect(await wrapped.options?.({ externalAccountId: '1', secret: zaloHubRef, kind: 'youtube_playlist' })).toEqual({ refused: 'token_expired' });

    // During status(), permission/bad_request resolution errors return unknown (never permanently failing an already-published post).
    statusToReturn = 403;
    expect(await wrapped.status?.({ externalAccountId: '1', secret: zaloHubRef, externalRef: 'ref1' })).toMatchObject({ kind: 'unknown', code: 'HUB_ERR' });
    statusToReturn = 401;
    expect(await wrapped.status?.({ externalAccountId: '1', secret: zaloHubRef, externalRef: 'ref1' })).toMatchObject({
      kind: 'rejected',
      error: 'token_expired',
      code: 'HUB_ERR',
    });
  });

  it('fails closed in resolveMetaPageAccessToken and classifies internal OAuthHubClient timeouts as TIMEOUT', async () => {
    const missingToken = mockFetch(() => ({ body: {} }));
    await expect(resolveMetaPageAccessToken(new Graph('', 'v24.0', missingToken.fetch), '111', 'USER-TOK')).rejects.toMatchObject({
      kind: 'permission',
      code: 'NO_PAGE_TOKEN',
    });

    const expiredToken = mockFetch(() => ({ status: 400, body: { error: { code: 190, message: 'Expired' } } }));
    await expect(resolveMetaPageAccessToken(new Graph('', 'v24.0', expiredToken.fetch), '111', 'USER-TOK')).rejects.toMatchObject({
      kind: 'token_expired',
      code: '190',
    });

    const deniedToken = mockFetch(() => ({ status: 403, body: { error: { code: 10, message: 'Denied' } } }));
    await expect(resolveMetaPageAccessToken(new Graph('', 'v24.0', deniedToken.fetch), '111', 'USER-TOK')).rejects.toMatchObject({
      kind: 'permission',
      code: '10',
    });

    const rateLimited = mockFetch(() => ({
      status: 429,
      headers: { 'x-business-use-case-usage': JSON.stringify({ '111': [{ estimated_time_to_regain_access: 2 }] }) },
      body: { error: { code: 4, message: 'Rate limited' } },
    }));
    await expect(resolveMetaPageAccessToken(new Graph('', 'v24.0', rateLimited.fetch), '111', 'USER-TOK')).rejects.toMatchObject({
      kind: 'rate_limited',
      code: '4',
    });

    await expect(resolveMetaPageAccessToken(new Graph('', 'v24.0', missingToken.fetch), 'not-numeric', 'USER-TOK')).rejects.toMatchObject({
      kind: 'bad_request',
      code: 'BAD_PAGE_ID',
    });

    const hangingFetch: Fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    const fastTimeoutClient = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, timeoutMs: 10, fetch: hangingFetch });
    const timeoutErr = await fastTimeoutClient.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
    expect(timeoutErr).toBeInstanceOf(OAuthHubError);
    expect(timeoutErr).toMatchObject({ kind: 'transient', code: 'TIMEOUT' });
  });

  it('preserves strict refreshToken requirement in direct mode while allowing accessToken-only in hubBacked mode', () => {
    const accessOnly = JSON.stringify({ accessToken: 'ya29.only' });
    expect(youtubeSecretOf(accessOnly)).toBeNull();
    expect(youtubeSecretOf(accessOnly, false)).toBeNull();
    expect(youtubeSecretOf(accessOnly, true)).toEqual({ accessToken: 'ya29.only', refreshToken: '' });

    expect(tiktokSecretOf(accessOnly)).toBeNull();
    expect(tiktokSecretOf(accessOnly, true)).toEqual({ accessToken: 'ya29.only', refreshToken: '' });

    expect(xSecretOf(accessOnly)).toBeNull();
    expect(xSecretOf(accessOnly, true)).toEqual({ accessToken: 'ya29.only', refreshToken: '' });

    expect(zaloSecretOf(accessOnly)).toBeNull();
    expect(zaloSecretOf(accessOnly, true)).toEqual({ accessToken: 'ya29.only', refreshToken: '' });

    // Hub-backed publishers construct without direct clientId/clientSecret.
    expect(new YouTubePublisher({ hubBacked: true }).provider).toBe('youtube');
    expect(new TikTokPublisher({ hubBacked: true }).provider).toBe('tiktok');
    expect(new XPublisher({ hubBacked: true }).provider).toBe('x');
    expect(new ZaloOaPublisher({ hubBacked: true }).provider).toBe('zalo_oa');
  });
});

describe('OAuthHubClient streaming, BOM, and 429 handling (#9354)', () => {
  it('parses multi-chunk UTF-8 JSON payloads split across multi-byte characters', async () => {
    const jsonText = JSON.stringify({
      connectionId: CONN_ID,
      provider: 'facebook-page',
      access_token: 'RAW-FB-TOKEN',
      metadata: { displayName: 'Quán Cà Phê Việt' },
    });
    const bytes = new TextEncoder().encode(jsonText);
    const split = jsonText.indexOf('Quán') + 3;
    const client = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.subarray(0, split));
            controller.enqueue(bytes.subarray(split));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    const cred = await client.resolveCredential('facebook-page', CONN_ID);
    expect(cred.access_token).toBe('RAW-FB-TOKEN');
    expect(cred.metadata.displayName).toBe('Quán Cà Phê Việt');
  });

  it('classifies mid-stream timeouts as TIMEOUT, mid-stream errors as NETWORK without leaking secrets, and invalid JSON as BAD_RESPONSE', async () => {
    let timedOutCancelled = false;
    const slowBodyClient = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      timeoutMs: 15,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"access_token":"PARTIAL'));
          },
          cancel() {
            timedOutCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const timeoutErr = await slowBodyClient.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
    expect(timeoutErr).toBeInstanceOf(OAuthHubError);
    expect(timeoutErr).toMatchObject({ kind: 'transient', code: 'TIMEOUT' });
    expect(timedOutCancelled).toBe(true);

    const erroredBodyClient = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              controller.error(new Error(`stream reset with ${API_KEY}`));
            },
          },
          new CountQueuingStrategy({ highWaterMark: 0 }),
        );
        return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const networkErr = await erroredBodyClient.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
    expect(networkErr).toBeInstanceOf(OAuthHubError);
    expect(networkErr).toMatchObject({ kind: 'transient', code: 'NETWORK' });
    expect((networkErr as Error).message).not.toContain(API_KEY);

    const badJsonClient = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      fetch: async () => new Response('not-json', { status: 200, headers: { 'content-type': 'text/plain' } }),
    });
    const badJsonErr = await badJsonClient.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
    expect(badJsonErr).toBeInstanceOf(OAuthHubError);
    expect(badJsonErr).toMatchObject({ kind: 'transient', code: 'BAD_RESPONSE' });
  });

  it('preserves HTTP 429 Retry-After when body read errors and strips leading UTF-8 BOM on JSON responses', async () => {
    const client429 = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      now: () => NOW,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              controller.error(new Error('429 body aborted'));
            },
          },
          new CountQueuingStrategy({ highWaterMark: 0 }),
        );
        return new Response(stream, {
          status: 429,
          headers: {
            'content-type': 'application/json',
            'retry-after': '120',
          },
        });
      },
    });
    const rateErr = await client429.resolveCredential('youtube', CONN_ID).catch((e: unknown) => e);
    expect(rateErr).toBeInstanceOf(OAuthHubError);
    expect(rateErr).toMatchObject({ kind: 'rate_limited', code: '429' });
    expect((rateErr as OAuthHubError).retryAt?.toISOString()).toBe(new Date(NOW.getTime() + 120_000).toISOString());

    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({
        connectionId: CONN_ID,
        provider: 'youtube',
        access_token: 'RAW-BOM-TOKEN',
      }),
    );
    const bomBytes = new Uint8Array(3 + jsonBytes.byteLength);
    bomBytes.set([0xef, 0xbb, 0xbf], 0);
    bomBytes.set(jsonBytes, 3);
    const bomClient = new OAuthHubClient({
      baseUrl: HUB_URL,
      apiKey: API_KEY,
      fetch: async () => new Response(bomBytes, { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    const cred = await bomClient.resolveCredential('youtube', CONN_ID);
    expect(cred.access_token).toBe('RAW-BOM-TOKEN');
  });
});

describe('Facebook OAuth Hub discovery & 1-click reconnect helpers (#13678)', () => {
  it('discovers Facebook Pages without subscribing webhooks or exposing raw tokens in secrets', async () => {
    const graphCalls: string[] = [];
    const { fetch } = mockFetch((url, init) => {
      if (url.hostname === 'oauth-hub.example.test' && url.pathname.endsWith('/credential')) {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-FB-USER-TOKEN',
            expires_at: '2027-03-01T00:00:00.000Z',
            scopes: [
              'pages_show_list',
              'pages_manage_posts',
              'pages_read_engagement',
              'pages_read_user_content',
              'pages_manage_metadata',
              'pages_messaging',
            ],
            metadata: {},
          },
        };
      }
      graphCalls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      if (url.pathname.endsWith('/me/accounts')) {
        return {
          body: {
            data: [
              { id: '10001', name: 'Shop One', access_token: 'RAW-PAGE-TOKEN-1', tasks: ['CREATE_CONTENT'] },
              { id: '10002', name: 'Read Only Page', access_token: 'RAW-PAGE-TOKEN-2', tasks: ['ANALYZE'] },
              { id: '10003', name: 'Shop Two', access_token: 'RAW-PAGE-TOKEN-3', tasks: ['CREATE_CONTENT', 'MANAGE'] },
            ],
          },
        };
      }
      return { status: 404, body: { error: { message: 'unexpected' } } };
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('facebook_page', client, { fetch });
    const discovery = await connector.discoverFacebookGrant(CONN_ID, { comments: true });

    expect(discovery.accounts.map((a) => ({ id: a.externalAccountId, name: a.displayName }))).toEqual([
      { id: '10001', name: 'Shop One' },
      { id: '10003', name: 'Shop Two' },
    ]);
    expect(hasFacebookInboxScopes(discovery.scopes)).toBe(true);
    expect(graphCalls).toEqual(['GET /v24.0/me/accounts']);
    for (const acc of discovery.accounts) {
      expect(acc.secret).not.toContain('RAW-FB-USER-TOKEN');
      expect(acc.secret).not.toContain('RAW-PAGE-TOKEN');
      expect(parseOAuthHubRef(acc.secret)).toMatchObject({
        kind: 'oauth_hub_ref',
        hubSlug: 'facebook-page',
        hubConnectionId: CONN_ID,
        externalAccountId: acc.externalAccountId,
      });
    }
  });

  it('reports webhook subscription status honestly for subscribeFacebookPage', async () => {
    const subscribed: string[] = [];
    const { fetch } = mockFetch((url, init) => {
      if (url.hostname === 'oauth-hub.example.test') {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-USER-TOKEN',
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
            metadata: { accounts: [{ id: '10001', name: 'Shop One', access_token: 'RAW-PAGE-1', tasks: ['CREATE_CONTENT'] }] },
          },
        };
      }
      if (url.pathname.endsWith('/10001/subscribed_apps') && init?.method === 'POST') {
        subscribed.push(url.pathname);
        return { body: { success: true } };
      }
      return { status: 500, body: { error: { code: 2, message: 'boom' } } };
    });

    const client = new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch });
    const connector = new SocialOAuthHubConnector('facebook_page', client, { fetch });
    const refSecret = serializeOAuthHubRef({
      kind: 'oauth_hub_ref',
      version: 1,
      hubSlug: 'facebook-page',
      hubConnectionId: CONN_ID,
      externalAccountId: '10001',
    });

    const statusOk = await connector.subscribeFacebookPage({
      provider: 'facebook_page',
      externalAccountId: '10001',
      displayName: 'Shop One',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata'],
      expiresAt: null,
      secret: refSecret,
    });
    expect(statusOk).toBe('subscribed');
    expect(subscribed).toEqual(['/v24.0/10001/subscribed_apps']);

    const statusNotNeeded = await connector.subscribeFacebookPage({
      provider: 'facebook_page',
      externalAccountId: '10001',
      displayName: 'Shop One',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
      expiresAt: null,
      secret: refSecret,
    });
    expect(statusNotNeeded).toBe('not_needed');

    const { fetch: failingFetch } = mockFetch((url) => {
      if (url.hostname === 'oauth-hub.example.test') {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-USER-TOKEN',
            metadata: {},
          },
        };
      }
      return { status: 400, body: { error: { code: 190, message: 'expired' } } };
    });
    const failingConnector = new SocialOAuthHubConnector(
      'facebook_page',
      new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: failingFetch }),
      { fetch: failingFetch },
    );
    const statusFailed = await failingConnector.subscribeFacebookPage({
      provider: 'facebook_page',
      externalAccountId: '10001',
      displayName: 'Shop One',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata'],
      expiresAt: null,
      secret: refSecret,
    });
    expect(statusFailed).toBe('failed');

    // When resolveMetaPageAccessToken succeeds and POST /{pageId}/subscribed_apps itself fails, status must be 'failed'.
    const { fetch: subFailFetch } = mockFetch((url, init) => {
      if (url.hostname === 'oauth-hub.example.test') {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-USER-TOKEN',
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata'],
            metadata: { accounts: [{ id: '10001', name: 'Shop One', access_token: 'RAW-PAGE-1', tasks: ['CREATE_CONTENT'] }] },
          },
        };
      }
      if (url.pathname.endsWith('/10001/subscribed_apps') && init?.method === 'POST') {
        return { status: 403, body: { error: { code: 200, message: 'permission denied' } } };
      }
      return { status: 500, body: { error: { code: 2, message: 'boom' } } };
    });
    const subFailConnector = new SocialOAuthHubConnector(
      'facebook_page',
      new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: subFailFetch }),
      { fetch: subFailFetch },
    );
    const statusPostFailed = await subFailConnector.subscribeFacebookPage({
      provider: 'facebook_page',
      externalAccountId: '10001',
      displayName: 'Shop One',
      scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata'],
      expiresAt: null,
      secret: refSecret,
    });
    expect(statusPostFailed).toBe('failed');
  });

  it('rejects expired Hub grant even when metadata.accounts is cached and strips inbox scopes when comments=false', async () => {
    const { fetch } = mockFetch((url) => {
      if (url.hostname === 'oauth-hub.example.test') {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-USER-TOKEN',
            expires_at: '2026-12-01T00:00:00.000Z',
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
            metadata: { accounts: [{ id: '10001', name: 'Shop One', access_token: 'RAW-PAGE-1', tasks: ['CREATE_CONTENT'] }] },
          },
        };
      }
      return { status: 404, body: {} };
    });
    const expiredConnector = new SocialOAuthHubConnector(
      'facebook_page',
      new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch }),
      { fetch, now: () => NOW },
    );
    await expect(expiredConnector.discoverFacebookGrant(CONN_ID)).rejects.toMatchObject({ kind: 'invalid_grant', code: 'TOKEN_EXPIRED' });

    const { fetch: liveFetch } = mockFetch((url) => {
      if (url.hostname === 'oauth-hub.example.test') {
        return {
          body: {
            connectionId: CONN_ID,
            provider: 'facebook-page',
            access_token: 'RAW-USER-TOKEN',
            expires_at: '2027-03-01T00:00:00.000Z',
            scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
            metadata: { accounts: [{ id: '10001', name: 'Shop One', access_token: 'RAW-PAGE-1', tasks: ['CREATE_CONTENT'] }] },
          },
        };
      }
      return { status: 404, body: {} };
    });
    const liveConnector = new SocialOAuthHubConnector(
      'facebook_page',
      new OAuthHubClient({ baseUrl: HUB_URL, apiKey: API_KEY, fetch: liveFetch }),
      { fetch: liveFetch, now: () => NOW },
    );
    const publishOnly = await liveConnector.discoverFacebookGrant(CONN_ID, { comments: false });
    expect(publishOnly.scopes).toEqual(['pages_show_list', 'pages_manage_posts', 'pages_read_engagement']);
    expect(await publishOnly.subscribe(publishOnly.accounts[0]!)).toBe('not_needed');
    const sessionSub = liveConnector.subscribeSession();
    expect(await sessionSub(publishOnly.accounts[0]!)).toBeUndefined();
  });

  it('classifies Hub and Meta token expiry/revocation errors as reauth required and checks inbox scopes', () => {
    expect(isHubFacebookReauthError(new GraphError(400, { code: 190, message: 'expired' }))).toBe(true);
    expect(isHubFacebookReauthError(new GraphError(401, { message: 'unauthorized' }))).toBe(true);
    expect(isHubFacebookReauthError(new GraphError(500, { code: 2, message: 'temp' }))).toBe(false);
    expect(isHubFacebookReauthError(new ConnectorError('invalid_grant', 'expired'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('denied', 'missing'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('provider', 'meta 190', '190'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('provider', 'meta 102', '102'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('provider', 'meta 463', '463'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('provider', 'meta 467', '467'))).toBe(true);
    expect(isHubFacebookReauthError(new OAuthHubError('token_expired', 'REVOKED'))).toBe(true);
    expect(isHubFacebookReauthError(new ConnectorError('provider', 'outage', '500'))).toBe(false);
    expect(isHubFacebookReauthError(new Error('network down'))).toBe(false);

    expect(hasFacebookInboxScopes(['pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'])).toBe(true);
    expect(hasFacebookInboxScopes(['pages_read_user_content', 'pages_manage_metadata'])).toBe(false);
    expect(hasFacebookInboxScopes(['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'])).toBe(false);
  });
});
