// SPDX-License-Identifier: AGPL-3.0-only
// Ludy's own partner app (#5491, slice 1 = Lazada), against the made-up Lazada: a partner connection seals a mark and the app's PUBLIC id and nothing else; the wrapper fills the deployment's key and secret in
// for each call (so the platform's own signature check passes with the DEPLOYMENT's secret) and strips them from everything that is sealed (the authorize grant, the refresh result); a stored public id that
// is not the deployment's current one is refused with no call; an own-app connection passes through untouched. No call to Lazada: the fetch is the fake.
import { describe, expect, it } from 'vitest';
import { MarketplaceProviderError } from '@ludy/mod-finance';
import { hostBoundFetch } from '../src/marketplace-adapter-kit.ts';
import { lazadaMarketplace, LAZADA_HOSTS } from '../src/marketplace-lazada.ts';
import { withLazadaAuthorize } from '../src/marketplace-lazada-authorize.ts';
import { LAZADA_TOKEN_HOSTS, LazadaRefresher } from '../src/marketplace-lazada-token.ts';
import { PARTNER_APP_MARK, partnerAppRefresher, partnerConnectSecret, resolvePartnerSecret, sealablePartnerSecret, withPartnerApp, type PartnerApp } from '../src/marketplace-partner-app.ts';
import { lazadaPartnerApp } from '../src/kernel.ts';
import { fakeLazada } from './fake-lazada.ts';
import { fakeLazadaToken } from './fake-lazada-token.ts';

const NOW = Date.parse('2026-11-21T03:00:00Z');
// The deployment's app, and a different app a seller might have registered themselves.
const DEPLOYMENT = { key: '900001', secret: 'deployment-only-app-secret' };
const OWN = { key: '123456', secret: 'sellers-own-app-secret' };
const APP: PartnerApp = { publicField: 'appKey', publicId: DEPLOYMENT.key, fill: { appKey: DEPLOYMENT.key, appSecret: DEPLOYMENT.secret } };
const CONNECT = partnerConnectSecret(APP);

function setup(app: { key: string; secret: string } = DEPLOYMENT) {
  const token = fakeLazadaToken({ appKey: app.key, appSecret: app.secret, refreshToken: 'refresh-token-0', refreshExpiresAtMs: NOW + 150 * 86_400_000, codes: ['auth-code-1'], now: () => NOW });
  // The orders the fake serves answer to the first access token the token fake issues.
  const orders = fakeLazada({ appKey: app.key, appSecret: app.secret, accessToken: 'access-token-1', orders: [] });
  const options = { fetch: hostBoundFetch(LAZADA_HOSTS, orders.fetch), now: () => new Date(NOW), sleep: async () => undefined };
  const base = withLazadaAuthorize(lazadaMarketplace(options), { tokenFetch: hostBoundFetch(LAZADA_TOKEN_HOSTS, token.fetch), now: () => new Date(NOW) });
  const refresher = new LazadaRefresher({ fetch: hostBoundFetch(LAZADA_TOKEN_HOSTS, token.fetch), now: () => new Date(NOW) });
  return { token, orders, base, provider: withPartnerApp(base, APP), refresher };
}

const kind = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'no error';
  } catch (error) {
    return error instanceof MarketplaceProviderError ? error.kind : `other: ${String(error)}`;
  }
};

describe('what a partner connection seals at connect', () => {
  it('is a mark and the app\'s public id, nothing else', () => {
    expect(JSON.parse(CONNECT)).toEqual({ app: PARTNER_APP_MARK, appKey: DEPLOYMENT.key });
    expect(CONNECT).not.toContain(DEPLOYMENT.secret);
  });
});

describe('resolvePartnerSecret', () => {
  it('fills the deployment\'s key and secret into a partner secret, keeping the tokens and leaving the mark out', () => {
    const stored = JSON.stringify({ app: 'partner', appKey: DEPLOYMENT.key, accessToken: 'at', refreshToken: 'rt', sellerId: '1000100' });
    const resolved = resolvePartnerSecret(stored, APP);
    if ('problem' in resolved) throw new Error('not resolved');
    expect(resolved.partner).toBe(true);
    expect(JSON.parse(resolved.secret)).toEqual({ appKey: DEPLOYMENT.key, appSecret: DEPLOYMENT.secret, accessToken: 'at', refreshToken: 'rt', sellerId: '1000100' });
  });

  it('lets an own-app secret (no mark) and a text that is not an object pass through untouched', () => {
    const own = JSON.stringify({ appKey: OWN.key, appSecret: OWN.secret, accessToken: 'at' });
    expect(resolvePartnerSecret(own, APP)).toEqual({ secret: own, partner: false });
    expect(resolvePartnerSecret('not json', APP)).toEqual({ secret: 'not json', partner: false });
    expect(resolvePartnerSecret('"sandbox"', APP)).toEqual({ secret: '"sandbox"', partner: false });
  });

  it('refuses a stored public id that is not the deployment\'s current one (the app was swapped): tokens of app A are never signed as app B', () => {
    const stored = JSON.stringify({ app: 'partner', appKey: OWN.key, accessToken: 'at' });
    expect(resolvePartnerSecret(stored, APP)).toEqual({ problem: 'APP_CHANGED' });
  });

  it.each([
    ['another mark', { app: 'own', appKey: DEPLOYMENT.key }],
    ['no public id', { app: 'partner', accessToken: 'at' }],
    ['a public id that is not text', { app: 'partner', appKey: 900001 }],
    ['a secret the deployment fills in (this code never stores one)', { app: 'partner', appKey: DEPLOYMENT.key, appSecret: 'x' }],
  ])('refuses %s as a bad secret', (_label, value) => {
    expect(resolvePartnerSecret(JSON.stringify(value), APP)).toEqual({ problem: 'BAD_SECRET' });
  });
});

describe('sealablePartnerSecret', () => {
  it('strips every field the deployment filled in and puts the mark and the public id back, keeping the tokens', () => {
    const grant = JSON.stringify({ appKey: DEPLOYMENT.key, appSecret: DEPLOYMENT.secret, accessToken: 'at', refreshToken: 'rt', sellerId: '1000100' });
    const sealable = sealablePartnerSecret(grant, APP);
    expect(JSON.parse(sealable ?? '{}')).toEqual({ app: 'partner', appKey: DEPLOYMENT.key, accessToken: 'at', refreshToken: 'rt', sellerId: '1000100' });
    expect(sealable).not.toContain(DEPLOYMENT.secret);
  });

  it('seals nothing when what came back is not an object', () => {
    expect(sealablePartnerSecret('nonsense', APP)).toBeNull();
    expect(sealablePartnerSecret('[1]', APP)).toBeNull();
  });
});

describe('the provider on the deployment\'s app', () => {
  it('asks for no key to type, offers the app\'s public id and keeps the rest of the provider', () => {
    const { provider, base } = setup();
    expect(provider.connectFields).toEqual([]);
    expect(provider.partnerApp).toEqual({ publicId: DEPLOYMENT.key });
    expect(JSON.stringify(provider.partnerApp)).not.toContain(DEPLOYMENT.secret);
    expect(provider.id).toBe('lazada');
    expect(provider.authorizeUrl).toBe(base.authorizeUrl);
    expect(provider.hosts).toEqual(base.hosts);
  });

  it('says a connection that was never authorized is not authorized yet, without a call to Lazada', async () => {
    const { provider, token, orders } = setup();
    expect(await provider.testConnection(CONNECT)).toBe('api_not_enabled');
    expect(token.calls).toHaveLength(0);
    expect(orders.calls).toHaveLength(0);
  });

  it('trades the code with the DEPLOYMENT\'s secret and returns a secret that holds no app secret', async () => {
    const { provider, token } = setup();
    const result = await provider.authorize!(CONNECT, 'auth-code-1');
    if (!('granted' in result)) throw new Error(`not granted: ${JSON.stringify(result)}`);
    // The made-up Lazada checks the signature with the deployment's secret: a grant at all proves the call was signed with it.
    expect(token.calls).toHaveLength(1);
    expect(token.calls[0]?.query.app_key).toBe(DEPLOYMENT.key);
    const sealed = JSON.parse(result.granted.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', appKey: DEPLOYMENT.key, accessToken: expect.any(String), refreshToken: expect.any(String), sellerId: '1000100' });
    expect(Object.hasOwn(sealed, 'appSecret')).toBe(false);
    expect(result.granted.secret).not.toContain(DEPLOYMENT.secret);
    // What the grant carries to the command (never a secret): the seller, the dates.
    expect(result.granted.sellerRef).toBe('1000100');
    expect(JSON.stringify(result)).not.toContain(DEPLOYMENT.secret);
  });

  it('reads orders with the deployment\'s secret from the sealed partner secret, and the call carries no app secret in its address', async () => {
    const { provider, orders } = setup();
    const result = await provider.authorize!(CONNECT, 'auth-code-1');
    if (!('granted' in result)) throw new Error('not granted');
    const page = await provider.listOrders(result.granted.secret, 'lazada', null);
    expect(page.orders).toEqual([]);
    expect(orders.calls[0]?.params.app_key).toBe(DEPLOYMENT.key);
    expect(JSON.stringify(orders.calls)).not.toContain(DEPLOYMENT.secret);
  });

  it('refuses a stored public id that is not the deployment\'s, with no call to Lazada, on every call that takes a secret', async () => {
    const { provider, token, orders } = setup();
    const swapped = JSON.stringify({ app: 'partner', appKey: OWN.key, accessToken: 'at' });
    expect(await provider.testConnection(swapped)).toBe('wrong_credentials');
    expect(await provider.authorize!(swapped, 'auth-code-1')).toEqual({ failed: 'APP_CHANGED' });
    expect(await kind(() => provider.listOrders(swapped, 'lazada', null))).toBe('credentials');
    expect(await kind(() => provider.orderFinance(swapped, '1'))).toBe('credentials');
    expect(await kind(() => provider.listStock(swapped))).toBe('credentials');
    expect(token.calls).toHaveLength(0);
    expect(orders.calls).toHaveLength(0);
  });

  it('keeps an own-app connection working on the same deployment (the seller\'s own key and secret, untouched)', async () => {
    const { provider, orders } = setup(OWN);
    const own = JSON.stringify({ appKey: OWN.key, appSecret: OWN.secret, accessToken: 'access-token-1' });
    const page = await provider.listOrders(own, 'lazada', null);
    expect(page.orders).toEqual([]);
    expect(orders.calls[0]?.params.app_key).toBe(OWN.key);
    // An own-app grant is NOT stripped: it still seals the seller's own key and secret, as before.
    const { provider: ownProvider } = setup(OWN);
    const traded = await ownProvider.authorize!(JSON.stringify({ appKey: OWN.key, appSecret: OWN.secret }), 'auth-code-1');
    if (!('granted' in traded)) throw new Error('not granted');
    expect(JSON.parse(traded.granted.secret)).toMatchObject({ appKey: OWN.key, appSecret: OWN.secret });
  });

  it('without the deployment\'s app, a partner secret is refused by the adapter before any call (no secret to sign with)', async () => {
    const { base, token, orders } = setup();
    expect(await kind(() => base.listOrders(CONNECT, 'lazada', null))).toBe('credentials');
    expect(await base.authorize!(CONNECT, 'auth-code-1')).toEqual({ refused: 'BAD_SECRET' });
    expect(token.calls).toHaveLength(0);
    expect(orders.calls).toHaveLength(0);
  });
});

describe('the refresher on the deployment\'s app', () => {
  async function authorized() {
    const { provider, refresher, token } = setup();
    const result = await provider.authorize!(CONNECT, 'auth-code-1');
    if (!('granted' in result)) throw new Error('not granted');
    return { secret: result.granted.secret, refresher: partnerAppRefresher(refresher, APP), token };
  }

  it('renews with the deployment\'s secret and returns a secret that still holds no app secret', async () => {
    const { secret, refresher, token } = await authorized();
    const result = await refresher.refresh(secret);
    // The refresh was too soon after the grant (the adapter's own gap): nothing was asked, so the stored secret stays as it was.
    expect(result).toEqual({ skipped: 'recent' });
    expect(token.calls).toHaveLength(1);

    // A refresh long after the grant goes through, signed with the deployment's secret, and its result is stripped before it can be sealed.
    const later = new LazadaRefresher({ fetch: hostBoundFetch(LAZADA_TOKEN_HOSTS, token.fetch), now: () => new Date(NOW + 20 * 86_400_000) });
    const renewed = await partnerAppRefresher(later, APP).refresh(secret);
    if (!('secret' in renewed)) throw new Error(`not renewed: ${JSON.stringify(renewed)}`);
    const sealed = JSON.parse(renewed.secret) as Record<string, unknown>;
    expect(sealed).toMatchObject({ app: 'partner', appKey: DEPLOYMENT.key, accessToken: expect.any(String), refreshToken: expect.any(String) });
    expect(Object.hasOwn(sealed, 'appSecret')).toBe(false);
    expect(renewed.secret).not.toContain(DEPLOYMENT.secret);
    expect(token.calls).toHaveLength(2);
    expect(token.calls[1]?.query.app_key).toBe(DEPLOYMENT.key);
  });

  it('refuses a stored public id that is not the deployment\'s, with no call', async () => {
    const { refresher, token } = await authorized();
    const before = token.calls.length;
    expect(await refresher.refresh(JSON.stringify({ app: 'partner', appKey: OWN.key, refreshToken: 'rt' }))).toEqual({ refused: 'APP_CHANGED' });
    expect(token.calls).toHaveLength(before);
  });

  it('leaves an own-app secret to the refresher as it was (its own key and secret, nothing stripped)', async () => {
    const own = setup(OWN);
    const traded = await own.base.authorize!(JSON.stringify({ appKey: OWN.key, appSecret: OWN.secret }), 'auth-code-1');
    if (!('granted' in traded)) throw new Error('not granted');
    const later = new LazadaRefresher({ fetch: hostBoundFetch(LAZADA_TOKEN_HOSTS, own.token.fetch), now: () => new Date(NOW + 20 * 86_400_000) });
    const renewed = await partnerAppRefresher(later, APP).refresh(traded.granted.secret);
    if (!('secret' in renewed)) throw new Error(`not renewed: ${JSON.stringify(renewed)}`);
    expect(JSON.parse(renewed.secret)).toMatchObject({ appKey: OWN.key, appSecret: OWN.secret });
  });
});

describe('lazadaPartnerApp', () => {
  it('is the deployment\'s app when both are set, and nothing otherwise', () => {
    expect(lazadaPartnerApp({ MARKETPLACE_LAZADA_APP_KEY: DEPLOYMENT.key, MARKETPLACE_LAZADA_APP_SECRET: DEPLOYMENT.secret })).toEqual(APP);
    expect(lazadaPartnerApp({})).toBeNull();
    expect(lazadaPartnerApp({ MARKETPLACE_LAZADA_APP_KEY: DEPLOYMENT.key })).toBeNull();
    expect(lazadaPartnerApp({ MARKETPLACE_LAZADA_APP_SECRET: DEPLOYMENT.secret })).toBeNull();
  });
});
