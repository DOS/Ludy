// SPDX-License-Identifier: AGPL-3.0-only
// What a marketplace's consent page returns the seller to the app with (/marketplace/oauth/:provider/callback): the one-time code, the state, the shop Shopee names and a refusal. Lazada and TikTok Shop return the
// state and the code as two parameters. Shopee's legacy consent address returns `code` and `shop_id` and no state, so the state rides inside the redirect address the API gave it (#5471): if Shopee appends its
// parameters with `&` the address is `?state=S&code=C&shop_id=N`, and if it appends them with a second `?` it is `?state=S?code=C&shop_id=N`, where the state would read as `S?code=C`. BOTH SHAPES ARE READ; which
// one Shopee makes is not confirmed by an official page (live check #2522). Shopee's newer address, used by Ludy's own partner app (#5491, slice 3), returns `state` as it was sent, with `code` and `shop_id` (or
// `main_account_id`, when the seller authorized from the main account), per the official guide; that shape is not confirmed by a live check either.
//
// `shopId` is handed on with the code (sealed with it at the API) and only Shopee's partner app needs it: the seller's own app typed the shop id when connecting, and Lazada and TikTok Shop never send one, so for
// them it is ignored (a stray `shop_id` on their return changes nothing).
export interface MarketplaceReturn {
  state: string;
  code: string | null;
  error: string | null;
  // The shop id, only when it is a number as Shopee's are; anything else is read as absent.
  shopId: string | null;
  // Set when the return names a main account and no shop: the seller authorized from Shopee's main account, which names no shop to read orders of.
  mainAccount: boolean;
}

const SHOP_ID = /^[1-9]\d{0,14}$/;

export function readMarketplaceReturn(search: string): MarketplaceReturn {
  const params = new URLSearchParams(search);
  let state = params.get('state') ?? '';
  let code = params.get('code');
  let error = params.get('error');
  let shop = params.get('shop_id');
  let main = params.get('main_account_id');
  // A state that holds a `?` is the state followed by parameters that were appended to it.
  const cut = state.indexOf('?');
  if (cut !== -1) {
    const appended = new URLSearchParams(state.slice(cut + 1));
    state = state.slice(0, cut);
    code ??= appended.get('code');
    error ??= appended.get('error');
    shop ??= appended.get('shop_id');
    main ??= appended.get('main_account_id');
  }
  const shopId = shop !== null && SHOP_ID.test(shop) ? shop : null;
  return { state, code, error, shopId, mainAccount: shopId === null && main !== null && main !== '' };
}
