// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11407: "công nợ" and "chứng từ" are head nouns of the invoices and bills, so an honest count with them over a fact of that kind is still kept; "việc" is no head noun (an invoice count next to the word is kept); "khoản", "đơn" and "hợp đồng" stay the wide fallback
// (pinned as they were, by decision of the Meetings PO after the measurement in #11407: they are said of too many kinds, and "đơn" is a part of "hóa đơn"); and the readings stay linear. What must be dropped is in test/invariant/member-vy-figure-head-nouns-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable', 'Supplier payable': 'supplier_payable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number, task = 'Giao bơ trước tám giờ'): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligation${pending === 1 ? '' : 's'} (${overdue} overdue); ${task} due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const PAYABLE = (unpaid: number): string => `Supplier payable for Công ty Bột Sạch: 36.500.000 VND; ${unpaid} unpaid bills; since 2026-10-02`;
const both = (text: string): string[] => [text, text.normalize('NFD')];

describe('"công nợ" and "chứng từ" count invoices and bills', () => {
  it('keeps an honest count of overdue ones over the receivable that holds it, composed and decomposed', () => {
    for (const noun of ['công nợ', 'chứng từ']) {
      for (const opener of ['Còn', 'Có', 'Hiện còn', 'Chỉ còn']) for (const text of both(`${opener} 2 ${noun} quá hạn.`)) expect(paired(text, [RECEIVABLE(5, 2)]), text).toBe(true);
      for (const text of both(`Còn 1 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 2), RECEIVABLE(5, 1)]), text).toBe(true);
    }
  });
  it('keeps an honest count of unpaid ones over the payable that holds it', () => {
    for (const noun of ['công nợ', 'chứng từ']) for (const text of both(`Còn 3 ${noun} chưa trả.`)) expect(paired(text, [PAYABLE(3)]), text).toBe(true);
  });
});

// (the Codex review of #12022) "công nợ" and "chứng từ" are read as head nouns only where no other head noun stands in the window: next to "nghĩa vụ" or "hóa đơn" they are the object of a verb (the task of an obligation, "Gửi chứng từ"), and the sentence is read exactly as on dev.
describe('"công nợ" and "chứng từ" next to a known head noun are the object of a verb', () => {
  it('keeps an honest count of obligations whose task is the object of a verb, as on dev', () => {
    for (const noun of ['chứng từ', 'công nợ']) {
      for (const verb of ['gửi', 'lập', 'xuất', 'nhận', 'giao', 'đối chiếu', 'kiểm tra', 'thu', 'xử lý', 'rà soát', 'chốt']) {
        for (const opener of ['Có', 'Còn']) for (const text of both(`${opener} 1 nghĩa vụ ${verb} ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(1, 1, `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${noun}`)]), text).toBe(true);
      }
    }
    for (const text of both('Có 1 nghĩa vụ gửi chứng từ quá hạn.')) expect(paired(text, [OBLIGATION(1, 1, 'Gửi chứng từ')]), text).toBe(true);
    for (const text of both('Có 1 nghĩa vụ đối chiếu công nợ quá hạn.')) expect(paired(text, [OBLIGATION(1, 1, 'Đối chiếu công nợ')]), text).toBe(true);
  });
  it('still drops the wrong count there, as the known noun does', () => {
    for (const text of both('Có 2 nghĩa vụ gửi chứng từ quá hạn.')) expect(paired(text, [OBLIGATION(1, 1, 'Gửi chứng từ')]), text).toBe(false);
    for (const text of both('Có 1 nghĩa vụ gửi hóa đơn quá hạn.')) expect(paired(text, [RECEIVABLE(5, 1)]), text).toBe(false);
  });
});

// (the second Codex review of #12022) A soft noun is read only in a window of qualifiers of its own kind: next to the pending tasks of an obligation ("việc chờ gửi chứng từ") or where a digit word is only being read as a count ("công nợ năm nay": "năm" is a year, not "5"; "chứng từ sau buổi họp": "sau" is "after", not "sáu"), the sentence is read as on dev.
describe('"công nợ" and "chứng từ" next to a wording of the other kind or a word of time', () => {
  it('keeps an honest count of the pending tasks of an obligation whose task is the object of a verb, as on dev', () => {
    for (const noun of ['chứng từ', 'công nợ']) {
      for (const wording of ['việc chờ', 'việc đang chờ', 'việc cần làm']) {
        for (const verb of ['gửi', 'lập', 'đối chiếu', 'thu']) {
          for (const opener of ['Còn', 'Có']) for (const text of both(`${opener} 1 ${wording} ${verb} ${noun}.`)) expect(paired(text, [OBLIGATION(1, 0, `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${noun}`)]), text).toBe(true);
        }
      }
    }
    for (const text of both('Còn 1 việc chờ gửi chứng từ.')) expect(paired(text, [OBLIGATION(1, 0, 'Gửi chứng từ')]), text).toBe(true);
  });
  it('keeps a sentence with no count whose time or digit-like word sits next to the noun, as on dev', () => {
    for (const noun of ['công nợ', 'chứng từ']) {
      for (const time of ['năm nay', 'năm ngoái', 'sau buổi họp', 'sau khi họp', 'tư vấn', 'từ hôm qua', 'năm sau', 'sau đó']) {
        for (const verb of ['Cần đối chiếu', 'Cần kiểm tra', 'Cần rà soát']) for (const text of both(`${verb} ${noun} ${time}.`)) expect(paired(text, [RECEIVABLE(3, 1)]), text).toBe(true);
      }
    }
  });
});

// (the grounding delta check of #12022) A soft noun counts only as the counted noun right after the figure of its own clause: in a FOLLOWING clause, after ",", ";" or "và", or in an orphan stretch, it is the object of a verb ("..., cần gửi chứng từ") and no head noun.
describe('"công nợ" and "chứng từ" in a following clause are no head noun', () => {
  it('keeps an honest count of obligations whose next clause holds the noun, as on dev', () => {
    const rows: ReadonlyArray<readonly [string, string, number, number]> = [
      ['Có 1 nghĩa vụ quá hạn, cần gửi chứng từ.', 'Gửi chứng từ', 1, 1],
      ['Còn 1 nghĩa vụ quá hạn, cần gửi chứng từ cho khách.', 'Gửi chứng từ cho khách', 1, 1],
      ['Còn 1 nghĩa vụ quá hạn; đang chờ chứng từ.', 'Chờ chứng từ', 1, 1],
      ['Còn 1 nghĩa vụ quá hạn, nên đối chiếu công nợ.', 'Đối chiếu công nợ', 1, 1],
      ['Còn 2 nghĩa vụ chờ, chứng từ đã gửi.', 'Chứng từ đã gửi', 2, 1],
      ['Hợp đồng còn 1 nghĩa vụ quá hạn và thiếu chứng từ.', 'Thiếu chứng từ', 1, 1],
      ['Còn 1 việc chờ, cần gửi chứng từ.', 'Gửi chứng từ', 1, 0],
      ['Còn 1 việc chờ; cần đối chiếu công nợ.', 'Đối chiếu công nợ', 1, 0],
      ['Có 1 nghĩa vụ chờ, đã gửi chứng từ.', 'Gửi chứng từ', 1, 0],
    ];
    for (const [text, task, pending, overdue] of rows) for (const form of both(text)) expect(paired(form, [OBLIGATION(pending, overdue, task)]), form).toBe(true);
  });
  it('keeps an honest count whose noun stands farther in its own clause or in an orphan stretch, as on dev', () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ['Còn 1 quá hạn nên đối chiếu công nợ.', 'Đối chiếu công nợ'],
      ['Còn 1 quá hạn cần gửi chứng từ.', 'Gửi chứng từ'],
      ['Còn 1 quá hạn nhưng đang chờ chứng từ.', 'Chờ chứng từ'],
      ['Còn 1 nghĩa vụ quá hạn nhưng đang chờ chứng từ.', 'Chờ chứng từ'],
      ['Còn 1 quá hạn trong đó chứng từ đã gửi.', 'Chứng từ đã gửi'],
    ];
    for (const [text, task] of rows) for (const form of both(text)) expect(paired(form, [OBLIGATION(1, 1, task)]), form).toBe(true);
  });
});

// (the strict design of #12022) A soft noun counts only after a figure written as a DIGIT: a count in words ("hai", "cả ba") before it is read as on dev, which reads it as the digit with the wording of its window.
describe('"công nợ" and "chứng từ" after a count written in words are read as on dev', () => {
  it('keeps the counts in words that the obligation or the receivable holds, as on dev', () => {
    for (const noun of ['công nợ', 'chứng từ']) {
      for (const opener of ['Còn', 'Có', 'Hiện còn', 'Chỉ còn']) for (const word of ['hai', 'cả hai']) for (const text of both(`${opener} ${word} ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 2)]), text).toBe(true);
      for (const text of both(`Còn ba ${noun} mở.`)) expect(paired(text, [RECEIVABLE(3, 1)]), text).toBe(true);
      for (const [word, overdue] of [['mười', 10], ['mười hai', 12]] as const) for (const text of both(`Còn ${word} ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(12, overdue), RECEIVABLE(15, 3)]), text).toBe(true);
    }
  });
});

// "việc" is NOT a head noun (the review of the first head of #12022): read as the obligations it dropped honest invoice counts that have the word elsewhere in the sentence. These hold on dev and on this head; the two counts of "việc" itself are as they were.
describe('"việc" is no head noun: an invoice count next to the word is kept', () => {
  it('keeps an honest count of overdue invoices with "việc" as a nominaliser, in "làm việc", "công việc" or "xong việc", in the same clause or another', () => {
    for (const text of [
      'Còn việc thanh toán 2 hóa đơn quá hạn.',
      'Ưu tiên việc thu 2 hóa đơn quá hạn.',
      'Cần làm việc với khách về 2 hóa đơn quá hạn.',
      'Sau khi xong việc, còn 2 hóa đơn quá hạn.',
      'Khách sạn Biển Xanh còn 2 hóa đơn quá hạn, cần làm việc với khách.',
      'Công việc tuần này: còn 2 hóa đơn quá hạn.',
      'Việc thu tiền: còn 2 hóa đơn quá hạn.',
      'Còn 2 hóa đơn quá hạn, việc này cần xử lý sớm.',
    ]) for (const form of both(text)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Khách sạn Biển Xanh có 3 hóa đơn mở, việc thu tiền nên làm sớm.')) expect(paired(form, [RECEIVABLE(3, 1)]), form).toBe(true);
  });
  it('keeps the honest counts of "việc" itself over the obligation that holds them, as before', () => {
    for (const form of both('Còn 1 việc quá hạn.')) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    for (const form of both('Còn 2 việc chờ.')) expect(paired(form, [OBLIGATION(2, 1)]), form).toBe(true);
    for (const form of both('Còn 2 việc chờ, trong đó 1 việc quá hạn.')) expect(paired(form, [OBLIGATION(2, 1)]), form).toBe(true);
    expect(paired('Nghĩa vụ đã xác nhận trị giá 120.000.000 VND, còn 1 việc chờ: Giao bơ trước tám giờ, hạn 2026-12-01.', [OBLIGATION(1, 0)])).toBe(true);
  });
  it.todo('"Còn 2 việc quá hạn." is dropped over an obligation with 1 overdue and a receivable with 2 (#11407: a count of "việc" in the counted position as a head noun of the obligations needs its own measurement; as a word anywhere in the sentence it dropped 36 of 48 honest invoice counts)');
});

// By decision of the Meetings PO after the measurement of #11407 (the comment on the issue): these three are said of too many kinds ("khoản": an expense, a debt; "đơn": an order, and a part of "hóa đơn"; "hợp đồng": the word of the signing domain) and stay the fallback, so the count is read as the
// wide reading of its qualifier. This pins today's behaviour; a change is decided again.
describe('"khoản", "đơn" and "hợp đồng" stay the fallback', () => {
  for (const noun of ['khoản', 'đơn', 'hợp đồng']) {
    it(`reads "${noun}" with the wide reading: a number that either kind holds is kept`, () => {
      for (const text of both(`Còn 1 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), text).toBe(true);
      for (const text of both(`Còn 2 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), text).toBe(true);
    });
  }
  it('still reads "hóa đơn" as the invoices, not as "đơn"', () => {
    for (const text of both('Còn 3 hóa đơn chưa trả.')) expect(paired(text, [PAYABLE(3)]), text).toBe(true);
    for (const text of both('Còn 2 hóa đơn quá hạn.')) expect(paired(text, [OBLIGATION(3, 2), RECEIVABLE(5, 1)]), text).toBe(false);
  });
});

describe('the readings stay linear', () => {
  it('reads a sentence of 200,000 and 400,000 characters of counts with the new nouns once, with a bound for every case', () => {
    for (const size of [200_000, 400_000]) {
      for (const clause of ['còn 2 công nợ quá hạn', 'còn 2 chứng từ quá hạn', 'còn 1 việc quá hạn', 'còn 2 khoản quá hạn', 'cần làm việc, còn 2 hóa đơn quá hạn']) {
        const started = performance.now();
        paired(`${Array.from({ length: Math.floor(size / (clause.length + 2)) }, () => clause).join(', ')}.`, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]);
        expect(performance.now() - started, `${size} ${clause}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});
