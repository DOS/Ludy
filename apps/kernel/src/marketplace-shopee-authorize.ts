// SPDX-License-Identifier: AGPL-3.0-only
// The seller's authorization of a Shopee connection (#2524, S2 wiring = #5471; ADR-0045 point 7): the address of Shopee's consent page, the trade of the one-time code for the token pair, and the check of the
// shop. It wraps the Shopee provider (S1 to S3, #4274, #4282, #4290) with the optional methods of the port that Lazada's and TikTok's wrappers have (marketplace-lazada-authorize.ts,
// marketplace-tiktok-authorize.ts); the machinery around it (the one-time state, the return page, the worker's `authorize` job, the command that stores the credential and marks the outcome in one
// transaction, the refresher, the push route) is shared and unchanged. The token API is marketplace-shopee-token.ts: the signature of a token call is made there and nowhere else, and nothing here logs or
// keeps a token, a code or Shopee's text.
//
// What differs from Lazada and TikTok Shop:
// - The seller types THREE fields: the partner id of the app (a public number, kept in the clear in the connection's `app_key` column), the partner key (secret, sealed) and the shop id (a public number the
//   seller reads in Seller Centre, sealed with the rest). The shop is typed, not chosen from a list: the authorization code is bound to the shop on Shopee's side, so a wrong shop id makes the trade fail, and
//   the shop id is the seller reference of the authorization (`sellerRef`, #4285).
// - Shopee's consent address is SIGNED with the partner key (HMAC-SHA256 over partner id + path + timestamp, valid five minutes). The API opens no credential (ADR-0025: only the worker does), so the address
//   built here is UNSIGNED: `partner_id` and `redirect` only. The seller's browser adds `timestamp` and `sign` with the partner key the seller types again at "Authorize" (apps/app lib/shopee-consent.ts); the key
//   never reaches the API (PO decision of 2026-11-29 on #5471). Ludy's own partner apps, whose key must never reach a browser, are a separate slice.
// - Shopee's return carries `code` and `shop_id` and no `state`, so the state rides inside the `redirect` address as a query parameter of its own. THAT SHOPEE KEEPS THAT QUERY AND APPENDS `code` AND
//   `shop_id` AS ASSUMED IS NOT CONFIRMED BY AN OFFICIAL PAGE (live check #2522); the return page reads the address tolerantly.
// - Only a Vietnam shop in good standing is kept (the region and status of `get_shop_info`), and the end of the seller's authorization that call gives is kept in the sealed secret and as the connection's
//   `reauthorize_by` (a refresh never moves it).
import type { MarketplaceAuthorizeResult, MarketplaceAuthorizeReturned, MarketplaceProvider, MarketplaceTestResult } from '@ludy/mod-finance';
import { pickAllowed, type Fetch } from './marketplace-adapter-kit.ts';
import { parseShopeeSecret, shopeeShopInfo, SHOPEE_API_HOST, type ShopeeCaller } from './marketplace-shopee.ts';
import { createShopeeToken } from './marketplace-shopee-token.ts';

// Shopee's consent page (Open Platform guide "Authorization and Authentication"): the same host as the API, the path `/api/v2/shop/auth_partner`; the parameters are `partner_id`, `timestamp`, `sign` and
// `redirect`.
export const SHOPEE_AUTHORIZE_HOST = SHOPEE_API_HOST;
export const SHOPEE_AUTHORIZE_PATH = '/api/v2/shop/auth_partner';

// The address WITHOUT the signature: the seller's browser adds `timestamp` and `sign` (`appKey` is the port's name for the public id the consent page needs: for Shopee that is the partner id). The state rides
// as a query parameter of the redirect address, which is one parameter of this one (so it is encoded once more and never split into another).
export function shopeeAuthorizeUrl(input: { appKey: string; redirectUri: string; state: string }): string {
  const redirect = new URL(input.redirectUri);
  redirect.searchParams.set('state', input.state);
  const query = new URLSearchParams({ partner_id: input.appKey, redirect: redirect.toString() });
  return `https://${SHOPEE_AUTHORIZE_HOST}${SHOPEE_AUTHORIZE_PATH}?${query.toString()}`;
}

// Ludy's OWN partner app (#5491, slice 3) uses Shopee's newer consent page, `https://open.shopee.com/auth` (Open Platform guide "Authorization and Authentication", updated 2026-07-23, read 2026-11-29): the parameters
// are `partner_id`, `auth_type=seller`, `redirect_uri`, `response_type=code` and an optional `state` that Shopee returns as it is. THE OFFICIAL PARAMETER TABLE HAS NO `sign`: an address built here is complete and the
// browser adds nothing, so no key is needed and the deployment's partner key never leaves the worker. NOT confirmed by a live check (#2522): if Shopee turns out to need the signed legacy address for this app, the
// legacy path above stays the fallback. The return carries `code` (valid 10 minutes) and `shop_id` (or `main_account_id` when the seller authorizes from the main account, which this slice refuses in words).
export const SHOPEE_PARTNER_AUTHORIZE_HOST = 'open.shopee.com';
export const SHOPEE_PARTNER_AUTHORIZE_PATH = '/auth';
export function shopeePartnerAuthorizeUrl(input: { appKey: string; redirectUri: string; state: string }): string {
  const query = new URLSearchParams({ partner_id: input.appKey, auth_type: 'seller', redirect_uri: input.redirectUri, response_type: 'code', state: input.state });
  return `https://${SHOPEE_PARTNER_AUTHORIZE_HOST}${SHOPEE_PARTNER_AUTHORIZE_PATH}?${query.toString()}`;
}

const partnerIdText = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,11}$/.test(v);
const shopIdText = (v: unknown): v is string => typeof v === 'string' && /^[1-9]\d{0,14}$/.test(v);
const keyText = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 400 && v === v.trim() && /^[\x21-\x7e]+$/.test(v);

// Whether a sealed secret holds the partner id and the partner key (and the shop id, when the seller typed one) and NO access token yet: the connection the seller typed, or a connection on Ludy's own partner
// app (whose secret, once the deployment's key is filled in, has no shop id until the return names it), that has not been authorized.
export function isShopeeAwaitingAuthorization(secret: string): boolean {
  try {
    const picked = pickAllowed(JSON.parse(secret), ['partnerId', 'partnerKey', 'shopId', 'accessToken'] as const);
    return picked !== null && picked.accessToken === undefined && partnerIdText(picked.partnerId) && keyText(picked.partnerKey) && (picked.shopId === undefined || shopIdText(picked.shopId));
  } catch {
    return false;
  }
}

export interface ShopeeAuthorizeOptions {
  // Bound to the token host by the caller (hostBoundFetch(SHOPEE_TOKEN_HOSTS)); the trade uses no other.
  tokenFetch: Fetch;
  // The signed caller of the provider (bound to the API host): the shop info is read with it right after the token is made.
  caller: ShopeeCaller;
  now?: () => Date;
}

export function withShopeeAuthorize(provider: MarketplaceProvider, options: ShopeeAuthorizeOptions): MarketplaceProvider {
  const now = options.now ?? (() => new Date());
  return {
    ...provider,
    // The connect form asks for the partner id, the partner key and the shop id; the partner id is the connection's public id (the consent address needs it), the other two are sealed with it.
    connectFields: ['partnerId', 'partnerKey', 'shopId'],
    authorizePublicField: 'partnerId',
    authorizeUrl: shopeeAuthorizeUrl,
    // A partner and a shop with no token yet: not authorized, said without calling Shopee.
    async testConnection(secret: string): Promise<MarketplaceTestResult> {
      if (isShopeeAwaitingAuthorization(secret)) return 'api_not_enabled';
      return provider.testConnection(secret);
    },
    async authorize(secret: string, code: string, returned?: MarketplaceAuthorizeReturned): Promise<MarketplaceAuthorizeResult> {
      let typed: { partnerId?: unknown; partnerKey?: unknown; shopId?: unknown } | null;
      try {
        typed = pickAllowed(JSON.parse(secret), ['partnerId', 'partnerKey', 'shopId'] as const);
      } catch {
        return { refused: 'BAD_SECRET' };
      }
      if (!typed || !partnerIdText(typed.partnerId) || !keyText(typed.partnerKey)) return { refused: 'BAD_SECRET' };
      // The shop: the one Shopee's return named when it named one (a number), else the one in the secret (typed at connect for the own app, or sealed by an earlier authorization of a partner connection). The return's
      // wins because it is the shop that authorized NOW: the code is bound to it, and the finance command then refuses it when it is not the connection's shop (#4285), where trading the code for the sealed shop would
      // only fail at Shopee. A shop id in the secret that is not a shop id is a bad secret.
      if (typed.shopId !== undefined && !shopIdText(typed.shopId)) return { refused: 'BAD_SECRET' };
      const shopId = returned?.shopId !== undefined && shopIdText(returned.shopId) ? returned.shopId : typed.shopId;
      // Neither: Shopee's return did not name the shop (or the seller authorized from the main account). Nothing is traded, so the code is not spent on a guess; the seller authorizes again.
      if (shopId === undefined || !shopIdText(shopId)) return { failed: 'NO_SHOP_ID' };
      const granted = await createShopeeToken({ fetch: options.tokenFetch, now }, { partnerId: typed.partnerId, partnerKey: typed.partnerKey, shopId, code });
      if ('refused' in granted || 'failed' in granted) return granted;
      // The shop: read with the new token, before anything is stored. Only a Vietnam shop in good standing is kept.
      let info;
      try {
        info = await shopeeShopInfo(options.caller, parseShopeeSecret(granted.secret), now().getTime());
      } catch {
        return { failed: 'SHOP' };
      }
      if (info.region !== 'VN' || info.status !== 'NORMAL') return { failed: 'NOT_LOCAL_SHOP' };
      // The end of the seller's authorization goes into the sealed secret (the refresher stops asking past it) and is the date the card tells the seller to authorize again by.
      const sealed = { ...(JSON.parse(granted.secret) as Record<string, unknown>), ...(info.authorizationEndsAt ? { authorizationEndsAt: info.authorizationEndsAt.toISOString() } : {}) };
      return { granted: { secret: JSON.stringify(sealed), accessExpiresAt: granted.accessExpiresAt, refreshExpiresAt: info.authorizationEndsAt, sellerRef: shopId } };
    },
  };
}
