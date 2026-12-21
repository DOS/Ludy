// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the count labels of a brief sentence that stays closed when the honest sentences of #11388 are kept (the Codex review of #11328): "nghĩa vụ" is a head noun, a clause about another kind of fact is not a
// qualifier of the count before it, and "tổng" is a total of the signers only beside a signing wording. Each fix keeps sentences that were dropped; the sentences here are the nearest ones that must still be dropped. Kept where the
// invariant suite runs it from the base branch, so a pull request cannot loosen the check and its tests together; only what must be dropped is here (the honest sentences are in brief-count-labels.test.ts). Self-contained: it imports
// only the code under test.
import { describe, expect, it } from 'vitest';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

const SIGN = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)';
const SIGN_DONE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (completed; signed: 2 of 2; completed: 2026-12-20)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND';
const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 2 pending obligations (1 overdue); Giao bơ trước tám giờ due 2026-12-01)';

const WRONG: ReadonlyArray<readonly [text: string, facts: readonly string[]]> = [
  // an obligation noun with its qualifier is that qualifier's count, not the pending total
  ['Còn 2 nghĩa vụ quá hạn.', [OBLIGATION]],
  ['Còn 1 nghĩa vụ chờ xử lý.', [OBLIGATION]],
  ['Còn 2 nghĩa vụ quá hạn, 1 nghĩa vụ đang chờ.', [OBLIGATION]],
  // a clause of the same kind of fact still labels the count before it
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở nhưng quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở và quá hạn.', [RECEIVABLE]],
  ['Hợp đồng cung cấp bơ có 2 người ký, đã ký xong.', [SIGN]],
  // a clause about another kind of fact excuses nothing for a wrong count of this one
  ['Khách sạn Biển Xanh còn 2 hóa đơn quá hạn và hợp đồng đã ký xong.', [RECEIVABLE, SIGN_DONE]],
  ['Hợp đồng cung cấp bơ có 2 người đã ký và còn 2 hóa đơn mở.', [SIGN, RECEIVABLE]],
  // "tổng" beside a signing wording is still a total of the signers
  ['Hợp đồng cung cấp bơ có tổng 2 người đã ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký rồi.', [SIGN]],
  ['Hợp đồng cung cấp bơ: 2 người ký rồi, tổng 2 người.', [SIGN]],
  // "tổng" is no excuse for a wrong count of invoices
  ['Khách sạn Biển Xanh có tổng 2 hóa đơn quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có tổng 1 hóa đơn mở.', [RECEIVABLE]],
];

const reply = (text: string, cites: number[]) => JSON.stringify({ sentences: [{ text, cites }] });

describe('the count labels: nouns, domains and totals', () => {
  it('drops the nearest wrong counts of the honest sentences that are kept', () => {
    for (const [text, facts] of WRONG) {
      expect(checkBrief(reply(text, facts.map((_, i) => i + 1)), facts.map((fact) => ({ text: fact }))).sentences, text).toEqual([]);
    }
  });
});
