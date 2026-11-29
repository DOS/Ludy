// SPDX-License-Identifier: AGPL-3.0-only
// The seller's authorization of a Shopee connection (#5471): the address of Shopee's consent page WITHOUT a signature (the seller's browser signs it, so no key is here), the trade of the one-time code for the
// pair through the made-up Shopee, and the check of the shop (a Vietnam shop in good standing; its authorization end is kept). Nothing the seller typed, no token and no code reaches an address or a result.
import { describe, expect, it } from 'vitest';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { SHOPEE_HOSTS, parseShopeeSecret, shopeeCaller } from '../src/marketplace-shopee.ts';
import { SHOPEE_AUTHORIZE_HOST, SHOPEE_AUTHORIZE_PATH, SHOPEE_PARTNER_AUTHORIZE_HOST, SHOPEE_PARTNER_AUTHORIZE_PATH, isShopeeAwaitingAuthorization, shopeeAuthorizeUrl, shopeePartnerAuthorizeUrl, withShopeeAuthorize } from '../src/marketplace-shopee-authorize.ts';
import { shopeeMarketplace } from '../src/marketplace-shopee-orders.ts';
import { SHOPEE_TOKEN_HOSTS } from '../src/marketplace-shopee-token.ts';
import { fakeShopee, type FakeShopeeOptions } from './fake-shopee.ts';

const NOW = Date.parse('2026-11-21T03:00:00Z');
const PARTNER = { partnerId: '1000012', partnerKey: 'test-only-partner-key' };
const SHOP = '77777';
const TYPED = JSON.stringify({ ...PARTNER, shopId: SHOP });
const ENDS = NOW + 200 * 86_400_000;

function setup(over: Partial<FakeShopeeOptions> = {}) {
  const fake = fakeShopee({ ...PARTNER, shopId: SHOP, accessToken: 'SHP_access', codes: ['CODE1', 'CODE2'], refreshToken: 'SHP_R0', authorizationEndsAtMs: ENDS, now: () => NOW, ...over });
  const options = { fetch: hostBoundFetch(SHOPEE_HOSTS, fake.fetch), now: () => new Date(NOW), spacingMs: 0, sleep: async () => undefined };
  const caller = shopeeCaller(options);
  const provider = withShopeeAuthorize(shopeeMarketplace(options, caller), { tokenFetch: hostBoundFetch(SHOPEE_TOKEN_HOSTS, fake.fetch), caller, now: () => new Date(NOW) });
  return { fake, provider };
}

// Everything a result could leak, in one text.
const leaks = (result: unknown): string[] => [PARTNER.partnerKey, 'CODE1', 'SHP_access', 'SHP_R0', 'partner.shopeemobile.com'].filter((word) => JSON.stringify(result).includes(word));

describe("the address of Shopee's consent page", () => {
  it('is on the partner host with the partner id and the redirect, WITHOUT a timestamp or a signature, and the state rides inside the redirect', () => {
    const url = new URL(shopeeAuthorizeUrl({ appKey: PARTNER.partnerId, redirectUri: 'https://app.example.test/marketplace/oauth/shopee/callback', state: 'STATE-VALUE' }));
    expect(url.origin).toBe(`https://${SHOPEE_AUTHORIZE_HOST}`);
    expect(url.pathname).toBe(SHOPEE_AUTHORIZE_PATH);
    expect([...url.searchParams.keys()].sort()).toEqual(['partner_id', 'redirect']);
    expect(url.searchParams.get('partner_id')).toBe(PARTNER.partnerId);
    const redirect = new URL(url.searchParams.get('redirect') ?? '');
    expect(redirect.origin + redirect.pathname).toBe('https://app.example.test/marketplace/oauth/shopee/callback');
    expect(redirect.searchParams.get('state')).toBe('STATE-VALUE');
    // No key and no signature in the address the API builds: the browser adds them.
    expect(url.toString()).not.toMatch(/sign|timestamp|key/i);
  });

  it('encodes a state with characters of a query, never splitting it into another parameter', () => {
    const url = new URL(shopeeAuthorizeUrl({ appKey: PARTNER.partnerId, redirectUri: 'https://app.example.test/marketplace/oauth/shopee/callback', state: 'a&code=evil&shop_id=1' }));
    const redirect = new URL(url.searchParams.get('redirect') ?? '');
    expect(redirect.searchParams.get('state')).toBe('a&code=evil&shop_id=1');
    expect(redirect.searchParams.get('code')).toBeNull();
    expect([...url.searchParams.keys()].sort()).toEqual(['partner_id', 'redirect']);
  });

  it('is added to the provider with the three connect fields and the partner id as the public id, and the rest of the provider stays', () => {
    const { provider } = setup();
    expect(provider.id).toBe('shopee');
    expect(provider.connectFields).toEqual(['partnerId', 'partnerKey', 'shopId']);
    expect(provider.authorizePublicField).toBe('partnerId');
    expect(provider.authorizeUrl).toBe(shopeeAuthorizeUrl);
    expect(typeof provider.authorize).toBe('function');
    expect(provider.hosts).toEqual([...SHOPEE_HOSTS]);
  });
});

describe('a connection nobody has authorized yet', () => {
  it('reads "not authorized yet" without a call, and a token Shopee refuses as refused', async () => {
    const { provider, fake } = setup();
    expect(await provider.testConnection(TYPED)).toBe('api_not_enabled');
    expect(fake.calls).toHaveLength(0);
    expect(isShopeeAwaitingAuthorization(TYPED)).toBe(true);
    expect(isShopeeAwaitingAuthorization(JSON.stringify({ ...PARTNER, shopId: SHOP, accessToken: 'x' }))).toBe(false);
    expect(isShopeeAwaitingAuthorization('garbage')).toBe(false);
    expect(isShopeeAwaitingAuthorization(JSON.stringify({ partnerId: 'abc', partnerKey: 'x', shopId: SHOP }))).toBe(false);
    expect(isShopeeAwaitingAuthorization(JSON.stringify({ ...PARTNER, shopId: '0' }))).toBe(false);
    expect(await provider.testConnection(JSON.stringify({ ...PARTNER, shopId: SHOP, accessToken: 'bad-token' }))).toBe('wrong_credentials');
  });
});

describe('the trade of the code and the check of the shop', () => {
  it('stores the pair with the typed partner and shop and the end of the authorization, and the provider reads it back', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(TYPED, 'CODE1');
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    expect(result.granted.accessExpiresAt.getTime()).toBe(NOW + 4 * 3_600_000);
    // The date the card tells the seller to authorize again by is the end of the authorization, which a refresh never moves.
    expect(result.granted.refreshExpiresAt?.getTime()).toBe(ENDS);
    const sealed = JSON.parse(result.granted.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ ...PARTNER, shopId: SHOP, authorizationEndsAt: new Date(ENDS).toISOString() });
    expect(typeof sealed.accessToken).toBe('string');
    expect(typeof sealed.refreshToken).toBe('string');
    expect(parseShopeeSecret(result.granted.secret)).toMatchObject({ partnerId: PARTNER.partnerId, shopId: SHOP });
    // The same secret then passes the test and the shop's name is nowhere in it.
    expect(await provider.testConnection(result.granted.secret)).toBe('works');
    expect(result.granted.secret).not.toContain('Cửa hàng');
    // The code went to the token path once, and the shop info was read with the new token.
    expect(fake.calls.filter((c) => c.path === '/api/v2/auth/token/get')).toHaveLength(1);
    expect(fake.calls.some((c) => c.path === '/api/v2/shop/get_shop_info')).toBe(true);
  });

  it('names the shop as the seller reference, so the finance command can refuse an authorization onto another shop (#4285)', async () => {
    const { provider } = setup();
    const result = await provider.authorize!(TYPED, 'CODE1');
    if (!('granted' in result)) throw new Error('not granted');
    expect(result.granted.sellerRef).toBe(SHOP);
    expect(result.granted.sellerRef).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(JSON.parse(result.granted.secret).shopId).toBe(result.granted.sellerRef);
  });

  it('keeps only a Vietnam shop in good standing: another market, a banned shop or a frozen one fails in words, with nothing stored', async () => {
    for (const over of [{ shopRegion: 'TH' }, { shopStatus: 'BANNED' }, { shopStatus: 'FROZEN' }]) {
      const { provider } = setup(over);
      const result = await provider.authorize!(TYPED, 'CODE1');
      expect(result).toEqual({ failed: 'NOT_LOCAL_SHOP' });
      expect(leaks(result)).toEqual([]);
    }
  });

  it('says `failed` when the shop info cannot be read, and fails for a code Shopee does not accept, without keeping any text', async () => {
    const down = setup({ intercept: (path) => (path === '/api/v2/shop/get_shop_info' ? new Response('down', { status: 503 }) : undefined) });
    const downResult = await down.provider.authorize!(TYPED, 'CODE1');
    expect(downResult).toEqual({ failed: 'SHOP' });
    expect(leaks(downResult)).toEqual([]);
    const { provider } = setup();
    const badCode = await provider.authorize!(TYPED, 'NOT-A-CODE');
    expect(badCode).toMatchObject({ failed: expect.any(String) });
    expect(leaks(badCode)).toEqual([]);
    // A used code is not asked again: CODE1 works once.
    expect(await provider.authorize!(TYPED, 'CODE1')).toMatchObject({ granted: expect.any(Object) });
    expect(await provider.authorize!(TYPED, 'CODE1')).toMatchObject({ failed: expect.any(String) });
  });

  it("refuses a secret that is not the seller's typed fields without calling Shopee", async () => {
    const { provider, fake } = setup();
    for (const bad of ['garbage', '{}', JSON.stringify({ partnerId: 1, partnerKey: 2, shopId: 3 }), JSON.stringify({ ...PARTNER, shopId: 'abc' }), JSON.stringify({ partnerId: PARTNER.partnerId, partnerKey: 'a b', shopId: SHOP })]) {
      expect(await provider.authorize!(bad, 'CODE1')).toEqual({ refused: 'BAD_SECRET' });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('a shop that gives no end for its authorization is still kept, with no reauthorize date', async () => {
    const { provider } = setup({ intercept: (path) => (path === '/api/v2/shop/get_shop_info' ? new Response(JSON.stringify({ request_id: 'r', error: '', message: '', shop_name: 'Shop', region: 'VN', status: 'NORMAL', response: {} }), { status: 200, headers: { 'content-type': 'application/json' } }) : undefined) });
    const result = await provider.authorize!(TYPED, 'CODE1');
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    expect(result.granted.refreshExpiresAt).toBeNull();
    expect(JSON.parse(result.granted.secret)).not.toHaveProperty('authorizationEndsAt');
  });
});

describe("Ludy's own partner app (#5491, slice 3): the newer consent address and the shop from the return", () => {
  // The secret of a partner connection once the deployment's partner id and key are filled in: no shop id yet.
  const PARTNER_SECRET = JSON.stringify(PARTNER);

  it("is Shopee's newer address with every parameter the guide lists, signed by nothing, the state as sent and the redirect address encoded once (not confirmed by a live check, #2522)", () => {
    const url = new URL(shopeePartnerAuthorizeUrl({ appKey: PARTNER.partnerId, redirectUri: 'https://app.example.test/marketplace/oauth/shopee/callback', state: 'STATE-VALUE' }));
    expect(url.origin).toBe(`https://${SHOPEE_PARTNER_AUTHORIZE_HOST}`);
    expect(url.pathname).toBe(SHOPEE_PARTNER_AUTHORIZE_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({ partner_id: PARTNER.partnerId, auth_type: 'seller', redirect_uri: 'https://app.example.test/marketplace/oauth/shopee/callback', response_type: 'code', state: 'STATE-VALUE' });
    // No key and no signature in the address: nothing here is signed, so the partner key is not needed to build it.
    expect(url.toString()).not.toMatch(/sign|timestamp|key/i);
    // A state with characters of a query is encoded, never split into another parameter.
    const odd = new URL(shopeePartnerAuthorizeUrl({ appKey: PARTNER.partnerId, redirectUri: 'https://app.example.test/marketplace/oauth/shopee/callback', state: 'a&code=evil&shop_id=1' }));
    expect(odd.searchParams.get('state')).toBe('a&code=evil&shop_id=1');
    expect(odd.searchParams.get('code')).toBeNull();
    expect(odd.searchParams.get('shop_id')).toBeNull();
  });

  it('reads a partner connection that was never authorized (partner id and key, no shop id) as not authorized yet, without a call', async () => {
    const { provider, fake } = setup();
    expect(isShopeeAwaitingAuthorization(PARTNER_SECRET)).toBe(true);
    expect(await provider.testConnection(PARTNER_SECRET)).toBe('api_not_enabled');
    expect(fake.calls).toHaveLength(0);
    // Still not authorized yet only without a token, and a shop id that is present must be a shop id.
    expect(isShopeeAwaitingAuthorization(JSON.stringify({ ...PARTNER, accessToken: 'x' }))).toBe(false);
    expect(isShopeeAwaitingAuthorization(JSON.stringify({ ...PARTNER, shopId: 'abc' }))).toBe(false);
  });

  it('trades the code for the shop the return named, seals that shop id and names it as the seller reference', async () => {
    const { provider, fake } = setup();
    const result = await provider.authorize!(PARTNER_SECRET, 'CODE1', { shopId: SHOP });
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    expect(result.granted.sellerRef).toBe(SHOP);
    const sealed = JSON.parse(result.granted.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ ...PARTNER, shopId: SHOP, authorizationEndsAt: new Date(ENDS).toISOString() });
    expect(parseShopeeSecret(result.granted.secret)).toMatchObject({ partnerId: PARTNER.partnerId, shopId: SHOP });
    expect(fake.calls.filter((c) => c.path === '/api/v2/auth/token/get')).toHaveLength(1);
    expect(await provider.testConnection(result.granted.secret)).toBe('works');
  });

  it('fails in words, with no call to Shopee and the code unspent, when neither the secret nor the return names the shop', async () => {
    const { provider, fake } = setup();
    for (const returned of [undefined, {}, { shopId: 'abc' }, { shopId: '0' }]) {
      const result = await provider.authorize!(PARTNER_SECRET, 'CODE1', returned as { shopId?: string } | undefined);
      expect(result).toEqual({ failed: 'NO_SHOP_ID' });
      expect(leaks(result)).toEqual([]);
    }
    expect(fake.calls).toHaveLength(0);
    // The code was not spent on a guess: it still works once the shop is known.
    expect(await provider.authorize!(PARTNER_SECRET, 'CODE1', { shopId: SHOP })).toMatchObject({ granted: expect.any(Object) });
  });

  it('the shop the return names wins over the one in the secret, so a different shop reaches the finance command as the seller reference and is refused there (#4285), and the secret\'s shop is used when the return names none', async () => {
    const { provider } = setup({ shopId: '99999' });
    // The seller authorized shop 99999 while the connection holds shop 77777: the trade is for 99999 and the seller reference says so.
    const other = await provider.authorize!(TYPED, 'CODE1', { shopId: '99999' });
    if (!('granted' in other)) throw new Error(`not granted: ${JSON.stringify(other)}`);
    expect(other.granted.sellerRef).toBe('99999');
    expect(JSON.parse(other.granted.secret).shopId).toBe('99999');
    // The return named no shop (or one that is not a shop id): the secret's own shop is traded, as before this follow-up.
    for (const returned of [undefined, {}, { shopId: 'abc' }]) {
      const fresh = setup();
      const result = await fresh.provider.authorize!(TYPED, 'CODE1', returned as { shopId?: string } | undefined);
      if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
      expect(result.granted.sellerRef).toBe(SHOP);
    }
  });

  it('a code for a shop other than the one named fails the trade, with nothing stored (the return cannot make Ludy read another shop)', async () => {
    const { provider } = setup();
    const result = await provider.authorize!(PARTNER_SECRET, 'CODE1', { shopId: '88888' });
    expect(result).toMatchObject({ failed: expect.any(String) });
    expect(leaks(result)).toEqual([]);
  });
});
