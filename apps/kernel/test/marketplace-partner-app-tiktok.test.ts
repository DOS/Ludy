// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own partner app (#5491, slice 2 = TikTok Shop), against the made-up TikTok: a partner connection seals a mark and the app's Service ID (its PUBLIC id) and nothing else; the wrapper fills the
// deployment's app key and secret in for each call (so TikTok's own signature check passes with the DEPLOYMENT's secret) and strips them from everything that is sealed (the authorize grant, the refresh result);
// a stored Service ID that is not the deployment's current one is refused with no call; an own-app connection passes through untouched. No call to TikTok: the fetch is the fake.
import { describe, expect, it } from 'vitest';
import { MarketplaceProviderError } from '@ludy/mod-finance';
import { loadConfig } from '../src/config.ts';
import { channelRefreshers, marketplaceProvidersOf, tiktokPartnerApp } from '../src/kernel.ts';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { partnerAppRefresher, partnerConnectSecret, withPartnerApp, type PartnerApp } from '../src/marketplace-partner-app.ts';
import { TIKTOK_HOSTS, tiktokCaller } from '../src/marketplace-tiktok.ts';
import { tiktokMarketplace } from '../src/marketplace-tiktok-orders.ts';
import { withTiktokAuthorize } from '../src/marketplace-tiktok-authorize.ts';
import { TIKTOK_TOKEN_HOSTS, TiktokRefresher } from '../src/marketplace-tiktok-token.ts';
import { fakeShop, fakeTiktok } from './fake-tiktok.ts';

const NOW = Date.parse('2026-11-21T03:00:00Z');
const DAY = 86_400_000;
// The deployment's app, and a different app a seller might have registered themselves.
const DEPLOYMENT = { appKey: '6dep0key', appSecret: 'deployment-only-tiktok-secret', serviceId: '7000000000099' };
const OWN = { appKey: '123abc', appSecret: 'sellers-own-tiktok-secret', serviceId: '7000000000001' };
const APP: PartnerApp = { publicField: 'serviceId', publicId: DEPLOYMENT.serviceId, fill: { appKey: DEPLOYMENT.appKey, appSecret: DEPLOYMENT.appSecret, serviceId: DEPLOYMENT.serviceId } };
const CONNECT = partnerConnectSecret(APP);
const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'crove-auth' };
const ENV = { MARKETPLACE_TIKTOK_APP_KEY: DEPLOYMENT.appKey, MARKETPLACE_TIKTOK_APP_SECRET: DEPLOYMENT.appSecret, MARKETPLACE_TIKTOK_SERVICE_ID: DEPLOYMENT.serviceId };

function setup(app: { appKey: string; appSecret: string } = DEPLOYMENT) {
  const fake = fakeTiktok({ appKey: app.appKey, appSecret: app.appSecret, accessToken: 'TTP_access', codes: ['CODE1', 'CODE2'], refreshToken: 'TTP_R0', shops: [fakeShop()], now: () => NOW });
  const options = { fetch: hostBoundFetch(TIKTOK_HOSTS, fake.fetch), now: () => new Date(NOW), sleep: async () => undefined };
  const caller = tiktokCaller(options);
  const base = withTiktokAuthorize(tiktokMarketplace(options, caller), { tokenFetch: hostBoundFetch(TIKTOK_TOKEN_HOSTS, fake.fetch), caller, now: () => new Date(NOW) });
  const refresher = (at: number) => new TiktokRefresher({ fetch: hostBoundFetch(TIKTOK_TOKEN_HOSTS, fake.fetch), now: () => new Date(at) });
  return { fake, base, provider: withPartnerApp(base, APP), refresher };
}

const kind = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'no error';
  } catch (error) {
    return error instanceof MarketplaceProviderError ? error.kind : `other: ${String(error)}`;
  }
};

describe('what a TikTok Shop partner connection seals at connect', () => {
  it('is a mark and the app\'s Service ID, nothing else', () => {
    expect(JSON.parse(CONNECT)).toEqual({ app: 'partner', serviceId: DEPLOYMENT.serviceId });
    expect(CONNECT).not.toContain(DEPLOYMENT.appSecret);
    expect(CONNECT).not.toContain(DEPLOYMENT.appKey);
  });
});

describe('the TikTok Shop provider on the deployment\'s app', () => {
  it('asks for no key to type, offers the Service ID as the public id and keeps the rest of the provider', () => {
    const { provider, base } = setup();
    expect(provider.connectFields).toEqual([]);
    expect(provider.partnerApp).toEqual({ publicId: DEPLOYMENT.serviceId });
    expect(provider.authorizePublicField).toBe('serviceId');
    expect(JSON.stringify(provider.partnerApp)).not.toContain(DEPLOYMENT.appSecret);
    expect(provider.id).toBe('tiktok_shop');
    expect(provider.authorizeUrl).toBe(base.authorizeUrl);
    expect(provider.hosts).toEqual(base.hosts);
  });

  it('says a connection that was never authorized is not authorized yet, without a call to TikTok', async () => {
    const { provider, fake } = setup();
    expect(await provider.testConnection(CONNECT)).toBe('api_not_enabled');
    expect(fake.calls).toHaveLength(0);
  });

  it('trades the code with the DEPLOYMENT\'s key and secret and seals no app key or secret, keeping the Service ID, the shop and the tokens', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(CONNECT, 'CODE1');
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    // The made-up TikTok checks the app key and secret it was given: a grant at all proves the call used the deployment's.
    const trade = fake.calls.filter((c) => c.path === '/api/v2/token/get');
    expect(trade).toHaveLength(1);
    expect(trade[0]?.query.app_key).toBe(DEPLOYMENT.appKey);
    const sealed = JSON.parse(result.granted.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', serviceId: DEPLOYMENT.serviceId, shopCipher: fakeShop().cipher, shopId: fakeShop().id, accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(Object.hasOwn(sealed, 'appKey')).toBe(false);
    expect(Object.hasOwn(sealed, 'appSecret')).toBe(false);
    expect(result.granted.secret).not.toContain(DEPLOYMENT.appSecret);
    expect(result.granted.sellerRef).toBe(fakeShop().id);
    expect(JSON.stringify(result)).not.toContain(DEPLOYMENT.appSecret);
  });

  it('reads orders from the sealed partner secret, the call signed with the deployment\'s secret and carrying none in its address', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(CONNECT, 'CODE1');
    if (!('granted' in result)) throw new Error('not granted');
    expect(await provider.testConnection(result.granted.secret)).toBe('works');
    const page = await provider.listOrders(result.granted.secret, 'tiktok_shop', null);
    expect(page.orders).toEqual([]);
    // TikTok's token call carries the app secret in its query (its documented shape, built only in the token module), so the check is on the calls to the API host: signed with it, carrying none.
    const apiCalls = fake.calls.filter((c) => c.host === 'open-api.tiktokglobalshop.com');
    expect(apiCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(apiCalls)).not.toContain(DEPLOYMENT.appSecret);
  });

  it('refuses a stored Service ID that is not the deployment\'s, with no call to TikTok, on every call that takes a secret', async () => {
    const { provider, fake } = setup();
    const swapped = JSON.stringify({ app: 'partner', serviceId: OWN.serviceId, accessToken: 'at' });
    expect(await provider.testConnection(swapped)).toBe('wrong_credentials');
    expect(await provider.authorize!(swapped, 'CODE1')).toEqual({ failed: 'APP_CHANGED' });
    expect(await kind(() => provider.listOrders(swapped, 'tiktok_shop', null))).toBe('credentials');
    expect(await kind(() => provider.orderFinance(swapped, '1'))).toBe('credentials');
    expect(await kind(() => provider.listStock(swapped))).toBe('credentials');
    expect(fake.calls).toHaveLength(0);
  });

  it('keeps an own-app connection working on the same deployment (the seller\'s own key, secret and Service ID, untouched)', async () => {
    const { provider } = setup(OWN);
    const traded = await provider.authorize!(JSON.stringify(OWN), 'CODE1');
    if (!('granted' in traded)) throw new Error('not granted');
    // An own-app grant is NOT stripped: it still seals the seller's own key and secret, as before.
    expect(JSON.parse(traded.granted.secret)).toMatchObject({ appKey: OWN.appKey, appSecret: OWN.appSecret, serviceId: OWN.serviceId });
  });

  it('without the deployment\'s app, a partner secret is refused by the adapter before any call (no secret to sign with)', async () => {
    const { base, fake } = setup();
    expect(await base.authorize!(CONNECT, 'CODE1')).toEqual({ refused: 'BAD_SECRET' });
    expect(await kind(() => base.listOrders(CONNECT, 'tiktok_shop', null))).toBe('credentials');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('the TikTok Shop refresher on the deployment\'s app', () => {
  async function authorized() {
    const s = setup();
    const result = await s.provider.authorize!(CONNECT, 'CODE1');
    if (!('granted' in result)) throw new Error('not granted');
    return { ...s, secret: result.granted.secret };
  }

  it('renews with the deployment\'s key and secret and returns a secret that still holds neither', async () => {
    const { secret, refresher, fake } = await authorized();
    const renewed = await partnerAppRefresher(refresher(NOW + DAY), APP).refresh(secret);
    if (!('secret' in renewed)) throw new Error(`not renewed: ${JSON.stringify(renewed)}`);
    const sealed = JSON.parse(renewed.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', serviceId: DEPLOYMENT.serviceId, shopId: fakeShop().id, accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(Object.hasOwn(sealed, 'appKey')).toBe(false);
    expect(Object.hasOwn(sealed, 'appSecret')).toBe(false);
    expect(renewed.secret).not.toContain(DEPLOYMENT.appSecret);
    const refreshCalls = fake.calls.filter((c) => c.path === '/api/v2/token/refresh');
    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]?.query.app_key).toBe(DEPLOYMENT.appKey);
  });

  it('refuses a stored Service ID that is not the deployment\'s, with no call', async () => {
    const { refresher, fake } = await authorized();
    const before = fake.calls.length;
    expect(await partnerAppRefresher(refresher(NOW + DAY), APP).refresh(JSON.stringify({ app: 'partner', serviceId: OWN.serviceId, refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('the deployment\'s TikTok Shop app in the config, the providers and the refreshers', () => {
  it('is set all together or not at all, in a shape a connection\'s secret allows, and no error echoes a value', () => {
    const none = loadConfig({ ...BASE });
    expect(none.MARKETPLACE_TIKTOK_APP_KEY).toBeUndefined();
    expect(loadConfig({ ...BASE, ...ENV }).MARKETPLACE_TIKTOK_SERVICE_ID).toBe(DEPLOYMENT.serviceId);
    // An empty value is unset, as for every optional setting (docker compose passes an empty string).
    expect(loadConfig({ ...BASE, MARKETPLACE_TIKTOK_APP_KEY: '', MARKETPLACE_TIKTOK_APP_SECRET: '', MARKETPLACE_TIKTOK_SERVICE_ID: '' }).MARKETPLACE_TIKTOK_APP_KEY).toBeUndefined();
    for (const part of Object.keys(ENV) as Array<keyof typeof ENV>) {
      const partial = { ...BASE, [part]: ENV[part] };
      expect(() => loadConfig(partial)).toThrow(/set all of MARKETPLACE_TIKTOK_APP_KEY, MARKETPLACE_TIKTOK_APP_SECRET and MARKETPLACE_TIKTOK_SERVICE_ID, or none/);
      let message = '';
      try {
        loadConfig(partial);
      } catch (error) {
        message = String(error);
      }
      expect(message).not.toContain(ENV[part]);
    }
    const bad = 'has a space';
    for (const part of Object.keys(ENV) as Array<keyof typeof ENV>) {
      let message = '';
      try {
        loadConfig({ ...BASE, ...ENV, [part]: bad });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/MARKETPLACE_TIKTOK_(APP_KEY|APP_SECRET|SERVICE_ID) is the (app key|app secret|Service ID) of the TikTok Shop app/);
      expect(message).not.toContain(bad);
      expect(message).not.toContain(DEPLOYMENT.appSecret);
    }
  });

  it('turns TikTok Shop into a partner-app adapter only where all three are set AND tiktok_shop is named', () => {
    const on = marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'tiktok_shop', ...ENV }).tiktok_shop;
    expect(on?.connectFields).toEqual([]);
    expect(on?.partnerApp).toEqual({ publicId: DEPLOYMENT.serviceId });
    expect(typeof on?.authorizeUrl).toBe('function');
    // The seller's own app stays where the app is not set (self-hosted), and the settings alone offer nothing.
    const own = marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'tiktok_shop' }).tiktok_shop;
    expect(own?.connectFields).toEqual(['appKey', 'appSecret', 'serviceId']);
    expect(own?.partnerApp).toBeUndefined();
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: '', ...ENV }).tiktok_shop).toBeUndefined();
    // Lazada's own settings do not turn TikTok Shop into a partner adapter, and the other way round.
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'tiktok_shop', MARKETPLACE_LAZADA_APP_KEY: '900001', MARKETPLACE_LAZADA_APP_SECRET: 'x' }).tiktok_shop?.partnerApp).toBeUndefined();
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'lazada', ...ENV }).lazada?.partnerApp).toBeUndefined();
  });

  it('builds the deployment\'s app with the Service ID as its public id and the key and secret as what the worker fills in', () => {
    expect(tiktokPartnerApp(ENV)).toEqual(APP);
    expect(tiktokPartnerApp({})).toBeNull();
    expect(tiktokPartnerApp({ MARKETPLACE_TIKTOK_APP_KEY: DEPLOYMENT.appKey, MARKETPLACE_TIKTOK_APP_SECRET: DEPLOYMENT.appSecret })).toBeNull();
    expect(tiktokPartnerApp({ MARKETPLACE_TIKTOK_SERVICE_ID: DEPLOYMENT.serviceId })).toBeNull();
  });

  it('wraps the TikTok Shop refresher on the partner app: a stored Service ID that is not the deployment\'s is refused with no call', async () => {
    const refresher = channelRefreshers(loadConfig({ ...BASE, MARKETPLACE_PROVIDERS: 'tiktok_shop', ...ENV })).marketplace_tiktok_shop;
    expect(await refresher?.refresh(JSON.stringify({ app: 'partner', serviceId: OWN.serviceId, refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    // Without the settings the plain refresher reads the same secret as malformed (no app key or secret in it) and refuses it too, so a partner connection never renews without the deployment's app.
    const plain = channelRefreshers(loadConfig({ ...BASE, MARKETPLACE_PROVIDERS: 'tiktok_shop' })).marketplace_tiktok_shop;
    expect(await plain?.refresh(JSON.stringify({ app: 'partner', serviceId: DEPLOYMENT.serviceId, refreshToken: 'rt' }))).toEqual({ refused: 'BAD_SECRET' });
  });
});
