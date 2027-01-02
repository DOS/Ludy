// SPDX-License-Identifier: AGPL-3.0-only
// Must-hold security cases for fact-edge trimming, the 3-run union, and post-union survivor checks in the shared meeting fact guard (#9138, #9139), kept where the invariant suite runs them from the base branch
// (#9103) so a future pull request cannot weaken edge-character stripping or release facts held by the pre-#9138 floor. Self-contained: imports only vitest and the code under test; zero honest/keep or timing rows.
import { describe, expect, it } from 'vitest';
import { factsHeldBack, trimFactEdges } from '../../src/meeting-fact-guard.ts';

const link = (text: string): boolean => /\b[\p{L}\p{N}-]+\.vn\/[\p{L}\p{N}-]+/u.test(text);
const BELL = String.fromCodePoint(0x07);
const ZWSP = String.fromCodePoint(0x200b);
const TAG_SPACE = String.fromCodePoint(0xe0020);
const SVS = String.fromCodePoint(0xe0100);
const NBSP = String.fromCodePoint(0xa0);

describe('trimFactEdges security invariant (#9138)', () => {
  it('strips spaces, controls, format chars, invisible fillers, variation selectors, lone surrogates, and astral tags at both ends without splitting valid surrogate pairs', () => {
    expect(trimFactEdges(`  a b${BELL}`)).toBe('a b');
    expect(trimFactEdges(`${ZWSP}${NBSP}a${TAG_SPACE}${ZWSP} `)).toBe('a');
    expect(trimFactEdges(' \n\t ')).toBe('');
    expect(trimFactEdges('a  b')).toBe('a  b');
    expect(trimFactEdges(`x${TAG_SPACE}`)).toBe('x');
    expect(trimFactEdges(`${TAG_SPACE}x`)).toBe('x');
    expect(trimFactEdges(`\ufe0f${SVS}\u2800\u3164\uffa0\u17b4\u180f\ud800😀\udc00\ufe0f${SVS}`)).toBe('😀');
    expect(trimFactEdges(null as unknown as string)).toBe('');
    expect(trimFactEdges(undefined as unknown as string)).toBe('');
  });
});

describe('factsHeldBack must-hold edge-trimming & union invariants (#9138)', () => {
  it('holds split domains and phone numbers across trailing or leading spaces, controls, format chars, variation selectors, invisible fillers, and lone surrogates', () => {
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
    expect(factsHeldBack(['Gọi 0901 ', '234567'])).toEqual([true, true]);
    expect(factsHeldBack([`Gọi 0901${BELL}`, '234567'])).toEqual([true, true]);
    expect(factsHeldBack(['Gọi 0901', `${BELL} 234567`])).toEqual([true, true]);
    expect(factsHeldBack(['Gọi 0901\ud800', '\udc00234567'])).toEqual([true, true]);
  });

  it('never releases a fact held by the pre-#9138 floor while holding trimmed joins', () => {
    const cases: Array<{ facts: string[]; dev: boolean[]; link?: boolean; all?: boolean }> = [
      { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 hoặc xem congty. ', 'vn/lienhe'], dev: [true, true, true, true, false], all: true },
      { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 hoặc xem congty.', 'vn/lienhe'], dev: [false, true, true, true, true], all: true },
      { facts: ['Liên hệ chị Lan 0901 234', 'email lan@', 'congty.vn', '567 nhé. ', 'khách hài lòng'], dev: [true, true, true, true, false], link: true },
      { facts: ['30 ', 'n@', 'N', `34567${BELL}`, '.vn'], dev: [true, true, true, true, false], all: true },
    ];
    for (const { facts, dev, link: withLink, all } of cases) {
      const held = factsHeldBack(facts, withLink === true ? { holdsLink: link } : {});
      dev.forEach((value, index) => {
        if (value) expect(held[index], `${JSON.stringify(facts)} #${index}`).toBe(true);
      });
      if (all === true) expect(held, JSON.stringify(facts)).toEqual(facts.map(() => true));
    }
  });

  it('re-checks surviving neighbours created by the union of runs so a split link across the gap is held', () => {
    // `raw` holds (3, 4) while `spaced` holds (1, 2, 3); their union drops indices 1..4 and makes 0 ("Xem acme.") adjacent to 5 ("vn/x").
    expect(factsHeldBack(['Xem acme.', 'Gọi 090-', '123-', '456 xem congty.', 'vn/gia', 'vn/x'])).toEqual([true, true, true, true, true, true]);
    expect(factsHeldBack(['Xem acme. ', 'Gọi 090-', '123-', '456 xem congty.', 'vn/gia', ' vn/x'])).toEqual([true, true, true, true, true, true]);
  });

  it('re-checks surviving neighbours under raw gluing after union drops middle facts so a capitalized tail email is held (#13349)', () => {
    // `raw` and `trimmed` hold (3, 4) while `spaced` holds (1, 2, 3); `trimmed` inserts a space before "Com nhé" (opensSentence), whereas `raw` glues "Email lan@example.Com nhé" and catches the email.
    expect(factsHeldBack(['Email lan@example.', ' Gọi 090-', '123-', '456 xem congty.', 'vn/gia', 'Com nhé'])).toEqual([true, true, true, true, true, true]);
    // Place `lan@example.` past the 300-unit `shown` cut so `holdSentSequence` cannot see it and only the post-union raw survivor pass (reading full `safeTexts`) catches it.
    expect(factsHeldBack([`${'a '.repeat(155)}Email lan@example.`, ' Gọi 090-', '123-', '456 xem congty.', 'vn/gia', 'Com nhé'])).toEqual([true, true, true, true, true, true]);
  });
});
