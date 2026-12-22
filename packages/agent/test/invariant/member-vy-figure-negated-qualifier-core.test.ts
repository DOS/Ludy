// SPDX-License-Identifier: AGPL-3.0-only
// A negated qualifier after a head noun is no qualifier of the count (#11695, found while grading #11664): "Có 1 nghĩa vụ không quá hạn." says that the obligation is NOT overdue, and read as "quá hạn" it passed against a fact that writes "1 pending obligation (1 overdue)". A wording of the list that has a negator
// right before it ("không", "ko", "chưa", "chả", "chẳng", "not", "đâu", with "phải", "hề", "bị", "được", "có" or "còn" between: "không phải quá hạn", "đâu có quá hạn", "không còn quá hạn") makes the count of no kind of fact, in the window after the figure, before it and in any later clause that has no figure, whatever separates it (any number of commas, a dash, a semicolon, a full stop, "và", a newline or "nhưng":
// "Có 1 nghĩa vụ, không quá hạn.", "Có 1 nghĩa vụ, đã báo khách, không quá hạn."). Only what must be dropped is here (the honest wordings that must keep passing are in brief-count-labels-negated-qualifier.test.ts). Self-contained: it imports only the code under test (`briefFiguresPaired`).
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 1 pending obligation (1 overdue); Giao bơ due 2026-12-01)';
const OBLIGATIONS = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 2 pending obligations (1 overdue); Giao bơ due 2026-12-01)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 1 open invoice; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30';
const RECEIVABLES = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15';
const NEGATORS = ['không', 'ko', 'không phải là', 'chẳng hề', 'chưa', 'chả', 'chẳng', 'not', 'không phải', 'không hề', 'chứ không', 'đâu có', 'không bị', 'không còn', 'chưa hề', 'hoàn toàn không'];
const forms = (text: string): string[] => [text, text.normalize('NFD')];

describe('a negated qualifier is no qualifier of the count', () => {
  it('drops the lines of the issue', () => {
    for (const line of ['Có 1 nghĩa vụ không quá hạn.', 'Có 1 nghĩa vụ chưa quá hạn.', 'Có 1 nghĩa vụ chả quá hạn.', 'Có 1 nghĩa vụ, không quá hạn.']) {
      for (const form of forms(line)) expect(briefFiguresPaired(form, [OBLIGATION]), form).toBe(false);
    }
  });

  it('drops every negator before the state of one head noun, in every lead and with and without the full stop', () => {
    for (const lead of ['Có', 'Còn', 'Hiện có', 'Hiện tại có', 'Còn lại', '']) for (const negator of NEGATORS) for (const end of ['.', '', '!']) {
      for (const [noun, fact] of [['nghĩa vụ', OBLIGATION], ['hóa đơn', RECEIVABLE]] as const) {
        const line = `${lead} 1 ${noun} ${negator} quá hạn${end}`.trim();
        for (const form of forms(line)) expect(briefFiguresPaired(form, [fact]), form).toBe(false);
      }
    }
  });

  it('drops a negator in a later clause, whatever separates it (a comma, several commas, a dash, a semicolon, a full stop, "và", a newline, "nhưng") and with two counts', () => {
    for (const line of ['Có 1 nghĩa vụ, chưa quá hạn.', 'Có 1 nghĩa vụ - không quá hạn.', 'Có 1 nghĩa vụ; không quá hạn.', 'Có 1 nghĩa vụ nhưng không quá hạn.', 'Có 1 nghĩa vụ, đâu có quá hạn.', 'Có 1 nghĩa vụ, đã báo khách, không quá hạn.', 'Có 1 nghĩa vụ, đã xử lý; chưa quá hạn.', 'Có 1 nghĩa vụ. Không quá hạn.', 'Có 1 nghĩa vụ và không quá hạn.', 'Có 1 nghĩa vụ\nkhông quá hạn.', 'Có 1 nghĩa vụ, đã báo, đã ký, chờ, không quá hạn.']) for (const form of forms(line)) expect(briefFiguresPaired(form, [OBLIGATION]), form).toBe(false);
    for (const line of ['Có 2 hóa đơn mở, 1 không quá hạn.', 'Có 2 hóa đơn mở, 1 chưa quá hạn.', 'Có 2 nghĩa vụ, 1 không quá hạn.']) for (const form of forms(line)) expect(briefFiguresPaired(form, [line.includes('nghĩa vụ') ? OBLIGATIONS : RECEIVABLES]), form).toBe(false);
  });

  it('drops a negated state of another kind of the list (a state that is not yet open, an invoice that is not late)', () => {
    for (const line of ['Có 1 hóa đơn không mở.', 'Có 1 hóa đơn chưa mở.', 'Có 1 hóa đơn không trễ hạn.', 'Có 1 nghĩa vụ không trễ hạn.']) for (const form of forms(line)) expect(briefFiguresPaired(form, [line.includes('nghĩa vụ') ? OBLIGATION : RECEIVABLE]), form).toBe(false);
  });

  // The negators of chat and of English, "từng" between a negator and the state, "chưa đến hạn" and a negator in front of the figure (#11695): still kept on dev.
  it('drops "chưa từng", "hông", "k" and "no longer" in front of the state of one head noun, in every lead', () => {
    for (const lead of ['Có', 'Còn', 'Hiện có', '']) for (const negator of ['chưa từng', 'không từng', 'hông', 'k', 'no longer', 'không còn', 'chưa hề từng']) for (const end of ['.', '']) {
      for (const [noun, fact] of [['nghĩa vụ', OBLIGATION], ['hóa đơn', RECEIVABLE], ['obligation', OBLIGATION]] as const) {
        const line = `${lead} 1 ${noun} ${negator} ${noun === 'obligation' ? 'overdue' : 'quá hạn'}${end}`.trim();
        for (const form of forms(line)) expect(briefFiguresPaired(form, [fact]), form).toBe(false);
      }
    }
    expect(briefFiguresPaired('1 obligation no longer overdue.', [OBLIGATION])).toBe(false);
  });

  it('drops a count that is not yet due ("chưa đến hạn", "chưa tới hạn", "not yet due"), which is no wording of the list', () => {
    for (const line of ['Có 1 nghĩa vụ chưa đến hạn.', 'Có 1 nghĩa vụ chưa tới hạn.', 'Có 1 nghĩa vụ chưa tới kỳ hạn.', 'Có 1 nghĩa vụ, chưa đến hạn.', 'Có 1 obligation not yet due.', 'Có 1 hóa đơn chưa đến hạn.', 'Có 1 nghĩa vụ nhưng chưa đến hạn.', 'Có 1 nghĩa vụ còn chưa đến hạn.', 'Có 1 nghĩa vụ, trong đó chưa đến hạn.', 'Có 1 nghĩa vụ nhưng k quá hạn.', 'Có 1 nghĩa vụ nhưng hông quá hạn.']) {
      for (const form of forms(line)) expect(briefFiguresPaired(form, [line.includes('hóa đơn') ? RECEIVABLE : OBLIGATION]), form).toBe(false);
    }
  });

  it('drops a negator in front of the figure ("Không có 2 hóa đơn quá hạn.", "Chưa có 2 ...", "Không còn 2 ..."), in both facts and with the chat negators', () => {
    for (const lead of ['Không có', 'Chưa có', 'Không còn', 'Ko có', 'Chả có', 'Chẳng có', 'Hiện không có', 'Hông có']) for (const tail of ['2 hóa đơn quá hạn.', '2 hóa đơn nào quá hạn.', '2 hóa đơn mở.', '1 hóa đơn quá hạn.']) {
      for (const fact of [RECEIVABLES, RECEIVABLE]) for (const form of forms(`${lead} ${tail}`)) expect(briefFiguresPaired(form, [fact]), form).toBe(false);
    }
    for (const line of ['Không có 1 nghĩa vụ quá hạn.', 'Chưa có 1 nghĩa vụ quá hạn.']) for (const form of forms(line)) expect(briefFiguresPaired(form, [OBLIGATION]), form).toBe(false);
  });

  // A people word exempts a count from the rule in front of the figure only when a signing word follows it (#11848): "vị trí", "bên hóa đơn", "vị khách", "thành viên quá hạn" are no signers.
  it('drops a negator in front of a count that a people word names but no signing word follows ("vị trí", "bên hóa đơn", "vị khách", "thành viên", "đối tác")', () => {
    const ALL_OVERDUE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 2 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30';
    for (const line of ['Không có 2 thành viên quá hạn.', 'Không có 2 đối tác quá hạn.', 'Không có 2 vị khách quá hạn.', 'Chưa có 2 bên hóa đơn quá hạn.', 'Chưa có 2 vị trí hóa đơn quá hạn.', 'Chưa có 2 vị trí quá hạn.', 'Không có 2 thành viên cùng quá hạn.', 'Không có 2 đối tác đều mở.', 'Chưa có 2 vị sẽ hóa đơn quá hạn.', 'Không có 2 vị phải quá hạn.', 'Chưa có 2 thành viên cần quá hạn.']) {
      for (const form of forms(line)) expect(briefFiguresPaired(form, [ALL_OVERDUE]), form).toBe(false);
    }
    for (const line of ['Không có 1 thành viên quá hạn.', 'Không có 1 vị khách quá hạn.', 'Chưa có 1 vị trí quá hạn.']) {
      for (const form of forms(line)) for (const fact of [RECEIVABLE, OBLIGATION]) expect(briefFiguresPaired(form, [fact]), form).toBe(false);
    }
  });
});
