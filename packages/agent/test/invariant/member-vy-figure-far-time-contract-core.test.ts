// SPDX-License-Identifier: AGPL-3.0-only
// A head noun that stands earlier in the clause still says what the count is of when "tổng hợp" stands in front of it, when a period of time ("tháng mười", "tháng này", "quý hai") follows the party, or when
// "theo hợp đồng <name> với <party>" does (#12015, the shapes the strict shape of #12025 left out): "Tổng hợp nghĩa vụ của công ty Bột Sạch tháng mười hiện còn 2 quá hạn." counts obligations, so a number that only
// the OTHER kind holds is no honest count of it. Only what must be dropped is here (the honest sentences are in test/brief-count-labels-far-noun.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const OBL = 'sign_obligation';
const REC = 'customer_receivable';
const cap = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const TEMPLATES: ReadonlyArray<(noun: string, count: number) => string> = [
  (noun, count) => `Tổng hợp ${noun} của công ty Bột Sạch tháng mười hiện còn ${count} quá hạn.`,
  (noun, count) => `Tổng hợp ${noun} của Tiệm Bánh Nắng Mai tháng này hiện có ${count} quá hạn.`,
  (noun, count) => `Tổng hợp ${noun} của Khách sạn Biển Xanh quý hai tính đến nay còn ${count} quá hạn.`,
  (noun, count) => `Tổng hợp ${noun} tháng mười của Tiệm Bánh hiện có ${count} quá hạn.`,
  (noun, count) => `Tổng hợp ${noun} của Tiệm Bánh Nắng Mai hiện có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} tháng mười còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} quý hai hiện còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} tháng mười còn có ${count} quá hạn.`,
  (noun, count) => `Tổng hợp ${noun} của Tiệm Bánh Nắng Mai tháng mười còn đến ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} theo hợp đồng bơ sáu tháng với Tiệm Bánh Nắng Mai hiện có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} theo hợp đồng giao bơ với Công ty Bột Sạch tính đến nay còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} theo hợp đồng Bơ Sáu Tháng với Khách sạn Biển Xanh hiện còn ${count} quá hạn.`,
];
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [...facts], undefined, [...kinds]), form).toBe(false);
};

describe('a count of obligations after "tổng hợp", a period of time or a contract, with a number that only the receivable holds', () => {
  it('drops it, citing the receivable alone', () => {
    for (const [receivable, wrong] of [[RECEIVABLE(5, 2), 2], [RECEIVABLE(5, 1), 1]] as const) {
      for (const template of TEMPLATES) expectDropped(template('nghĩa vụ', wrong), [receivable], [REC]);
    }
  });
});

describe('a count of invoices after "tổng hợp", a period of time or a contract, with a number that only the obligation holds', () => {
  it('drops it, citing the obligation alone or both facts', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
      for (const template of TEMPLATES) {
        const text = template('hóa đơn', wrong);
        expectDropped(text, [obligation], [OBL]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
});
