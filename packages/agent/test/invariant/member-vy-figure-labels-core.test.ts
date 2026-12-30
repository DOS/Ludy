// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the count labels of the brief (#9403, the real fix for #9392): a count in a brief sentence must be the count that the cited fact gives to that label. The figure check asked only that every
// figure of a clause was written somewhere in the cited fact, so "2 hóa đơn quá hạn" passed for "2 open invoices; 1 overdue" (the 2 counts the open invoices) and "cả 2 người đã ký" for "signed: 1 of 2". The rule fails
// closed: a count of a labelled fact needs a wording of an allow-list that names the label of the fact's own count; a title that holds the figure does not stand in for it. Kept where the invariant suite runs it from the
// base branch, so a pull request cannot loosen the check and its tests together; only what must be dropped is here (the honest wordings that must keep passing are in brief-count-labels.test.ts). Self-contained: it
// imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { spokenCountsAsDigits } from '../../src/member-vy/brief-count-labels.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

const SIGN = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)';
const SIGN_TITLE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên cung cấp bơ (in progress; signed: 1 of 3; expires: 2026-12-05)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15';
const PAYABLE = 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 3 unpaid bills; since 2026-10-02';
const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; 1 pending obligation; Giao bơ trước tám giờ due 2026-12-01)';

const RECEIVABLE_3_2 = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND';
const PAYABLE_2 = 'Supplier payable for Công ty Bột Sạch: 24.000.000 VND; 2 unpaid bills; since 2026-10-02';
const SIGN_MILK = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 2 of 2; expires: 2026-12-20)';
const DECISION = 'Decision of the last meeting: họp với 2 người đã ký và 2 hóa đơn quá hạn';

// A sentence that puts a figure under a label the cited fact does not give it, and the facts it cites (in this order, numbered from 1).
const WRONG_LABEL: ReadonlyArray<readonly [text: string, facts: readonly string[]]> = [
  // a count written twice, across a clause boundary, with a total
  ['Hợp đồng cung cấp bơ có 2 người đã ký, trên tổng 2 người.', [SIGN]],
  ['Hợp đồng cung cấp bơ có 2 người đã ký; cần 2 người.', [SIGN]],
  ['Hợp đồng cung cấp bơ có 2 người đã ký và cần 2 người.', [SIGN]],
  // a count in a word and in a digit, a total read as the signed count
  ['Hợp đồng cung cấp bơ: hai trên 2 người đã ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ có 2 trên 2 người đã ký.', [SIGN]],
  ['Cả 2 người đã ký.', [SIGN]],
  ['Đủ 2 người đã ký.', [SIGN]],
  // the figure of another label of the same fact, in a clause of its own and in a clause with the first label
  ['Khách sạn Biển Xanh có 2 hóa đơn quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 1 hóa đơn mở, 2 quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, 2 quá hạn.', [RECEIVABLE]],
  ['Công ty Bột Sạch còn 2 hóa đơn chưa trả.', [PAYABLE]],
  ['Còn 2 việc chờ.', [OBLIGATION]],
  // a title that holds the figure does not give the label
  ['Có 2 người đã ký.', [SIGN_TITLE]],
  ['Hợp đồng cung cấp bơ có 2 người đã ký.', [SIGN_TITLE]],
  ['Cả 2 bên đều ký.', [SIGN_TITLE]],
  // a wording that is not on the list carries no count of a labelled fact
  ['Khách sạn Biển Xanh có 2 hóa đơn nhưng 2 đã quá hạn nặng.', [RECEIVABLE]],
  // a fact that is not labelled and holds the figure does not excuse a labelled fact whose count is another
  ['Hợp đồng cung cấp bơ có 2 người đã ký.', [SIGN, DECISION]],
  ['Khách sạn Biển Xanh có 2 hóa đơn quá hạn.', [DECISION, RECEIVABLE]],
  // two labelled facts: the count is the one of the fact the sentence is about, not of the other
  ['Hợp đồng cung cấp bơ có 2 người đã ký.', [SIGN, SIGN_MILK]],
  ['Hợp đồng cung cấp sữa có 1 trên 2 người đã ký.', [SIGN, SIGN_MILK]],
  // a count written in words
  ['Khách sạn Biển Xanh có hai hóa đơn quá hạn.', [RECEIVABLE]],
  ['Hợp đồng cung cấp bơ: cả hai người đã ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ: hai trên hai người đã ký.', [SIGN]],
  ['Còn ba hóa đơn mở.', [RECEIVABLE]],
  // a figure glued to a word, as the grounding check reads it
  ['Hợp đồng cung cấp bơ có 2người đã ký.', [SIGN]],
  ['Khách sạn Biển Xanh có 2hóa đơn quá hạn.', [RECEIVABLE]],
  // the wording may come before the count, and the count may be far from its wording
  ['Khách sạn Biển Xanh có quá hạn 2 hóa đơn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh: Quá hạn: 2 hóa đơn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh đã quá hạn thanh toán 2 hóa đơn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 trong số các hóa đơn đã quá hạn.', [RECEIVABLE]],
  // a wording that stands in the same clause but belongs to something else does not relabel the count: the nearest wording does, and a negation or a purpose ends what the wording says ("2 hóa đơn mở" is open here, and the fact has 3)
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở cần nhắc để tránh quá hạn.', [RECEIVABLE_3_2]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở chứ không quá hạn.', [RECEIVABLE_3_2]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, không quá hạn.', [RECEIVABLE_3_2]],
  // fail closed: EVERY class that the qualifiers in reach give the count must agree with the fact; a negation keeps its qualifier a candidate, and the head noun labels a count only when no qualifier is in reach
  ['Khách sạn Biển Xanh có 2 hóa đơn mở quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở đã quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh: Mở 2 hóa đơn quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn không quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn chưa quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở chứ không quá hạn.', [RECEIVABLE]],
  ['Công ty Bột Sạch có 2 hóa đơn chưa trả đã quá hạn.', [PAYABLE_2]],
  // signed words and total words in reach are both candidates
  ['Hợp đồng cung cấp bơ: 2 người ký rồi.', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người đã ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ cần 2 người đã ký.', [SIGN]],
  // round 6: an amount before the qualifier does not claim the words that follow it, whatever shape the amount has
  ['Khách sạn Biển Xanh nợ 12.000.000 VND quá hạn 2 hóa đơn mở.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh nợ 8 triệu quá hạn 2 hóa đơn mở.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh nợ 8 triệu quá hạn 2 hóa đơn.', [RECEIVABLE]],
  // round 5: a bracketed qualifier is read like any other (brackets are transparent)
  ['Khách sạn Biển Xanh có 2 hóa đơn (quá hạn).', [RECEIVABLE]],
  ['Khách sạn Biển Xanh (quá hạn) 2 hóa đơn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở (quá hạn).', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở (đều quá hạn).', [RECEIVABLE]],
  // round 5: a qualifier in a clause of its own after the count, with no figure of its own, is a candidate for the count before it
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, đều quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở; quá hạn cả.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở và quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở nhưng quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở còn quá hạn.', [RECEIVABLE]],
  ['Hợp đồng cung cấp bơ có 2 người ký, đã ký xong.', [SIGN]],
  // "mười hai" is twelve, not the two in it
  ['Khách sạn Biển Xanh có mười hai hóa đơn quá hạn.', [RECEIVABLE]],
  // all of them signed needs a fact whose signed count is its total
  ['Cả hai bên ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ: đủ hai bên ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ: 2 bên đều ký.', [SIGN]],
  // another way to say overdue is overdue, not open
  ['Khách sạn Biển Xanh có 2 hóa đơn trễ.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn chậm thanh toán.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn bị chậm.', [RECEIVABLE]],
];

const reply = (text: string, cites: number[]) => JSON.stringify({ sentences: [{ text, cites }] });

const SIZE_SPREAD = 4;
const SCALING_LIMIT = SIZE_SPREAD ** 1.6;
const RUNS_PER_SIZE = 3;
const HANG_GUARD_MS = 60_000;

function scalingRatio(measure: (size: number) => number, base: number): number {
  measure(Math.max(1, Math.round(base / 4)));
  const best = (size: number): number => {
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < RUNS_PER_SIZE; run += 1) fastest = Math.min(fastest, measure(size));
    return fastest;
  };
  const attempt = (): number => {
    const small = best(base);
    const large = best(SIZE_SPREAD * base);
    return large / Math.max(small, 1e-3);
  };
  const first = attempt();
  return first < SCALING_LIMIT ? first : Math.min(first, attempt());
}

describe('the count labels of a brief sentence', () => {
  it('drops a count that the cited fact gives to another label, through the check of the brief', () => {
    for (const [text, facts] of WRONG_LABEL) {
      expect(checkBrief(reply(text, facts.map((_, i) => i + 1)), facts.map((fact) => ({ text: fact }))).sentences, text).toEqual([]);
    }
  });

  it('drops it beside a sentence that holds, and keeps that one', () => {
    const good = { text: 'Khách sạn Biển Xanh còn 2 hóa đơn mở, 1 quá hạn.', cites: [1] };
    const bad = { text: 'Khách sạn Biển Xanh có 2 hóa đơn quá hạn.', cites: [1] };
    const out = checkBrief(JSON.stringify({ sentences: [good, bad] }), [{ text: RECEIVABLE }]);
    expect(out.sentences.map((s) => s.text)).toEqual([good.text]);
    expect(out.dropped).toBe(1);
  });

  // Each text is read once, in a scan whose cost grows with its length: compare two sizes 4x apart on the long fact (25k vs 100k repeats) and spoken counts (5k vs 20k repeats) so a quadratic scan fails (~16x) while a linear scan passes (~4x) regardless of CI runner load (#14035, matching the 4x / 9.2x rule of member-vy-boundary.test.ts). The 30-repeat manyCounts clause stays as a functional check under the 60 s hang guard.
  it('stays linear on a fact of 200000 figures and on a clause of many counts', () => {
    const started = performance.now();
    const makeFact = (repeats: number) =>
      `eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng ${'2 '.repeat(repeats)}(in progress; signed: 1 of 2; expires: 2026-12-05)`;
    const fact = makeFact(100_000);
    // (#11771) The honest count is kept on the typed path, with the party's name as the builder gives it (the 200000-figure title is no typed piece: the builder bounds a title far below that).
    expect(briefFiguresPaired('Hợp đồng có 1 trên 2 người đã ký.', [fact], [['Tiệm Bánh Nắng Mai']], ['sign_contract'])).toBe(true);
    expect(briefFiguresPaired('Hợp đồng có 2 người đã ký.', [fact])).toBe(false);
    const manyCounts = `Hợp đồng ${'2 người đã ký '.repeat(30)}.`;
    expect(briefFiguresPaired(manyCounts, [SIGN])).toBe(false);
    // counts in words, 100000 of them: the rewrite is built once
    const makeWords = (repeats: number) => 'cả hai người đã ký '.repeat(repeats);
    const words = spokenCountsAsDigits(makeWords(20_000));
    expect(words.startsWith('cả 2 người đã ký')).toBe(true);
    const factsBySize = new Map<number, string>();
    const factFor = (n: number) => {
      let cached = factsBySize.get(n);
      if (cached === undefined) {
        cached = makeFact(n);
        factsBySize.set(n, cached);
      }
      return cached;
    };
    const factRatio = scalingRatio((n) => {
      const f = factFor(n);
      const t0 = performance.now();
      const ok = briefFiguresPaired('Hợp đồng có 1 trên 2 người đã ký.', [f], [['Tiệm Bánh Nắng Mai']], ['sign_contract']);
      const bad = briefFiguresPaired('Hợp đồng có 2 người đã ký.', [f]);
      if (!ok || bad) throw new Error(`unexpected pairing result for size ${n}`);
      return performance.now() - t0;
    }, 25_000);
    expect(
      factRatio,
      `briefFiguresPaired on long fact: an input ${SIZE_SPREAD} times as large made the scan this many times slower (linear is about ${SIZE_SPREAD}, quadratic about ${SIZE_SPREAD ** 2}, limit ${SCALING_LIMIT.toFixed(1)})`,
    ).toBeLessThan(SCALING_LIMIT);
    const wordsBySize = new Map<number, string>();
    const wordsFor = (n: number) => {
      let cached = wordsBySize.get(n);
      if (cached === undefined) {
        cached = makeWords(n);
        wordsBySize.set(n, cached);
      }
      return cached;
    };
    const wordsRatio = scalingRatio((n) => {
      const w = wordsFor(n);
      const t0 = performance.now();
      const rewritten = spokenCountsAsDigits(w);
      if (!rewritten.startsWith('cả 2 người đã ký')) throw new Error(`unexpected rewrite result for size ${n}`);
      return performance.now() - t0;
    }, 5_000);
    expect(
      wordsRatio,
      `spokenCountsAsDigits: an input ${SIZE_SPREAD} times as large made the scan this many times slower (linear is about ${SIZE_SPREAD}, quadratic about ${SIZE_SPREAD ** 2}, limit ${SCALING_LIMIT.toFixed(1)})`,
    ).toBeLessThan(SCALING_LIMIT);
    expect(performance.now() - started, 'total linear scaling runtime').toBeLessThan(HANG_GUARD_MS);
  }, HANG_GUARD_MS + 30_000);
});
