// SPDX-License-Identifier: AGPL-3.0-only
// The scrub no longer returns the number behind a link, an address or a scheme word that it removes (#9140, part 1; the independent review of #9119): the groups of such a number are joined by a character the phone runs
// do not strip ("912/345/678"), so once the token in front of it was gone the number alone was neither stripped nor held. A phone word now stands in the judged text where the token was, and the scrub fails closed.
// Moved here from the ordinary tests (review of #9142) so that the invariant suite runs it from the base branch and a pull request cannot loosen the scrub and these cases together. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail, scrubContactDetails } from '../../src/contact-detail.ts';

// No run of three digits of the number is left in a scrub result.
const keepsNoDigitsOf = (result: string): boolean => !/912|345|678|584/u.test(result);

describe('scrubContactDetails: a number behind a removed link, address or scheme word (#9140)', () => {
  it('holds each of the six inputs of the review, and keeps no run of three digits of the number', () => {
    for (const text of ['https://zalo.me 912/345/678', 'zalo.me 912/345/678', 'a@example.com 912/345/678', 'https://zalo.me 584/912/345/678', 'tel:viber 584/912/345/678', 'Tel:Zalo: 912/345/678']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('holds the same inputs with the text around them, in capitals and with digits of another script', () => {
    const fullWidth = (digits: string): string => Array.from(digits, (ch) => (ch >= '0' && ch <= '9' ? String.fromCodePoint(ch.charCodeAt(0) + 0xfee0) : ch)).join('');
    for (const text of ['Liên hệ qua https://zalo.me 912/345/678 nhé', 'HTTPS://ZALO.ME 912/345/678', 'Mail lan@example.com 912/345/678 gấp', `Xem zalo.me ${fullWidth('912/345/678')}`, 'Gửi (https://zalo.me) 912/345/678']) {
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
    }
  });

  it('holds the number when it is cut into groups by spaces, dashes, slashes, brackets or a line break, or a mark or an invisible character stands between the link and it (review of #9142)', () => {
    const ZWSP = String.fromCodePoint(0x200b);
    const NBSP = String.fromCodePoint(0xa0);
    const MARK = String.fromCodePoint(0x332);
    for (const text of [
      'https://zalo.me 912 345 678',
      'zalo.me 912 345 678',
      'a@example.com 0912 345 678',
      'https://zalo.me 912-345-678',
      'zalo.me\n912/345/678',
      `zalo.me${ZWSP} 912/345/678`,
      `zalo.me ${ZWSP}912/345/678`,
      `zalo${MARK}.me 912/345/678`,
      `https://zalo.me${NBSP}912/345/678`,
      'zalo.me 912 345/678',
      'zalo.me 912/345 678',
      'zalo.me 912/ 345/ 678',
      'https://zalo.me 912 / 345 / 678',
      'zalo.me (912) 345/678',
      'zalo.me +84 912/345/678',
    ]) {
      expect(holdsContactDetail(text), text).toBe(true);
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('holds a service number of 7 or 8 digits behind a scheme or a link that is glued to a phone word (review of #9142)', () => {
    for (const text of ['tel:hotline 1900/6600', 'Tel:Hotline: 1800/1234', 'tel:sdt 3822/1234', 'https://x.vn/hotline 1900/6600']) {
      expect(holdsContactDetail(text), text).toBe(true);
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
    }
  });

  it('leaves alone what is no mobile-sized number behind a link: a date, an amount, a short number, a link with nothing after it', () => {
    expect(scrubContactDetails('Xem https://acme.com 12/12/2026', 200)).toBe('Xem 12/12/2026');
    expect(scrubContactDetails('Xem acme.vn 5 cái', 200)).toBe('Xem 5 cái');
    expect(scrubContactDetails('Xem acme.vn 12/12 và 3/4 hàng', 200)).toBe('Xem 12/12 và 3/4 hàng');
    expect(scrubContactDetails('Xem https://acme.com 5/3 và 10/12', 200)).toBe('Xem 5/3 và 10/12');
    expect(scrubContactDetails('Xem https://acme.com', 200)).toBe('Xem');
    expect(scrubContactDetails('Họp lúc 9:30 ngày 18/12 tại TP.HCM', 200)).toBe('Họp lúc 9:30 ngày 18/12 tại TP.HCM');
  });

  // The unit project (vitest.config.ts) sets no testTimeout, so vitest's default of 5 s applies, and this test runs several 200k inputs one after another: on a busy shard the total can pass 5 s although each input's time bound still holds.
  // Give it its own limit of 60 s, matching contact-detail-scrub-zalo-core.test.ts (#9173, #9233); the per-input 3 s bound decides whether the scrub is linear.
  it('stays linear on 200k characters of removed tokens in front of numbers, and of removed tokens that have no letter in them', () => {
    for (const unit of ['https://zalo.me 912/345/678 ', 'a@example.com 912/345/678 ', 'tel:viber 584/912/345/678 ', 'https://zalo.me x ', '-@-.- ', '-@-.- - - - ', '-@-.- 1 ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      scrubContactDetails(`${text}x`, 200);
      expect(Date.now() - started, unit).toBeLessThan(3000);
    }
  }, 60_000);
});
