// SPDX-License-Identifier: AGPL-3.0-only
// Google Ads write connector, PAUSED-only campaign writer, activator, read-only state reader, and
// manager tests (ADR-0043, #8082).
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AD_PLATFORM_PROVIDERS,
  AdPlatformError,
  GOOGLE_BUDGET_CURRENCIES,
  GOOGLE_WRITE_API_VERSION,
  GOOGLE_WRITE_PROVIDER,
  GOOGLE_WRITE_SCOPES,
  GoogleAdWriter,
  GoogleWriteConnector,
  googleAmountToMicros,
  googleHostsOnly,
  googleMicrosToAmount,
  isAdPlatformProvider,
} from '../src/index.ts';
import { GoogleAdActivator } from '../src/google-activate.ts';
import { GoogleAdManager } from '../src/google-manage.ts';
import { GoogleAdStateReader } from '../src/google-state.ts';

const NOW = new Date('2026-12-11T09:00:00Z');
const APP = {
  clientId: '123456789012-writeclient012345.apps.googleusercontent.com',
  clientSecret: 'write-client-secret',
  developerToken: 'dev-token-123456',
};
const CUSTOMER_ID = '1234567890';
const SECRET = JSON.stringify({ refreshToken: 'refresh-write-1', customerId: CUSTOMER_ID });
const ACCOUNT = { externalAccountId: CUSTOMER_ID, currency: 'VND' };
const REDIRECT_URI = 'https://ludy.example.test/channels/oauth/googlewrite_ads/callback';
const TAG = 'ludy:0123456789';

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | null;
  redirect: string | undefined;
}

type Answer = { status?: number; body?: unknown; raw?: string } | Error;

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
    return new Response(text, { status: next.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls };
}

const TOKEN = { body: { access_token: 'access-write-1', expires_in: 3599, token_type: 'Bearer' } };
const customerRow = (over: Record<string, unknown> = {}) => ({
  body: [
    {
      results: [
        {
          customer: {
            id: CUSTOMER_ID,
            descriptiveName: 'Shop Google Ads',
            currencyCode: 'VND',
            timeZone: 'Asia/Ho_Chi_Minh',
            manager: false,
            status: 'ENABLED',
            ...over,
          },
        },
      ],
    },
  ],
});

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AdPlatformError);
  return error as AdPlatformError;
};

describe('GoogleWriteConnector (googlewrite_ads)', () => {
  const grant = {
    body: {
      access_token: 'access-write-1',
      refresh_token: 'refresh-write-1',
      scope: 'https://www.googleapis.com/auth/adwords',
      expires_in: 3599,
    },
  };

  it('builds the OAuth consent URL with adwords scope, offline access, consent prompt, and PKCE', () => {
    const connector = new GoogleWriteConnector(APP, { fetch: recorded([]).fetch, now: () => NOW });
    expect(connector.provider).toBe('googlewrite_ads');
    expect(GOOGLE_WRITE_PROVIDER).toBe('googlewrite_ads');
    expect(connector.pkce).toBe(true);
    expect(AD_PLATFORM_PROVIDERS).not.toContain('googlewrite_ads');
    expect(isAdPlatformProvider('googlewrite_ads')).toBe(false);
    const url = new URL(connector.authorizeUrl({ state: 'st-1', redirectUri: REDIRECT_URI, codeChallenge: 'ch-1' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: APP.clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope: GOOGLE_WRITE_SCOPES[0],
      state: 'st-1',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      code_challenge: 'ch-1',
      code_challenge_method: 'S256',
    });
  });

  it('exchanges the code, sends developer-token on v26.1, filters out manager accounts, and seals customerId with refreshToken', async () => {
    const { fetch, calls } = recorded([
      grant,
      { body: { resourceNames: ['customers/1234567890', 'customers/9999999999'] } },
      customerRow({ id: '1234567890', descriptiveName: 'Main Store' }),
      customerRow({ id: '9999999999', manager: true }),
    ]);
    const connector = new GoogleWriteConnector(APP, { fetch, now: () => NOW });
    const accounts = await connector.exchange({ code: 'code-1', redirectUri: REDIRECT_URI, codeVerifier: 'ver-1' });
    expect(accounts).toEqual([
      {
        provider: 'googlewrite_ads',
        externalAccountId: '1234567890',
        displayName: 'Main Store',
        scopes: ['https://www.googleapis.com/auth/adwords'],
        expiresAt: null,
        secret: JSON.stringify({ refreshToken: 'refresh-write-1', customerId: '1234567890' }),
      },
    ]);
    expect(calls[1]?.url.pathname).toBe(`/${GOOGLE_WRITE_API_VERSION}/customers:listAccessibleCustomers`);
    expect(calls[1]?.headers['developer-token']).toBe(APP.developerToken);
    expect(calls[2]?.url.pathname).toBe(`/${GOOGLE_WRITE_API_VERSION}/customers/1234567890/googleAds:searchStream`);
    expect(calls[2]?.headers['developer-token']).toBe(APP.developerToken);
  });

  it('refuses manager-only grants and missing adwords scope', async () => {
    const managerOnly = recorded([
      grant,
      { body: { resourceNames: ['customers/9999999999'] } },
      customerRow({ id: '9999999999', manager: true }),
    ]);
    const c1 = new GoogleWriteConnector(APP, { fetch: managerOnly.fetch, now: () => NOW });
    await expect(c1.exchange({ code: 'c', redirectUri: REDIRECT_URI })).rejects.toMatchObject({
      kind: 'denied',
      code: 'MANAGER_ACCOUNT_UNSUPPORTED',
    });

    const missingScope = recorded([{ body: { access_token: 'a', refresh_token: 'r', scope: 'openid' } }]);
    const c2 = new GoogleWriteConnector(APP, { fetch: missingScope.fetch, now: () => NOW });
    const err = await c2.exchange({ code: 'c', redirectUri: REDIRECT_URI }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).code).toBe('MISSING_PERMISSION');
  });
});

describe('Decimal micro-currency conversion', () => {
  it('converts exact decimal strings to integer amount_micros and back with zero float drift', () => {
    expect(GOOGLE_BUDGET_CURRENCIES).toEqual(expect.arrayContaining(['VND', 'USD', 'EUR', 'JPY']));
    for (const [amount, currency, micros] of [
      ['100000', 'VND', '100000000000'],
      ['100000.00', 'VND', '100000000000'],
      ['1', 'USD', '1000000'],
      ['19.99', 'USD', '19990000'],
      ['0.01', 'USD', '10000'],
      ['9999999999999.99', 'USD', '9999999999999990000'],
      ['500', 'JPY', '500000000'],
      ['123.45', 'EUR', '123450000'],
    ] as const) {
      expect(googleAmountToMicros(amount, currency), `${amount} ${currency}`).toBe(micros);
      expect(googleMicrosToAmount(micros, currency), `back ${micros} ${currency}`).toBe(amount.replace(/\.00$/, ''));
    }
  });

  it('refuses fractional minor units, zero/negative amounts, and unsupported currencies', () => {
    for (const [amount, currency, code] of [
      ['100.5', 'VND', 'BUDGET_FRACTION'],
      ['19.999', 'USD', 'BUDGET_FRACTION'],
      ['0', 'USD', 'BUDGET_INVALID'],
      ['0.00', 'VND', 'BUDGET_INVALID'],
      ['-10', 'USD', 'BUDGET_INVALID'],
      ['abc', 'USD', 'BUDGET_INVALID'],
      ['10', 'CHF', 'CURRENCY_UNSUPPORTED'],
      ['10', '__proto__', 'CURRENCY_UNSUPPORTED'],
    ] as const) {
      expect(() => googleAmountToMicros(amount, currency), `${amount} ${currency}`).toThrow(AdPlatformError);
      try {
        googleAmountToMicros(amount, currency);
      } catch (e) {
        expect((e as AdPlatformError).code).toBe(code);
      }
    }
  });
});

describe('GoogleAdWriter', () => {
  it('verifies account access and currency, refusing mismatch or manager accounts', async () => {
    const ok = recorded([TOKEN, customerRow({ currencyCode: 'VND' })]);
    const writer = new GoogleAdWriter({ ...APP, fetch: ok.fetch, now: () => NOW });
    expect(await writer.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: true, scopes: ['https://www.googleapis.com/auth/adwords'] });

    const mismatch = recorded([TOKEN, customerRow({ currencyCode: 'USD' })]);
    const w2 = new GoogleAdWriter({ ...APP, fetch: mismatch.fetch, now: () => NOW });
    expect((await rejection(w2.verify(SECRET, ACCOUNT))).code).toBe('CURRENCY_MISMATCH');

    const mgr = recorded([TOKEN, customerRow({ manager: true })]);
    const w3 = new GoogleAdWriter({ ...APP, fetch: mgr.fetch, now: () => NOW });
    expect(await w3.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: false, scopes: ['https://www.googleapis.com/auth/adwords'] });
  });

  it('revokes refresh tokens via oauth2.googleapis.com/revoke and treats invalid_token as already_invalid', async () => {
    const ok = recorded([{ status: 200, body: {} }]);
    const w1 = new GoogleAdWriter({ ...APP, fetch: ok.fetch, now: () => NOW });
    expect(await w1.revokeToken(SECRET)).toEqual({ how: 'revoked' });
    expect(ok.calls[0]?.url.toString()).toBe('https://oauth2.googleapis.com/revoke');
    expect(ok.calls[0]?.method).toBe('POST');
    expect(ok.calls[0]?.body).toBe('token=refresh-write-1');

    const already = recorded([{ status: 400, body: { error: 'invalid_token' } }]);
    const w2 = new GoogleAdWriter({ ...APP, fetch: already.fetch, now: () => NOW });
    expect(await w2.revokeToken(SECRET)).toEqual({ how: 'already_invalid' });
  });

  it('resolves geo_target_constant regions and user_interest targeting via GAQL', async () => {
    const { fetch } = recorded([
      TOKEN,
      { body: [{ results: [{ geoTargetConstant: { id: '1028581', name: 'Ho Chi Minh City', countryCode: 'VN' } }] }] },
      { body: [{ results: [] }] },
      { body: [{ results: [{ userInterest: { userInterestId: '80432', name: 'Coffee' } }] }] },
    ]);
    const writer = new GoogleAdWriter({ ...APP, fetch, now: () => NOW });
    const res = await writer.resolveTargeting(SECRET, {
      regions: [
        { country: 'VN', name: 'Ho Chi Minh City' },
        { country: 'VN', name: 'Unknown Province' },
      ],
      interests: ['Coffee'],
    });
    expect(res).toEqual({
      regions: [{ country: 'VN', name: 'Ho Chi Minh City', key: '1028581' }],
      interests: [{ name: 'Coffee', id: '80432' }],
      unknown: ['Unknown Province (VN)'],
    });
  });

  it('creates campaign, ad group, creative asset, and RSA ad ALWAYS PAUSED with Decimal micros budget', async () => {
    const { fetch, calls } = recorded([
      // createCampaign: token, campaignBudgets:mutate, campaigns:mutate
      TOKEN,
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/5001` }] } },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` }] } },
      // createAdSet: token, campaign budget search, campaignBudgets:mutate, campaigns:mutate, adGroups:mutate, campaignCriteria:mutate, adGroupCriteria:mutate
      TOKEN,
      { body: [{ results: [{ campaign: { id: '6001', campaignBudget: `customers/${CUSTOMER_ID}/campaignBudgets/5001` } }] }] },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/5001` }] } },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` }] } },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/adGroups/7001` }] } },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaignCriteria/6001~1028581` }] } },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/adGroupCriteria/7001~80432` }] } },
      // createCreative: token, assets:mutate
      TOKEN,
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/assets/8001` }] } },
      // createAd: token, asset search, adGroupAds:mutate
      TOKEN,
      {
        body: [
          {
            results: [
              {
                asset: {
                  id: '8001',
                  name: `Promo ${TAG} creative 1`,
                  finalUrls: ['https://shop.example.vn/promo'],
                  textAsset: { text: JSON.stringify({ headline: 'Coffee Sale', primaryText: 'Fresh roasted beans delivered today.', callToAction: 'shop_now' }) },
                },
              },
            ],
          },
        ],
      },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/adGroupAds/7001~9001` }] } },
    ]);

    const writer = new GoogleAdWriter({ ...APP, fetch, now: () => NOW });
    const camp = await writer.createCampaign(SECRET, ACCOUNT, { name: `Promo ${TAG}`, objective: 'traffic' });
    expect(camp).toEqual({ id: '6001' });
    const campPayload = JSON.parse(calls[2]?.body ?? '{}') as { operations: Array<{ create: { status: string } }> };
    expect(campPayload.operations[0]?.create.status).toBe('PAUSED');

    const adSet = await writer.createAdSet(SECRET, ACCOUNT, {
      name: `Promo ${TAG} set`,
      campaignId: '6001',
      objective: 'traffic',
      dailyBudget: '250000',
      startTime: '2026-12-12T00:00:00+0700',
      endTime: '2026-12-15T00:00:00+0700',
      targeting: {
        countries: ['VN'],
        regions: [{ key: '1028581', name: 'Ho Chi Minh City' }],
        ageMin: 18,
        ageMax: 65,
        gender: 'all',
        interests: [{ id: '80432', name: 'Coffee' }],
      },
      pageId: '',
    });
    expect(adSet).toEqual({ id: '7001' });
    const budgetPayload = JSON.parse(calls[5]?.body ?? '{}') as { operations: Array<{ update: { amountMicros: string } }> };
    expect(budgetPayload.operations[0]?.update.amountMicros).toBe('250000000000');
    const datesPayload = JSON.parse(calls[6]?.body ?? '{}') as { operations: Array<{ update: { startDate: string; endDate: string } }> };
    expect(datesPayload.operations[0]?.update.startDate).toBe('2026-12-12');
    expect(datesPayload.operations[0]?.update.endDate).toBe('2026-12-14');
    const agPayload = JSON.parse(calls[7]?.body ?? '{}') as { operations: Array<{ create: { status: string } }> };
    expect(agPayload.operations[0]?.create.status).toBe('PAUSED');

    const creative = await writer.createCreative(SECRET, ACCOUNT, {
      name: `Promo ${TAG} creative 1`,
      pageId: '',
      linkUrl: 'https://shop.example.vn/promo',
      headline: 'Coffee Sale',
      primaryText: 'Fresh roasted beans delivered today.',
      callToAction: 'shop_now',
    });
    expect(creative).toEqual({ id: '8001' });

    const ad = await writer.createAd(SECRET, ACCOUNT, {
      name: `Promo ${TAG} ad 1`,
      adSetId: '7001',
      creativeId: '8001',
    });
    expect(ad).toEqual({ id: '7001_9001' });
    const adPayload = JSON.parse(calls[14]?.body ?? '{}') as { operations: Array<{ create: { status: string } }> };
    expect(adPayload.operations[0]?.create.status).toBe('PAUSED');
  });

  it('finds objects by launch tag across campaign, ad_set, creative, and ad levels via GAQL', async () => {
    const { fetch } = recorded([
      TOKEN,
      { body: [{ results: [{ campaign: { id: '6001', name: `Promo ${TAG}` } }] }] },
      TOKEN,
      { body: [{ results: [{ adGroup: { id: '7001', name: `Promo ${TAG} set` } }] }] },
      TOKEN,
      { body: [{ results: [{ asset: { id: '8001', name: `Promo ${TAG} creative 1` } }] }] },
      TOKEN,
      { body: [{ results: [{ adGroup: { id: '7001' }, adGroupAd: { ad: { id: '9001', name: `Promo ${TAG} ad 1` } } }] }] },
    ]);
    const writer = new GoogleAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await writer.findByTag(SECRET, ACCOUNT, 'campaign', TAG)).toEqual([{ id: '6001', name: `Promo ${TAG}` }]);
    expect(await writer.findByTag(SECRET, ACCOUNT, 'ad_set', TAG)).toEqual([{ id: '7001', name: `Promo ${TAG} set` }]);
    expect(await writer.findByTag(SECRET, ACCOUNT, 'creative', TAG)).toEqual([{ id: '8001', name: `Promo ${TAG} creative 1` }]);
    expect(await writer.findByTag(SECRET, ACCOUNT, 'ad', TAG)).toEqual([{ id: '7001_9001', name: `Promo ${TAG} ad 1` }]);
  });

  it('only sets PAUSED or REMOVED in setStatus and refuses any activation status', async () => {
    const { fetch, calls } = recorded([
      TOKEN,
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` }] } },
      TOKEN,
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/adGroupAds/7001~9001` }] } },
    ]);
    const writer = new GoogleAdWriter({ ...APP, fetch, now: () => NOW });
    await writer.setStatus(SECRET, { level: 'campaign', id: '6001' }, 'paused');
    await writer.setStatus(SECRET, { level: 'ad', id: '7001_9001' }, 'archived');
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      operations: [{ update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/6001`, status: 'PAUSED' }, updateMask: 'status' }],
    });
    expect(JSON.parse(calls[3]?.body ?? '{}')).toEqual({
      operations: [{ update: { resourceName: `customers/${CUSTOMER_ID}/adGroupAds/7001~9001`, status: 'REMOVED' }, updateMask: 'status' }],
    });
    expect((await rejection(writer.setStatus(SECRET, { level: 'campaign', id: '6001' }, 'active' as never))).code).toBe('STATUS_REFUSED');
  });

  it('source pins: google-write.ts never names any activation word or configured_status', () => {
    const source = readFileSync(new URL('../src/google-write.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bACTIVE\b/);
    expect(source).not.toMatch(/['"`]active['"`]/);
    expect(source).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    expect(source).not.toMatch(/configured_?status|configuredStatus/);
    expect(source).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE)'/);
  });
});

describe('GoogleAdActivator, GoogleAdStateReader, GoogleAdManager & host pinning', () => {
  it('GoogleAdActivator sets ENABLED and reads status back via GAQL', async () => {
    const { fetch, calls } = recorded([
      TOKEN,
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` }] } },
      TOKEN,
      { body: [{ results: [{ campaign: { status: 'ENABLED' } }] }] },
      TOKEN,
      { body: [{ results: [{ adGroupAd: { status: 'REMOVED' } }] }] },
    ]);
    const activator = new GoogleAdActivator({ ...APP, fetch, now: () => NOW });
    await activator.activate(SECRET, { level: 'campaign', id: '6001' });
    expect(JSON.parse(calls[1]?.body ?? '{}')).toEqual({
      operations: [{ update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/6001`, status: 'ENABLED' }, updateMask: 'status' }],
    });
    expect(await activator.readStatus(SECRET, { level: 'campaign', id: '6001' })).toEqual({ status: 'active' });
    expect(await activator.readStatus(SECRET, { level: 'ad', id: '7001_9001' })).toEqual({ status: 'archived' });
  });

  it('GoogleAdStateReader only runs read-only GAQL searchStream and maps policy/status codes safely', async () => {
    const { fetch } = recorded([
      TOKEN,
      { body: [{ results: [{ campaign: { id: '6001', status: 'PAUSED', primaryStatus: 'PAUSED', primaryStatusReasons: ['CAMPAIGN_PAUSED'] } }] }] },
      TOKEN,
      {
        body: [
          {
            results: [
              {
                adGroupAd: {
                  ad: { id: '9001' },
                  status: 'ENABLED',
                  primaryStatus: 'NOT_ELIGIBLE',
                  primaryStatusReasons: ['AD_DISAPPROVED'],
                  policySummary: { approvalStatus: 'DISAPPROVED' },
                },
              },
            ],
          },
        ],
      },
      TOKEN,
      { body: [{ results: [] }] },
    ]);
    const reader = new GoogleAdStateReader({ ...APP, fetch, now: () => NOW });
    expect(await reader.readState(SECRET, { level: 'campaign', id: '6001' })).toEqual({ status: 'PAUSED', reason: 'campaign_paused' });
    expect(await reader.readState(SECRET, { level: 'ad', id: '7001_9001' })).toEqual({ status: 'DISAPPROVED', reason: 'ad_disapproved' });
    expect(await reader.readState(SECRET, { level: 'ad_set', id: '7001' })).toBeNull();

    const source = readFileSync(new URL('../src/google-state.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/'(PUT|PATCH|DELETE)'|mutate|status\/update|\bACTIVE\b|review_feedback/);
  });

  it('GoogleAdManager delegates status changes to writer/activator and updates budget & endDate', async () => {
    const setStatus = vi.fn(async () => undefined);
    const activate = vi.fn(async () => undefined);
    const readStatus = vi.fn(async () => ({ status: 'active' as const }));
    const { fetch, calls } = recorded([
      // setBudget: token, search, campaignBudgets:mutate
      TOKEN,
      { body: [{ results: [{ adGroup: { id: '7001' }, campaign: { campaignBudget: `customers/${CUSTOMER_ID}/campaignBudgets/5001` } }] }] },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/5001` }] } },
      // setEndTime: token, search, campaigns:mutate
      TOKEN,
      { body: [{ results: [{ adGroup: { id: '7001' }, campaign: { resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` } }] }] },
      { body: { results: [{ resourceName: `customers/${CUSTOMER_ID}/campaigns/6001` }] } },
      // read ad_set: token, search
      TOKEN,
      {
        body: [
          {
            results: [
              {
                adGroup: { id: '7001' },
                campaign: { endDate: '2026-12-20' },
                campaignBudget: { amountMicros: '300000000000' },
                customer: { timeZone: 'Asia/Ho_Chi_Minh' },
              },
            ],
          },
        ],
      },
    ]);
    const manager = new GoogleAdManager({ ...APP, writer: { setStatus }, activator: { activate, readStatus }, fetch, now: () => NOW });
    await manager.changeStatus(SECRET, { level: 'campaign', id: '6001' }, 'active');
    await manager.changeStatus(SECRET, { level: 'campaign', id: '6001' }, 'paused');
    await manager.changeStatus(SECRET, { level: 'campaign', id: '6001' }, 'archived');
    expect(activate).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(2);

    await manager.setBudget(SECRET, { level: 'ad_set', id: '7001' }, ACCOUNT, '300000');
    expect(JSON.parse(calls[2]?.body ?? '{}')).toEqual({
      operations: [{ update: { resourceName: `customers/${CUSTOMER_ID}/campaignBudgets/5001`, amountMicros: '300000000000' }, updateMask: 'amountMicros' }],
    });

    await manager.setEndTime(SECRET, { level: 'ad_set', id: '7001' }, '2026-12-21T00:00:00+0700');
    expect(JSON.parse(calls[5]?.body ?? '{}')).toEqual({
      operations: [{ update: { resourceName: `customers/${CUSTOMER_ID}/campaigns/6001`, endDate: '2026-12-20' }, updateMask: 'endDate' }],
    });

    expect(await manager.read(SECRET, { level: 'ad_set', id: '7001' }, ACCOUNT)).toEqual({
      status: 'active',
      dailyBudget: '300000',
      endTime: '2026-12-21T00:00:00+0700',
    });

    const source = readFileSync(new URL('../src/google-manage.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\b(ACTIVE|PAUSED|ARCHIVED)\b/);
    expect(source).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE|DISABLE|OPERATION_STATUS_DISABLE|REMOVED)'/);
  });

  it('refuses any host outside googleads.googleapis.com and oauth2.googleapis.com', async () => {
    const calls: string[] = [];
    const guarded = googleHostsOnly(async (input) => {
      calls.push(input);
      return new Response('{}', { status: 200 });
    });
    for (const url of ['https://evil.example/v26.1/customers:mutate', 'http://googleads.googleapis.com/v26.1/x', 'https://u:p@oauth2.googleapis.com/revoke']) {
      await expect(guarded(url), url).rejects.toMatchObject({ kind: 'unknown', code: 'HOST_NOT_ALLOWED' });
    }
    expect(calls).toEqual([]);
  });
});
