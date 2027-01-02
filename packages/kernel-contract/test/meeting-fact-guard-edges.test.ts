// SPDX-License-Identifier: AGPL-3.0-only
// Honest/keep, non-over-hold, sentence-boundary, and linear-time tests for the shared fact guard edge-trimming follow-up (#9138). Must-hold security cases are pinned in test/invariant/meeting-fact-guard-edges-core.test.ts.
import { describe, expect, it } from 'vitest';
import { factsHeldBack, trimFactEdges } from '../src/meeting-fact-guard.ts';

const link = (text: string): boolean => /\b[\p{L}\p{N}-]+\.vn\/[\p{L}\p{N}-]+/u.test(text);
const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b/iu.test(text);
const TAG_SPACE = String.fromCodePoint(0xe0020);

describe('trimFactEdges: performance', () => {
  it('is linear on a long run of edge characters and on a long text between them', () => {
    const started = Date.now();
    expect(trimFactEdges(`${' '.repeat(300_000)}a${' '.repeat(300_000)}`)).toBe('a');
    expect(trimFactEdges(`a${' '.repeat(300_000)}b`)).toHaveLength(300_002);
    expect(trimFactEdges(TAG_SPACE.repeat(150_000))).toBe('');
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);
});

describe('factsHeldBack: honest Vietnamese sentences, keeps, and linearity (#9138)', () => {
  it('keeps ordinary facts as they were: a sentence that opens with a capital letter is no tail (including 2-letter Vietnamese openers matching TLDs like .ai, .do, .in, .so, .co)', () => {
    const hold = { holdsLink: link };
    expect(factsHeldBack(['Chốt giá xong. ', 'Khách hài lòng'], hold)).toEqual([false, false]);
    expect(factsHeldBack(['Giao hàng ngày 15 ', 'Họp lúc 9:30'], hold)).toEqual([false, false]);
    expect(factsHeldBack(['Việc 1 ', 'Việc 2 ', 'Việc 3 '])).toEqual([false, false, false]);
    // rawSentencesOf splits "Đã chốt xong. Ai phụ trách?" with a leading space on the second sentence; trimming edges must not glue "xong." + "Ai" into a false ".ai" domain.
    expect(factsHeldBack(['Đã chốt xong.', ' Ai phụ trách?'])).toEqual([false, false]);
    expect(factsHeldBack(['Đã chốt xong.', ' Ai phụ trách?'], hold)).toEqual([false, false]);
    expect(factsHeldBack(['Chốt giá xong.', ' Do đó giữ nguyên kế hoạch.'])).toEqual([false, false]);
    expect(factsHeldBack(['Chốt giá xong.', ' In báo giá gửi khách.'])).toEqual([false, false]);
    expect(factsHeldBack(['Chốt giá xong.', ' So với tuần trước thì nhanh hơn.'])).toEqual([false, false]);
    expect(factsHeldBack(['Chốt giá xong.', ' Co giãn tiến độ thêm 2 ngày.'])).toEqual([false, false]);
    // Sentence boundaries remain unglued even after an intervening held fact is removed.
    expect(factsHeldBack(['Đã chốt xong.', ' Gọi 0901234567.', ' Ai phụ trách?'])).toEqual([false, true, false]);
    // Sentence boundaries also remain unglued when the union of runs drops middle facts and triggers post-union raw/trimmed/spaced passes (#13349), with or without a leading space.
    expect(factsHeldBack(['Đã chốt xong.', ' Gọi 090-', '123-', '456 xem congty.', 'vn/gia', ' Ai phụ trách?'])).toEqual([false, true, true, true, true, false]);
    expect(factsHeldBack(['Đã chốt xong.', 'Gọi 090-', '123-', '456 xem congty.', 'vn/gia', 'Ai phụ trách?'])).toEqual([false, true, true, true, true, false]);
  });

  it('keeps ordinary lists as they were, 4 to 6 facts long', () => {
    expect(factsHeldBack(['Khách chê giá ', 'Giao ngày 15', 'Họp lúc 9:30', 'Việc 1 ', 'Việc 2'], { holdsLink: link })).toEqual([false, false, false, false, false]);
    expect(factsHeldBack(['Chốt 20 bộ ', 'Giao trước thứ Sáu', 'Soạn hợp đồng', 'Gọi 0901234567 chốt', 'Họp tuần sau'])).toEqual([false, false, false, true, false]);
  });

  it('stays linear on facts with long runs at their ends', () => {
    const facts = Array.from({ length: 1000 }, (_, i) => `Việc số ${i} ${' '.repeat(280)}`);
    const started = Date.now();
    expect(factsHeldBack(facts).every((held) => !held)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);
});

describe('factsHeldBack: only the facts that make the contact detail (the over-hold found merging #9139 into #9113)', () => {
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
