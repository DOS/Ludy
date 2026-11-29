// SPDX-License-Identifier: AGPL-3.0-only
// The check of a push to Ludy's OWN partner app (#5491, slice 4): signed with the DEPLOYMENT's app fields (not a connection's secret), the signature first and the body only after it passed, the seller or shop the
// verified body names handed on, and the same freshness window as a connection's push. Table-driven over Lazada, TikTok Shop and Shopee (with made-up apps) so slices 2 and 3 only add the app, not the check.
// Also pushBodyRef, the one reader of a signed body that a connection's check shares.
import { describe, expect, it } from 'vitest';
import { MARKETPLACE_PUSH_FUTURE_SLACK_MS, MARKETPLACE_PUSH_MAX_AGE_MS, marketplacePushSignature, pushBodyRef, verifyAppPush, verifyMarketplacePush } from '../src/marketplace-push.ts';

const NOW = Date.parse('2026-11-29T10:00:00Z');
const enc = (text: string) => new TextEncoder().encode(text);
const APPS = {
  lazada: { fill: { appKey: '900001', appSecret: 'lazada-app-secret' } },
  tiktok_shop: { fill: { appKey: 'tt-app-key', appSecret: 'tt-app-secret', serviceId: '7000000000001' } },
  shopee: { fill: { partnerId: '1000012', partnerKey: 'shopee-partner-key' } },
} as const;
const ADDRESS = 'https://api.example.test/api/marketplace/shopee/webhook';
// The body each platform sends: Lazada names `seller_id` and a time in milliseconds, TikTok Shop and Shopee `shop_id` and a time in seconds.
const bodyOf = (adapter: keyof typeof APPS, over: Record<string, unknown> = {}): string =>
  JSON.stringify(adapter === 'lazada' ? { seller_id: '1000100', timestamp: NOW, ...over } : { shop_id: '7495540735365777507', timestamp: Math.floor(NOW / 1000), ...over });
const signOf = (adapter: keyof typeof APPS, body: string, key?: string): string => {
  const fill = APPS[adapter].fill as Record<string, string>;
  if (adapter === 'shopee') return marketplacePushSignature(adapter, { key: key ?? (fill.partnerKey as string), requestUrl: ADDRESS }, enc(body));
  return marketplacePushSignature(adapter, { appKey: fill.appKey as string, key: key ?? (fill.appSecret as string) }, enc(body));
};
const urlOf = (adapter: keyof typeof APPS) => (adapter === 'shopee' ? ADDRESS : null);

describe.each(['lazada', 'tiktok_shop', 'shopee'] as const)('verifyAppPush for %s', (adapter) => {
  const app = APPS[adapter];
  const named = adapter === 'lazada' ? '1000100' : '7495540735365777507';
  const push = (body: string, authorization: string, requestUrl: string | null = urlOf(adapter)) => ({ authorization, body: enc(body), requestUrl });

  it('accepts a push signed with the app\'s fields and names the seller or shop of its body', () => {
    const body = bodyOf(adapter);
    expect(verifyAppPush(adapter, app, push(body, signOf(adapter, body)), NOW)).toEqual({ verdict: 'ok', sellerRef: named });
    // The letter case of the digest holds no secret (a platform may send either).
    expect(verifyAppPush(adapter, app, push(body, signOf(adapter, body).toUpperCase()), NOW)).toEqual({ verdict: 'ok', sellerRef: named });
  });

  it('refuses a signature made with another secret, over another body, or that is not a digest, without reading the body', () => {
    const body = bodyOf(adapter);
    expect(verifyAppPush(adapter, app, push(body, signOf(adapter, body, 'another-secret')), NOW)).toEqual({ verdict: 'refused' });
    expect(verifyAppPush(adapter, app, push(body, signOf(adapter, bodyOf(adapter, { extra: 1 }))), NOW)).toEqual({ verdict: 'refused' });
    expect(verifyAppPush(adapter, app, push(body, 'not-a-signature'), NOW)).toEqual({ verdict: 'refused' });
    // A body that is not JSON is only read AFTER the signature: signed garbage is dropped, unsigned garbage is refused.
    expect(verifyAppPush(adapter, app, push('garbage', signOf(adapter, 'garbage')), NOW)).toEqual({ verdict: 'dropped' });
    expect(verifyAppPush(adapter, app, push('garbage', 'zz'), NOW)).toEqual({ verdict: 'refused' });
  });

  it('drops a signed push that names no seller or shop, or a time outside the window', () => {
    const edge = (ms: number) => bodyOf(adapter, { timestamp: adapter === 'lazada' ? NOW + ms : Math.floor((NOW + ms) / 1000) });
    const check = (body: string) => verifyAppPush(adapter, app, push(body, signOf(adapter, body)), NOW);
    expect(check(edge(-MARKETPLACE_PUSH_MAX_AGE_MS + 5_000))).toMatchObject({ verdict: 'ok' });
    expect(check(edge(MARKETPLACE_PUSH_FUTURE_SLACK_MS - 5_000))).toMatchObject({ verdict: 'ok' });
    expect(check(edge(-MARKETPLACE_PUSH_MAX_AGE_MS - 5_000))).toEqual({ verdict: 'dropped' });
    expect(check(edge(MARKETPLACE_PUSH_FUTURE_SLACK_MS + 5_000))).toEqual({ verdict: 'dropped' });
    expect(check(JSON.stringify({ timestamp: Math.floor(NOW / 1000) }))).toEqual({ verdict: 'dropped' });
    expect(check(bodyOf(adapter, adapter === 'lazada' ? { seller_id: 'a b' } : { shop_id: 'a b' }))).toEqual({ verdict: 'dropped' });
    expect(check('[1]')).toEqual({ verdict: 'dropped' });
  });

  it('drops a push of an app that has no key for the adapter', () => {
    const body = bodyOf(adapter);
    expect(verifyAppPush(adapter, { fill: {} }, push(body, signOf(adapter, body)), NOW)).toEqual({ verdict: 'dropped' });
  });
});

describe('verifyAppPush', () => {
  it('drops an adapter that takes no push, and a Shopee push stored with no address (it signs the address too)', () => {
    const body = bodyOf('lazada');
    expect(verifyAppPush('sandbox', APPS.lazada, { authorization: signOf('lazada', body), body: enc(body), requestUrl: null }, NOW)).toEqual({ verdict: 'dropped' });
    const shopee = bodyOf('shopee');
    expect(verifyAppPush('shopee', APPS.shopee, { authorization: signOf('shopee', shopee), body: enc(shopee), requestUrl: null }, NOW)).toEqual({ verdict: 'dropped' });
    // Signed over another address: refused.
    const other = marketplacePushSignature('shopee', { key: 'shopee-partner-key', requestUrl: 'https://evil.example/api/marketplace/shopee/webhook' }, enc(shopee));
    expect(verifyAppPush('shopee', APPS.shopee, { authorization: other, body: enc(shopee), requestUrl: ADDRESS }, NOW)).toEqual({ verdict: 'refused' });
  });

  it('does not take a connection\'s own check for the app\'s: a push signed with a seller\'s own secret is refused here', () => {
    const body = bodyOf('lazada');
    const own = marketplacePushSignature('lazada', { appKey: '123456', key: 'sellers-own-secret' }, enc(body));
    expect(verifyAppPush('lazada', APPS.lazada, { authorization: own, body: enc(body), requestUrl: null }, NOW)).toEqual({ verdict: 'refused' });
    // And the connection's check still reads the same body the same way (the shared reader).
    const secret = JSON.stringify({ appKey: '123456', appSecret: 'sellers-own-secret', accessToken: 'at', sellerId: '1000100' });
    expect(verifyMarketplacePush('lazada', secret, { authorization: own, body: enc(body), requestUrl: null }, NOW)).toBe('ok');
  });
});

describe('pushBodyRef', () => {
  it('reads a numeric id as text, refuses an unsafe one, and reads Lazada in milliseconds and the others in seconds', () => {
    expect(pushBodyRef('tiktok_shop', enc(JSON.stringify({ shop_id: 77777, timestamp: Math.floor(NOW / 1000) })), NOW)).toBe('77777');
    expect(pushBodyRef('lazada', enc(JSON.stringify({ seller_id: 1000100, timestamp: NOW })), NOW)).toBe('1000100');
    expect(pushBodyRef('lazada', enc(JSON.stringify({ seller_id: Number.MAX_SAFE_INTEGER + 10, timestamp: NOW })), NOW)).toBeNull();
    // Lazada's time in seconds would read as 1970: dropped.
    expect(pushBodyRef('lazada', enc(JSON.stringify({ seller_id: '1', timestamp: Math.floor(NOW / 1000) })), NOW)).toBeNull();
    expect(pushBodyRef('lazada', new Uint8Array([0xff, 0xfe]), NOW)).toBeNull();
  });
});
