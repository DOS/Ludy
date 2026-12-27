// SPDX-License-Identifier: AGPL-3.0-only
// A follow-up of the review of the shared fact guard (#9138): the ends of a fact do not decide whether it reads as glued to the next one, and holding more must not release a different fact.
import { describe, expect, it } from 'vitest';
import { factsHeldBack, trimFactEdges } from '../src/meeting-fact-guard.ts';

// A link tail ("vn/gia") glued to a domain that ends the fact before it ("congty.") reads as a link; the characters at the ends of the facts print as nothing or as a space, so they must not hide it.
const link = (text: string): boolean => /\b[\p{L}\p{N}-]+\.vn\/[\p{L}\p{N}-]+/u.test(text);
const BELL = String.fromCodePoint(0x07);
const ZWSP = String.fromCodePoint(0x200b);
const TAG_SPACE = String.fromCodePoint(0xe0020);
const SVS = String.fromCodePoint(0xe0100);
const NBSP = String.fromCodePoint(0xa0);

describe('trimFactEdges', () => {
  it('takes off spaces, control characters, format characters, invisible fillers, variation selectors, lone surrogates, and astral format characters at both ends, and nothing inside', () => {
    expect(trimFactEdges(`  a b${BELL}`)).toBe('a b');
    expect(trimFactEdges(`${ZWSP}${NBSP}a${TAG_SPACE}${ZWSP} `)).toBe('a');
    expect(trimFactEdges(' \n\t ')).toBe('');
    expect(trimFactEdges('a  b')).toBe('a  b');
    // The astral character is taken whole, never half of it; non-invisible astral characters stay intact.
    expect(trimFactEdges(`x${TAG_SPACE}`)).toBe('x');
    expect(trimFactEdges(`${TAG_SPACE}x`)).toBe('x');
    expect(trimFactEdges(`\ufe0f${SVS}\u2800\u3164\uffa0\u17b4\u180f\ud800😀\udc00\ufe0f${SVS}`)).toBe('😀');
    expect(trimFactEdges(null as unknown as string)).toBe('');
    expect(trimFactEdges(undefined as unknown as string)).toBe('');
  });

  it('is linear on a long run of edge characters and on a long text between them', () => {
    const started = Date.now();
    expect(trimFactEdges(`${' '.repeat(300_000)}a${' '.repeat(300_000)}`)).toBe('a');
    expect(trimFactEdges(`a${' '.repeat(300_000)}b`)).toHaveLength(300_002);
    expect(trimFactEdges(TAG_SPACE.repeat(150_000))).toBe('');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);
});

describe('factsHeldBack: the ends of a fact and the glued join (#9138)', () => {
  it('reads a domain and its tail as joined whether or not the first fact ends in a space, a control character, a format character, or an invisible filler', () => {
    const hold = { holdsLink: link };
    for (const first of [
      'Xem congty.',
      'Xem congty. ',
      `Xem congty.${BELL}`,
      `Xem congty.${ZWSP}`,
      `Xem congty.${TAG_SPACE}`,
      `Xem congty. ${NBSP}`,
      `Xem congty.\ufe0f${SVS}`,
      'Xem congty.\u2800\u3164\ud800',
    ]) {
      expect(factsHeldBack([first, 'vn/gia'], hold), JSON.stringify(first)).toEqual([true, true]);
      expect(factsHeldBack([first, ` ${BELL}vn/gia`], hold), JSON.stringify(first)).toEqual([true, true]);
    }
  });

  it('reads a phone number broken after a trailing space or control character as one', () => {
    expect(factsHeldBack(['Gọi 0901 ', '234567'])).toEqual([true, true]);
    expect(factsHeldBack([`Gọi 0901${BELL}`, '234567'])).toEqual([true, true]);
    expect(factsHeldBack(['Gọi 0901', `${BELL} 234567`])).toEqual([true, true]);
  });

  it('keeps ordinary facts as they were: a sentence that opens with a capital letter is no tail, and plain lines stay', () => {
    const hold = { holdsLink: link };
    expect(factsHeldBack(['Chốt giá xong. ', 'Khách hài lòng'], hold)).toEqual([false, false]);
    expect(factsHeldBack(['Giao hàng ngày 15 ', 'Họp lúc 9:30'], hold)).toEqual([false, false]);
    expect(factsHeldBack(['Việc 1 ', 'Việc 2 ', 'Việc 3 '])).toEqual([false, false, false]);
  });

  it('stays linear on facts with long runs at their ends', () => {
    const facts = Array.from({ length: 1000 }, (_, i) => `Việc số ${i} ${' '.repeat(280)}`);
    const started = Date.now();
    expect(factsHeldBack(facts).every((held) => !held)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);
});

describe('factsHeldBack: holding more must not release a different fact (review of #9139)', () => {
  // What the guard held on dev (before the trimmed joins) for each list, written out: the result must hold every one of them, and the facts that the PO's review found released.
  const CASES: Array<{ facts: string[]; dev: boolean[]; link?: boolean; all?: boolean }> = [
    // Trailing space on the fourth fact: the trimmed join (D, E) used to hold D early, so A never paired with D; dev held A.
    { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 hoặc xem congty. ', 'vn/lienhe'], dev: [true, true, true, true, false], all: true },
    // The same list without the trailing space: dev released the first fact (a name and 7 of 10 digits); it is held now.
    { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 hoặc xem congty.', 'vn/lienhe'], dev: [false, true, true, true, true], all: true },
    // The link check on, the fifth fact a sentence that is no tail: the floor of dev holds.
    { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 nhé. ', 'khách hài lòng'], dev: [true, true, true, true, false], link: true },
    // The minimised case of the fuzz, with a control character at the end of the fourth fact.
    { facts: ['30 ', 'n@', 'N', `34567${BELL}`, '.vn'], dev: [true, true, true, true, false], all: true },
  ];

  it('holds every fact that dev held, and the first fact that the trimmed join used to release', () => {
    for (const { facts, dev, link: withLink, all } of CASES) {
      const held = factsHeldBack(facts, withLink === true ? { holdsLink: link } : {});
      dev.forEach((value, index) => {
        if (value) expect(held[index], `${JSON.stringify(facts)} #${index}`).toBe(true);
      });
      if (all === true) expect(held, JSON.stringify(facts)).toEqual(facts.map(() => true));
    }
  });

  it('keeps ordinary lists as they were, 4 to 6 facts long', () => {
    expect(factsHeldBack(['Khách chê giá ', 'Giao ngày 15', 'Họp lúc 9:30', 'Việc 1 ', 'Việc 2'], { holdsLink: link })).toEqual([false, false, false, false, false]);
    expect(factsHeldBack(['Chốt 20 bộ ', 'Giao trước thứ Sáu', 'Soạn hợp đồng', 'Gọi 0901234567 chốt', 'Họp tuần sau'])).toEqual([false, false, false, true, false]);
  });
});

describe('factsHeldBack: only the facts that make the contact detail (the over-hold found merging #9139 into #9113)', () => {
  const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b/iu.test(text);
  const H = (flags: string): boolean[] => Array.from(flags, (flag) => flag === '1');
  const CASES: Array<[string, string[], string]> = [
    ['an email cut over three facts, a fact before it and one after it', ['Gửi lịch giao hàng', 'Gửi về lan', '@example', '.com', 'Soạn lại hợp đồng'], '01110'],
    ['an email cut over two facts, with the fact before it', ['Gửi lịch giao hàng', 'Gửi về lan@example', '.com', 'Soạn lại hợp đồng'], '0110'],
    ['an email cut over four facts', ['Gửi lịch giao hàng', 'Gửi về lan', '@', 'example', '.com', 'Soạn lại hợp đồng'], '011110'],
    ['an email cut over three facts, the fact after it left out', ['Gửi lịch giao hàng', 'Gửi về lan', '@example', '.com'], '0111'],
    ['a space at the end of a fact of the email', ['Gửi lịch giao hàng', 'Gửi về lan', '@example', '.com ', 'Soạn lại hợp đồng'], '01110'],
    ['spaces at the ends of the facts around it', ['Gửi lịch giao hàng ', 'Gửi về lan', '@example', '.com', ' Soạn lại hợp đồng'], '01110'],
  ];

  it.each(CASES)('holds the facts of %s and not the ones before and after it, as dev does', (_name, facts, expected) => {
    expect(factsHeldBack(facts)).toEqual(H(expected));
    expect(factsHeldBack(facts, { holdsLink: bare })).toEqual(H(expected));
  });

  it('does not hold a fact for a join with a fact that is held itself', () => {
    // ".com" is held with the "@example" before it; "Gửi lịch giao hàng" next to it reads "hàng.com" only if the held fact is still a neighbour.
    expect(factsHeldBack(['Gửi lịch giao hàng', '.com'], { holdsLink: bare })).toEqual([true, true]);
    expect(factsHeldBack(['Gửi lịch giao hàng', 'Gửi về lan', '@example', '.com'])[0]).toBe(false);
  });
});
