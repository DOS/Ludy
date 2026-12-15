// SPDX-License-Identifier: AGPL-3.0-only
// Two follow-ups of the review of the shared fact guard (#9138): the ends of a fact do not decide whether it reads as glued to the next one, and the share check reads at most SHARE_CHECK_SOURCE_MAX decisions and as many
// action items, so that the neighbour rules stay cheap on a very long list.
import { describe, expect, it } from 'vitest';
import { factsHeldBack, trimFactEdges } from '../src/meeting-fact-guard.ts';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_SOURCE_MAX, shareCheckLines } from '../src/meeting-share-check.ts';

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

describe('shareCheckLines: the cap on what is read (#9138)', () => {
  const items = (count: number): string[] => Array.from({ length: count }, (_, i) => `Việc số ${i + 1} ${'a'.repeat(280)}`);

  it('reads two facts past the cap and holds the last fact given when a number ends there (review of #9139)', () => {
    const held = Array.from({ length: SHARE_CHECK_SOURCE_MAX - 1 }, (_, i) => `Gọi 0901234567 số ${i}`);
    for (const [first, second] of [
      ['Liên hệ chị Lan 0901 234', '567'],
      ['SĐT: 090', '1234567'],
      ['Gửi cho lan@', 'example.com'],
      ['Xem congty.', 'vn/gia'],
    ] as const) {
      const out = shareCheckLines({ summary: '', decisions: [...held, first, second, 'Khách chê giá'], items: [] }, { sourceMax: SHARE_CHECK_SOURCE_MAX, decisionsCut: true });
      expect(out.lines.map((line) => line.text), first).toEqual([]);
      expect(out.more).toBe(true);
    }
  });

  it('holds the last two facts given of a cut list, and the first two facts of the list after it (#9144)', () => {
    const cap = { sourceMax: 3 };
    const out = shareCheckLines({ summary: '', decisions: ['d1', 'd2', 'd3', 'd4', 'd5'], items: ['i1', 'i2'] }, cap);
    expect(out.lines.map((line) => line.text)).toEqual(['d1']);
    expect(out.skipped).toBe(4);
    expect(out.more).toBe(true);
    const cutItems = shareCheckLines({ summary: '', decisions: ['d1'], items: ['i1', 'i2', 'i3', 'i4', 'i5'] }, cap);
    expect(cutItems.lines.map((line) => line.text)).toEqual(['d1', 'i1']);
    expect(cutItems.skipped).toBe(2);
    expect(cutItems.more).toBe(true);
    // A list cut by the caller (the read stopped at a row limit) is treated as cut, whatever its length.
    const byFlag = shareCheckLines({ summary: '', decisions: [], items: ['i1', 'i2'] }, { sourceMax: 3, itemsCut: true });
    expect(byFlag.lines.map((line) => line.text)).toEqual([]);
    expect(byFlag.more).toBe(true);
  });

  it('holds the first fragment of a three-piece number that crosses the cut, with both read-ahead slots held and the third piece unread (#9144)', () => {
    const held = Array.from({ length: SHARE_CHECK_SOURCE_MAX - 3 }, (_, i) => `Gọi 0901234567 số ${i}`);
    // 090 and 123 are given, the phone number at the cap is held alone, both read-ahead slots hold a whole phone number, and 4567 is the 203rd fact: never read.
    const decisions = [...held, 'SĐT: 090', '123', 'Gọi 0901234567', 'Gọi 0912345678', 'Gọi 0923456789', '4567'];
    expect(decisions).toHaveLength(SHARE_CHECK_SOURCE_MAX + 3);
    const out = shareCheckLines({ summary: '', decisions, items: [] }, { sourceMax: SHARE_CHECK_SOURCE_MAX });
    expect(out.lines).toEqual([]);
    expect(out.more).toBe(true);
    // The same chain on the dev reading, with the third piece: all three pieces are held.
    expect(factsHeldBack(['SĐT: 090', '123', 'Gọi 0901234567', 'Gọi 0912345678', 'Gọi 0923456789', '4567']).slice(0, 2)).toEqual([true, true]);
  });

  it('holds the last fact before the cut when every fact read of the cut list is held and the fact belongs to an earlier list (review of #9145)', () => {
    const heldFacts = (count: number): string[] => Array.from({ length: count }, (_, i) => `Gọi 0901234567 số ${i}`);
    const cap = { sourceMax: SHARE_CHECK_SOURCE_MAX };
    const inputs: Array<{ summary: string; decisions: string[]; items: string[] }> = [
      { summary: '', decisions: ['Liên hệ chị Lan 0901 234'], items: [...heldFacts(SHARE_CHECK_SOURCE_MAX + 2), '567'] },
      { summary: '', decisions: ['Xem congty.'], items: [...heldFacts(SHARE_CHECK_SOURCE_MAX + 2), 'vn/gia'] },
      { summary: 'Liên hệ chị Lan 0901 234', decisions: [...heldFacts(SHARE_CHECK_SOURCE_MAX + 2), '567'], items: [] },
      // The two last facts before the cut, one of each earlier list.
      { summary: 'Gọi chị Lan 090', decisions: ['1234567 nhé'], items: [...heldFacts(SHARE_CHECK_SOURCE_MAX + 2), '89'] },
    ];
    for (const input of inputs) {
      const out = shareCheckLines(input, cap);
      expect(out.lines, JSON.stringify(input).slice(0, 80)).toEqual([]);
      expect(out.more).toBe(true);
    }
    // A fact that is not next to the cut is still given: only the last two facts before it are held.
    const far = shareCheckLines({ summary: 'Khách chê giá.', decisions: ['Chốt 20 bộ', 'Giao thứ Sáu', 'Soạn hợp đồng'], items: [...heldFacts(SHARE_CHECK_SOURCE_MAX + 2), '567'] }, cap);
    expect(far.lines.map((line) => line.text)).toEqual(['Khách chê giá.', 'Chốt 20 bộ']);
  });

  it('holds nothing at the cap exactly, and nothing without a cap', () => {
    const exact = shareCheckLines({ summary: '', decisions: ['d1', 'd2', 'd3'], items: ['i1', 'i2', 'i3'] }, { sourceMax: 3 });
    expect(exact.lines.map((line) => line.text)).toEqual(['d1', 'd2', 'd3', 'i1', 'i2', 'i3']);
    expect(exact.more).toBe(false);
    const free = shareCheckLines({ summary: '', decisions: ['d1', 'd2', 'd3', 'd4'], items: ['i1'] });
    expect(free.lines).toHaveLength(5);
    expect(free.more).toBe(false);
  });

  it('keeps a phone number past the cap out of the count, and one inside the cap in it', () => {
    const many = [...items(SHARE_CHECK_SOURCE_MAX - 3), 'Gọi 0901234567', 'x', 'y', 'Gọi 0912345678'];
    const out = shareCheckLines({ summary: '', decisions: [], items: many }, { sourceMax: SHARE_CHECK_SOURCE_MAX });
    // The phone number inside the cap is held; the fact before it is not part of it; the last two facts given are held because the list was cut.
    expect(out.skipped).toBe(3);
    expect(out.more).toBe(true);
  });

  it('takes a long list in a moment: 3000 decisions and 3000 items of 300 characters', () => {
    const started = Date.now();
    const out = shareCheckLines({ summary: '', decisions: items(SHARE_CHECK_SOURCE_MAX + 2), items: items(SHARE_CHECK_SOURCE_MAX + 2) }, { sourceMax: SHARE_CHECK_SOURCE_MAX });
    expect(out.more).toBe(true);
    expect(out.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
