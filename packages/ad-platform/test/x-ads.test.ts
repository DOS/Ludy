// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12, read only (ADR-0040, #7925): pins allowlisted hosts, PKCE OAuth authorize/exchange, rotating token refresher,
// timezone-aligned 7-day stats chunking, 20-entity batching, exact Decimal micro-currency conversion (including >MAX_SAFE_INTEGER
// raw JSON numbers), fail-closed stream/truncation guards, and safe code-only error mapping.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AD_PLATFORM_PROVIDERS,
  AdPlatformError,
  X_ADS_API_VERSION,
  X_ADS_HOSTS,
  X_ADS_PROVIDER,
  X_ADS_SCOPES,
  XAdsConnector,
  XAdsPlatform,
  XAdsRefresher,
  adPlatforms,
  isAdPlatformProvider,
  localMidnightUtcIso,
  xAdsError,
  xAdsHostsOnly,
  xMicrosToDecimal,
} from '../src/index.ts';

const NOW = new Date('2026-11-10T08:00:00Z');
const APP = { clientId: 'xads_client_0123456789', clientSecret: 'xads-client-secret' };
const SECRET = JSON.stringify({ accessToken: 'x-access-1', refreshToken: 'x-refresh-1' });
const REFRESH_ONLY_SECRET = JSON.stringify({ accessToken: '', refreshToken: 'x-refresh-1' });
const redirectUri = 'https://ludy.example.test/channels/oauth/x_ads/callback';

interface Call {
  method: string;
  url: URL;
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
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
    });
    const next = answers[i++];
    if (!next) throw new Error(`no recorded answer for ${input}`);
    if (next instanceof Error) throw next;
    const text = next.raw !== undefined ? next.raw : JSON.stringify(next.body);
    return new Response(text, {
      status: next.status ?? 200,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  };
  return { fetch, calls };
}

const platform = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { platform: new XAdsPlatform({ ...APP, fetch, now: () => NOW }), calls };
};

const connector = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { connector: new XAdsConnector(APP, { fetch, now: () => NOW }), calls };
};

const refresher = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { refresher: new XAdsRefresher(APP, { fetch, now: () => NOW }), calls };
};

const TOKEN = { body: { access_token: 'x-access-2', refresh_token: 'x-refresh-2', expires_in: 7200, token_type: 'bearer' } };
const GRANT = {
  body: {
    access_token: 'x-access-1',
    refresh_token: 'x-refresh-1',
    expires_in: 7200,
    scope: X_ADS_SCOPES.join(' '),
  },
};
const VN_ACCOUNT = {
  body: { data: { id: '18ce54d4x5t', name: 'Shop VN Ads', currency: 'VND', timezone: 'Asia/Ho_Chi_Minh', deleted: false } },
};

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdPlatformError);
  return error as AdPlatformError;
};

describe('the X Ads OAuth 2.0 PKCE connector', () => {
  it('builds the PKCE authorize URL on x.com with required read-only scopes', () => {
    const c = connector([]).connector;
    const url = new URL(c.authorizeUrl({ state: 'state-1', redirectUri, codeChallenge: 'challenge-1' }));
    expect([c.provider, X_ADS_PROVIDER, c.pkce]).toEqual(['x_ads', 'x_ads', true]);
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(X_ADS_SCOPES).toEqual(['tweet.read', 'users.read', 'offline.access', 'ads.read']);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: APP.clientId,
      redirect_uri: redirectUri,
      scope: 'tweet.read users.read offline.access ads.read',
      state: 'state-1',
      code_challenge: 'challenge-1',
      code_challenge_method: 'S256',
    });
  });

  it('exchanges the code using Basic auth and PKCE verifier, paginates /12/accounts, and seals access+refresh tokens with expiry', async () => {
    const page1 = {
      body: {
        data: [
          { id: '18ce54d4x5t', name: 'Shop VN Ads', currency: 'USD', timezone: 'Asia/Ho_Chi_Minh', deleted: false },
          { id: 'deleted123', name: 'Old Account', currency: 'USD', timezone: 'UTC', deleted: true },
        ],
        next_cursor: 'cur-2',
      },
    };
    const page2 = {
      body: {
        data: [{ id: '18ce54d4x5u', name: '  ', currency: 'VND', timezone: 'Asia/Ho_Chi_Minh', deleted: false }],
        next_cursor: null,
      },
    };
    const { connector: c, calls } = connector([GRANT, page1, page2]);
    const accounts = await c.exchange({ code: 'auth-code-1', redirectUri, codeVerifier: 'verifier-1' });
    const expectedExpiry = new Date('2026-11-10T10:00:00.000Z');
    expect(accounts).toEqual([
      {
        provider: 'x_ads',
        externalAccountId: '18ce54d4x5t',
        displayName: 'Shop VN Ads',
        scopes: [...X_ADS_SCOPES],
        expiresAt: expectedExpiry,
        secret: JSON.stringify({ accessToken: 'x-access-1', refreshToken: 'x-refresh-1' }),
      },
      {
        provider: 'x_ads',
        externalAccountId: '18ce54d4x5u',
        displayName: 'X Ads account 18ce54d4x5u',
        scopes: [...X_ADS_SCOPES],
        expiresAt: expectedExpiry,
        secret: JSON.stringify({ accessToken: 'x-access-1', refreshToken: 'x-refresh-1' }),
      },
    ]);
    expect(calls.map((x) => [x.method, x.url.host, x.url.pathname])).toEqual([
      ['POST', 'api.x.com', '/2/oauth2/token'],
      ['GET', 'ads-api.x.com', '/12/accounts'],
      ['GET', 'ads-api.x.com', '/12/accounts'],
    ]);
    const expectedBasic = Buffer.from(`${encodeURIComponent(APP.clientId)}:${encodeURIComponent(APP.clientSecret)}`).toString('base64');
    expect(calls[0]?.headers.authorization).toBe(`Basic ${expectedBasic}`);
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body ?? ''))).toEqual({
      grant_type: 'authorization_code',
      code: 'auth-code-1',
      redirect_uri: redirectUri,
      code_verifier: 'verifier-1',
    });
    expect(calls[1]?.headers.authorization).toBe('Bearer x-access-1');
    expect(calls[2]?.url.searchParams.get('cursor')).toBe('cur-2');
  });

  it('refuses missing PKCE verifier, missing scopes, missing refresh token, or invalid authorization code', async () => {
    const noVerifier = await connector([]).connector.exchange({ code: 'c', redirectUri, codeVerifier: null }).catch((e: unknown) => e);
    expect(noVerifier).toBeInstanceOf(ConnectorError);
    expect(noVerifier).toMatchObject({ kind: 'invalid_grant' });

    const missingScope = await connector([{ body: { access_token: 'a', refresh_token: 'r', scope: 'tweet.read users.read offline.access' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: 'v' })
      .catch((e: unknown) => e);
    expect(missingScope).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });

    const noRefresh = await connector([{ body: { access_token: 'a', scope: X_ADS_SCOPES.join(' ') } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: 'v' })
      .catch((e: unknown) => e);
    expect(noRefresh).toMatchObject({ kind: 'provider' });

    const badCode = await connector([{ status: 400, body: { error: 'invalid_grant', error_description: 'Code expired' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: 'v' })
      .catch((e: unknown) => e);
    expect(badCode).toMatchObject({ kind: 'invalid_grant', code: 'invalid_grant' });
  });

  it('validates clientId, clientSecret, and API version on construction', () => {
    expect(() => new XAdsConnector({ clientId: 'short', clientSecret: 's' })).toThrow('invalid X Ads client id');
    expect(() => new XAdsConnector({ clientId: APP.clientId, clientSecret: '' })).toThrow('missing X Ads client secret');
    expect(() => new XAdsConnector(APP, { version: 'v12' })).toThrow('invalid X Ads API version');
  });
});

describe('the X Ads OAuth 2.0 rotating token refresher', () => {
  it('persists rotated refresh tokens and updates expiry ahead of the 2-hour TTL', async () => {
    const { refresher: r, calls } = refresher([TOKEN]);
    expect(r.provider).toBe('x_ads');
    expect(r.horizonSeconds).toBe(1800);
    const rotated = await r.refresh(SECRET);
    expect(rotated).toEqual({
      secret: JSON.stringify({ accessToken: 'x-access-2', refreshToken: 'x-refresh-2' }),
      expiresAt: new Date('2026-11-10T10:00:00.000Z'),
    });
    expect(Object.fromEntries(new URLSearchParams(calls[0]?.body ?? ''))).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'x-refresh-1',
    });

    // Keeps existing refresh token when X omits a replacement.
    const kept = await refresher([{ body: { access_token: 'x-access-3', expires_in: 3600 } }]).refresher.refresh(SECRET);
    expect(kept).toEqual({
      secret: JSON.stringify({ accessToken: 'x-access-3', refreshToken: 'x-refresh-1' }),
      expiresAt: new Date('2026-11-10T09:00:00.000Z'),
    });
  });

  it('returns refused on revoked/reused refresh tokens (400 invalid_request or 401), and failed on invalid_client or 5xx', async () => {
    expect(await refresher([{ status: 400, body: { error: 'invalid_request' } }]).refresher.refresh(SECRET)).toEqual({ refused: 'invalid_request' });
    expect(await refresher([{ status: 401, body: { error: 'invalid_grant' } }]).refresher.refresh(SECRET)).toEqual({ refused: 'invalid_grant' });
    expect(await refresher([{ status: 401, body: { error: 'invalid_client' } }]).refresher.refresh(SECRET)).toEqual({ failed: 'invalid_client' });
    expect(await refresher([{ status: 503, body: {} }]).refresher.refresh(SECRET)).toEqual({ failed: '503' });
    expect(await refresher([]).refresher.refresh('not-json')).toEqual({ refused: 'NO_REFRESH_TOKEN' });
  });
});

describe('local timezone midnight conversion', () => {
  it('aligns YYYY-MM-DD midnights to UTC ISO timestamps across Asia/Ho_Chi_Minh, UTC, and DST transitions', () => {
    expect(localMidnightUtcIso('2026-11-01', 'Asia/Ho_Chi_Minh')).toBe('2026-10-31T17:00:00Z');
    expect(localMidnightUtcIso('2026-11-08', 'Asia/Ho_Chi_Minh')).toBe('2026-11-07T17:00:00Z');
    expect(localMidnightUtcIso('2026-11-01', 'UTC')).toBe('2026-11-01T00:00:00Z');
    // US Eastern DST fallback on 2026-11-01: 00:00 is EDT (UTC-4), next day 00:00 is EST (UTC-5).
    expect(localMidnightUtcIso('2026-11-01', 'America/New_York')).toBe('2026-11-01T04:00:00Z');
    expect(localMidnightUtcIso('2026-11-02', 'America/New_York')).toBe('2026-11-02T05:00:00Z');
  });
});

describe('the X Ads v12 read-only platform', () => {
  it('uses the sealed accessToken directly (preserving rotating refresh tokens) and refreshes only when accessToken is absent', async () => {
    const { platform: p, calls } = platform([VN_ACCOUNT]);
    expect(p.id).toBe('x_ads');
    expect(p.hosts).toEqual(['ads-api.x.com', 'api.x.com']);
    expect(p.capabilities).toEqual({
      revisionDays: 14,
      resultKinds: ['engagements', 'clicks', 'conversion_purchases', 'leads'],
    });
    const acct = await p.account(SECRET, '18ce54d4x5t');
    expect(acct).toEqual({
      externalAccountId: '18ce54d4x5t',
      displayName: 'Shop VN Ads',
      currency: 'VND',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(calls.map((c) => [c.method, c.url.host, c.url.pathname])).toEqual([['GET', 'ads-api.x.com', '/12/accounts/18ce54d4x5t']]);
    expect(calls[0]?.headers.authorization).toBe('Bearer x-access-1');

    // Fallback refresh when secret has no live accessToken.
    const { platform: pFallback, calls: fallbackCalls } = platform([TOKEN, VN_ACCOUNT]);
    expect(await pFallback.accounts(REFRESH_ONLY_SECRET, '18ce54d4x5t')).toEqual([acct]);
    expect(fallbackCalls.map((c) => [c.method, c.url.host, c.url.pathname])).toEqual([
      ['POST', 'api.x.com', '/2/oauth2/token'],
      ['GET', 'ads-api.x.com', '/12/accounts/18ce54d4x5t'],
    ]);
    expect(fallbackCalls[1]?.headers.authorization).toBe('Bearer x-access-2');
  });

  it('chunks ranges into <= 7-day account-timezone windows, batches campaigns by <= 20 IDs, and preserves >MAX_SAFE_INTEGER raw JSON micros', async () => {
    const campaignList = Array.from({ length: 22 }, (_, idx) => ({
      id: `camp${idx + 1}`,
      name: `Campaign ${idx + 1}`,
    }));
    // Raw JSON with an unquoted 18-digit integer exceeding Number.MAX_SAFE_INTEGER (high-spend VND account).
    const accountWindow1 = {
      raw: `{"data":[{"id":"18ce54d4x5t","id_data":[{"segment":null,"metrics":{"billed_charge_local_micro":[123456789012345678,0,null,null,null,null,300000],"impressions":[1200,0,null,null,null,null,450],"clicks":[25,0,null,null,null,null,5],"engagements":[80,0,null,null,null,null,12],"conversion_purchases":{"metric":[2,0,null,null,null,null,0]},"leads":[1,0,null,null,null,null,0]}}]}]}`,
    };
    const campBatch1W1 = {
      raw: `{"data":[{"id":"camp1","id_data":[{"segment":null,"metrics":{"billed_charge_local_micro":[123456789012345678,null,null,null,null,null,null],"impressions":[1200,null,null,null,null,null,null],"clicks":[25,null,null,null,null,null,null],"engagements":[80,null,null,null,null,null,null],"conversion_purchases":{"metric":[2,null,null,null,null,null,null]},"leads":[1,null,null,null,null,null,null]}}]}]}`,
    };
    const campBatch2W1 = { body: { data: [] } };
    const accountWindow2 = {
      body: {
        data: [
          {
            id: '18ce54d4x5t',
            id_data: [
              {
                segment: null,
                metrics: {
                  billed_charge_local_micro: [1, 0, 2_500_000],
                  impressions: [10, 0, 500],
                  clicks: [0, 0, 10],
                  engagements: [3, 0, 20],
                },
              },
            ],
          },
        ],
      },
    };
    const campBatch1W2 = { body: { data: [] } };
    const campBatch2W2 = {
      body: {
        data: [
          {
            id: 'camp22',
            id_data: [
              {
                segment: null,
                metrics: {
                  billed_charge_local_micro: [null, null, 2_500_000],
                  impressions: [null, null, 500],
                  clicks: [null, null, 10],
                },
              },
            ],
          },
        ],
      },
    };

    const { platform: p, calls } = platform([
      VN_ACCOUNT,
      { body: { data: campaignList, next_cursor: null } },
      accountWindow1,
      campBatch1W1,
      campBatch2W1,
      accountWindow2,
      campBatch1W2,
      campBatch2W2,
    ]);

    const rows = await p.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-10' });
    expect(rows).toEqual([
      {
        level: 'account',
        externalObjectId: '18ce54d4x5t',
        objectName: '',
        day: '2026-11-01',
        spend: '123456789012.345678',
        impressions: 1200,
        clicks: 25,
        reach: null,
        results: { engagements: '80', clicks: '25', conversion_purchases: '2', leads: '1' },
      },
      {
        level: 'account',
        externalObjectId: '18ce54d4x5t',
        objectName: '',
        day: '2026-11-07',
        spend: '0.3',
        impressions: 450,
        clicks: 5,
        reach: null,
        results: { engagements: '12', clicks: '5' },
      },
      {
        level: 'campaign',
        externalObjectId: 'camp1',
        objectName: 'Campaign 1',
        day: '2026-11-01',
        spend: '123456789012.345678',
        impressions: 1200,
        clicks: 25,
        reach: null,
        results: { engagements: '80', clicks: '25', conversion_purchases: '2', leads: '1' },
      },
      {
        level: 'account',
        externalObjectId: '18ce54d4x5t',
        objectName: '',
        day: '2026-11-08',
        spend: '0.000001',
        impressions: 10,
        clicks: 0,
        reach: null,
        results: { engagements: '3' },
      },
      {
        level: 'account',
        externalObjectId: '18ce54d4x5t',
        objectName: '',
        day: '2026-11-10',
        spend: '2.5',
        impressions: 500,
        clicks: 10,
        reach: null,
        results: { engagements: '20', clicks: '10' },
      },
      {
        level: 'campaign',
        externalObjectId: 'camp22',
        objectName: 'Campaign 22',
        day: '2026-11-10',
        spend: '2.5',
        impressions: 500,
        clicks: 10,
        reach: null,
        results: { clicks: '10' },
      },
    ]);

    // Verify Asia/Ho_Chi_Minh midnight alignment (UTC+7 -> 17:00Z previous UTC day), 7-day chunking, and 20-entity batching.
    const statsCalls = calls.filter((c) => c.url.pathname.startsWith('/12/stats/accounts/'));
    expect(statsCalls).toHaveLength(6);
    expect(statsCalls[0]?.url.searchParams.get('entity')).toBe('ACCOUNT');
    expect(statsCalls[0]?.url.searchParams.get('start_time')).toBe('2026-10-31T17:00:00Z');
    expect(statsCalls[0]?.url.searchParams.get('end_time')).toBe('2026-11-07T17:00:00Z');
    expect(statsCalls[0]?.url.searchParams.get('granularity')).toBe('DAY');
    expect(statsCalls[0]?.url.searchParams.get('metric_groups')).toBe('BILLING,ENGAGEMENT,WEB_CONVERSION');
    expect(statsCalls[0]?.url.searchParams.get('placement')).toBe('ALL_ON_TWITTER');

    expect(statsCalls[1]?.url.searchParams.get('entity')).toBe('CAMPAIGN');
    expect(statsCalls[1]?.url.searchParams.get('entity_ids')?.split(',')).toHaveLength(20);
    expect(statsCalls[2]?.url.searchParams.get('entity_ids')?.split(',')).toEqual(['camp21', 'camp22']);

    expect(statsCalls[3]?.url.searchParams.get('start_time')).toBe('2026-11-07T17:00:00Z');
    expect(statsCalls[3]?.url.searchParams.get('end_time')).toBe('2026-11-10T17:00:00Z');
  });

  it('aggregates exact account-level spend from campaigns when entity=ACCOUNT returns 400 or omits billing', async () => {
    const campaignStats = {
      body: {
        data: [
          {
            id: 'c1',
            id_data: [{ segment: null, metrics: { billed_charge_local_micro: [1_100_000], impressions: [100], clicks: [4], leads: [1] } }],
          },
          {
            id: 'c2',
            id_data: [{ segment: null, metrics: { billed_charge_local_micro: [2_200_000], impressions: [200], clicks: [6], leads: [2] } }],
          },
        ],
      },
    };
    const { platform: p } = platform([
      VN_ACCOUNT,
      { body: { data: [{ id: 'c1', name: 'C1' }, { id: 'c2', name: 'C2' }], next_cursor: null } },
      { status: 400, body: { errors: [{ code: 'INVALID_PARAMETER' }] } },
      campaignStats,
    ]);
    const rows = await p.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' });
    expect(rows[0]).toEqual({
      level: 'account',
      externalObjectId: '18ce54d4x5t',
      objectName: '',
      day: '2026-11-01',
      spend: '3.3',
      impressions: 300,
      clicks: 10,
      reach: null,
      results: { clicks: '10', leads: '3' },
    });
    expect(rows).toHaveLength(3);
  });

  it('fails closed on missing data field, malformed billing values, truncated campaign lists, and oversized ranges', async () => {
    // Missing `data` field must throw BAD_STREAM, never return [] and wipe stored rows.
    const missingData = await rejection(
      platform([VN_ACCOUNT, { body: { data: [], next_cursor: null } }, { body: {} }]).platform.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' }),
    );
    expect([missingData.kind, missingData.code]).toEqual(['transient', 'BAD_STREAM']);

    // Malformed billing value must throw BAD_STREAM, never drop a spend day silently.
    const badBilling = await rejection(
      platform([
        VN_ACCOUNT,
        { body: { data: [], next_cursor: null } },
        { body: { data: [{ id: '18ce54d4x5t', id_data: [{ segment: null, metrics: { billed_charge_local_micro: [-500] } }] }] } },
      ]).platform.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' }),
    );
    expect([badBilling.kind, badBilling.code]).toEqual(['transient', 'BAD_STREAM']);

    // Malformed impression/click counts must also throw BAD_STREAM instead of dropping a day with valid spend.
    const badCounts = await rejection(
      platform([
        VN_ACCOUNT,
        { body: { data: [], next_cursor: null } },
        { body: { data: [{ id: '18ce54d4x5t', id_data: [{ segment: null, metrics: { billed_charge_local_micro: [1_000_000], impressions: ['bad'] } }] }] } },
      ]).platform.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' }),
    );
    expect([badCounts.kind, badCounts.code]).toEqual(['transient', 'BAD_STREAM']);

    // Truncated campaign pagination (>20 pages with next_cursor remaining) must fail closed.
    const endlessPages = Array.from({ length: 20 }, (_, i) => ({
      body: { data: [{ id: `c${i}`, name: `C${i}` }], next_cursor: `cur-${i + 1}` },
    }));
    const truncated = await rejection(
      platform([VN_ACCOUNT, ...endlessPages]).platform.readDaily(SECRET, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' }),
    );
    expect([truncated.kind, truncated.code]).toEqual(['transient', 'CAMPAIGNS_TRUNCATED']);

    // Rejects bad account IDs, invalid dates, inverted ranges, >93-day ranges, and bad secrets without network calls.
    for (const [id, range] of [
      ['bad/id', { from: '2026-11-01', to: '2026-11-02' }],
      ['18ce54d4x5t', { from: '2026-11-05', to: '2026-11-02' }],
      ['18ce54d4x5t', { from: '2026-02-30', to: '2026-03-01' }],
      ['18ce54d4x5t', { from: '2026-01-01', to: '2026-06-01' }],
    ] as const) {
      const { platform: p, calls } = platform([]);
      expect((await rejection(p.readDaily(SECRET, id, range))).code).toBe('BAD_RANGE');
      expect(calls).toHaveLength(0);
    }
    for (const badSecret of ['not-json', '{}', JSON.stringify({ accessToken: 'a' })]) {
      const { platform: p, calls } = platform([]);
      const err = await rejection(p.accounts(badSecret));
      expect([err.kind, err.code]).toEqual(['token_expired', 'BAD_SECRET']);
      expect(calls).toHaveLength(0);
    }
  });
});

describe('Decimal micro-currency conversion', () => {
  it('converts non-negative whole micros to exact decimal strings without float error', () => {
    expect(xMicrosToDecimal(0)).toBe('0');
    expect(xMicrosToDecimal('1')).toBe('0.000001');
    expect(xMicrosToDecimal(300_000)).toBe('0.3');
    expect(xMicrosToDecimal(1_500_000)).toBe('1.5');
    expect(xMicrosToDecimal('123456789012345678')).toBe('123456789012.345678');
  });

  it('refuses negative, fractional, or non-numeric micro values', () => {
    for (const bad of [-1, 1.5, '-5', '1.2', 'abc', '', null, undefined, {}]) {
      expect(xMicrosToDecimal(bad), String(bad)).toBeNull();
    }
  });
});

describe('safe code-only error mapping', () => {
  const read = (answers: Answer[], secret = SECRET) => platform(answers).platform.readDaily(secret, '18ce54d4x5t', { from: '2026-11-01', to: '2026-11-01' });

  it('maps 401 and invalid_grant to token_expired, 403/invalid_client to permission, 429 with reset header to rate_limited, and >=500 to transient', async () => {
    const expiredGrant = await rejection(read([{ status: 400, body: { error: 'invalid_grant', error_description: 'Private token detail' } }], REFRESH_ONLY_SECRET));
    expect([expiredGrant.kind, expiredGrant.code]).toEqual(['token_expired', 'invalid_grant']);
    expect(expiredGrant.message).not.toContain('Private token detail');

    const unauth = await rejection(read([{ status: 401, body: { errors: [{ code: 'UNAUTHORIZED_ACCESS', message: 'Secret account name' }] } }]));
    expect([unauth.kind, unauth.code]).toEqual(['token_expired', 'UNAUTHORIZED_ACCESS']);
    expect(unauth.message).not.toContain('Secret account name');

    const badClient = await rejection(read([{ status: 401, body: { error: 'invalid_client', error_description: 'Wrong secret' } }], REFRESH_ONLY_SECRET));
    expect([badClient.kind, badClient.code]).toEqual(['permission', 'invalid_client']);

    const forbidden = await rejection(read([{ status: 403, body: { errors: [{ code: 'FORBIDDEN_ACCOUNT', message: 'Account X denied' }] } }]));
    expect([forbidden.kind, forbidden.code]).toEqual(['permission', 'FORBIDDEN_ACCOUNT']);
    expect(forbidden.message).not.toContain('Account X denied');

    const resetEpoch = Math.floor(NOW.getTime() / 1000) + 600;
    const limited = await rejection(
      read([{ status: 429, headers: { 'x-rate-limit-reset': String(resetEpoch) }, body: { errors: [{ code: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests' }] } }]),
    );
    expect([limited.kind, limited.code, limited.retryAt?.toISOString()]).toEqual(['rate_limited', 'RATE_LIMIT_EXCEEDED', '2026-11-10T08:10:00.000Z']);

    const limitedNoHeader = await rejection(read([{ status: 429, body: {} }]));
    expect([limitedNoHeader.kind, limitedNoHeader.code, limitedNoHeader.retryAt?.toISOString()]).toEqual(['rate_limited', '429', '2026-11-10T08:15:00.000Z']);

    const serverErr = await rejection(read([{ status: 503, body: { detail: 'Internal outage info' } }]));
    expect([serverErr.kind, serverErr.code]).toEqual(['transient', '503']);
    expect(serverErr.message).not.toContain('Internal outage info');

    const networkErr = await rejection(read([Object.assign(new Error('aborted'), { name: 'AbortError' })]));
    expect([networkErr.kind, networkErr.code]).toEqual(['transient', 'NETWORK']);
    expect(xAdsError(new Error('unexpected')).kind).toBe('unknown');
  });
});

describe('host allowlist, read-only source pin, and registry', () => {
  const source = readFileSync(new URL('../src/x-ads.ts', import.meta.url), 'utf8');

  it('allows only https requests to ads-api.x.com and api.x.com with manual redirect', async () => {
    expect(X_ADS_HOSTS).toEqual(['ads-api.x.com', 'api.x.com']);
    const { fetch, calls } = recorded([{ body: {} }]);
    const guarded = xAdsHostsOnly(fetch);
    for (const url of [
      'https://evil.example/x',
      'http://ads-api.x.com/12/accounts',
      'https://user:pass@ads-api.x.com/12/accounts',
      'https://ads-api.x.com.evil.example/12/accounts',
      'https://api.x.com:8443/2/oauth2/token',
      'not a url',
    ]) {
      await expect(guarded(url), url).rejects.toMatchObject({ kind: 'unknown', code: 'HOST_NOT_ALLOWED' });
    }
    expect(calls).toHaveLength(0);
    await guarded('https://ads-api.x.com/12/accounts');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe('manual');
  });

  it('pins API version 12 and permits only OAuth token POST and Ads API GET calls', () => {
    expect(X_ADS_API_VERSION).toBe('12');
    const requests = [...source.matchAll(/this\.fetch\(\s*([^,]+),\s*\{\s*method: '([A-Z]+)'/g)].map((m) => [m[2], m[1]]);
    expect(requests).toEqual([
      ['POST', "'https://api.x.com/2/oauth2/token'"],
      ['GET', '`https://ads-api.x.com/${this.version}${path}`'],
    ]);
    expect(source).not.toMatch(/'(PUT|PATCH|DELETE)'/);
  });

  it('registers x_ads in AD_PLATFORM_PROVIDERS and adPlatforms() only when credentials are passed', () => {
    expect(AD_PLATFORM_PROVIDERS).toContain('x_ads');
    expect(isAdPlatformProvider('x_ads')).toBe(true);
    expect(Object.keys(adPlatforms({ sandbox: true }))).toEqual(['sandbox_ads']);
    expect(Object.keys(adPlatforms({ sandbox: false, x: APP }))).toEqual(['x_ads']);
  });
});
