// SPDX-License-Identifier: AGPL-3.0-only
// What a marketplace consent page returns the seller with (#5471): Lazada and TikTok Shop return state and code as two parameters; Shopee's state rides inside the redirect and its parameters may be appended with
// `&` or with a second `?` (unconfirmed, live check #2522), so both shapes read the same.
import { describe, expect, it } from 'vitest';
import { readMarketplaceReturn } from '../src/lib/marketplace-return.ts';

describe('readMarketplaceReturn', () => {
  it('reads state and code as two parameters (Lazada, TikTok Shop, and Shopee when it appends with an ampersand)', () => {
    expect(readMarketplaceReturn('?state=S1&code=C1')).toEqual({ state: 'S1', code: 'C1', error: null });
    expect(readMarketplaceReturn('?state=S1&code=C1&shop_id=77777')).toEqual({ state: 'S1', code: 'C1', error: null });
  });
  it('reads Shopee parameters appended to the state with a second question mark', () => {
    expect(readMarketplaceReturn('?state=S1?code=C1&shop_id=77777')).toEqual({ state: 'S1', code: 'C1', error: null });
  });
  it('reads a refusal in either shape', () => {
    expect(readMarketplaceReturn('?state=S1&error=access_denied')).toEqual({ state: 'S1', code: null, error: 'access_denied' });
    expect(readMarketplaceReturn('?state=S1?error=access_denied')).toEqual({ state: 'S1', code: null, error: 'access_denied' });
  });
  it('prefers a real parameter over an appended one, and reads nothing from an empty return', () => {
    expect(readMarketplaceReturn('?state=S1?code=OLD&code=NEW')).toEqual({ state: 'S1', code: 'NEW', error: null });
    expect(readMarketplaceReturn('')).toEqual({ state: '', code: null, error: null });
  });
});
