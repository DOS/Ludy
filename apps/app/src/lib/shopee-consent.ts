// SPDX-License-Identifier: AGPL-3.0-only
// The consent address of a Shopee connection, signed in the seller's browser (#5471; PO decision of 2026-11-29: option B). Shopee's consent page needs a signature made with the partner key (HMAC-SHA256 over
// partner id + path + timestamp, the lower-case hex of the digest, valid five minutes), and the API opens no credential (ADR-0025), so the API answers the address WITHOUT the signature and the seller types the
// partner key again at "Authorize"; this adds `timestamp` and `sign`.
//
// THE PARTNER KEY: it is a parameter of one call, read by WebCrypto and gone. It is never stored (no storage, no query or mutation cache, no log), never put in an address, and never sent to the API: the API
// request of "Authorize" carries the connection's id and nothing else. The signature is a one-way digest of it; it travels in the address, as Shopee expects. Ludy's own partner apps (whose key must never reach a
// browser) are a separate slice that signs on the server with a deployment secret.
const CONSENT_HOST = 'partner.shopeemobile.com';
const CONSENT_PATH = '/api/v2/shop/auth_partner';
// Where the API sends the seller back to: the page signs a consent that returns to THIS page's own origin and Ludy's callback path, and nothing else.
const RETURN_PATH = '/marketplace/oauth/shopee/callback';

// The address is the API's: a Shopee consent address with a partner id and a redirect, and no signature yet. Anything else is refused, so a page can never be made to sign another address.
function checkedAddress(address: string, origin: string): URL {
  const url = new URL(address);
  const partnerId = url.searchParams.get('partner_id') ?? '';
  if (url.protocol !== 'https:' || url.host !== CONSENT_HOST || url.pathname !== CONSENT_PATH || !/^[1-9]\d{0,11}$/.test(partnerId)) throw new Error('SHOPEE_CONSENT_ADDRESS');
  if (url.searchParams.has('sign') || url.searchParams.has('timestamp')) throw new Error('SHOPEE_CONSENT_ADDRESS');
  let redirect: URL;
  try {
    redirect = new URL(url.searchParams.get('redirect') ?? '');
  } catch {
    throw new Error('SHOPEE_CONSENT_ADDRESS');
  }
  if (redirect.protocol !== 'https:' || redirect.origin !== origin || redirect.pathname !== RETURN_PATH) throw new Error('SHOPEE_CONSENT_ADDRESS');
  return url;
}

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The signature of a consent address: HMAC-SHA256, keyed with the partner key, over partner id + path + timestamp (seconds), as lower-case hex. */
export async function shopeeConsentSignature(partnerKey: string, partnerId: string, timestamp: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(partnerKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(`${partnerId}${CONSENT_PATH}${timestamp}`)));
}

/** The address with `timestamp` and `sign` added. `origin` is the origin of this page (`location.origin`): the redirect must return to it. `nowSeconds` is whole seconds since the epoch. */
export async function signShopeeConsentUrl(input: { address: string; origin: string; partnerKey: string; nowSeconds: number }): Promise<string> {
  const url = checkedAddress(input.address, input.origin);
  const timestamp = Math.floor(input.nowSeconds);
  // WebCrypto exists only in a secure context (https or localhost): say so instead of failing with a TypeError.
  if (!globalThis.crypto?.subtle) throw new Error('SHOPEE_CONSENT_CRYPTO');
  // A key pasted with a space or a line break at its end is the key without it (the one typed at connect is kept trimmed the same way).
  const partnerKey = input.partnerKey.trim();
  if (partnerKey === '' || !Number.isSafeInteger(timestamp) || timestamp <= 0) throw new Error('SHOPEE_CONSENT_INPUT');
  url.searchParams.set('timestamp', String(timestamp));
  url.searchParams.set('sign', await shopeeConsentSignature(partnerKey, url.searchParams.get('partner_id') ?? '', timestamp));
  return url.toString();
}

/** The state the API put inside the redirect address, or null: the page that Shopee returns the seller to has no org in its address, so the card remembers the org under this state before leaving. */
export function shopeeConsentState(address: string, origin: string): string | null {
  try {
    const redirect = checkedAddress(address, origin).searchParams.get('redirect') ?? '';
    return new URL(redirect).searchParams.get('state');
  } catch {
    return null;
  }
}
