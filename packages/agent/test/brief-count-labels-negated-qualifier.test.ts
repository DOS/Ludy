// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of a negated qualifier after a head noun (#11695): a sentence with no negator reads as before ("Có 1 nghĩa vụ quá hạn." stays kept for 1 overdue), "chưa trả" is a state of the list itself and never the negation of what follows it ("Có 1 hóa đơn chưa trả." keeps exactly as before),
// and what is not built is an `it.todo`. The sentences that must be dropped are in test/invariant/member-vy-figure-negated-qualifier-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { orphanClassesOf, sentenceCountsOf } from '../src/member-vy/brief-count-labels.ts';

const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 1 pending obligation (1 overdue); Giao bơ due 2026-12-01)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 1 open invoice; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30';

describe('a sentence with no negator reads as before', () => {
  it('keeps the plain wordings of one head noun', () => {
    for (const line of ['Có 1 nghĩa vụ quá hạn.', 'Còn 1 nghĩa vụ quá hạn.', 'Hiện có 1 nghĩa vụ quá hạn.']) for (const form of [line, line.normalize('NFD')]) expect(briefFiguresPaired(form, [OBLIGATION]), form).toBe(true);
    for (const line of ['Có 1 hóa đơn mở.', 'Có 1 hóa đơn quá hạn.', 'Có 1 hóa đơn chưa trả.', 'Có 1 hóa đơn chưa trả quá hạn.', 'Có 1 hóa đơn chưa trả, quá hạn.']) for (const form of [line, line.normalize('NFD')]) expect(briefFiguresPaired(form, [RECEIVABLE]), form).toBe(true);
  });

  it('reads "chưa trả" as the state of the unpaid invoices, never as a negator of "trả"', () => {
    expect(sentenceCountsOf('Có 1 hóa đơn chưa trả.', true).map((count) => [...count.classes])).toEqual([['open_docs']]);
    expect(sentenceCountsOf('Có 1 hóa đơn chưa trả quá hạn.', true).map((count) => [...count.classes])).toEqual([['open_docs', 'overdue']]);
  });

  it('reads a negated state as of no kind of fact, in the window and in the clause of its own', () => {
    expect(sentenceCountsOf('Có 1 nghĩa vụ không quá hạn.', true).map((count) => [...count.classes])).toEqual([['blocked']]);
    expect(orphanClassesOf('không quá hạn')).toEqual(['blocked']);
    expect(orphanClassesOf('quá hạn')).toEqual(['overdue']);
  });

  it.todo('(#11695) drops "Có 1 nghĩa vụ quá hạn ✗." and "Có 1 nghĩa vụ quá hạn?": a symbol or a question mark after the state of one head noun is kept by dev (the tokenizer makes no token for a symbol, so a stray mark does not end the window)');
  it.todo('(#11695) drops "Có 1 nghĩa vụ quá hạn chứ không chờ xử lý.": "chờ xử lý" is no wording of the list (only a state of the plain window), so its negation is not read');
  it.todo('(#11695) drops "Có 1 nghĩa vụ không bao giờ quá hạn." and "Có 1 nghĩa vụ không có gì quá hạn.": a negator with a word that is no filler of the allow-list between it and the state (only "phải", "hề", "bị", "được", "có", "còn" and "là", at most two, stand between)');
});
