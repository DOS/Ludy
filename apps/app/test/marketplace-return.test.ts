// SPDX-License-Identifier: AGPL-3.0-only
// What a marketplace consent page returns the seller with (#5471): Lazada and TikTok Shop return state and code as two parameters; Shopee's state rides inside the redirect and its parameters may be appended with
// `&` or with a second `?` (unconfirmed, live check #2522), so both shapes read the same. Shopee's newer address (Ludy's own partner app, #5491 slice 3) returns the state as it was sent, with the shop id or, from a
// main account, a main account id (also unconfirmed); the shop id is read when it is a number and a main account is told apart.
import { describe, expect, it } from 'vitest';
import { readMarketplaceReturn } from '../src/lib/marketplace-return.ts';

const base = { error: null, shopId: null, mainAccount: false };

describe('readMarketplaceReturn', () => {
  it('reads state and code as two parameters (Lazada, TikTok Shop, and Shopee when it appends with an ampersand)', () => {
    expect(readMarketplaceReturn('?state=S1&code=C1')).toEqual({ ...base, state: 'S1', code: 'C1' });
    expect(readMarketplaceReturn('?state=S1&code=C1&shop_id=77777')).toEqual({ ...base, state: 'S1', code: 'C1', shopId: '77777' });
  });
  it('reads Shopee parameters appended to the state with a second question mark', () => {
    expect(readMarketplaceReturn('?state=S1?code=C1&shop_id=77777')).toEqual({ ...base, state: 'S1', code: 'C1', shopId: '77777' });
  });
  it('reads Shopee\'s newer address: the state as sent, the code and the shop id', () => {
    expect(readMarketplaceReturn('?code=C1&shop_id=77777&state=S1')).toEqual({ ...base, state: 'S1', code: 'C1', shopId: '77777' });
  });
  it('tells a main account from a shop: no shop id and a main account id is a main account, and a shop id wins when both come', () => {
    expect(readMarketplaceReturn('?code=C1&main_account_id=5000&state=S1')).toEqual({ ...base, state: 'S1', code: 'C1', mainAccount: true });
    expect(readMarketplaceReturn('?state=S1?code=C1&main_account_id=5000')).toEqual({ ...base, state: 'S1', code: 'C1', mainAccount: true });
    expect(readMarketplaceReturn('?code=C1&shop_id=77777&main_account_id=5000&state=S1')).toEqual({ ...base, state: 'S1', code: 'C1', shopId: '77777' });
    expect(readMarketplaceReturn('?code=C1&main_account_id=&state=S1').mainAccount).toBe(false);
  });
  it('reads a shop id only when it is a number as Shopee\'s are; anything else is absent, and Lazada and TikTok Shop have none', () => {
    for (const bad of ['0', '012', 'abc', '7777 7', '1234567890123456', '-5', '7e3', '%3Cscript%3E']) {
      expect(readMarketplaceReturn(`?state=S1&code=C1&shop_id=${bad}`).shopId).toBeNull();
    }
    expect(readMarketplaceReturn('?state=S1&code=C1').shopId).toBeNull();
  });
  it('reads a refusal in either shape', () => {
    expect(readMarketplaceReturn('?state=S1&error=access_denied')).toEqual({ ...base, state: 'S1', code: null, error: 'access_denied' });
    expect(readMarketplaceReturn('?state=S1?error=access_denied')).toEqual({ ...base, state: 'S1', code: null, error: 'access_denied' });
  });
  it('prefers a real parameter over an appended one, and reads nothing from an empty return', () => {
    expect(readMarketplaceReturn('?state=S1?code=OLD&code=NEW')).toEqual({ ...base, state: 'S1', code: 'NEW' });
    expect(readMarketplaceReturn('?state=S1?shop_id=1&shop_id=2&code=C')).toEqual({ ...base, state: 'S1', code: 'C', shopId: '2' });
    expect(readMarketplaceReturn('')).toEqual({ ...base, state: '', code: null });
  });
});
