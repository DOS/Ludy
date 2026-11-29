// SPDX-License-Identifier: AGPL-3.0-only
// What the API seals for a marketplace authorization, and what the worker reads back out of it (#5491, slice 3). Until now the sealed text was the one-time code and nothing else. Shopee's return also names the
// shop that authorized (`shop_id`), which Ludy's own partner app needs because the seller types no shop id there, so the text can also hold that: `{"code":"...","shopId":"..."}`.
//
// Only a return that carries a shop id is sealed that way; every other return stays the bare code, exactly as before (Lazada, TikTok Shop, and Shopee on the seller's own app, whose shop id was typed). The reader
// is strict: it takes the structured form only for an object with exactly those two text fields and a shop id that is a number; anything else, a code that merely starts with a brace included, is the code as a
// whole. A forged shop id gains nothing: the code is bound to its shop on Shopee's side, so a trade for another shop fails.
import type { MarketplaceAuthorizeReturned } from '@ludy/mod-finance';

const SHOP_ID = /^[1-9]\d{0,14}$/;

/** The text to seal: the bare code, or the code with the shop id when the return named one. */
export function authorizeReturnText(code: string, shopId?: string): string {
  return shopId === undefined ? code : JSON.stringify({ code, shopId });
}

/** The code and what else the return carried, from the text the worker opened. */
export function readAuthorizeReturn(text: string): { code: string; returned: MarketplaceAuthorizeReturned | undefined } {
  if (text.startsWith('{')) {
    try {
      const value: unknown = JSON.parse(text);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const keys = Object.keys(value).sort();
        const { code, shopId } = value as { code?: unknown; shopId?: unknown };
        if (keys.length === 2 && keys[0] === 'code' && keys[1] === 'shopId' && typeof code === 'string' && code.length > 0 && typeof shopId === 'string' && SHOP_ID.test(shopId)) return { code, returned: { shopId } };
      }
    } catch {
      // Not the structured form: the whole text is the code.
    }
  }
  return { code: text, returned: undefined };
}
