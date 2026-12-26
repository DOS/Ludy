// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the typed pieces of a brief fact (#11333, the first open gap of #9403): the count labels of a sentence are read from the words code wrote around a name or a title a person typed, never from the typed text.
// A fact line of a payable, a receivable, an eSign contract or a confirmed obligation is labelled by a fixed grammar ("signed: A of B", "N open invoices", "N unpaid bills", "N overdue", "(N overdue)", "N pending obligations"); a party's
// name or a title that writes the same words used to add a label the fact does not have, so a wrong count was kept for it. `BriefLine.typed` gives the pieces a person typed, in the order they sit in the line, and the check reads the
// labels from what is left. Kept where the invariant suite runs it from the base branch, so a pull request cannot loosen the check and its tests together; only what must be dropped is here (the honest sentences that must keep passing
// are in brief-count-labels.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

interface Fact {
  kind: 'supplier_payable' | 'customer_receivable' | 'sign_contract' | 'sign_obligation';
  text: string;
  title?: string;
  typed?: string[];
}

// The lines as `briefLines` writes them, with the pieces a person typed.
const contract = (name: string, title: string, parts: string): Fact => ({ kind: 'sign_contract', text: `eSign contract for ${name}: ${title} (${parts})`, title, typed: [name, title] });
const receivable = (name: string, parts: string): Fact => ({ kind: 'customer_receivable', text: `Customer receivable for ${name}: ${parts}`, typed: [name] });
const payable = (name: string, parts: string): Fact => ({ kind: 'supplier_payable', text: `Supplier payable for ${name}: ${parts}`, typed: [name] });
const obligation = (name: string, title: string, parts: string[], items: string[] = []): Fact => ({
  kind: 'sign_obligation',
  text: `Confirmed obligation for ${name}: ${title} (${[...parts, ...items.map((item) => `${item} due 2026-12-01`)].join('; ')})`,
  typed: [name, title, ...items],
});

// A sentence that puts a count under a label the fact does not give it, because a typed piece writes the label; and the fact it cites.
const WRONG_LABEL: ReadonlyArray<readonly [text: string, fact: Fact]> = [
  // an eSign contract title that writes the signed grammar, the fact has signed 1 of 2
  ['Hợp đồng bơ có 2 người đã ký.', contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ signed: 2 of 2', 'in progress; signed: 1 of 2; expires: 2026-12-05')],
  ['Cả 2 người đã ký.', contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ signed: 2 of 2', 'in progress; signed: 1 of 2; expires: 2026-12-05')],
  ['Hợp đồng bơ có 2 trên 2 người đã ký.', contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ signed: 2 of 2', 'in progress; signed: 1 of 2; expires: 2026-12-05')],
  // the party's name is a title head and a number: it is no title, so a claim that starts with it is not a quote of the title (#11547)
  ['Hợp đồng 2 bên sẽ ký.', contract('Hợp đồng 2 bên', 'Hợp đồng cung cấp bơ', 'in progress; signed: 0 of 3; expires: 2026-12-05')],
  ['Hợp đồng 2 bên cùng ký.', contract('Hợp đồng 2 bên', 'Hợp đồng cung cấp bơ', 'in progress; signed: 0 of 3; expires: 2026-12-05')],
  // the party's name writes the grammar
  ['Hợp đồng bơ có 2 người đã ký.', contract('Công ty signed: 2 of 2', 'Hợp đồng bơ', 'in progress; signed: 1 of 2; expires: 2026-12-05')],
  // a receivable whose party name writes "N open invoices" or "N overdue"
  ['Khách còn 2 hóa đơn mở.', receivable('Công ty 2 open invoices', '12.000.000 VND; 3 open invoices; last paid: 2026-09-15')],
  ['Khách có 1 hóa đơn quá hạn.', receivable('Công ty 1 overdue', '12.000.000 VND; 2 open invoices; last paid: 2026-09-15')],
  ['Khách có 1 hóa đơn quá hạn.', receivable('Công ty 1 overdue', '12.000.000 VND; 2 open invoices; 2 overdue; overdue: 8.000.000 VND')],
  // a payable whose party name writes "N unpaid bills"
  ['Còn 3 hóa đơn chưa trả.', payable('Công ty 3 unpaid bills', '36.500.000 VND; 2 unpaid bills; since 2026-10-02')],
  // a confirmed obligation whose title or pending item writes the grammar
  ['Còn 3 nghĩa vụ chờ xử lý.', obligation('Tiệm Bánh Nắng Mai', 'Hợp đồng 3 pending obligations', ['value: 120.000.000 VND', '1 pending obligation'])],
  ['Còn 1 việc quá hạn.', obligation('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', ['value: 120.000.000 VND', '2 pending obligations'], ['Nộp (1 overdue) bảo lãnh'])],
  ['Còn 1 nghĩa vụ quá hạn.', obligation('Tiệm Bánh Nắng Mai', 'Hợp đồng thuê (1 overdue)', ['2 pending obligations'])],
];

// A fact whose typed pieces are not in its line (a caller that does not match its line) has no label of its own: fail closed.
const MISMATCHED: ReadonlyArray<readonly [text: string, fact: Fact]> = [
  ['Hợp đồng bơ có 1 trên 2 người đã ký.', { ...contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', 'in progress; signed: 1 of 2; expires: 2026-12-05'), typed: ['Tiệm Bánh Nắng Mai', 'một tiêu đề khác'] }],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở.', { ...receivable('Khách sạn Biển Xanh', '12.000.000 VND; 2 open invoices; last paid: 2026-09-15'), typed: ['Khách sạn Xanh Biển'] }],
  // pieces in the wrong order
  ['Hợp đồng bơ có 1 trên 2 người đã ký.', { ...contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', 'in progress; signed: 1 of 2; expires: 2026-12-05'), typed: ['Hợp đồng bơ', 'Tiệm Bánh Nắng Mai'] }],
];

const reply = (text: string) => JSON.stringify({ sentences: [{ text, cites: [1] }] });
const kept = (text: string, fact: Fact) => checkBrief(reply(text), [fact]).sentences.length;

describe('the count labels and the pieces a person typed', () => {
  it('drops a count whose label only a name, a title or a pending item writes', () => {
    for (const [text, fact] of WRONG_LABEL) expect(kept(text, fact), `${text} <- ${fact.text}`).toBe(0);
  });

  it('drops the counts of a fact whose typed pieces are not in its line, in order (fail closed)', () => {
    for (const [text, fact] of MISMATCHED) expect(kept(text, fact), `${text} <- ${fact.text}`).toBe(0);
  });

  it('stays linear on a name and a title of the longest size and on a fact of many pieces', () => {
    const started = performance.now();
    const title = `${'2 người '.repeat(37)}signed: 2 of 2`.slice(0, 300);
    const fact = contract('Công ty Á Châu', title, 'in progress; signed: 1 of 2; expires: 2026-12-05');
    expect(kept('Hợp đồng có 2 người đã ký.', fact)).toBe(0);
    const someItems = obligation('Tiệm Bánh', 'Hợp đồng', ['1 pending obligation'], Array.from({ length: 12 }, (_, i) => `Việc ${i} (1 overdue)`));
    expect(kept('Còn 1 việc quá hạn.', someItems)).toBe(0);
    // more pieces than a line has, or a piece longer than any the code writes: the pieces are not trusted, the fact labels nothing (fail closed)
    const manyItems = obligation('Tiệm Bánh', 'Hợp đồng', ['1 pending obligation'], Array.from({ length: 2000 }, (_, i) => `Việc ${i} (1 overdue)`));
    expect(kept('Còn 1 việc quá hạn.', manyItems)).toBe(0);
    expect(kept('Còn 1 nghĩa vụ chờ xử lý.', manyItems)).toBe(0);
    const longPiece = { ...contract('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', 'in progress; signed: 1 of 2; expires: 2026-12-05'), typed: ['Tiệm Bánh Nắng Mai', 'Hợp đồng bơ'.padEnd(2000, ' x')] };
    expect(kept('Hợp đồng bơ có 1 trên 2 người đã ký.', longPiece)).toBe(0);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
