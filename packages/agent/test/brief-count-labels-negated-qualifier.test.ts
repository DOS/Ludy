// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of a negated qualifier after a head noun (#11695): a sentence with no negator reads as before ("Có 1 nghĩa vụ quá hạn." stays kept for 1 overdue), "chưa trả" is a state of the list itself and never the negation of what follows it ("Có 1 hóa đơn chưa trả." keeps exactly as before),
// and what is not built is an `it.todo`. The sentences that must be dropped are in test/invariant/member-vy-figure-negated-qualifier-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { orphanClassesOf, sentenceCountsOf } from '../src/member-vy/brief-count-labels.ts';

// (#11852) The shapes of the brief keep a sentence only for a caller that passes the kind `briefLines` gave each cited fact (the brief and the digest). These helpers pass what the builder would give a line that opens with these words.
const KIND_OF_PREFIX: ReadonlyArray<readonly [string, string]> = [['Customer receivable', 'customer_receivable'], ['Supplier payable', 'supplier_payable'], ['eSign contract', 'sign_contract'], ['Confirmed obligation', 'sign_obligation'], ['Decision', 'decision']];
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => KIND_OF_PREFIX.find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[], typed?: ReadonlyArray<readonly string[] | undefined>): boolean => briefFiguresPaired(text, facts, typed, kindsOf(facts));


const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 1 pending obligation (1 overdue); Giao bơ due 2026-12-01)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 1 open invoice; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30';

describe('a sentence with no negator reads as before', () => {
  it('keeps the plain wordings of one head noun', () => {
    for (const line of ['Có 1 nghĩa vụ quá hạn.', 'Còn 1 nghĩa vụ quá hạn.', 'Hiện có 1 nghĩa vụ quá hạn.']) for (const form of [line, line.normalize('NFD')]) expect(paired(form, [OBLIGATION]), form).toBe(true);
    for (const line of ['Có 1 hóa đơn mở.', 'Có 1 hóa đơn quá hạn.', 'Có 1 hóa đơn chưa trả.', 'Có 1 hóa đơn chưa trả quá hạn.', 'Có 1 hóa đơn chưa trả, quá hạn.']) for (const form of [line, line.normalize('NFD')]) expect(paired(form, [RECEIVABLE]), form).toBe(true);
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
  it.todo('(#11695) keeps "Có 2 hóa đơn quá hạn. Khách hứa sẽ không quá hạn nữa.", "Còn 2 hóa đơn quá hạn; hợp đồng mới chưa quá hạn." and "Có 3 hóa đơn mở, khách nói không mở thêm.": honest sentences that are dropped (accepted, fail closed). A negated wording of ANY later clause that has no figure blocks the count before it (the `previous` path of the pairing), across any number of commas, semicolons, full stops, "và" and newlines, so a clause about something else that holds a negator takes the count with it');
  // The honest side of the negators added for #11695 (the sentences that must be dropped are in the invariant file).
  const blocked = (line: string): boolean => sentenceCountsOf(line, true).some((count) => count.classes.includes('blocked'));
  it('keeps what is no negation: "Không, có 2 hóa đơn quá hạn.", "Chưa, có 2 ...", a name that folds to "hông", a thousands "k" and a count after a stop', () => {
    const RECEIVABLES = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 2 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30';
    for (const line of ['Không, có 2 hóa đơn quá hạn.', 'Chưa, có 2 hóa đơn quá hạn.', 'Không. Có 2 hóa đơn quá hạn.', 'Không; còn 2 hóa đơn quá hạn.', 'Khách hàng Hồng có 2 hóa đơn quá hạn.', 'Có 2 hóa đơn của chị Hồng quá hạn.', 'Có 2 hóa đơn quá hạn.', 'Có 2 hóa đơn ok quá hạn.']) for (const form of [line, line.normalize('NFD')]) {
      expect(paired(form, [RECEIVABLES]), form).toBe(true);
    }
    // a word that folds to a negator but is not one as written, in front of the figure and in front of the state: "đầu", "Khổng", "Chùa", the names "Hong" and "K"
    for (const line of ['Từ đầu có 2 hóa đơn quá hạn.', 'Ngay từ đầu còn 2 hóa đơn quá hạn.', 'Anh Khổng có 2 hóa đơn quá hạn.', 'Chùa có 2 hóa đơn quá hạn.', 'Cha có 2 hóa đơn quá hạn.', 'Chị Hong có 2 hóa đơn quá hạn.', 'Nguyen Thi Hong còn 2 hóa đơn quá hạn.', 'Khách K có 2 hóa đơn quá hạn.', 'Có 2 hóa đơn của Hong quá hạn.']) {
      for (const form of [line, line.normalize('NFD')]) expect(paired(form, [RECEIVABLES]), form).toBe(true);
    }
    // a count of people is not read by the rule in front of the figure
    for (const line of ['Hợp đồng chưa có 2 người ký.', 'Hợp đồng chưa có 2 đối tác ký.', 'Hợp đồng chưa có 2 thành viên ký.', 'Hợp đồng chưa có 2 vị ký.', 'Hợp đồng chưa có 2 bên ký.', 'Hợp đồng chưa có 2 người đã ký.', 'Hợp đồng chưa có 2 bên đã ký xong.', 'Hợp đồng chưa có 2 chữ ký.', 'Hợp đồng chưa có 2 đối tác đã ký.', 'Hợp đồng chưa có 2 vị đã ký.', 'Hợp đồng chưa có 2 đối tác cùng ký.', 'Hợp đồng chưa có 2 thành viên đều đã ký.', 'Hợp đồng chưa có 2 đối tác sẽ ký.', 'Hợp đồng chưa có 2 vị phải ký.', 'Hợp đồng chưa có 2 thành viên cần ký.', 'Hợp đồng chưa có 2 vị đã đều ký.']) {
      expect(blocked(line), line).toBe(false);
    }
    // "k" is no negator after a figure (thousands), after "ok" or before a figure or a unit; "chưa từng" or "k" with no state after it is no negation of one
    expect(blocked('Có 2 hóa đơn, 50 k quá hạn.')).toBe(false);
    expect(blocked('Có 2 hóa đơn ok k quá hạn.')).toBe(false);
    expect(blocked('Có 2 hóa đơn k quá hạn 500.')).toBe(false);
    expect(blocked('Có 2 hóa đơn k quá hạn VND.')).toBe(false);
    expect(blocked('Có 2 hóa đơn quá hạn, chưa từng thanh toán.')).toBe(false);
  });

  it('reads the new negators as no kind of fact, in the window and in a clause of its own', () => {
    for (const line of ['Có 1 nghĩa vụ chưa từng quá hạn.', 'Có 1 nghĩa vụ hông quá hạn.', 'Có 1 nghĩa vụ k quá hạn.', 'Có 1 obligation no longer overdue.', 'Có 1 nghĩa vụ chưa đến hạn.', 'Không có 2 hóa đơn quá hạn.']) {
      expect(sentenceCountsOf(line, true).map((count) => [...count.classes]), line).toEqual([['blocked']]);
    }
    for (const clause of ['chưa từng quá hạn', 'hông quá hạn', 'k quá hạn', 'no longer overdue', 'chưa đến hạn']) expect(orphanClassesOf(clause), clause).toEqual(['blocked']);
  });

  it.todo('(#11695) keeps "Có 1 nghĩa vụ chưa đến hạn." for a fact of 1 pending obligation that is not overdue, and "Không có 2 hóa đơn quá hạn." read as the honest "no overdue invoice": both are dropped now (accepted, fail closed)');
});
