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
});
