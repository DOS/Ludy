// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the figure check that the brief and the digest share (#9392): a count in a sentence needs a figure of its own in the cited fact. The check used to ask only that every figure of a
// clause was written somewhere in the cited fact, so "2 trên 2 người đã ký" passed for the fact "signed: 1 of 2" (its only 2 is the second figure) and a half signed contract read as fully signed. Kept where the
// invariant suite runs it from the base branch, so a pull request cannot loosen the check and its tests together; only what must be held is here (the sentences that must keep passing are in meetings-brief.test.ts
// and the gold sets). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const FACTS = [
  { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)' },
  { text: 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue' },
  { text: 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 3 unpaid bills; since 2026-10-02' },
];
const reply = (text: string, cites: number[]) => JSON.stringify({ sentences: [{ text, cites }] });

// A count written, in one clause, with a figure that the cited fact writes once. (Not here, and not fixed: a figure of another label of the same fact in another clause, "2 hóa đơn mở, 2 quá hạn" for "2 open invoices; 1
// overdue", whose second 2 is the first label's.)
const CHANGED: ReadonlyArray<readonly [text: string, cites: number[]]> = [
  ['Hợp đồng cung cấp bơ sáu tháng có 2 trên 2 người đã ký.', [1]],
  ['Hợp đồng cung cấp bơ sáu tháng đã ký 2 trên 2.', [1]],
  ['Công ty Bột Sạch còn 3 hóa đơn, 3 trên 3 chưa trả.', [3]],
  ['Hợp đồng cung cấp bơ sáu tháng có 1 trên 1 người đã ký.', [1]],
];

// The one-to-one rule only ever drops more: a sentence that was dropped before it must still be dropped when another fact holds its figures one to one (the facts that write the figures as a set decide the leader).
const THREE = [
  { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)' },
  { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 3 of 4; expires: 2026-12-20)' },
  { text: 'Open item: Gửi 2 bản ký cuối (not given to anyone yet); done 2 of 2; due 2026-12-10' },
];
const UNHELD: ReadonlyArray<readonly [text: string, facts: ReadonlyArray<{ text: string }>]> = [
  ['Sữa: 2 trên 2.', THREE],
  // the leader of the sentence does not write the figure; the open item without a name writes it twice
  [
    'Bơ: 2 trên 2, hạn 10/12.',
    [
      { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ (in progress; signed: 1 of 1; expires: 2026-12-05)' },
      { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 1 of 2; expires: 2026-12-05)' },
      { text: 'Open item: Gửi bản ký cuối cho kế toán (not given to anyone yet); done 2 of 2; due 2026-12-10' },
    ],
  ],
  // the reviewer's own reproducer: the first clause "Bơ: 2 trên 2" has its figures written by the first fact once and by the open item twice, and the follow-on clause "hạn 10/12" belongs to the open item
  [
    'Bơ: 2 trên 2, hạn 10/12.',
    [
      { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ (in progress; signed: 1 of 2; expires: 2026-12-05)' },
      { text: 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 3 of 4; expires: 2026-12-20)' },
      { text: 'Open item: Gửi bản ký cuối cho kế toán (not given to anyone yet); done 2 of 2; due 2026-12-10' },
    ],
  ],
];

describe('a sentence that dev dropped stays dropped when a fact holds its figures one to one', () => {
  it('drops them through the brief and the digest', () => {
    for (const [text, facts] of UNHELD) {
      const cites = facts.map((_, i) => i + 1);
      expect(checkBrief(reply(text, cites), facts).sentences, `brief: ${text}`).toEqual([]);
      expect(checkDigest(reply(text, cites), facts).sentences, `digest: ${text}`).toEqual([]);
    }
  });

  it('counts the figures of a long cited text once: a fact of 200000 figures takes well under a second', () => {
    const fact = `Decision: ${'1 '.repeat(200_000)}done 2 of 2`;
    const started = performance.now();
    expect(briefFiguresPaired('Đã xong 2 trên 2.', [fact])).toBe(true);
    expect(briefFiguresPaired('Đã xong 3 trên 2.', [fact])).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('the brief and the digest hold a count to a figure of its own in the cited fact', () => {
  it('drops a sentence that writes a figure more often than the cited fact does', () => {
    for (const [text, cites] of CHANGED) {
      expect(checkBrief(reply(text, cites), FACTS).sentences, `brief: ${text}`).toEqual([]);
      expect(checkDigest(reply(text, cites), FACTS).sentences, `digest: ${text}`).toEqual([]);
    }
  });

  it('drops it beside a sentence that holds, and keeps that one', () => {
    const good = { text: 'Hợp đồng cung cấp bơ sáu tháng có 1 trên 2 người đã ký.', cites: [1] };
    const bad = CHANGED[0] as readonly [string, number[]];
    const out = checkBrief(JSON.stringify({ sentences: [good, { text: bad[0], cites: bad[1] }] }), FACTS);
    expect(out.sentences.map((s) => s.text)).toEqual([good.text]);
    expect(out.dropped).toBe(1);
  });
});
