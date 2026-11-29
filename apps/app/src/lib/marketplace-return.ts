// SPDX-License-Identifier: AGPL-3.0-only
// What a marketplace's consent page returns the seller to the app with (/marketplace/oauth/:provider/callback): the one-time code, the state and a refusal. Lazada and TikTok Shop return the state and the code as
// two parameters. Shopee returns `code` and `shop_id` and no state, so the state rides inside the redirect address the API gave it (#5471): if Shopee appends its parameters with `&` the address is
// `?state=S&code=C&shop_id=N`, and if it appends them with a second `?` it is `?state=S?code=C&shop_id=N`, where the state would read as `S?code=C`. BOTH SHAPES ARE READ; which one Shopee makes is not
// confirmed by an official page (live check #2522). The shop id Shopee returns is not read: the seller typed the shop id when connecting, and the code is bound to the shop on Shopee's side.
export interface MarketplaceReturn {
  state: string;
  code: string | null;
  error: string | null;
}

export function readMarketplaceReturn(search: string): MarketplaceReturn {
  const params = new URLSearchParams(search);
  let state = params.get('state') ?? '';
  let code = params.get('code');
  let error = params.get('error');
  // A state that holds a `?` is the state followed by parameters that were appended to it.
  const cut = state.indexOf('?');
  if (cut !== -1) {
    const appended = new URLSearchParams(state.slice(cut + 1));
    state = state.slice(0, cut);
    code ??= appended.get('code');
    error ??= appended.get('error');
  }
  return { state, code, error };
}
