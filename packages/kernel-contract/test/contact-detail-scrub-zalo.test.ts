// SPDX-License-Identifier: AGPL-3.0-only
// The scrub no longer returns the number next to a link, an address or a scheme word that it removes when the link stands AFTER the number, or a short word or letters stuck to the number stand between them (#9140, the cases left
// after parts 1 to 3): "912/345/678 zalo.me", "zalo.me em 912/345/678", "zalo.me: số 912/345/678", "zalo.me x912/345/678". A phone sign stands in the judged text where the number begins, so the scrub fails closed. It only
// adds holds: nothing that was returned before for a text without such a number changes.
import { describe, expect, it } from 'vitest';
import { scrubContactDetails } from '../src/contact-detail.ts';

// No run of three digits of the number is left in a scrub result.
const keepsNoDigitsOf = (result: string): boolean => !/912|345|678|584/u.test(result);

describe('scrubContactDetails: a number next to a removed link, with a word or letters between them (#9140)', () => {
  it('holds the number when the link stands after it', () => {
    for (const text of ['912/345/678 zalo.me', '912/345/678 https://zalo.me', 'Liên hệ 912/345/678 zalo.me nhé', 'em 912/345/678 (zalo.me)', '912/345/678 acme.com', '912/345/678 số zalo.me', 'x912/345/678 zalo.me', '912 345 678 zalo.me', '912-345-678 a@example.com']) {
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('holds the number when a short word or two stand between the link and it, or letters are stuck to it', () => {
    for (const text of ['zalo.me em 912/345/678', 'zalo.me: số 912/345/678', 'zalo.me x912/345/678', 'HTTPS://ZALO.ME x912/345/678', 'zalo.me ab912/345/678', 'zalo.me liên hệ 912/345/678', 'a@example.com em 912/345/678', 'zalo.me em x912/345/678']) {
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('holds the number when a short number, or a dash or bracket around the word, stands next to it (review of this change)', () => {
    for (const text of ['Đơn 2 x912/345/678 zalo.me', 'Mã 7 x912/345/678 zalo.me', '912/345 x912/345/678 zalo.me', 'zalo.me 2 x912/345/678', 'zalo.me 18/12 x912/345/678', '5 x912/345/678 https://zalo.me', 'zalo.me - em 912/345/678', 'zalo.me | số 912/345/678', '912/345/678 em | zalo.me', 'zalo.me (em 912/345/678)', 'zalo.me "em" 912/345/678', 'zalo.me (em) 912/345/678']) {
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('keeps what dev scrubbed to nothing: several removed tokens and numbers on both sides, letterless addresses, glued letters on later tokens (PO security review)', () => {
    for (const text of ['https://zalo.me 12/12/2026 zalo.me 5 x912/345/678', 'acme.com 912 1@2.3 91/23/45 x912/345/678', 'a@example.com \u0661\u0662\u0663 1.500.000 912/345/678 Tel:Zalo:', 'Tel:Zalo: 0912345678 12:30 www.x 91/23/45 x912/345/678']) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds the numbers cut into more groups, and with digits of another script', () => {
    const fullWidth = (digits: string): string => Array.from(digits, (ch) => (ch >= '0' && ch <= '9' ? String.fromCodePoint(ch.charCodeAt(0) + 0xfee0) : ch)).join('');
    for (const text of ['zalo.me 912/345/678/000', 'zalo.me 91/23/45/67/8', '91/23/45/67/8 zalo.me', `zalo.me em ${fullWidth('912/345/678')}`, `${fullWidth('912/345/678')} zalo.me`]) {
      expect(scrubContactDetails(text, 200), text).toBe('');
    }
  });

  it('leaves alone what is no mobile-sized number next to a link: a date, an amount, a short number, a time', () => {
    expect(scrubContactDetails('Xem 12/12/2026 zalo.me', 200)).toBe('Xem 12/12/2026');
    expect(scrubContactDetails('Xem https://acme.com 12/12/2026 họp', 200)).toBe('Xem 12/12/2026 họp');
    expect(scrubContactDetails('5 cái acme.vn', 200)).toBe('5 cái');
    expect(scrubContactDetails('Xem 12/12 và 3/4 acme.vn', 200)).toBe('Xem 12/12 và 3/4');
    expect(scrubContactDetails('acme.vn x12/12/2026', 200)).toBe('x12/12/2026');
    expect(scrubContactDetails('12/12/2026 em acme.vn', 200)).toBe('12/12/2026 em');
    expect(scrubContactDetails('Họp lúc 9:30 ngày 18/12 zalo.me', 200)).toBe('Họp lúc 9:30 ngày 18/12');
    expect(scrubContactDetails('zalo.me số 91 23 45', 200)).toBe('số 91 23 45');
    expect(scrubContactDetails('91/23/45 zalo.me', 200)).toBe('91/23/45');
    // A reminder with a date and a time of day next to a link is no phone number (review of this change); dev holds the link-first form and still does.
    for (const text of ['Họp 18/12/2026 9:30 zalo.me', 'Họp lúc 9:30 18/12/2026 zalo.me', 'acme.vn họp 18/12/2026 14:00', '12/12/2026 09:30 acme.vn', 'acme.vn ngày 12/12/2026 09:30']) {
      expect(scrubContactDetails(text, 200), text).toBe(text.replace(/ ?(zalo\.me|acme\.vn) ?/u, ' ').trim());
    }
    // Punctuation around the date or the time does not make it a number (Codex review of #9153).
    for (const text of ['H\u1ecdp 18/12/2026 9:30, zalo.me', 'H\u1ecdp 18/12/2026, 9:30 zalo.me', 'H\u1ecdp (18/12/2026 9:30) zalo.me', 'H\u1ecdp 18/12/2026 9:30. zalo.me', 'H\u1ecdp 18/12/2026; 9:30; zalo.me']) {
      expect(scrubContactDetails(text, 200), text).toBe(text.replace(' zalo.me', '').trim());
    }
    expect(scrubContactDetails('acme.vn 12/12/2026 09:30', 200)).toBe('');
  });

  it('keeps what an earlier part held: a link in front of a number, with nothing between them', () => {
    for (const text of ['https://zalo.me 912/345/678', 'zalo.me 912 345 678', 'Tel:Zalo: 912/345/678', 'tel:viber 584/912/345/678', 'zalo.me 912/345/678 x']) {
      expect(scrubContactDetails(text, 200), text).toBe('');
    }
  });

  // The unit project (vitest.config.ts) sets no testTimeout, so vitest's default of 5 s applies, and the tests below run several large inputs one after another: on a busy shard the total can pass 5 s although the time bounds in the
  // tests still hold. Each has its own limit of 60 s, as in #9173; the time bounds in the tests decide whether the scrub is linear.
  it('stays linear on 200k characters of links, short words and numbers in front of and behind each other', () => {
    for (const unit of ['zalo.me em 912/345/678 ', '912/345/678 zalo.me ', 'zalo.me x912/345/678 ', 'zalo.me em em em em ', 'em em zalo.me em em zalo.me ', '912/345/678 912/345/678 zalo.me ', 'a@example.com a ', '1 2 3 4 5 6 zalo.me ', 'zalo.me 1 2 3 4 5 6 ', 'zalo.me ab1/2x3/4y5/6z7 ', 'zalo.me aa bb cc dd ee ff gg 9 ', '1x2x3x4x5x6x7x8 zalo.me ', 'a.co x1/2/3/4/5/6/7 em ', '- | - zalo.me - | - ', '18/12 9:30 zalo.me 18/12 9:30 ', '-@-.- 1 -@-.- 1 ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      scrubContactDetails(`${text}x`, 200);
      expect(Date.now() - started, unit).toBeLessThan(3000);
    }
  }, 60_000);
});

describe('scrubContactDetails: letters glued after or inside the number, more and longer gap words, four or more glued letters (#9156)', () => {
  it('holds each case of the issue, and keeps no run of three digits of the number', () => {
    for (const text of [
      'zalo.me 912/345/678x',
      '912/345/678x zalo.me',
      'zalo.me em 912/345/678em',
      'zalo.me em em em 912/345/678',
      'zalo.me ngay b\u00e2y gi\u1edd 912/345/678',
      'zalo.me ch\u00ednhx\u00e1c 912/345/678',
      'zalo.me abcd912/345/678',
      'zalo.me abcdef912/345/678',
      'zalo.me 912/345x678',
      'zalo.me 912abc345abc678',
      '912/345/678 em em em zalo.me',
      'zalo.me 912/345/678 x',
    ]) {
      const result = scrubContactDetails(text, 200);
      expect(result, text).toBe('');
      expect(keepsNoDigitsOf(result), text).toBe(true);
    }
  });

  it('leaves alone ordinary text next to a link: a code, a reference, a date, an amount, a short number', () => {
    expect(scrubContactDetails('acme.vn DH2026001245', 200)).toBe('DH');
    expect(scrubContactDetails('acme.vn m\u00e3 ABC-2026-001245', 200)).toBe('m\u00e3 ABC-');
    expect(scrubContactDetails('H\u1ecdp 18/12/2026 9:30 zalo.me', 200)).toBe('H\u1ecdp 18/12/2026 9:30');
    expect(scrubContactDetails('Xem zalo.me \u0111\u1ec3 bi\u1ebft th\u00eam v\u1ec1 gi\u00e1 1.500.000', 200)).toBe('Xem \u0111\u1ec3 bi\u1ebft th\u00eam v\u1ec1 gi\u00e1');
    expect(scrubContactDetails('zalo.me ph\u00f2ng A1 t\u1ea7ng 5', 200)).toBe('ph\u00f2ng A1 t\u1ea7ng 5');
  });

  it('keeps what #9153 held', () => {
    for (const text of ['912/345/678 zalo.me', 'zalo.me em 912/345/678', 'zalo.me x912/345/678', '\u0110\u01a1n 2 x912/345/678 zalo.me', 'zalo.me (em) 912/345/678']) {
      expect(scrubContactDetails(text, 200), text).toBe('');
    }
  });
});

describe('scrubContactDetails: the digits next to a removed link are read as one sequence, whatever stands among them (#9162)', () => {
  it('holds a number that is split by letters, short words and signs in any of the ways of the review of #9160', () => {
    for (const text of [
      'zalo.me em em em em em 912/345/678',
      'zalo.me a b c d e 912/345/678',
      'zalo.me 912 / 345 / 678',
      '912 / 345 / 678 - zalo.me',
      'zalo.me s\u1ed1-\u0111t 912/345/678',
      'zalo.me 912 345x678',
      'zalo.me 912x 345x 678x',
      'zalo.me 912x345 678',
      'zalo.me 912ab 345ab678',
      '912x 345 678 zalo.me',
      '912/345/678abcd zalo.me',
      'zalo.me 912abcd345abcd678',
      'zalo.me abcdefg912/345/678',
      'zalo.me 912x34 5x678',
      'zalo.me 91x2 34x5 678',
      'zalo.me 9a1b2c3d4e5f6g7h8',
      '912/345 x912/345/678 zalo.me',
      'https://zalo.me ch\u00ednhx\u00e1c th\u00f4ngtin 912/345/678',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a number with a date, an amount or a figure with a unit around it', () => {
    for (const text of ['H\u1ecdp 18/12/2026 9:30 0912/345/678 zalo.me', 'zalo.me 14h30 912/345/678', 'zalo.me 912/345/678 1.500.000 \u0111\u1ed3ng']) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a phone number written as a date and a time of day next to a link (security review of #9172)', () => {
    for (const text of [
      'H\u1ecdp 09/12 3:45 678 zalo.me',
      '09/12 3:45 678 https://zalo.me',
      '09/12 3:45 678 a@example.com',
      '09.12 3:45 678 zalo.me',
      'li\u00ean h\u1ec7 09/12 34:56 78 nh\u00e9 zalo.me',
      'zalo.me em 09/12 3:45 678',
      'zalo.me nh\u00e9 09/12 34:56 78',
      'zalo.me em em 09.12 3:45 678',
      // A reminder with a date and a time of day that carries a figure after it is held too (the rule held it before the window reading). Whether such a text should be dropped is the owner question on false holds.
      'H\u1ecdp 18/12/2026 9:30 5 ng\u01b0\u1eddi zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('leaves alone an amount, an address, a version, a code or an account number next to a link', () => {
    for (const text of [
      'zalo.me h\u1ecdp l\u00fac 14h30 ng\u00e0y 18/12 ph\u00f2ng 3',
      'Xem acme.vn gi\u00e1 1.500.000 \u0111\u1ed3ng 500k 1.5tr 10%',
      'acme.vn 192.168.1.10 v2.3.1 sku 5',
      'acme.vn DH2026001245 ABC-2026-001245 ab12cd34ef56',
      'zalo.me STK 1903 4567 8901',
      'zalo.me 12 ng\u01b0\u1eddi 345 s\u1ea3n ph\u1ea9m 6789 \u0111\u01a1n',
    ]) {
      const result = scrubContactDetails(text, 300);
      expect(result, text).not.toBe('');
    }
  });

  it('stays linear on 200k characters of links among small figures, letters and short words', () => {
    for (const unit of ['zalo.me 1a 2b 3c 4d 5e 6f ', '1a1a1a1a1a1a1a1a1a1a 1a zalo.me ', 'zalo.me 9a zalo.me 9b zalo.me ', 'zalo.me 912x 345x 678x ', 'a 1 b 2 c 3 d 4 e zalo.me ', 'zalo.me / / / / / / / / / / / / / / / / / / / / ', '9 / zalo.me / 9 / zalo.me / ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      scrubContactDetails(`${text}x`, 200);
      expect(Date.now() - started, unit).toBeLessThan(3000);
    }
  }, 60_000);

  it('stays linear on a long run of signs inside a token next to a link (review of #9172: the regular expressions that trimmed the signs at the ends of a token were quadratic)', () => {
    for (const sign of ['.', ')', ',', ':']) {
      for (const edge of ['a', '1']) {
        const text = `zalo.me ${edge}${sign.repeat(100_000)}${edge}`;
        const started = Date.now();
        scrubContactDetails(text, 200);
        expect(Date.now() - started, `${edge}${sign}`).toBeLessThan(3000);
      }
    }
  }, 60_000);
});

describe('scrubContactDetails: the same short word, or a single letter, between the groups of a number (#9186)', () => {
  it('holds a number whose groups are joined by the same short word or by single letters', () => {
    for (const text of [
      'zalo.me 912 em 345 em 678',
      'zalo.me 0912 nh\u00e9 345 nh\u00e9 678',
      'zalo.me 0912 x 345 x 678',
      'zalo.me 09 50 em 88 21 38',
      'zalo.me 0912 a 345 b 678',
      '912 em 345 em 678 zalo.me',
      'zalo.me em 912 em 345 em 678',
      'a@example.com 0912 x 345 y 678 nh\u00e9',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('leaves alone figures that are joined by different words, by a conjunction or by a unit', () => {
    for (const text of [
      'https://shop.vn \u0111\u01a1n 12345 v\u00e0 6789',
      'https://shop.vn l\u00f4 2024 s\u1ed1 1234 kho 5',
      'M\u00e3 HD 2026 s\u1ed1 001245 https://hd.vn',
      'zalo.me/g/abc nh\u00f3m 12 l\u1edbp 2026 c\u00f3 45 em',
      'zalo.me g\u00f3i 12 v\u00e0 34 v\u00e0 56 v\u00e0 789',
      // Quantities with their unit and sizes with their unit (review of #9191).
      'xem zalo.me 2083 c\u00e1i 13 c\u00e1i 99 c\u00e1i 9 c\u00e1i',
      'https://shop.vn 15 kg 20 kg 30 kg 100 kg',
      'https://shop.vn 12 tr 150 tr 2500 tr',
      'https://shop.vn 5 g\u00f3i 10 g\u00f3i 20 g\u00f3i 100 g\u00f3i 500 g\u00f3i',
      'https://shop.vn t\u1ee7 1200 x 600 x 1800 mm',
      'T\u1ee7 1200 x 600 x 1800 mm, xem https://shop.vn',
      'm\u00e0n 1920 x 1080 x 144 Hz zalo.me',
      // Sizes and rooms that do not have the shape of a phone number (the shape gate of the PO review of #9191).
      'khung 2000 x 1000 x 50 zalo.me',
      'zalo.me ph\u00f2ng 101 a 102 b 103 c',
      'https://shop.vn 8917 b\u1ed9 69 b\u1ed9 67 b\u1ed9 848 b\u1ed9',
    ]) {
      expect(scrubContactDetails(text, 300), text).not.toBe('');
    }
  });

  it('stays linear on 200k characters of figures joined by short words', () => {
    for (const unit of ['zalo.me 1 em 2 em 3 em ', '1 a 2 b 3 c zalo.me ', 'zalo.me 12 x 34 x 56 x 78 x ', 'a 1 a 2 a 3 a 4 zalo.me ', 'zalo.me xem m\u1eabu t\u1ee7 g\u1ed7 cao 800 x 600 x 180 mm ', 'zalo.me 0912 x 345 x 678 kg ', 'zalo.me 1 - - - 2 x 3 x 4 - - - kg ', 'zalo.me +84 912 x 345 x 678 kg ', 'nh\u00e9 anh ch\u1ecb \u01a1i xem 0 x 912 x 345 x 678 kg zalo.me ', 'zalo.me 0815 x 555 x 651 x 216 x 505 x 832 x 7 x 755 x 325 ', '+84 815 x 555 x 651 x 216 zalo.me ', '- '.repeat(39) + 'x 912 x 345 x 678 kg nh\u00e9 anh ch\u1ecb \u01a1i zalo.me ', 'zalo.me 1 x 0815 x 555 x 651 x ', '1 x 0815 x 555 x 651 x 216 x 505 zalo.me ', '0815 x 555 x 651 x 216 x 505 x 8 x 9 x 10 x 11 x 12 x 13 x 14 x 15 x 16 x 17 x 18 zalo.me ', '- '.repeat(39) + '0815 x 555 x 651 x 216 x 505 x 832 x zalo.me ', 'zalo.me 9 giờ 08, 15 giờ 55, 16 giờ 51, ', 'zalo.me 7:09, 2:37, 2:35, ', '8h15, 9h30, 9h45 zalo.me ', 'zalo.me 9 giờ 08 phút, 15 giờ 55 phút, ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      scrubContactDetails(`${text}x`, 200);
      expect(Date.now() - started, unit).toBeLessThan(3000);
    }
  }, 60_000);
});

describe('scrubContactDetails: a unit next to the groups, the window that ends before it (#9192)', () => {
  it('holds a number with its 0 whatever unit or counting word stands next to it', () => {
    for (const text of [
      'zalo.me 0912 x 345 x 678 kg',
      'zalo.me kg 0912 x 345 x 678',
      'zalo.me 0912 m 345 m 678',
      'zalo.me 0912 con 345 con 678',
      'zalo.me 0912 h 345 h 678',
      'zalo.me 0912 em 345 em 678 c\u00e1i',
      'zalo.me 0912 x 345 x 678 th\u00f9ng',
      '0912 c\u00e2y 345 c\u00e2y 678 zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('still holds a number with its 0 or its 84 when the unit stands past the window, and any number when the word behind it is a long one', () => {
    for (const text of [
      'zalo.me xem m\u1eabu t\u1ee7 g\u1ed7 cao 0912 x 345 x 678 mm',
      'zalo.me xem m\u1eabu t\u1ee7 g\u1ed7 cao 84912 x 345 x 678 mm',
      'zalo.me xem m\u1eabu t\u1ee7 g\u1ed7 cao 912 x 345 x 678 th\u00f9ng',
      'zalo.me 912 x 345 x 678 th\u00f9ng',
      // Past the window only an x between the groups counts (the independent review of #9266): other letters and the same word stay held.
      'https://shop.vn w w w w w 886 y 3610 y 31 kg',
      'https://shop.vn w w w w w 886 em 3610 em 31 kg',
      'https://shop.vn xem m\u1eabu t\u1ee7 g\u1ed7 cao 989 y 186 y 113 mm',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('keeps sizes with their unit whatever number of words stands in front of them', () => {
    const words = ['xem', 'm\u1eabu', 't\u1ee7', 'g\u1ed7', 'cao', 'gi\u00e1', 'r\u1ebb', 'b\u00e0n', 'gh\u1ebf'];
    for (let count = 0; count <= words.length; count += 1) {
      const text = `https://shop.vn ${words.slice(0, count).join(' ')} 800 x 600 x 180 mm`;
      expect(scrubContactDetails(text, 300), text).toContain('800 x 600 x 180 mm');
    }
    expect(scrubContactDetails('t\u1ee7 g\u1ed7 cao 800 x 600 x 180 mm, xem m\u1eabu gi\u00e1 r\u1ebb https://shop.vn', 300)).toContain('800 x 600 x 180 mm');
  });
});

describe('scrubContactDetails: a leading 0 out of the window, a + in front of the number (#9269)', () => {
  it('holds a number whose 0 or whose first group is just out of the window when a unit stands next to it', () => {
    for (const text of [
      'sdt 0 x 912 x 345 x 678 kg nh\u00e9 anh ch\u1ecb \u01a1i zalo.me',
      'sdt 0 912 x 345 x 678 kg nh\u00e9 anh ch\u1ecb \u01a1i zalo.me',
      'sdt 84 x 912 x 345 x 678 kg nh\u00e9 anh ch\u1ecb \u01a1i zalo.me',
      'g\u1ecdi 0 912 x 345 x 678 mm nh\u00e9 anh ch\u1ecb \u01a1i a@example.com',
      's\u1ed1 0 x 912 x 345 x 678 h nh\u00e9 anh ch\u1ecb \u01a1i zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a number with a + in front of it whatever unit stands next to it', () => {
    for (const text of [
      'zalo.me +84 912 x 345 x 678 kg',
      'zalo.me +84 912 c\u00e1i 345 c\u00e1i 678',
      'zalo.me + 84 912 x 345 x 678 kg',
      'zalo.me (+84) 912 x 345 x 678 mm',
      '+84 912 m 345 m 678 zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('keeps sizes that are no phone number whatever stands next to them or past the window', () => {
    // The release of a 9-digit size next to a unit ("593 x 390 x 182 mm 36", "8 kg + 518 x 822 x 340 mm", "5 x 800 x 600 x 180 mm") is the rule of #9266 and is not asserted here: a test must not require a phone-shaped figure to be returned.
    expect(scrubContactDetails('https://shop.vn m\u1eabu gi\u00e1 t\u1ee7 r\u1ebb 120 x 60 x 75 cm 36', 300)).toContain('120 x 60 x 75 cm');
    expect(scrubContactDetails('8 kg + 51 x 82 x 34 mm cao xem t\u1ea7ng www.acme.vn', 300)).toContain('51 x 82 x 34 mm');
    expect(scrubContactDetails('zalo.me k\u1ec7 c\u00e1i 215 x 155 x 651 x 216 x 205 x 132 x 4 x 255 x 125', 300)).not.toBe('');
  });
});

describe('scrubContactDetails: a phone number followed by more groups, a bare 84 group (#9305)', () => {
  it('holds a number with its 0 or its +84 that goes on with more groups than the 12-digit limit', () => {
    for (const text of [
      'zalo.me 0815 x 555 x 651 x 216 x 505 x 832 x 7 x 755 x 325',
      'zalo.me +84 815 x 555 x 651 x 216 x 505',
      'zalo.me 0815 em 555 em 651 em 216 em 505 kg',
      'zalo.me +84 815 em 555 em 651 em 216 em 505 em 832',
      '0815 x 555 x 651 x 216 x 505 zalo.me',
      '+84 815 x 555 x 651 x 216 zalo.me',
      // 12 digits that start with a 0 are not the shape of a phone number but the start of one that goes on (the independent review of #9317).
      'zalo.me 0815 x 555 x 651 x 21',
      'zalo.me 0815 em 555 em 651 em 21',
      'ch\u1ecb \u01a1i 0815 x 555 x 651 x 21 zalo.me',
      // A long word right in front of the number ends the window on that word, not on its cap: the start of the number is known (the review of #9317).
      'g\u1ecdi ngay 0815 x 555 x 651 x 216 x 505 zalo.me',
      'li\u00ean 0815 x 555 x 651 x 216 x 505 zalo.me',
      'li\u00ean +84 815 x 555 x 651 x 216 x 50 zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a bare 84 group followed by figures next to a unit', () => {
    for (const text of ['zalo.me 84 886 x 3610 x 31 kg', 'zalo.me 84 886 x 3610 x 31 mm', 'zalo.me kg 84 886 x 3610 x 31']) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('keeps long lists of figures that do not start like a phone number', () => {
    // No assertion here requires a phone-shaped figure to be returned (a list that starts with 8 or 9 digits of a mobile shape is not asserted).
    expect(scrubContactDetails('zalo.me 166 x 18 x 23 x 156 x 221 x 144 x 483', 300)).toContain('166 x 18 x 23');
    expect(scrubContactDetails('zalo.me 215 x 155 x 651 x 216 x 205 x 132 x 4 x 255 x 125', 300)).not.toBe('');
  });
});

describe('scrubContactDetails: a long run before the link that the window cuts, a junk group in front of the 0 (#9319)', () => {
  it('holds a number with its 0 or its +84 that goes on for so many groups that the window cuts its start', () => {
    for (const text of [
      '0815 x 555 x 651 x 216 x 505 x 8 zalo.me',
      '0815 x 555 x 651 x 216 x 505 x 832 x 7 x 755 https://x.vn',
      '0815 em 555 em 651 em 216 em 505 em 8 zalo.me',
      '+84 815 x 555 x 651 x 216 x 505 x 8 zalo.me',
      'g\u1ecdi 0815 x 555 x 651 x 216 x 505 x 8 x 9 x 10 zalo.me',
      '0815 x 555 x 651 x 216 x 505 x 832 x 7 x 755 x 325 x 1 x 2 a@example.com',
      // Few digits in view, the rest cut by the window: single-digit groups at the end of the run (the independent review of #9319).
      '0815 x 555 x 651 x 2 x 3 x 4 x 5 zalo.me',
      '0926 em 400 em 636 em 2 em 7 em 9 em 8 em 9 zalo.me',
      '6 x 0924 x 779 x 385 x 3 x 2 x 3 x 95 x 99 zalo.me',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a number whose 0 is hidden by one short group of junk in front of it', () => {
    for (const text of [
      'zalo.me 1 x 0815 x 555 x 651',
      'zalo.me 1 x 0815 x 555 x 651 x 216 x 505',
      'zalo.me 12 x 0815 x 555 x 651',
      'zalo.me 123 x 0815 x 555 x 651 x 216',
      '1 x 0815 x 555 x 651 zalo.me',
      '1 x 0815 x 555 x 651 x 216 x 505 zalo.me',
      'zalo.me 1 em 0815 em 555 em 651',
      // Both together: junk in front of a 0 that the window cuts.
      '1 x 0815 x 555 x 651 x 216 x 505 x 832 x 7 zalo.me',
      // The end of the number is out of the window after the link: its digits past the window count for its size.
      'zalo.me 1 x 0 x 815 x 55 x 56 x 51',
      'zalo.me 1 x 08 x 15 x 55 x 56 x 51',
      'zalo.me 578 x 0 x 331 x 53 x 43 x 394 x 1',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('keeps long lists and short groups in front of a number that does not start like a phone number', () => {
    // No assertion here requires a phone-shaped figure to be returned.
    expect(scrubContactDetails('zalo.me 166 x 18 x 23 x 156 x 221 x 144 x 483', 300)).toContain('166 x 18 x 23');
    expect(scrubContactDetails('zalo.me 215 x 155 x 651 x 216 x 505 x 832 x 7 x 755', 300)).not.toBe('');
    expect(scrubContactDetails('215 x 155 x 651 x 216 x 505 x 832 x 7 x 755 zalo.me', 300)).not.toBe('');
    expect(scrubContactDetails('zalo.me 1 x 215 x 155 x 651', 300)).not.toBe('');
    // Schedules next to a link are no phone number: the minutes "00" after an hour are no 0 that starts a number (the security review of #9345).
    expect(scrubContactDetails('meet.google.com/x 14 giờ 00, 15 giờ 30, 16 giờ 00', 300)).not.toBe('');
    expect(scrubContactDetails('zalo.me 17 h 00 , 13 h 30 , 15 h 00', 300)).not.toBe('');
    expect(scrubContactDetails('Họp các buổi 14 giờ 00, 15 giờ 30, 16 giờ 00 meet.google.com/x', 300)).not.toBe('');
    // Minutes 01 to 09 read the same way (the review bot of #9345): an hour, then minutes and hours in turn, is a list of times and its first group is no junk in front of a number.
    expect(scrubContactDetails('meet.google.com/x 14 giờ 05, 15 giờ 30, 16 giờ 00', 300)).toContain('14 giờ 05');
    expect(scrubContactDetails('14 giờ 05, 15 giờ 30, 16 giờ 00 meet.google.com/x', 300)).toContain('15 giờ 30');
    expect(scrubContactDetails('zalo.me 10 giờ 05, 11 giờ 30, 12 giờ 00', 300)).toContain('10 giờ 05');
  });
});

describe('scrubContactDetails: a list of times whose groups join to an assigned mobile number is held (#9346)', () => {
  // The minutes and hours of a list of times read as the digits of a number without its first group ("9 giờ 08, 15 giờ 55, 16 giờ 51" is the hour 9 and then a 0 with 9 digits). The list of times is left alone only when what follows its first group does not start
  // like an assigned mobile number (032 to 039, 052, 055, 056, 058, 059, 070, 076 to 079, 081 to 089, 090 to 099).
  it('holds a list of times whose minutes and hours, after the first hour, join to an assigned mobile number', () => {
    for (const text of [
      'zalo.me 9 giờ 08, 15 giờ 55, 16 giờ 51',
      '9 giờ 08, 15 giờ 55, 16 giờ 51 zalo.me',
      'meet.google.com/x 14 giờ 08, 15 giờ 30, 16 giờ 00',
      'zalo.me 9 giờ 09, 10 giờ 30, 11 giờ 00',
      'zalo.me 9 giờ 03, 22 giờ 30, 23 giờ 00',
      'zalo.me 1 x 09 x 12 x 34 x 13 x 45',
      'zalo.me 1 x 08 x 15 x 55 x 16 x 51',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('keeps a list of times whose minutes and hours join to a start that is no assigned prefix', () => {
    // No assertion here requires a phone-shaped figure to be returned: these runs start with 00 or 051.
    expect(scrubContactDetails('meet.google.com/x 14 giờ 00, 15 giờ 30, 16 giờ 00', 300)).not.toBe('');
    expect(scrubContactDetails('zalo.me 10 giờ 05, 11 giờ 30, 12 giờ 00', 300)).toContain('10 giờ 05');
  });
});

describe('scrubContactDetails: times of day in a row that join to an assigned mobile number are held (#9346, item 10)', () => {
  // The times of a schedule next to a link are no number to the window (a time of day is no group, "phút" is a word that ends a run), but their digits, joined, can be one: "7:09, 2:37, 2:35" is 709237235, a 0 and 9 digits. The run is held
  // when it joins to the size of a number that starts with an assigned prefix (the 0 and 9 or 10 digits, 9 digits without the 0, or 84 and 9 or 10), from its first time or without it (one time of junk in front).
  it('holds times written with a colon, glued with an h, or with the words giờ and phút, on either side of the link', () => {
    for (const text of [
      'zalo.me họp 7:09, 2:37, 2:35',
      'họp 7:09, 2:37, 2:35 zalo.me',
      'họp 8:15, 9:30, 9:45 meet.google.com/x',
      'zalo.me 8h15, 9h30, 9h45',
      '8h15, 9h30, 9h45 zalo.me',
      'zalo.me lịch: 8h15 - 9h30 - 9h45',
      'zalo.me 8 giờ 15 phút, 9 giờ 30 phút, 9 giờ 45 phút',
      'zalo.me 9 giờ 08 phút, 15 giờ 55 phút, 16 giờ 51 phút',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('holds a run of time stamps whatever times stand in front of it or behind it', () => {
    // Stamps only (H:MM, HhMM): any time to any later one is read, so a padding time does not hide the number. Times with words (giờ, phút) are read whole or without their first part (#9346, item 12).
    for (const text of [
      'zalo.me họp 7:09, 2:37, 2:35, 10:00',
      'zalo.me họp 7:09, 2:37, 2:35, 10:00, 11:30',
      'họp 11:00, 7:09, 2:37, 2:35 zalo.me',
      '11:00, 10:00, 8h15, 9h30, 9h45 zalo.me',
      'zalo.me 8h15, 9h30, 9h45, 10h00, 11h00',
      'zalo.me 12:00 - 8h15 - 9h30 - 9h45 - 10:30',
      'zalo.me 7:09, 2:37,2:35',
      'zalo.me 7:09 -2:37 -2:35',
      'zalo.me 9:12, 3:45 hoặc 6:18',
    ]) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('stays linear on one token of 200k characters of times glued by commas, with a non-ASCII digit in the text', () => {
    // The review of #9382: one token of stamps that never join to a number, and a full-width or Arabic-Indic digit so that the wordy view is built, read every pair of times in the token (cubic).
    for (const digit of ['\uff13', '\u0663']) {
      const text = `số ${digit} zalo.me ${'10h00,'.repeat(33_333)}`;
      const started = Date.now();
      scrubContactDetails(text, 200);
      expect(Date.now() - started, digit).toBeLessThan(3000);
    }
  }, 30_000);

  it('keeps schedules that do not join to an assigned mobile number', () => {
    // No assertion here requires a phone-shaped figure to be returned: these runs start with 1.
    expect(scrubContactDetails('zalo.me họp 14:00, 15:30', 300)).not.toBe('');
    expect(scrubContactDetails('họp 14:00, 15:30, 16:00 zalo.me', 300)).not.toBe('');
    expect(scrubContactDetails('zalo.me 10h05, 11h30, 12h00', 300)).not.toBe('');
    expect(scrubContactDetails('zalo.me 10 giờ 30 phút, 11 giờ 30 phút, 12 giờ 00 phút', 300)).not.toBe('');
    expect(scrubContactDetails('https://shop.vn mở cửa 7:30 - 21:00', 300)).not.toBe('');
  });
});

describe('scrubContactDetails: the overlap check is linear, and a list of times with a g or an h mark and a figure above 59 is still held (#11307, follow-up of #9382)', () => {
  it('still holds a list of times written with a g or an h mark, whatever the figures', () => {
    // A figure above 59 gives no way out: a number written in groups next to a link is held (#11307: a gram list written the same way is held with it, limit 14 of #9346, a false hold that fails closed).
    for (const text of ['zalo.me 9 g 08 g 15 g 55 g 76', 'zalo.me 9 g 08 g 15 g 55 g 78', 'zalo.me 9 h 08 h 15 h 55 h 76', 'https://shop.vn 05 ph 20 g 77 phút 50 g 48', 'zalo.me 9 giờ 12 phút 34 giờ 56 phút 78', 'zalo.me 0 giờ 9 phút 12 giờ 34 phút 56 giờ 78', 'zalo.me 81 g 9 g 08 g 15 g 55 g 16', 'zalo.me 99, 7h09, 2h37, 2h35', 'zalo.me 99 giờ, 7:09, 2:37, 2:35', 'zalo.me 9 h 08 h 15 h 55 h 16', '9 g 08 g 15 g 55 g 16 zalo.me', 'zalo.me 9 giờ 08, 15 giờ 55, 16 giờ 51', 'zalo.me 7:09, 2:37, 2:35']) {
      expect(scrubContactDetails(text, 300), text).toBe('');
    }
  });

  it('leaves a list of quantities with a unit word that is no time mark alone (figures that start with a 2: no phone-shaped figure is pinned as kept)', () => {
    expect(scrubContactDetails('zalo.me 21 kg 59 kg 30 kg 94 kg 5 kg bột', 300)).toContain('21 kg 59 kg');
  });

  // Not asserted, on purpose (a test must not turn a weakness into required behavior): a list of quantities whose figures join to an assigned mobile number ("zalo.me 81 kg 59 kg 30 kg 94 kg 5 kg bột", 0815930945) is returned
  // as it is, as it was before #9346: no check can tell it from a number written in groups with words between them. Tracked as a limit of #9346.
  it.todo('holds a list of quantities with a unit word whose figures join to an assigned mobile number next to a link (#9346)');

  it('stays fast when many links each find a range to compare with the numbers already read', () => {
    // A time bound on 2,000 blocks of a number and a schedule, with a full-width digit so that the wordy view is built (0.3 s here): a guard against a slow overlap check, not a proof of a speed-up (the scan it replaces was never the main cost, the review of #11307 measured it).
    const text = `số \uff13 ${'zalo.me 0912 x 345 x 678 kg zalo.me 8h15, 9h30, 9h45 '.repeat(2000)}`;
    const started = Date.now();
    scrubContactDetails(text, 400_000);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 30_000);
});
