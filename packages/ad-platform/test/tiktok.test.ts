// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads, read only (ADR-0040, #7924, slice C), against recorded answers written from TikTok for Business
// Marketing API v1.3 docs: Business Portal OAuth (`auth_code`), read-only scope guard, advertiser info batching
// (<= 100/call, capped at 200) with IANA `display_timezone` / UTC-offset normalization, daily spend & results
// reporting chunked to <= 30 days with pagination and STATUS_ALL for campaigns, campaign name resolution,
// string-only Decimal spend formatting, safe code-only error mapping, and a pin on the single allowlisted host.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AD_PLATFORM_PROVIDERS,
  AdPlatformError,
  TIKTOK_ADS_API_VERSION,
  TIKTOK_ADS_HOSTS,
  TIKTOK_ADS_PROVIDER,
  TIKTOK_ADS_SCOPES,
  TikTokAdsConnector,
  TikTokAdsPlatform,
  adPlatforms,
  tiktokChunkDateRange,
  isAdPlatformProvider,
  normalizeTikTokTimeZone,
  tiktokDecimalOf,
  tiktokHostsOnly,
} from '../src/index.ts';

const NOW = new Date('2026-11-10T08:00:00Z');
const APP = { appId: '7123456789012345678', appSecret: 'tiktok-app-secret' };
const SECRET = JSON.stringify({ accessToken: 'tt-access-1' });
const redirectUri = 'https://ludy.example.test/channels/oauth/tiktok_ads/callback';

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
  return { platform: new TikTokAdsPlatform({ fetch, now: () => NOW }), calls };
};

const connector = (answers: Answer[]) => {
  const { fetch, calls } = recorded(answers);
  return { connector: new TikTokAdsConnector(APP, { fetch }), calls };
};

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdPlatformError);
  return error as AdPlatformError;
};

const advertiser = (id: string, over: Record<string, unknown> = {}) => ({
  advertiser_id: id,
  name: `Shop ${id}`,
  currency: 'VND',
  timezone: 'UTC+07:00',
  display_timezone: 'Asia/Ho_Chi_Minh',
  status: 'STATUS_ENABLE',
  ...over,
});

describe('the TikTok Ads connection', () => {
  it('sends the browser to TikTok Business Portal with app_id, state and redirect_uri', () => {
    const c = connector([]).connector;
    const url = new URL(c.authorizeUrl({ state: 'state-1', redirectUri, codeChallenge: null }));
    expect([c.provider, TIKTOK_ADS_PROVIDER, c.pkce]).toEqual(['tiktok_ads', 'tiktok_ads', false]);
    expect(TIKTOK_ADS_SCOPES).toEqual(['reporting']);
    expect(url.origin + url.pathname).toBe('https://business-api.tiktok.com/portal/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      app_id: APP.appId,
      state: 'state-1',
      redirect_uri: redirectUri,
    });
  });

  it('exchanges auth_code for an access token, batches advertiser/info/ (<= 100/call, capped at 200), and seals the token', async () => {
    const ids = Array.from({ length: 205 }, (_, idx) => String(7000000000000000000n + BigInt(idx)));
    const batch1 = ids.slice(0, 100).map((id) => advertiser(id));
    const batch2 = ids.slice(100, 200).map((id) => advertiser(id));
    const { connector: c, calls } = connector([
      { body: { code: 0, message: 'OK', data: { access_token: 'tt-access-1', advertiser_ids: ids, scope: ['reporting'] } } },
      { body: { code: 0, message: 'OK', data: { list: batch1 } } },
      { body: { code: 0, message: 'OK', data: { list: batch2 } } },
    ]);

    const accounts = await c.exchange({ code: 'auth-code-1', redirectUri, codeVerifier: null });
    expect(accounts).toHaveLength(200);
    expect(accounts[0]).toEqual({
      provider: 'tiktok_ads',
      externalAccountId: ids[0],
      displayName: `Shop ${ids[0]}`,
      scopes: ['reporting'],
      expiresAt: null,
      secret: JSON.stringify({ accessToken: 'tt-access-1' }),
    });
    expect(calls.map((x) => [x.method, x.url.host, x.url.pathname])).toEqual([
      ['POST', 'business-api.tiktok.com', `/open_api/${TIKTOK_ADS_API_VERSION}/oauth2/access_token/`],
      ['GET', 'business-api.tiktok.com', `/open_api/${TIKTOK_ADS_API_VERSION}/advertiser/info/`],
      ['GET', 'business-api.tiktok.com', `/open_api/${TIKTOK_ADS_API_VERSION}/advertiser/info/`],
    ]);
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      app_id: APP.appId,
      secret: APP.appSecret,
      auth_code: 'auth-code-1',
    });
    expect(JSON.parse(calls[1]?.url.searchParams.get('advertiser_ids') ?? '[]')).toHaveLength(100);
    expect(JSON.parse(calls[2]?.url.searchParams.get('advertiser_ids') ?? '[]')).toHaveLength(100);
    expect(JSON.parse(calls[1]?.url.searchParams.get('fields') ?? '[]')).toEqual(['advertiser_id', 'name', 'currency', 'timezone', 'display_timezone', 'status']);
    expect(calls[1]?.headers['access-token']).toBe('tt-access-1');
    expect(calls[2]?.headers['access-token']).toBe('tt-access-1');
    // Neither the app secret nor the access token ever appears in any URL.
    expect(calls.every((x) => !x.url.toString().includes('tt-access-1') && !x.url.toString().includes(APP.appSecret))).toBe(true);
  });

  it('refuses non-read-only string scopes before fetching advertiser info or sealing the token', async () => {
    const { connector: c, calls } = connector([
      { body: { code: 0, message: 'OK', data: { access_token: 'tt-access-1', advertiser_ids: ['7111222333'], scope: ['reporting', 'campaign.management'] } } },
    ]);
    const err = await c.exchange({ code: 'auth-code-1', redirectUri, codeVerifier: null }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect(err).toMatchObject({ kind: 'denied', code: 'WRITE_PERMISSION_GRANTED' });
    expect(calls).toHaveLength(1);
  });

  it('returns empty without calling advertiser/info/ when TikTok returns no advertiser_ids', async () => {
    const { connector: c, calls } = connector([{ body: { code: 0, message: 'OK', data: { access_token: 'tt-access-1', advertiser_ids: [] } } }]);
    expect(await c.exchange({ code: 'auth-code-1', redirectUri, codeVerifier: null })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('maps refused auth codes and missing tokens to typed ConnectorErrors without leaking raw message text', async () => {
    const used = await connector([{ body: { code: 40104, message: 'Secret internal TikTok detail for user Bob' } }])
      .connector.exchange({ code: 'bad-code', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(used).toBeInstanceOf(ConnectorError);
    expect(used).toMatchObject({ kind: 'invalid_grant', code: '40104' });
    expect((used as Error).message).not.toContain('Bob');

    const denied = await connector([{ body: { code: 40001, message: 'No permission for advertiser Bob' } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(denied).toMatchObject({ kind: 'denied', code: '40001' });

    const noToken = await connector([{ body: { code: 0, message: 'OK', data: { advertiser_ids: ['123'] } } }])
      .connector.exchange({ code: 'c', redirectUri, codeVerifier: null })
      .catch((e: unknown) => e);
    expect(noToken).toMatchObject({ kind: 'provider' });
  });

  it('validates appId, appSecret, and API version on construction', () => {
    expect(() => new TikTokAdsConnector({ appId: 'bad id!', appSecret: 's' })).toThrow('invalid TikTok Ads app id');
    expect(() => new TikTokAdsConnector({ appId: '12', appSecret: 's' })).toThrow('invalid TikTok Ads app id');
    expect(() => new TikTokAdsConnector({ appId: APP.appId, appSecret: '' })).toThrow('missing TikTok Ads app secret');
    expect(() => new TikTokAdsConnector(APP, { version: 'latest' })).toThrow('invalid TikTok Ads API version');
  });
});

describe('the TikTok Ads reader', () => {
  it('declares its host, revision window (28 days), and result kinds', () => {
    const p = platform([]).platform;
    expect(p.id).toBe('tiktok_ads');
    expect(p.hosts).toEqual(['business-api.tiktok.com']);
    expect(p.capabilities).toEqual({
      revisionDays: 28,
      resultKinds: ['conversion', 'complete_payment', 'lead', 'clicks'],
    });
  });

  it('normalizes display_timezone (IANA) and whole-hour UTC offsets, and rejects invalid zones', () => {
    expect(normalizeTikTokTimeZone({ display_timezone: 'Asia/Ho_Chi_Minh', timezone: 'UTC+07:00' })).toBe('Asia/Ho_Chi_Minh');
    expect(normalizeTikTokTimeZone({ timezone: 'America/Los_Angeles' })).toBe('America/Los_Angeles');
    expect(normalizeTikTokTimeZone({ timezone: 'UTC+07:00' })).toBe('Etc/GMT-7');
    expect(normalizeTikTokTimeZone({ timezone: 'UTC-8' })).toBe('Etc/GMT+8');
    expect(normalizeTikTokTimeZone({ timezone: 'UTC+00:00' })).toBe('UTC');
    expect(normalizeTikTokTimeZone({ timezone: 'Not/A_Zone' })).toBeNull();
    expect(normalizeTikTokTimeZone({})).toBeNull();
  });

  it('reads advertiser info for a named advertiser id and rejects invalid ids or secrets', async () => {
    const { platform: p, calls } = platform([
      { body: { code: 0, message: 'OK', data: { list: [advertiser('7111222333', { name: 'Cửa hàng TikTok' })] } } },
    ]);
    expect(await p.accounts(SECRET, '7111222333')).toEqual([
      { externalAccountId: '7111222333', displayName: 'Cửa hàng TikTok', currency: 'VND', timeZone: 'Asia/Ho_Chi_Minh' },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers['access-token']).toBe('tt-access-1');
    expect(calls[0]?.url.pathname).toBe(`/open_api/${TIKTOK_ADS_API_VERSION}/advertiser/info/`);

    expect((await rejection(platform([]).platform.accounts(SECRET))).code).toBe('BAD_ACCOUNT');
    expect((await rejection(platform([]).platform.accounts(SECRET, 'not-digits'))).code).toBe('BAD_ACCOUNT');
    expect((await rejection(platform([]).platform.accounts('not-json', '7111222333'))).kind).toBe('token_expired');
  });

  it('chunks ranges > 30 days, paginates report/integrated/get/, includes STATUS_ALL for campaigns, sums form + onsite_form, and formats spend via Decimal', async () => {
    const chunks = tiktokChunkDateRange('2026-09-01', '2026-11-04');
    expect(chunks).toEqual([
      { from: '2026-09-01', to: '2026-09-30' },
      { from: '2026-10-01', to: '2026-10-30' },
      { from: '2026-10-31', to: '2026-11-04' },
    ]);
    expect(() => tiktokChunkDateRange('2026-09-01', '2026-09-05', 0)).toThrow(AdPlatformError);
    expect(() => tiktokChunkDateRange('2026-09-01', '2026-09-05', -1)).toThrow(AdPlatformError);

    const { platform: p, calls } = platform([
      // Chunk 1: account (2 pages) + campaign (1 page)
      {
        body: {
          code: 0,
          data: {
            list: [
              {
                dimensions: { stat_time_day: '2026-09-01 00:00:00' },
                metrics: {
                  spend: '125000.5000004',
                  impressions: '1200',
                  clicks: '34',
                  reach: '900',
                  conversion: '3',
                  complete_payment: '2',
                  form: '1',
                  onsite_form: '4',
                },
              },
            ],
            page_info: { page: 1, page_size: 1000, total_page: 2, total_number: 2 },
          },
        },
      },
      {
        body: {
          code: 0,
          data: {
            list: [
              {
                dimensions: { stat_time_day: '2026-09-02' },
                metrics: { spend: '0.00', impressions: '0', clicks: '0', reach: '0', conversion: '0', complete_payment: '0', form: '0', onsite_form: '0' },
              },
            ],
            page_info: { page: 2, page_size: 1000, total_page: 2, total_number: 2 },
          },
        },
      },
      {
        body: {
          code: 0,
          data: {
            list: [
              {
                dimensions: { campaign_id: '9001', stat_time_day: '2026-09-01 00:00:00' },
                metrics: { spend: '125000.5000005', impressions: '1200', clicks: '34', reach: '900', conversion: '2.5', complete_payment: '1', form: '0', onsite_form: '2' },
              },
            ],
            page_info: { page: 1, page_size: 1000, total_page: 1, total_number: 1 },
          },
        },
      },
      // Chunk 2: account empty + campaign empty
      { body: { code: 0, data: { list: [], page_info: { page: 1, total_page: 1 } } } },
      { body: { code: 0, data: { list: [], page_info: { page: 1, total_page: 1 } } } },
      // Campaign name resolution for campaign 9001
      {
        body: {
          code: 0,
          data: {
            list: [{ campaign_id: '9001', campaign_name: 'Flash Sale 9.9' }],
            page_info: { page: 1, total_page: 1 },
          },
        },
      },
    ]);

    const rows = await p.readDaily(SECRET, '7111222333', { from: '2026-09-01', to: '2026-10-05' });
    expect(rows).toEqual([
      {
        level: 'account',
        externalObjectId: '7111222333',
        objectName: '',
        day: '2026-09-01',
        spend: '125000.5',
        impressions: 1200,
        clicks: 34,
        reach: 900,
        results: { conversion: '3', complete_payment: '2', lead: '5', clicks: '34' },
      },
      {
        level: 'account',
        externalObjectId: '7111222333',
        objectName: '',
        day: '2026-09-02',
        spend: '0',
        impressions: 0,
        clicks: 0,
        reach: 0,
        results: {},
      },
      {
        level: 'campaign',
        externalObjectId: '9001',
        objectName: 'Flash Sale 9.9',
        day: '2026-09-01',
        spend: '125000.500001',
        impressions: 1200,
        clicks: 34,
        reach: 900,
        results: { conversion: '2.5', complete_payment: '1', lead: '2', clicks: '34' },
      },
    ]);

    expect(calls.map((c) => [c.method, c.url.pathname, c.url.searchParams.get('data_level'), c.url.searchParams.get('start_date'), c.url.searchParams.get('end_date'), c.url.searchParams.get('page')])).toEqual([
      ['GET', '/open_api/v1.3/report/integrated/get/', 'AUCTION_ADVERTISER', '2026-09-01', '2026-09-30', '1'],
      ['GET', '/open_api/v1.3/report/integrated/get/', 'AUCTION_ADVERTISER', '2026-09-01', '2026-09-30', '2'],
      ['GET', '/open_api/v1.3/report/integrated/get/', 'AUCTION_CAMPAIGN', '2026-09-01', '2026-09-30', '1'],
      ['GET', '/open_api/v1.3/report/integrated/get/', 'AUCTION_ADVERTISER', '2026-10-01', '2026-10-05', '1'],
      ['GET', '/open_api/v1.3/report/integrated/get/', 'AUCTION_CAMPAIGN', '2026-10-01', '2026-10-05', '1'],
      ['GET', '/open_api/v1.3/campaign/get/', null, null, null, '1'],
    ]);
    expect(calls[0]?.url.searchParams.get('report_type')).toBe('BASIC');
    expect(calls[0]?.url.searchParams.get('page_size')).toBe('1000');
    expect(JSON.parse(calls[0]?.url.searchParams.get('metrics') ?? '[]')).toEqual([
      'spend',
      'impressions',
      'clicks',
      'reach',
      'conversion',
      'complete_payment',
      'form',
      'onsite_form',
    ]);
    expect(JSON.parse(calls[2]?.url.searchParams.get('filtering') ?? '[]')).toEqual([
      { field_name: 'campaign_status', filter_type: 'IN', filter_value: '["STATUS_ALL"]' },
    ]);
    expect(JSON.parse(calls[5]?.url.searchParams.get('filtering') ?? '{}')).toEqual({
      campaign_ids: ['9001'],
      primary_status: 'STATUS_ALL',
    });
  });

  it('rejects incomplete or malformed report responses as transient BAD_RESPONSE instead of wiping stored data', async () => {
    const missingList = await rejection(platform([{ body: { code: 0, data: {} } }]).platform.readDaily(SECRET, '7111222333', { from: '2026-11-01', to: '2026-11-01' }));
    expect([missingList.kind, missingList.code]).toEqual(['transient', 'BAD_RESPONSE']);

    const badRow = await rejection(
      platform([
        {
          body: {
            code: 0,
            data: {
              list: [{ dimensions: { stat_time_day: '2026-11-01' }, metrics: { spend: '-5', impressions: '10', clicks: '1' } }],
            },
          },
        },
      ]).platform.readDaily(SECRET, '7111222333', { from: '2026-11-01', to: '2026-11-01' }),
    );
    expect([badRow.kind, badRow.code]).toEqual(['transient', 'BAD_RESPONSE']);
  });

  it('skips campaign/get/ when there are no campaign rows and rejects invalid ranges without calling TikTok', async () => {
    const empty = { body: { code: 0, data: { list: [], page_info: { page: 1, total_page: 1 } } } };
    const { platform: p, calls } = platform([empty, empty]);
    expect(await p.readDaily(SECRET, '7111222333', { from: '2026-11-01', to: '2026-11-01' })).toEqual([]);
    expect(calls).toHaveLength(2);

    for (const [id, range] of [
      ['bad-id', { from: '2026-11-01', to: '2026-11-02' }],
      ['7111222333', { from: '2026-11-03', to: '2026-11-02' }],
      ['7111222333', { from: '2026-02-30', to: '2026-03-01' }],
      ['7111222333', { from: 'not-a-day', to: '2026-11-02' }],
    ] as const) {
      const { platform: bad, calls: badCalls } = platform([]);
      expect((await rejection(bad.readDaily(SECRET, id, range))).code).toBe('BAD_RANGE');
      expect(badCalls).toHaveLength(0);
    }
  });
});

describe('TikTok Ads safe error mapping and Decimal formatting', () => {
  const read = (answers: Answer[]) => platform(answers).platform.readDaily(SECRET, '7111222333', { from: '2026-11-01', to: '2026-11-02' });

  it('maps TikTok v1.3 return codes and HTTP statuses safely without exposing raw message text', async () => {
    for (const code of [40102, 40104, 40105]) {
      const e = await rejection(read([{ body: { code, message: 'Raw token error naming user Alice' } }]));
      expect([e.kind, e.code]).toEqual(['token_expired', String(code)]);
      expect(e.message).not.toContain('Alice');
    }
    expect((await rejection(read([{ status: 401, body: { message: 'Unauthorized Alice' } }]))).kind).toBe('token_expired');

    for (const code of [40001, 40002]) {
      const e = await rejection(read([{ body: { code, message: 'Permission denied for Alice' } }]));
      expect([e.kind, e.code]).toEqual(['permission', String(code)]);
      expect(e.message).not.toContain('Alice');
    }
    expect((await rejection(read([{ status: 403, body: { message: 'Forbidden Alice' } }]))).kind).toBe('permission');

    for (const code of [40100, 51021]) {
      const rateByCode = await rejection(read([{ body: { code, message: 'Too many requests for Alice' } }]));
      expect([rateByCode.kind, rateByCode.code, rateByCode.retryAt?.toISOString()]).toEqual(['rate_limited', String(code), '2026-11-10T08:10:00.000Z']);
      expect(rateByCode.message).not.toContain('Alice');
    }

    const rateByHeader = await rejection(read([{ status: 429, headers: { 'retry-after': '120' }, body: { code: 51021, message: 'Slow down' } }]));
    expect([rateByHeader.kind, rateByHeader.code, rateByHeader.retryAt?.toISOString()]).toEqual(['rate_limited', '51021', '2026-11-10T08:02:00.000Z']);

    expect((await rejection(read([{ status: 503, body: { message: 'Upstream down' } }]))).kind).toBe('transient');
    expect((await rejection(read([{ body: { code: 50000, message: 'Internal server error' } }]))).kind).toBe('transient');
    expect((await rejection(read([{ status: 200, raw: '<html>502</html>' }]))).code).toBe('BAD_RESPONSE');
    expect((await rejection(read([{ body: { code: 40005, message: 'Invalid field' } }]))).kind).toBe('bad_request');
    expect((await rejection(read([Object.assign(new Error('aborted'), { name: 'AbortError' })]))).code).toBe('NETWORK');
  });

  it('formats decimal spend strictly from strings via Decimal and rejects JS numbers and invalid values', () => {
    expect(tiktokDecimalOf('0', 6)).toBe('0');
    expect(tiktokDecimalOf('0.00', 6)).toBe('0');
    expect(tiktokDecimalOf('12.50', 6)).toBe('12.5');
    expect(tiktokDecimalOf('0.1234565', 6)).toBe('0.123457');
    expect(tiktokDecimalOf('9007199254740993', 6)).toBe('9007199254740993');
    expect(tiktokDecimalOf('123456789012345', 4, 15)).toBe('123456789012345');
    expect(tiktokDecimalOf('1234567890123456', 4, 15)).toBeNull();
    for (const bad of [12.34, 0, '-1', '-0.01', 'abc', '', null, undefined, Number.NaN, -5, {}]) {
      expect(tiktokDecimalOf(bad, 6), String(bad)).toBeNull();
    }
  });
});

describe('what the TikTok Ads adapter can reach and do at all', () => {
  const source = readFileSync(new URL('../src/tiktok.ts', import.meta.url), 'utf8');

  it('reaches business-api.tiktok.com over HTTPS only, rejects other hosts/protocols/credentials, and follows no redirects', async () => {
    expect(TIKTOK_ADS_HOSTS).toEqual(['business-api.tiktok.com']);
    const { fetch, calls } = recorded([{ body: { code: 0 } }]);
    const guarded = tiktokHostsOnly(fetch);
    for (const url of [
      'https://evil.example/x',
      'http://business-api.tiktok.com/open_api/v1.3/advertiser/info/',
      'https://user:pass@business-api.tiktok.com/open_api/v1.3/advertiser/info/',
      'https://business-api.tiktok.com.evil.example/x',
      'https://business-api.tiktok.com:8443/open_api/v1.3/advertiser/info/',
      'not a url',
    ]) {
      await expect(guarded(url), url).rejects.toMatchObject({ kind: 'unknown', code: 'HOST_NOT_ALLOWED' });
    }
    expect(calls).toHaveLength(0);
    await guarded('https://business-api.tiktok.com/open_api/v1.3/advertiser/info/');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.redirect).toBe('manual');
  });

  it('pins v1.3 and names only read-only endpoints plus oauth2/access_token/', () => {
    expect(TIKTOK_ADS_API_VERSION).toBe('v1.3');
    const requests = [...source.matchAll(/this\.fetch\(\s*([^,]+),\s*\{\s*method: '([A-Z]+)'/g)].map((m) => [m[2], m[1]]);
    expect(requests).toEqual([
      ['GET', '`https://business-api.tiktok.com/open_api/${this.version}/advertiser/info/?${params.toString()}`'],
      ['GET', '`https://business-api.tiktok.com/open_api/${this.version}/report/integrated/get/?${params.toString()}`'],
      ['GET', '`https://business-api.tiktok.com/open_api/${this.version}/campaign/get/?${params.toString()}`'],
      ['POST', '`https://business-api.tiktok.com/open_api/${this.version}/oauth2/access_token/`'],
    ]);
    expect(source).not.toMatch(/'(PUT|PATCH|DELETE)'|campaign\/create|campaign\/update|adgroup|ad\/create|ad\/update/);
  });

  it('registers tiktok_ads in AD_PLATFORM_PROVIDERS and adPlatforms()', () => {
    expect(AD_PLATFORM_PROVIDERS).toContain('tiktok_ads');
    expect(isAdPlatformProvider('tiktok_ads')).toBe(true);
    expect(Object.keys(adPlatforms({ sandbox: false, tiktok: APP }))).toEqual(['tiktok_ads']);
    expect(Object.keys(adPlatforms({ sandbox: true, tiktok: true }))).toEqual(['sandbox_ads', 'tiktok_ads']);
  });
});
