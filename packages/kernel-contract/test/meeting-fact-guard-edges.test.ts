// SPDX-License-Identifier: AGPL-3.0-only
// Two follow-ups of the review of the shared fact guard (#9138): the ends of a fact do not decide whether it reads as glued to the next one, and the share check reads at most SHARE_CHECK_SOURCE_MAX decisions and as many
// action items, so that the neighbour rules stay cheap on a very long list.
import { describe, expect, it } from 'vitest';
import { factsHeldBack, trimFactEdges } from '../src/meeting-fact-guard.ts';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_SOURCE_MAX, capShareCheckSource, shareCheckLines } from '../src/meeting-share-check.ts';

// A link tail ("vn/gia") glued to a domain that ends the fact before it ("congty.") reads as a link; the characters at the ends of the facts print as nothing or as a space, so they must not hide it.
const link = (text: string): boolean => /\b[\p{L}\p{N}-]+\.vn\/[\p{L}\p{N}-]+/u.test(text);
const BELL = String.fromCodePoint(0x07);
const ZWSP = String.fromCodePoint(0x200b);
const TAG_SPACE = String.fromCodePoint(0xe0020);
const NBSP = String.fromCodePoint(0xa0);

describe('trimFactEdges', () => {
  it('takes off spaces, control characters, format characters and astral format characters at both ends, and nothing inside', () => {
    expect(trimFactEdges(`  a b${BELL}`)).toBe('a b');
    expect(trimFactEdges(`${ZWSP}${NBSP}a${TAG_SPACE}${ZWSP} `)).toBe('a');
    expect(trimFactEdges(' \n\t ')).toBe('');
    expect(trimFactEdges('a  b')).toBe('a  b');
    // The astral character is taken whole, never half of it.
    expect(trimFactEdges(`x${TAG_SPACE}`)).toBe('x');
    expect(trimFactEdges(`${TAG_SPACE}x`)).toBe('x');
  });

  it('is linear on a long run of edge characters and on a long text between them', () => {
    const started = Date.now();
    expect(trimFactEdges(`${' '.repeat(300_000)}a${' '.repeat(300_000)}`)).toBe('a');
    expect(trimFactEdges(`a${' '.repeat(300_000)}b`)).toHaveLength(300_002);
    expect(trimFactEdges(TAG_SPACE.repeat(150_000))).toBe('');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('factsHeldBack: the ends of a fact and the glued join (#9138)', () => {
  it('reads a domain and its tail as joined whether or not the first fact ends in a space, a control character or a format character', () => {
    const hold = { holdsLink: link };
    for (const first of ['Xem congty.', 'Xem congty. ', `Xem congty.${BELL}`, `Xem congty.${ZWSP}`, `Xem congty.${TAG_SPACE}`, `Xem congty. ${NBSP}`]) {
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
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('capShareCheckSource: the cap on what the check reads (#9138)', () => {
  const items = (count: number): string[] => Array.from({ length: count }, (_, i) => `Việc số ${i + 1} ${'a'.repeat(280)}`);

  it('keeps the first SHARE_CHECK_SOURCE_MAX decisions and as many items, and says there were more', () => {
    const over = capShareCheckSource({ decisions: items(SHARE_CHECK_SOURCE_MAX + 1), items: [] });
    expect(over.decisions).toHaveLength(SHARE_CHECK_SOURCE_MAX);
    expect(over.decisions[0]).toBe(items(1)[0]);
    expect(over.more).toBe(true);
    const overItems = capShareCheckSource({ decisions: [], items: items(SHARE_CHECK_SOURCE_MAX + 1) });
    expect(overItems.items).toHaveLength(SHARE_CHECK_SOURCE_MAX);
    expect(overItems.more).toBe(true);
    // At the cap exactly, or under it, nothing was left out.
    const at = capShareCheckSource({ decisions: items(SHARE_CHECK_SOURCE_MAX), items: items(SHARE_CHECK_SOURCE_MAX) });
    expect(at.more).toBe(false);
    expect(capShareCheckSource({ decisions: ['Chốt giá'], items: ['Gửi báo giá'] })).toEqual({ decisions: ['Chốt giá'], items: ['Gửi báo giá'], more: false });
  });

  it('keeps a phone number past the cap out of the read, and one inside the cap in it', () => {
    const many = [...items(SHARE_CHECK_SOURCE_MAX - 1), 'Gọi 0901234567', 'Gọi 0912345678'];
    const capped = capShareCheckSource({ decisions: [], items: many });
    const out = shareCheckLines({ summary: '', decisions: capped.decisions, items: capped.items });
    expect(out.skipped).toBe(1);
    expect(capped.more).toBe(true);
  });

  it('takes a long list in a moment: 3000 decisions and 3000 items of 300 characters', () => {
    const started = Date.now();
    const capped = capShareCheckSource({ decisions: items(3000), items: items(3000) });
    const out = shareCheckLines({ summary: '', decisions: capped.decisions, items: capped.items });
    expect(capped.more).toBe(true);
    expect(out.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
