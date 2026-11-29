// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own partner app (#5491, slice 3 = Shopee), against the made-up Shopee: a partner connection seals a mark and the app's partner id (its PUBLIC id) and nothing else; the shop comes from the return and is sealed
// with the tokens; the wrapper fills the deployment's partner key in for each call (so Shopee's signature check passes with the DEPLOYMENT's key) and strips it from everything that is sealed (the authorize grant,
// the refresh result); a stored partner id that is not the deployment's current one is refused with no call; an own-app connection passes through untouched. No call to Shopee: the fetch is the fake.
import { describe, expect, it } from 'vitest';
import { MarketplaceProviderError } from '@ludy/mod-finance';
import { loadConfig } from '../src/config.ts';
import { channelRefreshers, marketplaceProvidersOf, shopeePartnerApp } from '../src/kernel.ts';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { partnerAppRefresher, partnerConnectSecret, withPartnerApp, type PartnerApp } from '../src/marketplace-partner-app.ts';
import { SHOPEE_HOSTS, shopeeCaller } from '../src/marketplace-shopee.ts';
import { shopeePartnerAuthorizeUrl, withShopeeAuthorize } from '../src/marketplace-shopee-authorize.ts';
import { shopeeMarketplace } from '../src/marketplace-shopee-orders.ts';
import { SHOPEE_TOKEN_HOSTS, ShopeeRefresher } from '../src/marketplace-shopee-token.ts';
import { fakeShopee } from './fake-shopee.ts';

const NOW = Date.parse('2026-11-21T03:00:00Z');
const ENDS = NOW + 200 * 86_400_000;
const SHOP = '77777';
// The deployment's app, and a different app a seller might have registered themselves.
const DEPLOYMENT = { partnerId: '1000099', partnerKey: 'deployment-only-shopee-partner-key' };
const OWN = { partnerId: '1000012', partnerKey: 'sellers-own-shopee-partner-key' };
const APP: PartnerApp = { publicField: 'partnerId', publicId: DEPLOYMENT.partnerId, fill: { partnerId: DEPLOYMENT.partnerId, partnerKey: DEPLOYMENT.partnerKey } };
const CONNECT = partnerConnectSecret(APP);
const BASE = { DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'unit-test-jwt-secret-0123456789abcdef', AUTH_ISSUER: 'crove-auth' };
const ENV = { MARKETPLACE_SHOPEE_PARTNER_ID: DEPLOYMENT.partnerId, MARKETPLACE_SHOPEE_PARTNER_KEY: DEPLOYMENT.partnerKey };

function setup(app: { partnerId: string; partnerKey: string } = DEPLOYMENT) {
  const fake = fakeShopee({ ...app, shopId: SHOP, accessToken: 'SHP_access', codes: ['CODE1', 'CODE2'], refreshToken: 'SHP_R0', authorizationEndsAtMs: ENDS, now: () => NOW });
  const options = { fetch: hostBoundFetch(SHOPEE_HOSTS, fake.fetch), now: () => new Date(NOW), spacingMs: 0, sleep: async () => undefined };
  const caller = shopeeCaller(options);
  const base = withShopeeAuthorize(shopeeMarketplace(options, caller), { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, fake.fetch), caller, now: () => new Date(NOW) });
  const refresher = new ShopeeRefresher({ fetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, fake.fetch), now: () => new Date(NOW) });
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

describe('what a Shopee partner connection seals at connect', () => {
  it('is a mark and the app\'s partner id, nothing else (no key, no shop id)', () => {
    expect(JSON.parse(CONNECT)).toEqual({ app: 'partner', partnerId: DEPLOYMENT.partnerId });
    expect(CONNECT).not.toContain(DEPLOYMENT.partnerKey);
  });
});

describe('the Shopee provider on the deployment\'s app', () => {
  it('asks for no key and no shop id to type, offers the partner id as the public id and keeps the rest of the provider', () => {
    const { provider, base } = setup();
    expect(provider.connectFields).toEqual([]);
    expect(provider.partnerApp).toEqual({ publicId: DEPLOYMENT.partnerId });
    expect(provider.authorizePublicField).toBe('partnerId');
    expect(JSON.stringify(provider.partnerApp)).not.toContain(DEPLOYMENT.partnerKey);
    expect(provider.id).toBe('shopee');
    expect(provider.hosts).toEqual(base.hosts);
  });

  it('says a connection that was never authorized is not authorized yet, without a call to Shopee', async () => {
    const { provider, fake } = setup();
    expect(await provider.testConnection(CONNECT)).toBe('api_not_enabled');
    expect(fake.calls).toHaveLength(0);
  });

  it('trades the code for the shop the return named, signed with the DEPLOYMENT\'s key, and seals no partner key', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(CONNECT, 'CODE1', { shopId: SHOP });
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    // The made-up Shopee checks the signature with the deployment's key: a grant at all proves the call was signed with it.
    expect(fake.calls.filter((c) => c.path === '/api/v2/auth/token/get')).toHaveLength(1);
    const sealed = JSON.parse(result.granted.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', partnerId: DEPLOYMENT.partnerId, shopId: SHOP, accessToken: expect.any(String), refreshToken: expect.any(String), authorizationEndsAt: new Date(ENDS).toISOString() });
    expect(Object.hasOwn(sealed, 'partnerKey')).toBe(false);
    expect(result.granted.secret).not.toContain(DEPLOYMENT.partnerKey);
    expect(result.granted.sellerRef).toBe(SHOP);
    expect(JSON.stringify(result)).not.toContain(DEPLOYMENT.partnerKey);
  });

  it('fails closed, with no call, when the return did not name the shop (or only a main account came back)', async () => {
    const { provider, fake } = setup();
    for (const returned of [undefined, {}, { shopId: 'abc' }]) {
      expect(await provider.authorize!(CONNECT, 'CODE1', returned as { shopId?: string } | undefined)).toEqual({ failed: 'NO_SHOP_ID' });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('reads orders from the sealed partner secret, the call signed with the deployment\'s key and carrying none in its address', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(CONNECT, 'CODE1', { shopId: SHOP });
    if (!('granted' in result)) throw new Error('not granted');
    expect(await provider.testConnection(result.granted.secret)).toBe('works');
    const page = await provider.listOrders(result.granted.secret, 'shopee', null);
    expect(page.orders).toEqual([]);
    expect(JSON.stringify(fake.calls)).not.toContain(DEPLOYMENT.partnerKey);
  });

  it('refuses a stored partner id that is not the deployment\'s, with no call to Shopee, on every call that takes a secret', async () => {
    const { provider, fake } = setup();
    const swapped = JSON.stringify({ app: 'partner', partnerId: OWN.partnerId, shopId: SHOP, accessToken: 'at' });
    expect(await provider.testConnection(swapped)).toBe('wrong_credentials');
    expect(await provider.authorize!(swapped, 'CODE1', { shopId: SHOP })).toEqual({ failed: 'APP_CHANGED' });
    expect(await kind(() => provider.listOrders(swapped, 'shopee', null))).toBe('credentials');
    expect(await kind(() => provider.orderFinance(swapped, '1'))).toBe('credentials');
    expect(await kind(() => provider.listStock(swapped))).toBe('credentials');
    expect(fake.calls).toHaveLength(0);
  });

  it('keeps an own-app connection working on the same deployment (the seller\'s own partner id, key and shop id, untouched, nothing stripped)', async () => {
    const { provider } = setup(OWN);
    const traded = await provider.authorize!(JSON.stringify({ ...OWN, shopId: SHOP }), 'CODE1', { shopId: SHOP });
    if (!('granted' in traded)) throw new Error('not granted');
    // An own-app grant is NOT stripped: it still seals the seller's own key, as before, and the shop.
    expect(JSON.parse(traded.granted.secret)).toMatchObject({ ...OWN, shopId: SHOP });
    expect(traded.granted.sellerRef).toBe(SHOP);
  });

  it('re-authorizing a partner connection for a shop other than the sealed one trades for the shop the return names, and the made-up Shopee that knows only the first shop refuses it: nothing is granted and no key is in the word', async () => {
    const s = setup();
    const first = await s.provider.authorize!(CONNECT, 'CODE1', { shopId: SHOP });
    if (!('granted' in first)) throw new Error('not granted');
    const before = s.fake.calls.filter((c) => c.path === '/api/v2/auth/token/get').length;
    const other = await s.provider.authorize!(first.granted.secret, 'CODE2', { shopId: '99999' });
    // The second trade was asked for the shop the RETURN named (not the sealed one), and Shopee refused it.
    const trades = s.fake.calls.filter((c) => c.path === '/api/v2/auth/token/get');
    expect(trades).toHaveLength(before + 1);
    expect(JSON.parse(trades.at(-1)?.body ?? '{}')).toMatchObject({ shop_id: 99999, partner_id: Number(DEPLOYMENT.partnerId) });
    expect(other).toMatchObject({ failed: expect.any(String) });
    expect('granted' in other).toBe(false);
    expect(JSON.stringify(other)).not.toContain(DEPLOYMENT.partnerKey);
  });

  it('without the deployment\'s app, a partner secret is refused by the adapter before any call (no key to sign with)', async () => {
    const { base, fake } = setup();
    expect(await base.authorize!(CONNECT, 'CODE1', { shopId: SHOP })).toEqual({ refused: 'BAD_SECRET' });
    expect(await kind(() => base.listOrders(CONNECT, 'shopee', null))).toBe('credentials');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('the Shopee refresher on the deployment\'s app', () => {
  async function authorized() {
    const s = setup();
    const result = await s.provider.authorize!(CONNECT, 'CODE1', { shopId: SHOP });
    if (!('granted' in result)) throw new Error('not granted');
    return { ...s, secret: result.granted.secret };
  }

  it('renews with the deployment\'s key and returns a secret that still holds no partner key', async () => {
    const { secret, refresher, fake } = await authorized();
    const renewed = await partnerAppRefresher(refresher, APP).refresh(secret);
    if (!('secret' in renewed)) throw new Error(`not renewed: ${JSON.stringify(renewed)}`);
    const sealed = JSON.parse(renewed.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', partnerId: DEPLOYMENT.partnerId, shopId: SHOP, accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(Object.hasOwn(sealed, 'partnerKey')).toBe(false);
    expect(renewed.secret).not.toContain(DEPLOYMENT.partnerKey);
    expect(fake.calls.filter((c) => c.path === '/api/v2/auth/access_token/get')).toHaveLength(1);
  });

  it('refuses a stored partner id that is not the deployment\'s, with no call', async () => {
    const { refresher, fake } = await authorized();
    const before = fake.calls.length;
    expect(await partnerAppRefresher(refresher, APP).refresh(JSON.stringify({ app: 'partner', partnerId: OWN.partnerId, shopId: SHOP, refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    expect(fake.calls).toHaveLength(before);
  });
});

describe('the consent address of the partner app', () => {
  it('is Shopee\'s newer address, built from the partner id alone (the key is not an input)', () => {
    const url = new URL(shopeePartnerAuthorizeUrl({ appKey: DEPLOYMENT.partnerId, redirectUri: 'https://app.example.test/marketplace/oauth/shopee/callback', state: 'S' }));
    expect(url.host).toBe('open.shopee.com');
    expect(url.pathname).toBe('/auth');
    expect(url.searchParams.get('partner_id')).toBe(DEPLOYMENT.partnerId);
    expect(url.toString()).not.toContain(DEPLOYMENT.partnerKey);
  });
});

describe('the deployment\'s Shopee app in the config, the providers and the refreshers', () => {
  it('is set both or neither, in a shape a connection\'s secret allows, and no error echoes a value', () => {
    expect(loadConfig({ ...BASE }).MARKETPLACE_SHOPEE_PARTNER_ID).toBeUndefined();
    expect(loadConfig({ ...BASE, ...ENV }).MARKETPLACE_SHOPEE_PARTNER_ID).toBe(DEPLOYMENT.partnerId);
    // An empty value is unset, as for every optional setting (docker compose passes an empty string).
    expect(loadConfig({ ...BASE, MARKETPLACE_SHOPEE_PARTNER_ID: '', MARKETPLACE_SHOPEE_PARTNER_KEY: '' }).MARKETPLACE_SHOPEE_PARTNER_KEY).toBeUndefined();
    for (const part of Object.keys(ENV) as Array<keyof typeof ENV>) {
      let message = '';
      try {
        loadConfig({ ...BASE, [part]: ENV[part] });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/set both MARKETPLACE_SHOPEE_PARTNER_ID and MARKETPLACE_SHOPEE_PARTNER_KEY, or neither/);
      expect(message).not.toContain(ENV[part]);
    }
    for (const bad of [{ MARKETPLACE_SHOPEE_PARTNER_ID: 'abc' }, { MARKETPLACE_SHOPEE_PARTNER_ID: '0123' }, { MARKETPLACE_SHOPEE_PARTNER_KEY: 'has a space' }]) {
      let message = '';
      try {
        loadConfig({ ...BASE, ...ENV, ...bad });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/MARKETPLACE_SHOPEE_PARTNER_(ID|KEY) is the (numeric partner id|partner key) of the Shopee app/);
      expect(message).not.toContain(Object.values(bad)[0]);
      expect(message).not.toContain(DEPLOYMENT.partnerKey);
    }
  });

  it('turns Shopee into a partner-app adapter only where both are set AND shopee is named, with the newer consent address', () => {
    const on = marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'shopee', ...ENV }).shopee;
    expect(on?.connectFields).toEqual([]);
    expect(on?.partnerApp).toEqual({ publicId: DEPLOYMENT.partnerId });
    // The consent address is chosen per connection by its public id: the deployment's partner id gets the newer unsigned address, a seller's own partner id keeps the legacy address their browser signs.
    const redirectUri = 'https://app.example.test/marketplace/oauth/shopee/callback';
    const forPartner = new URL(on?.authorizeUrl?.({ appKey: DEPLOYMENT.partnerId, redirectUri, state: 'S' }) ?? '');
    expect(`${forPartner.host}${forPartner.pathname}`).toBe('open.shopee.com/auth');
    const forOwn = new URL(on?.authorizeUrl?.({ appKey: OWN.partnerId, redirectUri, state: 'S' }) ?? '');
    expect(`${forOwn.host}${forOwn.pathname}`).toBe('partner.shopeemobile.com/api/v2/shop/auth_partner');
    expect(forOwn.searchParams.has('sign')).toBe(false);
    // The seller's own app stays where the app is not set (self-hosted), with the legacy address the browser signs, and the settings alone offer nothing.
    const own = marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'shopee' }).shopee;
    expect(own?.connectFields).toEqual(['partnerId', 'partnerKey', 'shopId']);
    expect(own?.partnerApp).toBeUndefined();
    expect(own?.authorizeUrl).not.toBe(shopeePartnerAuthorizeUrl);
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: '', ...ENV }).shopee).toBeUndefined();
    // The other platforms' settings do not turn Shopee into a partner adapter, and the other way round.
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'shopee', MARKETPLACE_LAZADA_APP_KEY: '900001', MARKETPLACE_LAZADA_APP_SECRET: 'x' }).shopee?.partnerApp).toBeUndefined();
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'lazada,tiktok_shop', ...ENV }).lazada?.partnerApp).toBeUndefined();
    expect(marketplaceProvidersOf({ MARKETPLACE_PROVIDERS: 'lazada,tiktok_shop', ...ENV }).tiktok_shop?.partnerApp).toBeUndefined();
  });

  it('builds the deployment\'s app with the partner id as its public id and the key as what the worker fills in', () => {
    expect(shopeePartnerApp(ENV)).toEqual(APP);
    expect(shopeePartnerApp({})).toBeNull();
    expect(shopeePartnerApp({ MARKETPLACE_SHOPEE_PARTNER_ID: DEPLOYMENT.partnerId })).toBeNull();
    expect(shopeePartnerApp({ MARKETPLACE_SHOPEE_PARTNER_KEY: DEPLOYMENT.partnerKey })).toBeNull();
  });

  it('wraps the Shopee refresher on the partner app: a stored partner id that is not the deployment\'s is refused with no call', async () => {
    const refresher = channelRefreshers(loadConfig({ ...BASE, MARKETPLACE_PROVIDERS: 'shopee', ...ENV })).marketplace_shopee;
    expect(await refresher?.refresh(JSON.stringify({ app: 'partner', partnerId: OWN.partnerId, shopId: SHOP, refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    // Without the settings the plain refresher reads the same secret as malformed (no key in it) and refuses it too, so a partner connection never renews without the deployment's app.
    const plain = channelRefreshers(loadConfig({ ...BASE, MARKETPLACE_PROVIDERS: 'shopee' })).marketplace_shopee;
    expect(await plain?.refresh(JSON.stringify({ app: 'partner', partnerId: DEPLOYMENT.partnerId, shopId: SHOP, refreshToken: 'rt' }))).toEqual({ refused: 'BAD_SECRET' });
  });
});
