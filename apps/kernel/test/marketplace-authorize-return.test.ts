// SPDX-License-Identifier: AGPL-3.0-only
// What the API seals for a marketplace authorization and what the worker reads back (#5491, slice 3): the bare code when the return named no shop (Lazada, TikTok Shop, Shopee on the seller's own app), the code with
// the shop id when it did (Shopee), and a strict reader that takes the structured form only when it is exactly that.
import { describe, expect, it } from 'vitest';
import { authorizeReturnText, readAuthorizeReturn } from '../src/marketplace-authorize-return.ts';

describe('authorizeReturnText', () => {
  it('is the bare code when the return named no shop, so every other platform seals what it always did', () => {
    expect(authorizeReturnText('CODE1')).toBe('CODE1');
    expect(authorizeReturnText('CODE1', undefined)).toBe('CODE1');
  });

  it('holds the code and the shop id when it did, and reads back as they were', () => {
    const text = authorizeReturnText('CODE1', '77777');
    expect(JSON.parse(text)).toEqual({ code: 'CODE1', shopId: '77777' });
    expect(readAuthorizeReturn(text)).toEqual({ code: 'CODE1', returned: { shopId: '77777' } });
  });
});

describe('readAuthorizeReturn', () => {
  it('reads a bare code as the code, with nothing else', () => {
    expect(readAuthorizeReturn('CODE1')).toEqual({ code: 'CODE1', returned: undefined });
    expect(readAuthorizeReturn('0_AbCdEf-123')).toEqual({ code: '0_AbCdEf-123', returned: undefined });
  });

  it('takes the structured form only for exactly a code and a numeric shop id; anything else is the code as a whole', () => {
    const notStructured = [
      '{"code":"C","shopId":"77777","extra":1}',
      '{"code":"C"}',
      '{"shopId":"77777"}',
      '{"code":"","shopId":"77777"}',
      '{"code":1,"shopId":"77777"}',
      '{"code":"C","shopId":77777}',
      '{"code":"C","shopId":"0"}',
      '{"code":"C","shopId":"abc"}',
      '{"code":"C","shopId":"1234567890123456"}',
      '[{"code":"C","shopId":"77777"}]',
      '{"code":',
      '{',
    ];
    for (const text of notStructured) expect(readAuthorizeReturn(text)).toEqual({ code: text, returned: undefined });
  });

  it('a code that was forged to look structured can only name a shop id the seller could have typed: it is a number, and the code stays bound to its shop on the platform', () => {
    expect(readAuthorizeReturn('{"code":"X","shopId":"1"}').returned).toEqual({ shopId: '1' });
  });
});
