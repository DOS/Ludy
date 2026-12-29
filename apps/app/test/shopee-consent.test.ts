// SPDX-License-Identifier: AGPL-3.0-only
// The Shopee consent address signed in the browser (#5471, option B): the signature matches an independent computation, only a Shopee consent address with no signature yet is signed, and the key is in nothing it returns.
import { describe, expect, it } from 'vitest';
import { shopeeConsentSignature, shopeeConsentState, signShopeeConsentUrl } from '../src/lib/shopee-consent.ts';

const KEY = 'test-only-partner-key';
const ORIGIN = 'https://app.example.test';
const REDIRECT = 'https://app.example.test/marketplace/oauth/shopee/callback?state=STATE-0123456789abcdef';
const ADDRESS = `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012&redirect=${encodeURIComponent(REDIRECT)}`;

describe('shopeeConsentSignature', () => {
  it('is the lower-case hex HMAC-SHA256 of partner id + path + timestamp (vector computed independently with openssl)', async () => {
    expect(await shopeeConsentSignature(KEY, '1000012', 1795000000)).toBe('c380648ff9041d07ef79eb0f8e7f09af891c3c490a30d9ea93f51e856eabb3aa');
  });
  it('changes with the key, the partner id and the timestamp', async () => {
    const base = await shopeeConsentSignature(KEY, '1000012', 1795000000);
    expect(await shopeeConsentSignature('other-key', '1000012', 1795000000)).not.toBe(base);
    expect(await shopeeConsentSignature(KEY, '1000013', 1795000000)).not.toBe(base);
    expect(await shopeeConsentSignature(KEY, '1000012', 1795000001)).not.toBe(base);
  });
});

describe('signShopeeConsentUrl', () => {
  it('adds timestamp and sign, keeps partner id and redirect, and holds no key', async () => {
    const signed = await signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: KEY, nowSeconds: 1795000000.9 });
    const url = new URL(signed);
    expect(url.origin + url.pathname).toBe('https://partner.shopeemobile.com/api/v2/shop/auth_partner');
    expect(url.searchParams.get('partner_id')).toBe('1000012');
    expect(url.searchParams.get('redirect')).toBe(REDIRECT);
    expect(url.searchParams.get('timestamp')).toBe('1795000000');
    expect(url.searchParams.get('sign')).toBe('c380648ff9041d07ef79eb0f8e7f09af891c3c490a30d9ea93f51e856eabb3aa');
    expect(signed).not.toContain(KEY);
  });

  it.each([
    ['another host', ADDRESS.replace('partner.shopeemobile.com', 'evil.example.test')],
    ['plain http', ADDRESS.replace('https:', 'http:')],
    ['another path', ADDRESS.replace('/api/v2/shop/auth_partner', '/api/v2/shop/other')],
    ['a non-numeric partner id', ADDRESS.replace('partner_id=1000012', 'partner_id=abc')],
    ['no redirect', 'https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012'],
    ['a redirect to another page of Ludy', ADDRESS.replace(encodeURIComponent('/marketplace/oauth/shopee/callback'), encodeURIComponent('/somewhere/else'))],
    ['a redirect to another origin than this page', ADDRESS.replace(encodeURIComponent('https://app.example.test'), encodeURIComponent('https://evil.example.test'))],
    ['a redirect to a plain http page', ADDRESS.replace(encodeURIComponent('https://app'), encodeURIComponent('http://app'))],
    ['a redirect that is not an address', `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012&redirect=nonsense`],
    ['already signed', `${ADDRESS}&sign=abc`],
    ['already timestamped', `${ADDRESS}&timestamp=1`],
    ['not an address', 'not a url'],
  ])('refuses to sign %s', async (_label, address) => {
    await expect(signShopeeConsentUrl({ origin: ORIGIN, address, partnerKey: KEY, nowSeconds: 1795000000 })).rejects.toThrow();
  });

  it('signs the key without the space or line break a paste may carry', async () => {
    const plain = await signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: KEY, nowSeconds: 1795000000 });
    expect(await signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: ` ${KEY}\n`, nowSeconds: 1795000000 })).toBe(plain);
  });

  it('refuses an empty key and a bad time', async () => {
    await expect(signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: '', nowSeconds: 1795000000 })).rejects.toThrow('SHOPEE_CONSENT_INPUT');
    await expect(signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: '  \n', nowSeconds: 1795000000 })).rejects.toThrow('SHOPEE_CONSENT_INPUT');
    await expect(signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: KEY, nowSeconds: 0 })).rejects.toThrow('SHOPEE_CONSENT_INPUT');
    await expect(signShopeeConsentUrl({ origin: ORIGIN, address: ADDRESS, partnerKey: KEY, nowSeconds: Number.NaN })).rejects.toThrow('SHOPEE_CONSENT_INPUT');
  });
});

describe('shopeeConsentState', () => {
  it('reads the state out of the redirect', () => {
    expect(shopeeConsentState(ADDRESS, ORIGIN)).toBe('STATE-0123456789abcdef');
  });
  it('is null for an address that is not a consent address or has no state', () => {
    expect(shopeeConsentState('https://evil.example.test/x', ORIGIN)).toBeNull();
    expect(shopeeConsentState('nonsense', ORIGIN)).toBeNull();
    expect(shopeeConsentState('https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1&redirect=https%3A%2F%2Fapp.example.test%2Fmarketplace%2Foauth%2Fshopee%2Fcallback', ORIGIN)).toBeNull();
  });

  it('signs when started from an APP_URL_ALIASES origin using the server-supplied canonical callbackOrigin while still rejecting foreign origins (#13595)', async () => {
    const canonicalOrigin = 'https://app.ludy.vn';
    const canonicalRedirect = `${canonicalOrigin}/marketplace/oauth/shopee/callback?state=STATE-alias-0123456789`;
    const canonicalAddress = `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012&redirect=${encodeURIComponent(canonicalRedirect)}`;

    // Using window.location.origin (alias https://app.ludy.so) rejects the canonical redirect; using server callbackOrigin succeeds.
    expect(shopeeConsentState(canonicalAddress, 'https://app.ludy.so')).toBeNull();
    expect(shopeeConsentState(canonicalAddress, canonicalOrigin)).toBe('STATE-alias-0123456789');
    const signed = await signShopeeConsentUrl({
      origin: canonicalOrigin,
      address: canonicalAddress,
      partnerKey: KEY,
      nowSeconds: 1795000000,
    });
    expect(new URL(signed).searchParams.get('redirect')).toBe(canonicalRedirect);

    // Foreign redirect origin is still rejected even when canonicalOrigin is passed.
    const foreignAddress = `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012&redirect=${encodeURIComponent('https://evil.example/marketplace/oauth/shopee/callback?state=STATE-evil')}`;
    expect(shopeeConsentState(foreignAddress, canonicalOrigin)).toBeNull();
    await expect(
      signShopeeConsentUrl({ origin: canonicalOrigin, address: foreignAddress, partnerKey: KEY, nowSeconds: 1795000000 }),
    ).rejects.toThrow('SHOPEE_CONSENT_ADDRESS');
  });
});
