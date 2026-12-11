// SPDX-License-Identifier: AGPL-3.0-only
// X Ads v12 write adapter suite (ADR-0043, #8085): PKCE write connector, rotating refresher, Decimal micro-currency
// conversion, PAUSED-only campaign/line-item/promoted-tweet writer, nullcast creative tweets, fail-closed targeting &
// revocation, activator, GET-only state reader with AbortSignal & enum-only reasons, delegating manager, host allowlist
// refusal, and source-pin invariants.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ConnectorError, type Fetch } from '@ludy/channel';
import {
  AdPlatformError,
  X_WRITE_API_VERSION,
  X_WRITE_HOSTS,
  X_WRITE_PROVIDER,
  X_WRITE_SCOPES,
  XAdActivator,
  XAdManager,
  XAdStateReader,
  XAdWriter,
  XWriteConnector,
  XWriteRefresher,
  parseXWriteCompositeId,
  xAdsHostsOnly,
  xAgeBucket,
  xReasonOf,
  xWriteCompositeId,
  xWriteFromMicros,
  xWriteGrantHash,
  xWriteMicros,
} from '../src/index.ts';

const NOW = new Date('2026-12-11T09:00:00Z');
const APP = { clientId: 'xads_write_client_012345', clientSecret: 'xads-write-secret-012345' };
const ACCOUNT_ID = '18ce54d4x5t';
const ACCOUNT = { externalAccountId: ACCOUNT_ID, currency: 'USD' };
const VND_ACCOUNT = { externalAccountId: ACCOUNT_ID, currency: 'VND' };
const SECRET = JSON.stringify({ accessToken: 'xw-access-1', refreshToken: 'xw-refresh-1' });
const TAG = 'ludy:0123456789';
const REDIRECT_URI = 'https://ludy.example.test/channels/oauth/xwrite_ads/callback';
const TARGETING = {
  countries: ['VN'],
  regions: [{ key: 'loc_hn', name: 'Ha Noi' }],
  ageMin: 25,
  ageMax: 45,
  gender: 'female' as const,
  interests: [{ id: 'int_coffee', name: 'Coffee' }],
};

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | null;
  redirect: string | undefined;
  signal: AbortSignal | null | undefined;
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
      signal: init?.signal,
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

const rejection = async (promise: Promise<unknown>): Promise<AdPlatformError> => {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(AdPlatformError);
  return err as AdPlatformError;
};

describe('XWriteConnector and XWriteRefresher (#8085)', () => {
  it('builds a PKCE S256 authorize URL with ads.read, ads.write and offline.access scopes', () => {
    const connector = new XWriteConnector(APP, { now: () => NOW });
    expect(connector.provider).toBe(X_WRITE_PROVIDER);
    expect(connector.pkce).toBe(true);
    const url = new URL(
      connector.authorizeUrl({
        redirectUri: REDIRECT_URI,
        state: 'state-123',
        codeChallenge: 'challenge-abc',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://x.com/i/oauth2/authorize');
    expect(url.searchParams.get('client_id')).toBe(APP.clientId);
    expect(url.searchParams.get('scope')).toBe(X_WRITE_SCOPES.join(' '));
    expect(url.searchParams.get('code_challenge')).toBe('challenge-abc');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('exchanges PKCE code with Basic auth, verifies required write scopes, sets shared grantedByHash, and lists accounts', async () => {
    const { fetch, calls } = recorded([
      {
        body: {
          access_token: 'xw-access-1',
          refresh_token: 'xw-refresh-1',
          expires_in: 7200,
          scope: 'ads.read ads.write offline.access',
        },
      },
      {
        body: {
          data: [
            { id: ACCOUNT_ID, name: 'Shop X Ads', currency: 'VND', timezone: 'Asia/Ho_Chi_Minh', deleted: false },
            { id: '18ce54d4del', name: 'Deleted', currency: 'USD', timezone: 'UTC', deleted: true },
          ],
          next_cursor: 'cur2',
        },
      },
      {
        body: {
          data: [{ id: '18ce54d4x22', name: 'US Store', currency: 'USD', timezone: 'America/Los_Angeles', deleted: false }],
        },
      },
    ]);
    const connector = new XWriteConnector(APP, { fetch, now: () => NOW });
    const accounts = await connector.exchange({ code: 'code-1', redirectUri: REDIRECT_URI, codeVerifier: 'verifier-1' });
    const expectedHash = xWriteGrantHash(APP.clientSecret, 'xw-refresh-1');
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({
      provider: 'xwrite_ads',
      externalAccountId: ACCOUNT_ID,
      displayName: 'Shop X Ads',
      scopes: ['ads.read', 'ads.write', 'offline.access'],
      expiresAt: new Date(NOW.getTime() + 7200 * 1000),
      secret: SECRET,
      grantedByHash: expectedHash,
    });
    expect(accounts[1]?.externalAccountId).toBe('18ce54d4x22');
    expect(accounts[1]?.grantedByHash).toBe(expectedHash);
    expect(calls[0]?.url.toString()).toBe('https://api.x.com/2/oauth2/token');
    expect(calls[0]?.headers.authorization).toMatch(/^Basic /);
    expect(calls[1]?.url.toString()).toContain('https://ads-api.x.com/12/accounts?');
  });

  it('refuses missing PKCE verifier or missing ads.write scope', async () => {
    const { fetch: fetchMissingScope } = recorded([
      { body: { access_token: 'a', refresh_token: 'r', expires_in: 7200, scope: 'ads.read offline.access' } },
    ]);
    const c1 = new XWriteConnector(APP, { fetch: fetchMissingScope, now: () => NOW });
    await expect(c1.exchange({ code: 'c', redirectUri: REDIRECT_URI, codeVerifier: null })).rejects.toBeInstanceOf(ConnectorError);
    await expect(c1.exchange({ code: 'c', redirectUri: REDIRECT_URI, codeVerifier: 'v' })).rejects.toMatchObject({
      kind: 'denied',
      code: 'MISSING_PERMISSION',
    });
  });

  it('refreshes rotating tokens, keeps old refresh token if omitted, and classifies 400/401 vs 5xx/invalid_client', async () => {
    const { fetch } = recorded([
      { body: { access_token: 'xw-access-2', refresh_token: 'xw-refresh-2', expires_in: 7200 } },
      { body: { access_token: 'xw-access-3', expires_in: 3600 } },
      { status: 400, body: { error: 'invalid_grant' } },
      { status: 401, body: { error: 'invalid_client' } },
      { status: 503, body: {} },
    ]);
    const refresher = new XWriteRefresher(APP, { fetch, now: () => NOW });
    expect(refresher.provider).toBe('xwrite_ads');
    expect(refresher.horizonSeconds).toBe(1800);

    expect(await refresher.refresh(SECRET)).toEqual({
      secret: JSON.stringify({ accessToken: 'xw-access-2', refreshToken: 'xw-refresh-2' }),
      expiresAt: new Date(NOW.getTime() + 7200 * 1000),
    });

    expect(await refresher.refresh(SECRET)).toEqual({
      secret: JSON.stringify({ accessToken: 'xw-access-3', refreshToken: 'xw-refresh-1' }),
      expiresAt: new Date(NOW.getTime() + 3600 * 1000),
    });

    expect(await refresher.refresh(SECRET)).toEqual({ refused: 'invalid_grant' });
    expect(await refresher.refresh(SECRET)).toEqual({ failed: 'invalid_client' });
    expect(await refresher.refresh(SECRET)).toEqual({ failed: '503' });
    expect(await refresher.refresh('not-json')).toEqual({ refused: 'NO_REFRESH_TOKEN' });
  });
});

describe('Decimal micro-currency conversion, age buckets, and composite ids', () => {
  it('converts currency units to exact integer micros via Decimal without JS floating-point drift', () => {
    expect(xWriteMicros('19.99', 'USD')).toBe('19990000');
    expect(xWriteMicros('0.01', 'USD')).toBe('10000');
    expect(xWriteMicros('100000', 'VND')).toBe('100000000000');
    expect(xWriteMicros('50000000000', 'VND')).toBe('50000000000000000');
    expect(xWriteMicros('9223372036854.77', 'USD')).toBe('9223372036854770000');
    expect(xWriteFromMicros('19990000')).toBe('19.99');
    expect(xWriteFromMicros('50000000000000000')).toBe('50000000000');
    expect(xWriteFromMicros(0)).toBe('0');
  });

  it('rejects zero, negative, int64-overflow, invalid currency, or fractional zero-decimal currency budgets', () => {
    for (const [amount, currency, code] of [
      ['0', 'USD', 'BUDGET_INVALID'],
      ['-5', 'USD', 'BUDGET_INVALID'],
      ['1.234', 'USD', 'BUDGET_INVALID'],
      ['0.5', 'VND', 'BUDGET_FRACTION'],
      ['10.01', 'JPY', 'BUDGET_FRACTION'],
      ['9223372036854.78', 'USD', 'BUDGET_INVALID'],
      ['9223372036855', 'VND', 'BUDGET_INVALID'],
      ['10', 'bad', 'CURRENCY_UNSUPPORTED'],
    ] as const) {
      let caught: unknown;
      try {
        xWriteMicros(amount, currency);
      } catch (e) {
        caught = e;
      }
      expect(caught, `${amount} ${currency}`).toMatchObject({ kind: 'bad_request', code });
    }
  });

  it('maps X Ads v12 AGE buckets without ever widening below approved ageMin', () => {
    expect(xAgeBucket(18, 24)).toBe('AGE_18_TO_24');
    expect(xAgeBucket(18, 65)).toBe('AGE_OVER_18');
    expect(xAgeBucket(21, 34)).toBe('AGE_21_TO_34');
    expect(xAgeBucket(25, 34)).toBe('AGE_25_TO_34');
    expect(xAgeBucket(25, 45)).toBe('AGE_25_TO_49');
    expect(xAgeBucket(25, 65)).toBe('AGE_OVER_25');
    expect(xAgeBucket(35, 49)).toBe('AGE_35_TO_49');
    expect(xAgeBucket(35, 65)).toBe('AGE_OVER_35');
    expect(xAgeBucket(50, 65)).toBe('AGE_OVER_50');
    for (const [min, max] of [
      [17, 24],
      [30, 33],
      [55, 65],
      [40, 30],
    ] as const) {
      expect(() => xAgeBucket(min, max), `${min}-${max}`).toThrow(AdPlatformError);
    }
  });

  it('round-trips composite ids cleanly and rejects malformed ids', () => {
    const id = xWriteCompositeId(ACCOUNT_ID, 'camp9a');
    expect(id).toBe(`${ACCOUNT_ID}_camp9a`);
    expect(parseXWriteCompositeId(id)).toEqual({ accountId: ACCOUNT_ID, entityId: 'camp9a' });
    for (const bad of ['no_sep_extra_1', 'nosep', '_onlyentity', 'onlyacct_', '../evil_1']) {
      expect(() => parseXWriteCompositeId(bad)).toThrow(AdPlatformError);
    }
  });
});

describe('XAdWriter (#8085)', () => {
  it('verifies account reachability, currency match, and approval status', async () => {
    const { fetch } = recorded([
      { body: { data: { id: ACCOUNT_ID, currency: 'USD', deleted: false, approval_status: 'ACCEPTED' } } },
      { body: { data: { id: ACCOUNT_ID, currency: 'VND', deleted: false, approval_status: 'ACCEPTED' } } },
      { body: { data: { id: ACCOUNT_ID, currency: 'USD', deleted: false, approval_status: 'REJECTED' } } },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await writer.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: true, scopes: [...X_WRITE_SCOPES] });
    expect((await rejection(writer.verify(SECRET, ACCOUNT))).code).toBe('CURRENCY_MISMATCH');
    expect(await writer.verify(SECRET, ACCOUNT)).toEqual({ canRunAds: false, scopes: [] });
  });

  it('fails closed on refresh_token revocation and tolerates expired access_token only after refresh_token is revoked', async () => {
    const { fetch, calls } = recorded([
      // 1. Both tokens revoked
      { body: { revoked: true } },
      { body: { revoked: true } },
      // 2. Refresh token revoked, secondary access token already expired/invalid_token -> still revoked
      { body: { revoked: true } },
      { status: 400, body: { error: 'invalid_token' } },
      // 3. Refresh token returns revoked: false -> fail closed NOT_REVOKED
      { body: { revoked: false } },
      // 4. Refresh token returns 400 invalid_token -> fail closed token_expired
      { status: 400, body: { error: 'invalid_token' } },
      // 5. Refresh token returns malformed body -> fail closed NOT_REVOKED
      { body: {} },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await writer.revokeToken(SECRET)).toEqual({ how: 'revoked' });
    expect(calls[0]?.url.toString()).toBe('https://api.x.com/2/oauth2/revoke');
    expect(calls[0]?.body).toContain('token_type_hint=refresh_token');
    expect(calls[1]?.body).toContain('token_type_hint=access_token');

    expect(await writer.revokeToken(SECRET)).toEqual({ how: 'revoked' });

    const notRevoked = await rejection(writer.revokeToken(JSON.stringify({ accessToken: '', refreshToken: 'r-old' })));
    expect([notRevoked.kind, notRevoked.code]).toEqual(['unknown', 'NOT_REVOKED']);

    const expired = await rejection(writer.revokeToken(JSON.stringify({ accessToken: '', refreshToken: 'r-bad' })));
    expect([expired.kind, expired.code]).toEqual(['token_expired', 'invalid_token']);

    const odd = await rejection(writer.revokeToken(JSON.stringify({ accessToken: '', refreshToken: 'r-odd' })));
    expect([odd.kind, odd.code]).toEqual(['unknown', 'NOT_REVOKED']);
  });

  it('requires able_to_fund=true, non-DELETED status, and matching currency when resolving funding instruments', async () => {
    const { fetch } = recorded([
      {
        body: {
          data: [
            { id: 'fi_wrong_cur', deleted: false, able_to_fund: true, entity_status: 'PAUSED', currency: 'VND' },
            { id: 'fi_disabled', deleted: false, able_to_fund: false, currency: 'USD' },
            { id: 'fi_deleted', deleted: false, able_to_fund: true, entity_status: 'DELETED', currency: 'USD' },
            { id: 'fi_good', deleted: false, able_to_fund: true, currency: 'USD' },
          ],
        },
      },
      { body: { data: { id: 'camp1' } } },
      { body: { data: [{ id: 'fi_unusable', deleted: false, able_to_fund: false, currency: 'USD' }] } },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    const created = await writer.createCampaign(SECRET, ACCOUNT, { name: `Camp ${TAG}`, objective: 'traffic' });
    expect(created.id).toBe(`${ACCOUNT_ID}_camp1`);
    expect((await rejection(writer.createCampaign(SECRET, ACCOUNT, { name: `Camp2 ${TAG}`, objective: 'traffic' }))).code).toBe('NO_FUNDING_INSTRUMENT');
  });

  it('creates PAUSED campaign, PAUSED line item with operator_type=EQ targeting, nullcast Tweet creative, and PAUSED promoted tweet', async () => {
    const snowflakeTweetId = '1890123456789012345';
    const { fetch, calls } = recorded([
      // createCampaign: funding_instruments + POST campaigns
      { body: { data: [{ id: 'fi123', deleted: false, able_to_fund: true, currency: 'USD' }] } },
      { body: { data: { id: 'camp1' } } },
      // createAdSet: POST line_items + POST batch targeting_criteria
      { body: { data: { id: 'li1' } } },
      { body: { data: [] } },
      // createCreative: GET promotable_users + POST tweets (unquoted 19-digit snowflake id preserved by parseXWriteJson)
      { body: { data: [{ id: 'pu1', user_id: 987654321, deleted: false }] } },
      { raw: `{"data":{"id":${snowflakeTweetId},"nullcast":true}}` },
      // createAd: POST promoted_tweets
      { body: { data: [{ id: 'pt1', line_item_id: 'li1', tweet_id: snowflakeTweetId, entity_status: 'PAUSED' }] } },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    expect(writer.capabilities).toEqual({ objectives: ['traffic', 'engagement'], currencies: null, media: false });

    const campaign = await writer.createCampaign(SECRET, ACCOUNT, { name: `Camp ${TAG}`, objective: 'traffic' });
    expect(campaign.id).toBe(`${ACCOUNT_ID}_camp1`);
    expect(calls[1]?.method).toBe('POST');
    expect(calls[1]?.url.pathname).toBe(`/12/accounts/${ACCOUNT_ID}/campaigns`);
    expect(new URLSearchParams(calls[1]?.body ?? '').get('entity_status')).toBe('PAUSED');
    expect(new URLSearchParams(calls[1]?.body ?? '').get('funding_instrument_id')).toBe('fi123');

    const adSet = await writer.createAdSet(SECRET, VND_ACCOUNT, {
      name: `Set ${TAG}`,
      campaignId: campaign.id,
      objective: 'traffic',
      dailyBudget: '250000',
      startTime: '2026-12-12T00:00:00+0700',
      endTime: '2026-12-19T00:00:00+0700',
      targeting: TARGETING,
      pageId: '',
    });
    expect(adSet.id).toBe(`${ACCOUNT_ID}_li1`);
    const liParams = new URLSearchParams(calls[2]?.body ?? '');
    expect(liParams.get('entity_status')).toBe('PAUSED');
    expect(liParams.get('daily_budget_amount_local_micro')).toBe('250000000000');
    expect(liParams.get('objective')).toBe('WEBSITE_CLICKS');
    expect(calls[3]?.url.pathname).toBe(`/12/batch/accounts/${ACCOUNT_ID}/targeting_criteria`);
    const batchOps = JSON.parse(calls[3]?.body ?? '[]') as Array<{ params: Record<string, string> }>;
    expect(batchOps.every((op) => op.params.operator_type === 'EQ')).toBe(true);
    expect(batchOps.find((op) => op.params.targeting_type === 'AGE')?.params.targeting_value).toBe('AGE_25_TO_49');

    const creative = await writer.createCreative(SECRET, ACCOUNT, {
      name: `Creative ${TAG}`,
      pageId: '',
      linkUrl: 'https://ludy.vn/promo',
      headline: 'Promo Headline',
      primaryText: 'Try Ludy Business OS',
      callToAction: 'learn_more',
    });
    expect(creative.id).toBe(`${ACCOUNT_ID}_${snowflakeTweetId}`);
    expect(calls[4]?.url.pathname).toBe(`/12/accounts/${ACCOUNT_ID}/promotable_users`);
    expect(calls[5]?.url.pathname).toBe(`/12/accounts/${ACCOUNT_ID}/tweets`);
    const tweetForm = new URLSearchParams(calls[5]?.body ?? '');
    expect(tweetForm.get('as_user_id')).toBe('987654321');
    expect(tweetForm.get('nullcast')).toBe('true');
    expect(tweetForm.get('text')).toContain('Try Ludy Business OS');
    expect(tweetForm.get('text')).toContain('Promo Headline');
    expect(tweetForm.get('text')).toContain('https://ludy.vn/promo');
    expect(tweetForm.get('name')).toBe(`Creative ${TAG}`);

    const ad = await writer.createAd(SECRET, ACCOUNT, {
      name: `Ad ${TAG}`,
      adSetId: adSet.id,
      creativeId: creative.id,
    });
    expect(ad.id).toBe(`${ACCOUNT_ID}_pt1`);
    expect(calls[6]?.url.pathname).toBe(`/12/accounts/${ACCOUNT_ID}/promoted_tweets`);
    const adForm = new URLSearchParams(calls[6]?.body ?? '');
    expect(adForm.get('entity_status')).toBe('PAUSED');
    expect(adForm.get('line_item_id')).toBe('li1');
    expect(adForm.get('tweet_ids')).toBe(snowflakeTweetId);
  });

  it('resolves country ISO-2 to X location hash, fails closed on empty location, and archives line item if targeting batch fails', async () => {
    // 1. Country-only targeting resolves ISO-2 VN -> opaque location hash
    const { fetch: countryFetch, calls: countryCalls } = recorded([
      { body: { data: [{ country_code: 'VN', targeting_value: 'loc_hash_vn' }] } },
      { body: { data: { id: 'li_vn' } } },
      { body: { data: [] } },
    ]);
    const countryWriter = new XAdWriter({ ...APP, fetch: countryFetch, now: () => NOW });
    await countryWriter.createAdSet(SECRET, VND_ACCOUNT, {
      name: `Set ${TAG}`,
      campaignId: `${ACCOUNT_ID}_camp1`,
      objective: 'traffic',
      dailyBudget: '100000',
      startTime: '2026-12-12T00:00:00+0700',
      endTime: '2026-12-19T00:00:00+0700',
      targeting: { countries: ['VN'], regions: [], ageMin: 18, ageMax: 65, gender: 'all', interests: [] },
      pageId: '',
    });
    expect(countryCalls[0]?.url.pathname).toBe('/12/targeting_criteria/locations');
    expect(countryCalls[0]?.url.searchParams.get('location_type')).toBe('COUNTRIES');
    expect(countryCalls[0]?.url.searchParams.get('country_code')).toBe('VN');
    const vnOps = JSON.parse(countryCalls[2]?.body ?? '[]') as Array<{ params: Record<string, string> }>;
    expect(vnOps.find((op) => op.params.targeting_type === 'LOCATION')?.params.targeting_value).toBe('loc_hash_vn');

    // 2. Empty location targeting fails closed BEFORE creating any line item
    const { fetch: emptyLocFetch, calls: emptyLocCalls } = recorded([]);
    const emptyLocWriter = new XAdWriter({ ...APP, fetch: emptyLocFetch, now: () => NOW });
    expect(
      (
        await rejection(
          emptyLocWriter.createAdSet(SECRET, VND_ACCOUNT, {
            name: `Set ${TAG}`,
            campaignId: `${ACCOUNT_ID}_camp1`,
            objective: 'traffic',
            dailyBudget: '100000',
            startTime: '2026-12-12T00:00:00+0700',
            endTime: '2026-12-19T00:00:00+0700',
            targeting: { countries: [], regions: [], ageMin: 18, ageMax: 65, gender: 'all', interests: [] },
            pageId: '',
          }),
        )
      ).code,
    ).toBe('TARGETING_LOCATION_REQUIRED');
    expect(emptyLocCalls).toHaveLength(0);

    // 3. HTTP 200 with operation_errors archives the just-created untargeted line item and throws TARGETING_BATCH_FAILED
    const { fetch: failBatchFetch, calls: failBatchCalls } = recorded([
      { body: { data: { id: 'li_orphan' } } },
      { body: { data: [], operation_errors: [[{ code: 'INVALID_PARAMETER' }]] } },
      { body: { data: { id: 'li_orphan', entity_status: 'DELETED' } } },
    ]);
    const failBatchWriter = new XAdWriter({ ...APP, fetch: failBatchFetch, now: () => NOW });
    expect(
      (
        await rejection(
          failBatchWriter.createAdSet(SECRET, VND_ACCOUNT, {
            name: `Set ${TAG}`,
            campaignId: `${ACCOUNT_ID}_camp1`,
            objective: 'traffic',
            dailyBudget: '100000',
            startTime: '2026-12-12T00:00:00+0700',
            endTime: '2026-12-19T00:00:00+0700',
            targeting: TARGETING,
            pageId: '',
          }),
        )
      ).code,
    ).toBe('TARGETING_BATCH_FAILED');
    expect(failBatchCalls[2]?.method).toBe('PUT');
    expect(failBatchCalls[2]?.url.pathname).toBe(`/12/accounts/${ACCOUNT_ID}/line_items/li_orphan`);
    expect(new URLSearchParams(failBatchCalls[2]?.body ?? '').get('entity_status')).toBe('DELETED');
  });

  it('finds campaigns, line items, nullcast tweets, and promoted tweets (via tweet_id lookup) by tag and fails closed on pagination overflow', async () => {
    const snowflakeTweetId = '1890123456789012345';
    const { fetch } = recorded([
      // campaign with pagination
      { body: { data: [{ id: 'camp1', name: `Plan ${TAG}`, deleted: false }], next_cursor: 'c2' } },
      { body: { data: [{ id: 'camp2', name: 'Other', deleted: false }] } },
      // creative (tweets)
      { raw: `{"data":[{"id":${snowflakeTweetId},"name":"Plan ${TAG} creative 1","deleted":false}]}` },
      // ad (promoted_tweets -> tweet_id lookup into tweets)
      { raw: `{"data":[{"id":"pt1","tweet_id":${snowflakeTweetId},"deleted":false}]}` },
      { raw: `{"data":[{"id":${snowflakeTweetId},"name":"Plan ${TAG} creative 1","deleted":false}]}` },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    expect(await writer.findByTag(SECRET, ACCOUNT, 'campaign', TAG)).toEqual([{ id: `${ACCOUNT_ID}_camp1`, name: `Plan ${TAG}` }]);
    expect(await writer.findByTag(SECRET, ACCOUNT, 'creative', TAG)).toEqual([{ id: `${ACCOUNT_ID}_${snowflakeTweetId}`, name: `Plan ${TAG} creative 1` }]);
    expect(await writer.findByTag(SECRET, ACCOUNT, 'ad', TAG)).toEqual([{ id: `${ACCOUNT_ID}_pt1`, name: `Plan ${TAG} ad 1` }]);

    const infinitePages = Array.from({ length: 10 }, (_, idx) => ({
      body: { data: [], next_cursor: `cur_${idx + 1}` },
    }));
    const truncWriter = new XAdWriter({ ...APP, fetch: recorded(infinitePages).fetch, now: () => NOW });
    expect((await rejection(truncWriter.findByTag(SECRET, ACCOUNT, 'campaign', TAG))).code).toBe('PAGED_ANSWER');
  });

  it('resolves targeting via GET endpoints and reports unknown or ambiguous entries', async () => {
    const { fetch } = recorded([
      { body: { data: [{ name: 'Ha Noi', country_code: 'VN', targeting_value: 'loc_hn' }] } },
      { body: { data: [] } },
      { body: { data: [{ name: 'Coffee', targeting_value: 9001 }] } },
    ]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    const res = await writer.resolveTargeting(SECRET, {
      regions: [
        { country: 'VN', name: 'Ha Noi' },
        { country: 'VN', name: 'Missing' },
      ],
      interests: ['Coffee'],
    });
    expect(res).toEqual({
      regions: [{ country: 'VN', name: 'Ha Noi', key: 'loc_hn' }],
      interests: [{ name: 'Coffee', id: '9001' }],
      unknown: ['Missing (VN)'],
    });
  });

  it('sets only PAUSED or DELETED via setStatus and refuses any other status or creative level', async () => {
    const { fetch, calls } = recorded([{ body: { data: { id: 'camp1' } } }, { body: { data: { id: 'li1' } } }]);
    const writer = new XAdWriter({ ...APP, fetch, now: () => NOW });
    await writer.setStatus(SECRET, { level: 'campaign', id: `${ACCOUNT_ID}_camp1` }, 'paused');
    await writer.setStatus(SECRET, { level: 'ad_set', id: `${ACCOUNT_ID}_li1` }, 'archived');
    expect(calls[0]?.method).toBe('PUT');
    expect(new URLSearchParams(calls[0]?.body ?? '').get('entity_status')).toBe('PAUSED');
    expect(new URLSearchParams(calls[1]?.body ?? '').get('entity_status')).toBe('DELETED');

    expect((await rejection(writer.setStatus(SECRET, { level: 'campaign', id: `${ACCOUNT_ID}_camp1` }, 'active' as never))).code).toBe('STATUS_REFUSED');
    expect((await rejection(writer.setStatus(SECRET, { level: 'creative', id: `${ACCOUNT_ID}_tw1` }, 'paused'))).code).toBe('LEVEL_NOT_SUPPORTED');
  });
});

describe('XAdActivator, XAdStateReader, and XAdManager (#8085)', () => {
  it('activates with entity_status=ACTIVE and reads status back via XAdActivator', async () => {
    const { fetch, calls } = recorded([
      { body: { data: { id: 'camp1', entity_status: 'ACTIVE' } } },
      { body: { data: { id: 'camp1', entity_status: 'ACTIVE', deleted: false } } },
      { body: { data: { id: 'li1', entity_status: 'PAUSED', deleted: false } } },
      { body: { data: { id: 'pt1', entity_status: 'DELETED', deleted: true } } },
    ]);
    const activator = new XAdActivator({ ...APP, fetch, now: () => NOW });
    await activator.activate(SECRET, { level: 'campaign', id: `${ACCOUNT_ID}_camp1` });
    expect(calls[0]?.method).toBe('PUT');
    expect(new URLSearchParams(calls[0]?.body ?? '').get('entity_status')).toBe('ACTIVE');
    expect(await activator.readStatus(SECRET, { level: 'campaign', id: `${ACCOUNT_ID}_camp1` })).toEqual({ status: 'active' });
    expect(await activator.readStatus(SECRET, { level: 'ad_set', id: `${ACCOUNT_ID}_li1` })).toEqual({ status: 'paused' });
    expect(await activator.readStatus(SECRET, { level: 'ad', id: `${ACCOUNT_ID}_pt1` })).toEqual({ status: 'archived' });
  });

  it('reads object states GET-only, keeps only strict uppercase enum codes (never tainted prose), handles 404/deleted, and forwards AbortSignal', async () => {
    const { fetch, calls } = recorded([
      { body: { data: { id: 'camp1', entity_status: 'PAUSED', approval_status: 'UNDER_REVIEW', deleted: false } } },
      { body: { data: { id: 'pt1', entity_status: 'PAUSED', reasons_not_servable: ['BUDGET_EXHAUSTED'], deleted: false } } },
      { body: { data: { id: 'pt2', entity_status: 'PAUSED', reasons_not_servable: ['Policy Violation!! Sensitive text'], deleted: false } } },
      { status: 404, body: {} },
    ]);
    const controller = new AbortController();
    const reader = new XAdStateReader({ ...APP, fetch, now: () => NOW });
    const result = await reader.readStates(
      SECRET,
      [
        { level: 'campaign', id: `${ACCOUNT_ID}_camp1` },
        { level: 'ad', id: `${ACCOUNT_ID}_pt1` },
        { level: 'ad', id: `${ACCOUNT_ID}_pt2` },
        { level: 'ad_set', id: `${ACCOUNT_ID}_gone1` },
      ],
      controller.signal,
    );
    expect(calls.every((c) => c.method === 'GET' && c.signal === controller.signal)).toBe(true);
    expect(result.states).toEqual([
      { id: `${ACCOUNT_ID}_camp1`, level: 'campaign', found: true, status: 'PAUSED', reason: 'in_review' },
      { id: `${ACCOUNT_ID}_pt1`, level: 'ad', found: true, status: 'PAUSED', reason: 'x_budget_exhausted' },
      { id: `${ACCOUNT_ID}_pt2`, level: 'ad', found: true, status: 'PAUSED', reason: 'not_servable' },
      { id: `${ACCOUNT_ID}_gone1`, level: 'ad_set', found: false },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/Sensitive|Policy/i);
    expect(xReasonOf({ approval_status: 'REJECTED', reasons_not_servable: ['Arbitrary prose from X'] })).toBe('disapproved');

    controller.abort();
    expect((await rejection(reader.readState(SECRET, { level: 'campaign', id: `${ACCOUNT_ID}_camp1` }, controller.signal))).code).toBe('TIMEOUT');
  });

  it('delegates changeStatus solely to writer.setStatus and activator.activate, and updates budget/endTime with Decimal', async () => {
    const setStatus = vi.fn(async () => undefined);
    const activate = vi.fn(async () => undefined);
    const readStatus = vi.fn(async () => ({ status: 'paused' as const }));
    const { fetch, calls } = recorded([
      { body: { data: { id: 'li1' } } },
      { body: { data: { id: 'li1' } } },
      { raw: '{"data":{"id":"li1","entity_status":"PAUSED","deleted":false,"daily_budget_amount_local_micro":50000000000000000,"end_time":"2026-12-20T00:00:00Z"}}' },
    ]);
    const manager = new XAdManager({ ...APP, writer: { setStatus }, activator: { activate, readStatus }, fetch, now: () => NOW });
    const target = { level: 'ad_set' as const, id: `${ACCOUNT_ID}_li1` };

    await manager.changeStatus(SECRET, target, 'active');
    await manager.changeStatus(SECRET, target, 'paused');
    await manager.changeStatus(SECRET, target, 'archived');
    expect(activate).toHaveBeenCalledTimes(1);
    expect(setStatus).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(0);

    await manager.setBudget(SECRET, target, VND_ACCOUNT, '50000000000');
    expect(calls[0]?.method).toBe('PUT');
    expect(new URLSearchParams(calls[0]?.body ?? '').get('daily_budget_amount_local_micro')).toBe('50000000000000000');

    await manager.setEndTime(SECRET, target, '2026-12-20T00:00:00+0700');
    expect(calls[1]?.method).toBe('PUT');
    expect(new URLSearchParams(calls[1]?.body ?? '').get('end_time')).toBe('2026-12-19T17:00:00Z');

    expect(await manager.read(SECRET, target, VND_ACCOUNT)).toEqual({
      status: 'paused',
      dailyBudget: '50000000000',
      endTime: '2026-12-20T00:00:00Z',
    });
  });
});

describe('host allowlist and ADR-0043 source-pin invariants (#8085)', () => {
  const code = (rel: string) =>
    readFileSync(new URL(rel, import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'))
      .join('\n');

  it('pins hosts to ads-api.x.com and api.x.com over https with manual redirect', async () => {
    expect(X_WRITE_HOSTS).toEqual(['ads-api.x.com', 'api.x.com']);
    expect(X_WRITE_API_VERSION).toBe('12');
    const { fetch, calls } = recorded([{ body: {} }]);
    const guarded = xAdsHostsOnly(fetch);
    for (const url of [
      'https://evil.example/12/accounts',
      'http://ads-api.x.com/12/accounts',
      'https://user:pass@ads-api.x.com/12/accounts',
      'https://api.x.com:8443/2/oauth2/revoke',
    ]) {
      await expect(guarded(url), url).rejects.toMatchObject({ kind: 'unknown', code: 'HOST_NOT_ALLOWED' });
    }
    expect(calls).toHaveLength(0);
    await guarded('https://api.x.com/2/oauth2/revoke');
    expect(calls[0]?.redirect).toBe('manual');
  });

  it('enforces PAUSED-only writer, no-raw-status-words manager, and GET-only state reader invariants', () => {
    const writeCode = code('../src/x-write.ts');
    expect(writeCode).not.toMatch(/\bACTIVE\b/);
    expect(writeCode).not.toMatch(/['"`]active['"`]/);
    expect(writeCode).not.toMatch(/\b(activate|unpause|resume)\w*\s*\(/i);
    expect(writeCode).not.toMatch(/configured_?status|configuredStatus/);
    expect(writeCode).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE)'/);
    expect(writeCode).toContain("entity_status: 'PAUSED'");

    const manageCode = code('../src/x-manage.ts');
    expect(manageCode).not.toMatch(/\b(ACTIVE|PAUSED|ARCHIVED)\b/);
    expect(manageCode).not.toMatch(/'(ENABLED|ENABLE|OPERATION_STATUS_ENABLE|DISABLE|OPERATION_STATUS_DISABLE|REMOVED)'/);
    expect(manageCode).toContain('this.writer.setStatus(');
    expect(manageCode).toContain('this.activator.activate(');

    const stateCode = code('../src/x-state.ts');
    expect(stateCode).not.toMatch(/\bACTIVE\b/);
    expect(stateCode).not.toMatch(/\b(PUT|PATCH|DELETE)\b|'(POST|PUT|PATCH|DELETE)'|mutate|status\/update|review_feedback/);
  });
});
