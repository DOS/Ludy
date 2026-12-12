// SPDX-License-Identifier: AGPL-3.0-only
// TikTok Ads write connection, PAUSED campaign writer, activator, state reader, and manager (ADR-0043 amendment #8074,
// issue #8084, slice W6b) tested against recorded Marketing API v1.3 responses and source-level safety pins.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AD_PLATFORM_PROVIDERS,
  AdPlatformError,
  TIKTOK_WRITE_PROVIDER,
  TIKTOK_WRITE_SCOPES,
  TikTokAdWriter,
  TikTokWriteConnector,
  adManagers,
  adMediaAssetName,
  fromTikTokBudgetAmount,
  isAdPlatformProvider,
  tiktokBudgetAmount,
  toTikTokUtcTime,
} from '../src/index.ts';
import { TikTokAdActivator, tiktokStatusOf } from '../src/tiktok-activate.ts';
import { TikTokAdManager } from '../src/tiktok-manage.ts';
import { TikTokAdStateReader, tiktokReasonOf } from '../src/tiktok-state.ts';

const NOW = new Date('2026-12-11T08:00:00Z');
const APP = { appId: '7123456789012345678', appSecret: 'tiktok-write-secret' };
const ADV_ID = '7000111222333';
const SECRET = JSON.stringify({ accessToken: 'tt-write-token-1', advertiserId: ADV_ID });
const ACCOUNT = { externalAccountId: ADV_ID, currency: 'VND' };
const TAG = 'ludy:0123456789';
const REDIRECT_URI = 'https://ludy.example.test/channels/oauth/tiktokwrite_ads/callback';

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | FormData | null;
  redirect: string | undefined;
}

type Answer = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> } | Error;

function recorded(answers: Answer[]): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fetch: Fetch = async (input, init) => {
    const rawBody = init?.body;
    const body = typeof rawBody === 'string' ? rawBody : rawBody instanceof FormData ? rawBody : null;
    calls.push({
      method: init?.method ?? 'GET',
      url: new URL(input),
      headers: Object.fromEntries(new Headers(init?.headers)),
      body,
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

const ok = (data: unknown = {}) => ({ body: { code: 0, message: 'OK', data } });
const apiError = (code: number, status = 200, headers?: Record<string, string>) => ({
  status,
  ...(headers ? { headers } : {}),
  body: { code, message: 'Raw TikTok error text that must never leak', data: {} },
});

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdPlatformError);
  return error as AdPlatformError;
};

const syncError = (fn: () => unknown): AdPlatformError => {
  let caught: unknown;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AdPlatformError);
  return caught as AdPlatformError;
};

describe('TikTokWriteConnector (tiktokwrite_ads)', () => {
  it('builds the Business Portal authorize URL and stays outside AD_PLATFORM_PROVIDERS', () => {
    const c = new TikTokWriteConnector(APP);
    expect([c.provider, TIKTOK_WRITE_PROVIDER, c.pkce]).toEqual(['tiktokwrite_ads', 'tiktokwrite_ads', false]);
    expect(isAdPlatformProvider(TIKTOK_WRITE_PROVIDER)).toBe(false);
    expect(AD_PLATFORM_PROVIDERS).not.toContain(TIKTOK_WRITE_PROVIDER);
    const url = new URL(c.authorizeUrl({ state: 'st-1', redirectUri: REDIRECT_URI, codeChallenge: null }));
    expect(url.origin + url.pathname).toBe('https://business-api.tiktok.com/portal/auth');
    expect(url.searchParams.get('app_id')).toBe(APP.appId);
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
  });

  it('exchanges auth_code, lists advertisers, and seals accessToken + advertiserId + grantedByHash per account', async () => {
    const { fetch, calls } = recorded([
      ok({
        access_token: 'tt-write-tok',
        advertiser_ids: [ADV_ID, '7000111222334'],
        scope: ['reporting', 'campaign.management'],
      }),
      ok({
        list: [
          { advertiser_id: ADV_ID, name: 'Shop A', currency: 'VND', timezone: 'UTC+07:00', display_timezone: 'Asia/Ho_Chi_Minh', status: 'STATUS_ENABLE' },
          { advertiser_id: '7000111222334', name: 'Shop B', currency: 'USD', timezone: 'UTC-08:00', display_timezone: 'America/Los_Angeles', status: 'STATUS_ENABLE' },
        ],
      }),
    ]);
    const c = new TikTokWriteConnector(APP, { fetch });
    const connected = await c.exchange({ code: 'auth-code-xyz', redirectUri: REDIRECT_URI, codeVerifier: null });
    const expectedGrantHash = createHmac('sha256', APP.appSecret).update('tiktokwrite_ads:grant:tt-write-tok').digest('hex');
    expect(connected).toHaveLength(2);
    expect(connected[0]).toEqual({
      provider: 'tiktokwrite_ads',
      externalAccountId: ADV_ID,
      displayName: 'Shop A',
      scopes: ['campaign.management', 'reporting'],
      expiresAt: null,
      secret: JSON.stringify({ accessToken: 'tt-write-tok', advertiserId: ADV_ID }),
      grantedByHash: expectedGrantHash,
    });
    expect(connected[1]?.secret).toBe(JSON.stringify({ accessToken: 'tt-write-tok', advertiserId: '7000111222334' }));
    expect(connected[1]?.grantedByHash).toBe(expectedGrantHash);
    expect(expectedGrantHash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url.pathname).toBe('/open_api/v1.3/oauth2/access_token/');
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ app_id: APP.appId, secret: APP.appSecret, auth_code: 'auth-code-xyz' });
    expect(calls[1]?.method).toBe('GET');
    expect(calls[1]?.url.pathname).toBe('/open_api/v1.3/advertiser/info/');
    expect(calls[1]?.headers['access-token']).toBe('tt-write-tok');
    expect(calls[0]?.redirect).toBe('manual');
  });

  it('rejects invalid credentials and maps invalid_grant errors cleanly', async () => {
    expect(() => new TikTokWriteConnector({ appId: 'bad id!', appSecret: 'sec' })).toThrow('invalid TikTok Ads write app id');
    expect(() => new TikTokWriteConnector({ appId: APP.appId, appSecret: '' })).toThrow('missing TikTok Ads write app secret');
    const { fetch } = recorded([apiError(40110)]);
    const c = new TikTokWriteConnector(APP, { fetch });
    await expect(c.exchange({ code: 'expired-code', redirectUri: REDIRECT_URI, codeVerifier: null })).rejects.toMatchObject({
      name: ConnectorError.name,
      kind: 'invalid_grant',
      code: '40110',
    });
  });
});

describe('TikTok Decimal budget and UTC time helpers', () => {
  it('converts budgets strictly via Decimal and refuses fractions for zero-decimal currencies', () => {
    expect(tiktokBudgetAmount('500000', 'VND')).toBe('500000');
    expect(tiktokBudgetAmount('500000.00', 'VND')).toBe('500000');
    expect(tiktokBudgetAmount('50', 'USD')).toBe('50.00');
    expect(tiktokBudgetAmount('19.99', 'USD')).toBe('19.99');
    expect(tiktokBudgetAmount('9999999999999.99', 'USD')).toBe('9999999999999.99');
    expect(fromTikTokBudgetAmount('500000', 'VND')).toBe('500000');
    expect(fromTikTokBudgetAmount('50.00', 'USD')).toBe('50');
    expect(fromTikTokBudgetAmount('19.95', 'USD')).toBe('19.95');
    for (const [amount, currency, code] of [
      ['100.5', 'VND', 'BUDGET_FRACTION'],
      ['10.01', 'JPY', 'BUDGET_FRACTION'],
      ['0', 'USD', 'BUDGET_INVALID'],
      ['0.00', 'VND', 'BUDGET_INVALID'],
      ['-50', 'USD', 'BUDGET_INVALID'],
      ['10.123', 'USD', 'BUDGET_INVALID'],
      ['100', 'CHF', 'CURRENCY_UNSUPPORTED'],
      ['100', '__proto__', 'CURRENCY_UNSUPPORTED'],
    ] as const) {
      expect(syncError(() => tiktokBudgetAmount(amount, currency))).toMatchObject({ kind: 'bad_request', code });
    }
  });

  it('converts ISO timestamps with offset to TikTok UTC format and rejects impossible calendar dates', () => {
    expect(toTikTokUtcTime('2026-12-11T07:00:00+0700')).toBe('2026-12-11 00:00:00');
    expect(toTikTokUtcTime('2026-12-11T07:00:00+07:00')).toBe('2026-12-11 00:00:00');
    expect(toTikTokUtcTime('2026-12-11T00:00:00Z')).toBe('2026-12-11 00:00:00');
    for (const bad of ['2026-12-11 00:00:00', '2026-02-30T00:00:00Z', '2026-04-31T00:00:00+0700', '2026-12-11T25:00:00Z', '2026-12-11T00:00:00+2500']) {
      expect(syncError(() => toTikTokUtcTime(bad)), bad).toMatchObject({ kind: 'bad_request', code: 'TIME_INVALID' });
    }
  });
});

describe('TikTokAdWriter (PAUSED / DISABLE only)', () => {
  it('verifies advertiser reachability, status, currency match, and fails closed on account mismatch or missing advertiserId', async () => {
    const { fetch, calls } = recorded([
      ok({ list: [{ advertiser_id: ADV_ID, currency: 'VND', status: 'STATUS_ENABLE' }] }),
      ok({ list: [{ advertiser_id: ADV_ID, currency: 'USD', status: 'STATUS_ENABLE' }] }),
      ok({ list: [{ advertiser_id: ADV_ID, currency: 'VND', status: 'STATUS_DISABLE' }] }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await w.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: true, scopes: [...TIKTOK_WRITE_SCOPES] });
    expect((await rejection(w.verify(SECRET, ACCOUNT))).code).toBe('CURRENCY_MISMATCH');
    expect(await w.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: false, scopes: [...TIKTOK_WRITE_SCOPES] });
    expect((await rejection(w.verify(SECRET, { externalAccountId: '7999999999999', currency: 'VND' }))).code).toBe('ACCOUNT_MISMATCH');
    expect((await rejection(w.verify(JSON.stringify({ accessToken: 'only-token' }), ACCOUNT))).code).toBe('BAD_SECRET');
    expect(calls).toHaveLength(3);
  });

  it('revokes tokens via oauth2/revoke_token/ and treats 40105 as already_invalid', async () => {
    const { fetch, calls } = recorded([ok(), apiError(40105), apiError(40102)]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await w.revokeToken(SECRET)).toEqual({ how: 'revoked' });
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ app_id: APP.appId, secret: APP.appSecret, access_token: 'tt-write-token-1' });
    expect(await w.revokeToken(SECRET)).toEqual({ how: 'already_invalid' });
    expect((await rejection(w.revokeToken(SECRET))).kind).toBe('token_expired');

    const unconfigured = new TikTokAdWriter({ fetch });
    expect((await rejection(unconfigured.revokeToken(SECRET))).code).toBe('APP_CREDENTIALS_MISSING');
  });

  it('creates campaign, adgroup (resolving country IDs + combining regions), creative (with zero-copy media upload), and full creatives[] ad all with DISABLE', async () => {
    const imageBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const assetName = adMediaAssetName(TAG, 'a'.repeat(64), 'image/jpeg');
    const { fetch, calls } = recorded([
      ok({ campaign_id: '1001' }),
      // tool/region/ for resolving country VN -> numeric location_id 1562822
      ok({
        region_info: [
          { location_id: '1562822', country_code: 'VN', name: 'Vietnam', level: 'COUNTRY' },
          { location_id: '1566083', country_code: 'VN', name: 'Ho Chi Minh', level: 'PROVINCE' },
        ],
      }),
      ok({ adgroup_id: '2001' }),
      ok({ list: [] }),
      ok({ image_id: 'img_abc123' }),
      ok({ creative_portfolio_id: '3001' }),
      // creative/portfolio/get/ hydrated by createAd
      ok({
        creative_portfolio_id: '3001',
        creative_content: [
          {
            title: 'Sale',
            ad_text: 'Buy now',
            landing_page_url: 'https://shop.example.com/offer',
            call_to_action: 'SHOP_NOW',
            ad_format: 'SINGLE_IMAGE',
            image_ids: ['img_abc123'],
          },
        ],
      }),
      ok({ ad_ids: ['4001'] }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });

    const campaign = await w.createCampaign(SECRET, ACCOUNT, { name: `Camp ${TAG}`, objective: 'traffic' });
    expect(campaign).toEqual({ id: '1001' });
    expect(JSON.parse(calls[0]?.body as string)).toMatchObject({
      advertiser_id: ADV_ID,
      campaign_name: `Camp ${TAG}`,
      objective_type: 'TRAFFIC',
      operation_status: 'DISABLE',
    });

    const adSet = await w.createAdSet(SECRET, ACCOUNT, {
      name: `Set ${TAG}`,
      campaignId: '1001',
      objective: 'traffic',
      dailyBudget: '500000',
      startTime: '2026-12-12T00:00:00+0700',
      endTime: '2026-12-19T00:00:00+0700',
      targeting: { countries: ['VN'], regions: [{ key: '1566083', name: 'Ho Chi Minh' }], ageMin: 18, ageMax: 34, gender: 'female', interests: [{ id: '991', name: 'Coffee' }] },
      pageId: '',
    });
    expect(adSet).toEqual({ id: '2001' });
    expect(calls[1]?.url.pathname).toBe('/open_api/v1.3/tool/region/');
    const adGroupBody = JSON.parse(calls[2]?.body as string);
    expect(adGroupBody).toMatchObject({
      advertiser_id: ADV_ID,
      campaign_id: '1001',
      budget: '500000',
      schedule_start_time: '2026-12-11 17:00:00',
      schedule_end_time: '2026-12-18 17:00:00',
      location_ids: ['1562822', '1566083'],
      gender: 'GENDER_FEMALE',
      age_groups: ['AGE_18_24', 'AGE_25_34'],
      interest_keyword_ids: ['991'],
      operation_status: 'DISABLE',
    });
    expect(typeof adGroupBody.budget).toBe('string');

    const creative = await w.createCreative(SECRET, ACCOUNT, {
      name: `Creative ${TAG}`,
      pageId: '',
      linkUrl: 'https://shop.example.com/offer',
      headline: 'Sale',
      primaryText: 'Buy now',
      callToAction: 'shop_now',
      media: { name: assetName, contentType: 'image/jpeg', bytes: imageBytes },
    });
    expect(creative).toEqual({ id: '3001' });
    expect(calls[3]?.url.pathname).toBe('/open_api/v1.3/file/image/ad/search/');
    expect(calls[4]?.url.pathname).toBe('/open_api/v1.3/file/image/ad/upload/');
    const uploadBody = calls[4]?.body;
    expect(uploadBody).toBeInstanceOf(FormData);
    expect(uploadBody instanceof FormData ? uploadBody.get('file_name') : null).toBe(assetName);
    expect(JSON.parse(calls[5]?.body as string)).toMatchObject({
      advertiser_id: ADV_ID,
      creative_portfolio_name: `Creative ${TAG}`,
      creative_content: [
        {
          title: 'Sale',
          ad_text: 'Buy now',
          landing_page_url: 'https://shop.example.com/offer',
          call_to_action: 'SHOP_NOW',
          ad_format: 'SINGLE_IMAGE',
          image_ids: ['img_abc123'],
        },
      ],
    });

    const ad = await w.createAd(SECRET, ACCOUNT, { name: `Ad ${TAG}`, adSetId: '2001', creativeId: '3001' });
    expect(ad).toEqual({ id: '4001' });
    expect(calls[6]?.url.pathname).toBe('/open_api/v1.3/creative/portfolio/get/');
    expect(JSON.parse(calls[7]?.body as string)).toMatchObject({
      advertiser_id: ADV_ID,
      adgroup_id: '2001',
      operation_status: 'DISABLE',
      creatives: [
        {
          ad_name: `Ad ${TAG}`,
          ad_format: 'SINGLE_IMAGE',
          ad_text: 'Buy now',
          landing_page_url: 'https://shop.example.com/offer',
          call_to_action: 'SHOP_NOW',
          creative_portfolio_id: '3001',
          image_ids: ['img_abc123'],
          operation_status: 'DISABLE',
        },
      ],
    });
  });

  it('refuses unknown countries, empty targeting, inverted schedule, blank creative copy, and incomplete hydrated creative', async () => {
    const { fetch } = recorded([
      ok({ region_info: [{ location_id: '1562822', country_code: 'US', name: 'United States', level: 'COUNTRY' }] }),
      ok({ creative_portfolio_id: '3009', creative_content: [{ title: 'Only title' }] }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    const baseAdSet = {
      name: `Set ${TAG}`,
      campaignId: '1001',
      objective: 'traffic' as const,
      dailyBudget: '500000',
      startTime: '2026-12-12T00:00:00+0700',
      endTime: '2026-12-19T00:00:00+0700',
      pageId: '',
    };
    expect((await rejection(w.createAdSet(SECRET, ACCOUNT, { ...baseAdSet, startTime: '2026-12-19T00:00:00+0700', endTime: '2026-12-12T00:00:00+0700', targeting: { countries: ['VN'], regions: [], ageMin: 18, ageMax: 34, gender: 'all', interests: [] } }))).code).toBe('TIME_INVALID');
    expect((await rejection(w.createAdSet(SECRET, ACCOUNT, { ...baseAdSet, targeting: { countries: [], regions: [], ageMin: 18, ageMax: 34, gender: 'all', interests: [] } }))).code).toBe('TARGETING_REQUIRED');
    expect((await rejection(w.createAdSet(SECRET, ACCOUNT, { ...baseAdSet, targeting: { countries: [], regions: [{ key: 'bad-key', name: 'X' }], ageMin: 18, ageMax: 34, gender: 'all', interests: [] } }))).code).toBe('BAD_TARGETING_REGION');
    expect((await rejection(w.createAdSet(SECRET, ACCOUNT, { ...baseAdSet, targeting: { countries: ['VN'], regions: [], ageMin: 18, ageMax: 34, gender: 'all', interests: [] } }))).code).toBe('TARGETING_COUNTRY_UNKNOWN');
    expect((await rejection(w.createCreative(SECRET, ACCOUNT, { name: `Cr ${TAG}`, pageId: '', linkUrl: 'https://shop.example.com', headline: '   ', primaryText: 'ok', callToAction: 'learn_more' }))).code).toBe('BAD_CREATIVE_COPY');
    expect((await rejection(w.createAd(SECRET, ACCOUNT, { name: `Ad ${TAG}`, adSetId: '2001', creativeId: '3009' }))).code).toBe('CREATIVE_INCOMPLETE');
  });

  it('handles array data response from file/video/ad/upload/ and reuses already-uploaded video by name', async () => {
    const videoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const assetName = adMediaAssetName(TAG, 'b'.repeat(64), 'video/mp4');
    const { fetch, calls } = recorded([
      // First call: search returns empty, upload returns TikTok v1.3 array shape `data: [{ video_id }]`
      ok({ list: [] }),
      ok([{ video_id: 'vid_arr_1' }]),
      ok({ creative_portfolio_id: '3002' }),
      // Second call: search finds existing video by name and skips upload
      ok({ list: [{ video_id: 'vid_reused_1', file_name: assetName }] }),
      ok({ creative_portfolio_id: '3003' }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    const uploaded = await w.createCreative(SECRET, ACCOUNT, {
      name: `Creative ${TAG}`,
      pageId: '',
      linkUrl: 'https://shop.example.com/video',
      headline: 'Clip',
      primaryText: 'Watch',
      callToAction: 'learn_more',
      media: { name: assetName, contentType: 'video/mp4', bytes: videoBytes },
    });
    expect(uploaded).toEqual({ id: '3002' });
    expect(calls[1]?.url.pathname).toBe('/open_api/v1.3/file/video/ad/upload/');
    expect(JSON.parse(calls[2]?.body as string).creative_content[0]).toMatchObject({ ad_format: 'SINGLE_VIDEO', video_id: 'vid_arr_1' });

    const reused = await w.createCreative(SECRET, ACCOUNT, {
      name: `Creative 2 ${TAG}`,
      pageId: '',
      linkUrl: 'https://shop.example.com/video',
      headline: 'Clip 2',
      primaryText: 'Watch again',
      callToAction: 'learn_more',
      media: { name: assetName, contentType: 'video/mp4', bytes: videoBytes },
    });
    expect(reused).toEqual({ id: '3003' });
    expect(calls).toHaveLength(5);
    expect(JSON.parse(calls[4]?.body as string).creative_content[0].video_id).toBe('vid_reused_1');
  });

  it('resolves sub-country regions (excluding COUNTRY rows) and interests via read-only GETs', async () => {
    const { fetch, calls } = recorded([
      ok({
        region_info: [
          { location_id: '1880251', country_code: 'SG', name: 'Singapore', level: 'COUNTRY' },
          { location_id: '1566083', country_code: 'VN', name: 'Ho Chi Minh', level: 'PROVINCE' },
          { location_id: '1', country_code: 'VN', name: 'Dup', level: 'PROVINCE' },
          { location_id: '2', country_code: 'VN', name: 'Dup', level: 'CITY' },
        ],
      }),
      ok({ recommended_keywords: [{ keyword_id: '9001', keyword: 'Coffee' }] }),
      ok({ recommended_keywords: [] }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    const res = await w.resolveTargeting(SECRET, {
      regions: [
        { country: 'VN', name: 'Ho Chi Minh' },
        { country: 'SG', name: 'Singapore' },
        { country: 'VN', name: 'Dup' },
        { country: 'VN', name: 'Nowhere' },
      ],
      interests: ['Coffee', 'Mystery'],
    });
    expect(res).toEqual({
      regions: [{ country: 'VN', name: 'Ho Chi Minh', key: '1566083' }],
      interests: [{ name: 'Coffee', id: '9001' }],
      unknown: ['Singapore (SG)', 'Dup (VN)', 'Nowhere (VN)', 'Mystery'],
    });
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
  });

  it('finds objects by tag with STATUS_ALL (and filtered creative list) and fails closed with PAGED_ANSWER when total_page > 1', async () => {
    const { fetch, calls } = recorded([
      ok({ list: [{ campaign_id: '1001', campaign_name: `Plan ${TAG}` }, { campaign_id: '1002', campaign_name: 'Other' }], page_info: { total_page: 1 } }),
      ok({ list: [{ adgroup_id: '2001', adgroup_name: `Set ${TAG}` }], page_info: { total_page: 1 } }),
      ok({ list: [{ creative_portfolio_id: '3001', creative_portfolio_name: `Cr ${TAG}` }], page_info: { total_page: 1 } }),
      ok({ list: [{ ad_id: '4001', ad_name: `Ad ${TAG}` }], page_info: { total_page: 2 } }),
    ]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await w.findByTag(SECRET, ACCOUNT, 'campaign', TAG)).toEqual([{ id: '1001', name: `Plan ${TAG}` }]);
    expect(await w.findByTag(SECRET, ACCOUNT, 'ad_set', TAG)).toEqual([{ id: '2001', name: `Set ${TAG}` }]);
    expect(await w.findByTag(SECRET, ACCOUNT, 'creative', TAG)).toEqual([{ id: '3001', name: `Cr ${TAG}` }]);
    expect((await rejection(w.findByTag(SECRET, ACCOUNT, 'ad', TAG))).code).toBe('PAGED_ANSWER');
    expect(calls.map((c) => c.url.pathname)).toEqual([
      '/open_api/v1.3/campaign/get/',
      '/open_api/v1.3/adgroup/get/',
      '/open_api/v1.3/creative/portfolio/list/',
      '/open_api/v1.3/ad/get/',
    ]);
    expect(JSON.parse(calls[0]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ campaign_name: TAG, primary_status: 'STATUS_ALL' });
    expect(JSON.parse(calls[1]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ adgroup_name: TAG, primary_status: 'STATUS_ALL' });
    expect(JSON.parse(calls[2]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ creative_portfolio_name: TAG });
    expect(JSON.parse(calls[3]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ ad_name: TAG, primary_status: 'STATUS_ALL' });
  });

  it('setStatus sends only DISABLE or DELETE and refuses any other status before a request', async () => {
    const { fetch, calls } = recorded([ok(), ok()]);
    const w = new TikTokAdWriter({ ...APP, fetch, now: () => NOW });
    await w.setStatus(SECRET, { level: 'campaign', id: '1001' }, 'paused');
    await w.setStatus(SECRET, { level: 'ad', id: '4001' }, 'archived');
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ advertiser_id: ADV_ID, campaign_ids: ['1001'], operation_status: 'DISABLE' });
    expect(JSON.parse(calls[1]?.body as string)).toEqual({ advertiser_id: ADV_ID, ad_ids: ['4001'], operation_status: 'DELETE' });
    expect((await rejection(w.setStatus(SECRET, { level: 'ad', id: '4001' }, 'active' as never))).code).toBe('STATUS_REFUSED');
    expect((await rejection(w.setStatus(SECRET, { level: 'creative', id: '3001' }, 'paused'))).code).toBe('LEVEL_NOT_SUPPORTED');
    expect(calls).toHaveLength(2);
  });

  it('contains no activation words or enable statuses in tiktok-write.ts source', () => {
    const src = readFileSync(new URL('../src/tiktok-write.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
      .join('\n');
    expect(src).not.toMatch(/\bACTIVE\b/);
    expect(src).not.toMatch(/['"`]active['"`]/);
    expect(src).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    expect(src).not.toMatch(/configured_?status|configuredStatus/);
    expect(src).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE)'/);
  });
});

describe('TikTokAdActivator', () => {
  it('activates objects with ENABLE and reads status back via GET with STATUS_ALL', async () => {
    const { fetch, calls } = recorded([
      ok(),
      ok({ list: [{ campaign_id: '1001', operation_status: 'ENABLE' }] }),
      ok({ list: [{ adgroup_id: '2001', operation_status: 'DISABLE' }] }),
      ok({ list: [{ ad_id: '4001', operation_status: 'DELETE' }] }),
      ok({ list: [] }),
    ]);
    const a = new TikTokAdActivator({ fetch, now: () => NOW });
    await a.activate(SECRET, { level: 'campaign', id: '1001' });
    expect(calls[0]?.url.pathname).toBe('/open_api/v1.3/campaign/status/update/');
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ advertiser_id: ADV_ID, campaign_ids: ['1001'], operation_status: 'ENABLE' });
    expect(await a.readStatus(SECRET, { level: 'campaign', id: '1001' })).toEqual({ status: 'active' });
    expect(JSON.parse(calls[1]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ campaign_ids: ['1001'], primary_status: 'STATUS_ALL' });
    expect(await a.readStatus(SECRET, { level: 'ad_set', id: '2001' })).toEqual({ status: 'paused' });
    expect(await a.readStatus(SECRET, { level: 'ad', id: '4001' })).toEqual({ status: 'archived' });
    expect(await a.readStatus(SECRET, { level: 'ad', id: '4002' })).toEqual({ status: 'other' });
    expect(tiktokStatusOf('UNKNOWN')).toBe('other');
  });
});

describe('TikTokAdStateReader', () => {
  it('reads delivery and audit states via GET only and strips raw platform text', async () => {
    const { fetch, calls } = recorded([
      ok({ list: [{ ad_id: '4001', secondary_status: 'AD_STATUS_AUDIT' }] }),
      ok({ list: [{ ad_id: '4002', secondary_status: 'AD_STATUS_AUDIT_DENY', reject_code: 9012, reject_reason: 'Tainted sentence' }] }),
      ok({ list: [{ adgroup_id: '2001', secondary_status: 'ADGROUP_STATUS_DISABLE' }] }),
      ok({ list: [{ campaign_id: '1001', secondary_status: 'STATUS_DELIVERY_OK' }] }),
      ok({ list: [] }),
    ]);
    const r = new TikTokAdStateReader({ fetch, now: () => NOW });
    expect(await r.readState(SECRET, { level: 'ad', id: '4001' })).toEqual({ status: 'PENDING_REVIEW', reason: 'in_review' });
    expect(await r.readState(SECRET, { level: 'ad', id: '4002' })).toEqual({ status: 'DISAPPROVED', reason: 'issue_9012' });
    expect(await r.readState(SECRET, { level: 'ad_set', id: '2001' })).toEqual({ status: 'PAUSED', reason: null });
    expect(await r.readState(SECRET, { level: 'campaign', id: '1001' })).toEqual({ status: 'STATUS_DELIVERY_OK', reason: null });
    expect(await r.readState(SECRET, { level: 'ad', id: '4099' })).toBeNull();
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    expect(tiktokReasonOf('DISAPPROVED', { secondary_status: 'AD_STATUS_AUDIT_DENY' })).toBe('feedback_ad_status_audit_deny');

    const controller = new AbortController();
    controller.abort();
    expect((await rejection(r.readState(SECRET, { level: 'ad', id: '4001' }, controller.signal))).code).toBe('TIMEOUT');
  });

  it('contains zero mutation verbs or endpoints in tiktok-state.ts source', () => {
    const src = readFileSync(new URL('../src/tiktok-state.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
      .join('\n');
    expect(src).not.toMatch(/'(POST|PUT|PATCH|DELETE)'|\b(PUT|PATCH|DELETE)\b|mutate|status\/update|\bACTIVE\b|review_feedback/);
  });
});

describe('TikTokAdManager', () => {
  it('delegates changeStatus strictly to writer.setStatus and activator.activate and builds frozen manager via adManagers', async () => {
    const setStatus = vi.fn(async () => undefined);
    const activate = vi.fn(async () => undefined);
    const readStatus = vi.fn(async () => ({ status: 'paused' as const }));
    const m = new TikTokAdManager({ writer: { setStatus }, activator: { activate, readStatus } });
    await m.changeStatus(SECRET, { level: 'campaign', id: '1001' }, 'active');
    await m.changeStatus(SECRET, { level: 'campaign', id: '1001' }, 'paused');
    await m.changeStatus(SECRET, { level: 'ad', id: '4001' }, 'archived');
    expect(activate).toHaveBeenCalledWith(SECRET, { level: 'campaign', id: '1001' });
    expect(setStatus).toHaveBeenNthCalledWith(1, SECRET, { level: 'campaign', id: '1001' }, 'paused');
    expect(setStatus).toHaveBeenNthCalledWith(2, SECRET, { level: 'ad', id: '4001' }, 'archived');

    const built = adManagers({ tiktok: APP });
    expect(Object.keys(built)).toEqual(['tiktokwrite_ads']);
    expect(Object.isFrozen(built)).toBe(true);
    expect(Object.isFrozen(built.tiktokwrite_ads)).toBe(true);
  });

  it('updates adgroup budget via Decimal, updates schedule_end_time in UTC, and reads objects back with STATUS_ALL', async () => {
    const { fetch, calls } = recorded([
      ok({ adgroup_id: '2001' }),
      ok({ adgroup_id: '2001' }),
      ok({ list: [{ adgroup_id: '2001', operation_status: 'ENABLE', budget: '750000', schedule_end_time: '2026-12-25 17:00:00' }] }),
    ]);
    const activator = { activate: vi.fn(async () => undefined), readStatus: vi.fn(async () => ({ status: 'paused' as const })) };
    const m = new TikTokAdManager({ writer: { setStatus: vi.fn(async () => undefined) }, activator, fetch, now: () => NOW });

    await m.setBudget(SECRET, { level: 'ad_set', id: '2001' }, ACCOUNT, '750000');
    expect(JSON.parse(calls[0]?.body as string)).toEqual({ advertiser_id: ADV_ID, adgroup_id: '2001', budget: '750000' });

    await m.setEndTime(SECRET, { level: 'ad_set', id: '2001' }, '2026-12-26T00:00:00+0700');
    expect(JSON.parse(calls[1]?.body as string)).toEqual({ advertiser_id: ADV_ID, adgroup_id: '2001', schedule_end_time: '2026-12-25 17:00:00' });

    expect(await m.read(SECRET, { level: 'ad_set', id: '2001' }, ACCOUNT)).toEqual({
      status: 'active',
      dailyBudget: '750000',
      endTime: '2026-12-25T17:00:00Z',
    });
    expect(JSON.parse(calls[2]?.url.searchParams.get('filtering') ?? '{}')).toEqual({ adgroup_ids: ['2001'], primary_status: 'STATUS_ALL' });
    expect(await m.read(SECRET, { level: 'campaign', id: '1001' }, ACCOUNT)).toEqual({
      status: 'paused',
      dailyBudget: null,
      endTime: null,
    });
    expect((await rejection(m.read(JSON.stringify({ accessToken: 'no-adv' }), { level: 'ad_set', id: '2001' }, ACCOUNT))).code).toBe('BAD_SECRET');
  });

  it('contains no raw status words in tiktok-manage.ts source', () => {
    const src = readFileSync(new URL('../src/tiktok-manage.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*'))
      .join('\n');
    expect(src).not.toMatch(/\b(ACTIVE|PAUSED|ARCHIVED)\b/);
    expect(src).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE|DISABLE|OPERATION_STATUS_DISABLE|REMOVED)'/);
    expect(src).toMatch(/this\.writer\.setStatus\(/);
    expect(src).toMatch(/this\.activator\.activate\(/);
  });
});
