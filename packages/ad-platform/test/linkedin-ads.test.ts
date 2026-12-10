// SPDX-License-Identifier: AGPL-3.0-only
// LinkedIn Ads, read only (ADR-0040, #7926): pins allowlisted hosts (api.linkedin.com, www.linkedin.com),
// LinkedIn-Version: 202605 & X-Restli-Protocol-Version: 2.0.0 headers, cursor pagination (pageSize/pageToken),
// 30-day analytics chunking, Decimal spend formatting, fail-closed scope & rw_ads refusal, access-token reuse
// with refresh fallback, malformed response rejection, and safe code-only error mapping.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AD_PLATFORM_PROVIDERS,
  AdPlatformError,
  LINKEDIN_ACCOUNT_ID,
  LINKEDIN_ADS_API_VERSION,
  LINKEDIN_ADS_FORBIDDEN_SCOPES,
  LINKEDIN_ADS_HOSTS,
  LINKEDIN_ADS_PROVIDER,
  LINKEDIN_ADS_SCOPES,
  LinkedInAdsConnector,
  LinkedInAdsPlatform,
  adPlatforms,
  chunkDateRange,
  isAdPlatformProvider,
  linkedinAdsError,
  linkedinAdsHostsOnly,
} from '../src/index.ts';

const NOW = new Date('2026-05-15T08:00:00Z');
const APP = { clientId: 'li_client_123456', clientSecret: 'li-client-secret' };
const ACCESS_SECRET = JSON.stringify({ accessToken: 'li-access-1' });
const REFRESH_SECRET = JSON.stringify({ accessToken: 'li-access-old', refreshToken: 'li-refresh-1' });
const FRESH_REFRESH_SECRET = JSON.stringify({
  accessToken: 'li-access-fresh',
  refreshToken: 'li-refresh-1',
  accessTokenExpiresAt: new Date(NOW.getTime() + 3600_000).toISOString(),
});
const redirectUri = 'https://ludy.example.test/channels/oauth/linkedin_ads/callback';

interface Call {
  method: string;
  url: URL;
  rawUrl: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: string | undefined;
}

type Answer = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> } | Error;

function recorded(answers: Answer[]): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetch: Fetch = async (input, init) => {
    calls.push({
      method: init?.method ?? 'GET',
      url: new URL(input),
      rawUrl: input,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
    });
    const next = answers[i++];
    if (!next) throw new Error(`no recorded answer for ${input}`);
    if (next instanceof Error) throw next;
    const text = next.raw !== undefined ? next.raw : JSON.stringify(next.body);
    return new Response(text, { status: next.status ?? 200, headers: { 'content-type': 'application/json', ...next.headers } });
  };
  return { fetch, calls };
}

const platform = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { platform: new LinkedInAdsPlatform({ ...APP, fetch, now: () => NOW }), calls };
};

const connector = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { connector: new LinkedInAdsConnector(APP, { fetch, now: () => NOW }), calls };
};

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdPlatformError);
  return error as AdPlatformError;
};

describe('LinkedInAdsConnector', () => {
  it('builds the OAuth authorization URL with r_ads and r_ads_reporting scopes', () => {
    const c = connector([]).connector;
    const url = new URL(c.authorizeUrl({ state: 'state-1', redirectUri, codeChallenge: null }));
    expect([c.provider, LINKEDIN_ADS_PROVIDER, c.pkce]).toEqual(['linkedin_ads', 'linkedin_ads', false]);
    expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization');
    expect(LINKEDIN_ADS_SCOPES).toEqual(['r_ads', 'r_ads_reporting']);
    expect(LINKEDIN_ADS_FORBIDDEN_SCOPES).toEqual(['rw_ads']);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: APP.clientId,
      redirect_uri: redirectUri,
      state: 'state-1',
      scope: 'r_ads r_ads_reporting',
    });
  });

  it('exchanges a code for tokens and paginates adAccounts via cursor (pageSize/pageToken & metadata.nextPageToken)', async () => {
    const tokenAnswer = { body: { access_token: 'li-access-1', expires_in: 5184000, scope: 'r_ads r_ads_reporting' } };
    const page1 = {
      body: {
        elements: [
          { id: 508214321, name: 'Acme B2B Vietnam', currency: 'USD', status: 'ACTIVE' },
          { id: 508214323, name: 'Deleted', currency: 'USD', status: 'REMOVED' },
          { id: 'not-numeric', name: 'Bad', currency: 'USD', status: 'ACTIVE' },
        ],
        metadata: { nextPageToken: 'cursor-page-2' },
      },
    };
    const page2 = {
      body: {
        elements: [{ id: '508214322', name: '', currency: 'VND', status: 'PAUSED' }],
        metadata: {},
      },
    };
    const { connector: c, calls } = connector([tokenAnswer, page1, page2]);
    const accounts = await c.exchange({ code: 'auth-code-1', redirectUri, codeVerifier: null });
    expect(accounts).toEqual([
      {
        provider: 'linkedin_ads',
        externalAccountId: '508214321',
        displayName: 'Acme B2B Vietnam',
        scopes: ['r_ads', 'r_ads_reporting'],
        expiresAt: new Date(NOW.getTime() + 5184000 * 1000),
        secret: JSON.stringify({ accessToken: 'li-access-1' }),
      },
      {
        provider: 'linkedin_ads',
        externalAccountId: '508214322',
        displayName: 'LinkedIn Ads account 508214322',
        scopes: ['r_ads', 'r_ads_reporting'],
        expiresAt: new Date(NOW.getTime() + 5184000 * 1000),
        secret: JSON.stringify({ accessToken: 'li-access-1' }),
      },
    ]);
    expect(calls.map((x) => [x.method, x.url.host, x.url.pathname + x.url.search])).toEqual([
      ['POST', 'www.linkedin.com', '/oauth/v2/accessToken'],
      ['GET', 'api.linkedin.com', '/rest/adAccounts?q=search&pageSize=100'],
      ['GET', 'api.linkedin.com', '/rest/adAccounts?q=search&pageSize=100&pageToken=cursor-page-2'],
    ]);
    expect(calls[1]?.headers).toMatchObject({
      authorization: 'Bearer li-access-1',
      'linkedin-version': '202605',
      'x-restli-protocol-version': '2.0.0',
    });
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body ?? ''))).toEqual({
      client_id: APP.clientId,
      client_secret: APP.clientSecret,
      grant_type: 'authorization_code',
      code: 'auth-code-1',
      redirect_uri: redirectUri,
    });
  });

  it('seals refreshToken and accessTokenExpiresAt alongside accessToken when LinkedIn returns one', async () => {
    const tokenAnswer = {
      body: {
        access_token: 'li-access-2',
        refresh_token: 'li-refresh-2',
        expires_in: 5184000,
        refresh_token_expires_in: 31536000,
        scope: 'r_ads,r_ads_reporting',
      },
    };
    const accountsAnswer = { body: { elements: [{ id: 508214321, name: 'Acme B2B', currency: 'USD' }] } };
    const [account] = await connector([tokenAnswer, accountsAnswer]).connector.exchange({ code: 'c', redirectUri, codeVerifier: null });
    expect(JSON.parse(account?.secret ?? '{}')).toEqual({
      accessToken: 'li-access-2',
      refreshToken: 'li-refresh-2',
      accessTokenExpiresAt: new Date(NOW.getTime() + 5184000 * 1000).toISOString(),
    });
    expect(account?.expiresAt).toEqual(new Date(NOW.getTime() + 31536000 * 1000));
  });

  it('fails closed on missing scope, refuses rw_ads write scope, refuses invalid grant, and validates client config', async () => {
    const partialScope = await connector([{ body: { access_token: 'a', scope: 'r_ads' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(partialScope).toBeInstanceOf(ConnectorError);
    expect(partialScope).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });

    const omittedScope = await connector([{ body: { access_token: 'a' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(omittedScope).toBeInstanceOf(ConnectorError);
    expect(omittedScope).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });

    const writeScope = await connector([{ body: { access_token: 'a', scope: 'r_ads r_ads_reporting rw_ads' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(writeScope).toBeInstanceOf(ConnectorError);
    expect(writeScope).toMatchObject({ kind: 'denied', code: 'WRITE_PERMISSION_GRANTED' });

    const invalidCode = await connector([{ status: 400, body: { error: 'invalid_grant', error_description: 'code expired' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(invalidCode).toMatchObject({ kind: 'invalid_grant', code: 'invalid_grant' });

    expect(() => new LinkedInAdsConnector({ clientId: 'bad', clientSecret: 's' })).toThrow('invalid LinkedIn Ads client id');
    expect(() => new LinkedInAdsConnector({ clientId: APP.clientId, clientSecret: '' })).toThrow('missing LinkedIn Ads client secret');
    expect(() => new LinkedInAdsConnector(APP, { version: 'v2' })).toThrow('invalid LinkedIn Ads API version');
  });
});

describe('LinkedInAdsPlatform', () => {
  it('declares capabilities, validates IANA timezone with UTC fallback, reuses fresh access tokens, and refreshes when needed or on 401', async () => {
    const { platform: p, calls } = platform([{ body: { id: 508214321, name: 'Acme B2B', currency: 'USD', status: 'ACTIVE', timeZone: 'Not/A_Zone' } }]);
    expect(p.id).toBe('linkedin_ads');
    expect(p.hosts).toEqual(['api.linkedin.com', 'www.linkedin.com']);
    expect(p.capabilities).toEqual({ revisionDays: 30, resultKinds: ['leads', 'conversions', 'clicks'] });

    const single = await p.account(ACCESS_SECRET, '508214321');
    expect(single).toEqual({ externalAccountId: '508214321', displayName: 'Acme B2B', currency: 'USD', timeZone: 'UTC' });
    expect(calls.map((c) => [c.method, c.url.host, c.url.pathname])).toEqual([['GET', 'api.linkedin.com', '/rest/adAccounts/508214321']]);
    expect(calls[0]?.headers['linkedin-version']).toBe('202605');
    expect(calls[0]?.headers['x-restli-protocol-version']).toBe('2.0.0');

    // Fresh accessToken with refreshToken present is reused without hitting /oauth/v2/accessToken.
    const { platform: pReuse, calls: reuseCalls } = platform([{ body: { id: 508214321, name: 'Acme B2B', currency: 'USD' } }]);
    expect(await pReuse.account(FRESH_REFRESH_SECRET, '508214321')).toEqual({
      externalAccountId: '508214321',
      displayName: 'Acme B2B',
      currency: 'USD',
      timeZone: 'UTC',
    });
    expect(reuseCalls.map((c) => [c.method, c.url.pathname])).toEqual([['GET', '/rest/adAccounts/508214321']]);
    expect(reuseCalls[0]?.headers.authorization).toBe('Bearer li-access-fresh');

    // If a reused token answers 401 while refreshToken exists, refresh once and retry.
    const { platform: pRetry, calls: retryCalls } = platform([
      { status: 401, body: { code: 'EXPIRED_ACCESS_TOKEN' } },
      { body: { access_token: 'li-retried-token', expires_in: 5184000 } },
      { body: { id: 508214321, name: 'Acme B2B', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' } },
    ]);
    expect(await pRetry.accounts(FRESH_REFRESH_SECRET, '508214321')).toEqual([
      { externalAccountId: '508214321', displayName: 'Acme B2B', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' },
    ]);
    expect(retryCalls.map((c) => [c.method, c.url.pathname])).toEqual([
      ['GET', '/rest/adAccounts/508214321'],
      ['POST', '/oauth/v2/accessToken'],
      ['GET', '/rest/adAccounts/508214321'],
    ]);
    expect(retryCalls[2]?.headers.authorization).toBe('Bearer li-retried-token');

    // When no accessTokenExpiresAt is stored alongside refreshToken, refresh proactively.
    const { platform: pRefresh, calls: refreshCalls } = platform([
      { body: { access_token: 'li-fresh-token', expires_in: 5184000 } },
      { body: { id: 508214321, name: 'Acme B2B', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' } },
    ]);
    expect(await pRefresh.accounts(REFRESH_SECRET, '508214321')).toEqual([
      { externalAccountId: '508214321', displayName: 'Acme B2B', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' },
    ]);
    expect(refreshCalls.map((c) => [c.method, c.url.host, c.url.pathname])).toEqual([
      ['POST', 'www.linkedin.com', '/oauth/v2/accessToken'],
      ['GET', 'api.linkedin.com', '/rest/adAccounts/508214321'],
    ]);
    expect(Object.fromEntries(new URLSearchParams(refreshCalls[0]?.body ?? ''))).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'li-refresh-1',
    });
    expect(refreshCalls[1]?.headers.authorization).toBe('Bearer li-fresh-token');
  });

  it('chunks date ranges to <= 30 days, queries ACCOUNT & CAMPAIGN pivots, formats high-precision Decimal spend, and paginates campaign names', async () => {
    expect(chunkDateRange('2026-04-01', '2026-04-30')).toEqual([{ from: '2026-04-01', to: '2026-04-30' }]);
    expect(chunkDateRange('2026-04-01', '2026-05-05')).toEqual([
      { from: '2026-04-01', to: '2026-04-30' },
      { from: '2026-05-01', to: '2026-05-05' },
    ]);

    const chunk1Account = {
      body: {
        elements: [
          {
            dateRange: { start: { year: 2026, month: 4, day: 15 }, end: { year: 2026, month: 4, day: 15 } },
            pivotValues: ['urn:li:sponsoredAccount:508214321'],
            impressions: 2400,
            clicks: 58,
            costInLocalCurrency: '125.50',
            oneClickLeads: 4,
            externalWebsiteConversions: 2,
          },
          {
            dateRange: { start: { year: 2026, month: 4, day: 16 }, end: { year: 2026, month: 4, day: 16 } },
            pivotValues: ['urn:li:sponsoredAccount:508214321'],
            impressions: 100,
            clicks: 0,
            costInLocalCurrency: '9007199254740993.123456',
            oneClickLeads: 0,
            externalWebsiteConversions: 0,
          },
        ],
      },
    };
    const chunk1Campaign = {
      body: {
        elements: [
          {
            dateRange: { start: { year: 2026, month: 4, day: 15 }, end: { year: 2026, month: 4, day: 15 } },
            pivotValues: ['urn:li:sponsoredCampaign:998877'],
            impressions: 2400,
            clicks: 58,
            costInLocalCurrency: '125.5000004',
            oneClickLeads: 4,
            externalWebsiteConversions: 2,
          },
          {
            dateRange: { start: { year: 2026, month: 4, day: 16 }, end: { year: 2026, month: 4, day: 16 } },
            pivotValues: ['urn:li:sponsoredCampaign:998878'],
            impressions: 100,
            clicks: 0,
            costInLocalCurrency: '0.000001',
          },
        ],
      },
    };
    const chunk2Account = {
      body: {
        elements: [
          {
            dateRange: { start: { year: 2026, month: 5, day: 2 }, end: { year: 2026, month: 5, day: 2 } },
            pivotValues: ['urn:li:sponsoredAccount:508214321'],
            impressions: 500,
            clicks: 10,
            costInLocalCurrency: '0.00',
          },
        ],
      },
    };
    const chunk2Campaign = { body: { elements: [] } };
    const campaignsPage1 = {
      body: {
        elements: [{ id: 998877, name: 'B2B Lead Gen Q2' }],
        metadata: { nextPageToken: 'camp-next-2' },
      },
    };
    const campaignsPage2 = {
      body: {
        elements: [{ id: 998878, name: 'Enterprise Retargeting' }],
      },
    };

    const { platform: p, calls } = platform([chunk1Account, chunk1Campaign, chunk2Account, chunk2Campaign, campaignsPage1, campaignsPage2]);
    const rows = await p.readDaily(ACCESS_SECRET, '508214321', { from: '2026-04-01', to: '2026-05-05' });

    expect(rows).toEqual([
      {
        level: 'account',
        externalObjectId: '508214321',
        objectName: '',
        day: '2026-04-15',
        spend: '125.5',
        impressions: 2400,
        clicks: 58,
        reach: null,
        results: { leads: '4', conversions: '2', clicks: '58' },
      },
      {
        level: 'account',
        externalObjectId: '508214321',
        objectName: '',
        day: '2026-04-16',
        spend: '9007199254740993.123456',
        impressions: 100,
        clicks: 0,
        reach: null,
        results: {},
      },
      {
        level: 'account',
        externalObjectId: '508214321',
        objectName: '',
        day: '2026-05-02',
        spend: '0',
        impressions: 500,
        clicks: 10,
        reach: null,
        results: { clicks: '10' },
      },
      {
        level: 'campaign',
        externalObjectId: '998877',
        objectName: 'B2B Lead Gen Q2',
        day: '2026-04-15',
        spend: '125.5',
        impressions: 2400,
        clicks: 58,
        reach: null,
        results: { leads: '4', conversions: '2', clicks: '58' },
      },
      {
        level: 'campaign',
        externalObjectId: '998878',
        objectName: 'Enterprise Retargeting',
        day: '2026-04-16',
        spend: '0.000001',
        impressions: 100,
        clicks: 0,
        reach: null,
        results: {},
      },
    ]);

    expect(calls).toHaveLength(6);
    expect(calls[0]?.rawUrl).toBe(
      'https://api.linkedin.com/rest/adAnalytics?q=analytics&pivot=ACCOUNT&timeGranularity=DAILY&dateRange=(start:(year:2026,month:4,day:1),end:(year:2026,month:4,day:30))&accounts=List(urn%3Ali%3AsponsoredAccount%3A508214321)&fields=impressions,clicks,costInLocalCurrency,oneClickLeads,externalWebsiteConversions,dateRange,pivotValues',
    );
    expect(calls[1]?.rawUrl).toContain('pivot=CAMPAIGN');
    expect(calls[2]?.rawUrl).toContain('dateRange=(start:(year:2026,month:5,day:1),end:(year:2026,month:5,day:5))');
    expect(calls[4]?.rawUrl).toBe('https://api.linkedin.com/rest/adAccounts/508214321/adCampaigns?q=search&pageSize=100');
    expect(calls[5]?.rawUrl).toBe('https://api.linkedin.com/rest/adAccounts/508214321/adCampaigns?q=search&pageSize=100&pageToken=camp-next-2');
    for (const c of calls) {
      expect(c.method).toBe('GET');
      expect(c.headers['linkedin-version']).toBe('202605');
      expect(c.headers['x-restli-protocol-version']).toBe('2.0.0');
    }
  });

  it('rejects malformed analytics payloads (missing elements, JS-number spend, negative spend, invalid dates) instead of wiping history, and refuses bad ranges without network calls', async () => {
    const missingElements = await rejection(platform([{ body: {} }]).platform.readDaily(ACCESS_SECRET, '508214321', { from: '2026-05-01', to: '2026-05-02' }));
    expect([missingElements.kind, missingElements.code]).toEqual(['transient', 'BAD_RESPONSE']);

    for (const badElement of [
      { dateRange: { start: { year: 2026, month: 5, day: 1 } }, costInLocalCurrency: 125.5, impressions: 10, clicks: 1 },
      { dateRange: { start: { year: 2026, month: 5, day: 1 } }, costInLocalCurrency: '-10.00', impressions: 10, clicks: 1 },
      { dateRange: { start: { year: 2026, month: 5, day: 1 } }, costInLocalCurrency: '0x10', impressions: 10, clicks: 1 },
      { dateRange: { start: { year: 2026, month: 2, day: 30 } }, costInLocalCurrency: '10.00', impressions: 10, clicks: 1 },
    ]) {
      const err = await rejection(
        platform([{ body: { elements: [badElement] } }, { body: { elements: [] } }]).platform.readDaily(ACCESS_SECRET, '508214321', { from: '2026-05-01', to: '2026-05-02' }),
      );
      expect([err.kind, err.code]).toEqual(['transient', 'BAD_RESPONSE']);
    }

    // Valid empty elements array returns [] cleanly.
    expect(await platform([{ body: { elements: [] } }, { body: { elements: [] } }]).platform.readDaily(ACCESS_SECRET, '508214321', { from: '2026-05-01', to: '2026-05-02' })).toEqual([]);

    for (const [id, range] of [
      ['not-digits', { from: '2026-05-01', to: '2026-05-02' }],
      ['508214321', { from: '2026-05-03', to: '2026-05-02' }],
      ['508214321', { from: '2026-02-30', to: '2026-03-01' }],
      ['508214321', { from: '2024-01-01', to: '2026-05-01' }],
    ] as const) {
      const { platform: p, calls } = platform([]);
      expect((await rejection(p.readDaily(ACCESS_SECRET, id, range))).code).toBe('BAD_RANGE');
      expect(calls).toHaveLength(0);
    }
  });

  it('maps LinkedIn HTTP errors safely by code only without leaking raw response text', async () => {
    const read = (answers: Answer[]) => platform(answers).platform.readDaily(ACCESS_SECRET, '508214321', { from: '2026-05-01', to: '2026-05-02' });

    const expired = await rejection(read([{ status: 401, body: { code: 'EXPIRED_ACCESS_TOKEN', message: 'Secret PII account name Acme' } }]));
    expect([expired.kind, expired.code]).toEqual(['token_expired', 'EXPIRED_ACCESS_TOKEN']);
    expect(expired.message).not.toContain('Secret PII');

    const forbidden = await rejection(read([{ status: 403, body: { code: 'ACCESS_DENIED', message: 'Sensitive owner email' } }]));
    expect([forbidden.kind, forbidden.code]).toEqual(['permission', 'ACCESS_DENIED']);
    expect(forbidden.message).not.toContain('Sensitive owner');

    const limited = await rejection(read([{ status: 429, headers: { 'retry-after': '120' }, body: { code: 'THROTTLED', message: 'Too many requests' } }]));
    expect([limited.kind, limited.code, limited.retryAt?.toISOString()]).toEqual(['rate_limited', 'THROTTLED', new Date(NOW.getTime() + 120_000).toISOString()]);

    const serverErr = await rejection(read([{ status: 503, body: { message: 'Internal failure stacktrace' } }]));
    expect([serverErr.kind, serverErr.code]).toEqual(['transient', '503']);
    expect(serverErr.message).not.toContain('stacktrace');

    const netErr = linkedinAdsError(Object.assign(new Error('aborted'), { name: 'AbortError' }), () => NOW);
    expect([netErr.kind, netErr.code]).toEqual(['transient', 'NETWORK']);
  });
});

describe('LinkedIn Ads security pins and registry', () => {
  const source = readFileSync(new URL('../src/linkedin-ads.ts', import.meta.url), 'utf8');

  it('allows only api.linkedin.com and www.linkedin.com over https without redirects', async () => {
    expect(LINKEDIN_ADS_HOSTS).toEqual(['api.linkedin.com', 'www.linkedin.com']);
    expect(LINKEDIN_ACCOUNT_ID.test('508214321')).toBe(true);
    expect(LINKEDIN_ACCOUNT_ID.test('urn:li:sponsoredAccount:508214321')).toBe(false);

    const { fetch, calls } = recorded([{ body: {} }]);
    const guarded = linkedinAdsHostsOnly(fetch);
    for (const url of [
      'https://evil.example/rest/adAccounts',
      'http://api.linkedin.com/rest/adAccounts',
      'https://user:pass@api.linkedin.com/rest/adAccounts',
      'https://api.linkedin.com.evil.example/rest/adAccounts',
      'https://api.linkedin.com:8443/rest/adAccounts',
      'not a url',
    ]) {
      await expect(guarded(url), url).rejects.toMatchObject({ kind: 'unknown', code: 'HOST_NOT_ALLOWED' });
    }
    expect(calls).toHaveLength(0);
    await guarded('https://api.linkedin.com/rest/adAccounts?q=search');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe('manual');
  });

  it('pins LinkedIn-Version 202605 and strictly read-only endpoints', () => {
    expect(LINKEDIN_ADS_API_VERSION).toBe('202605');
    const requests = [...source.matchAll(/this\.fetch\(\s*([^,]+),\s*\{\s*method: '([A-Z]+)'/g)].map((m) => [m[2], m[1]]);
    expect(requests).toEqual([
      ['POST', "'https://www.linkedin.com/oauth/v2/accessToken'"],
      ['GET', '`https://api.linkedin.com${path}`'],
    ]);
    expect(source).not.toMatch(/'(PUT|PATCH|DELETE)'/);
  });

  it('registers linkedin_ads in AD_PLATFORM_PROVIDERS and adPlatforms()', () => {
    expect(AD_PLATFORM_PROVIDERS).toContain('linkedin_ads');
    expect(isAdPlatformProvider('linkedin_ads')).toBe(true);
    expect(Object.keys(adPlatforms({ sandbox: false, linkedin: APP }))).toEqual(['linkedin_ads']);
  });
});
