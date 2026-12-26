// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices that are not overdue (#11848): "Còn K hóa đơn chưa quá hạn." reads as N - M of the receivable line the brief builder writes ("N open invoices[; M overdue]"), which the line does not write itself. The honest
// side and an arithmetic oracle over every (N, M, K) of a grid; the sentences that must be dropped are in test/invariant/member-vy-figure-not-overdue-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired, receivableNotOverdueOf } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

// The receivable line as `briefLines` writes it (kernel-contract/src/meeting-brief.ts): totals, other currencies, N open invoices, M overdue only when M > 0, the overdue totals, the oldest overdue day, the last paid day.
const lineOf = (open: number, overdue: number, name = 'Công ty A', extra = ''): string =>
  `Customer receivable for ${name}: 12.000.000 VND${extra}; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const RECEIVABLE = 'customer_receivable';

type Family = { readonly name: string; readonly sentences: (k: number) => readonly string[]; readonly truth: (open: number, overdue: number, k: number) => boolean };
const FAMILIES: readonly Family[] = [
  { name: 'rest (V1)', sentences: (k) => [`Còn ${k} hóa đơn chưa quá hạn.`, `Có ${k} hóa đơn chưa quá hạn.`, `Còn ${k} hoá đơn chưa quá hạn`], truth: (n, m, k) => k >= 1 && k === n - m },
  { name: 'rest, English (E2)', sentences: (k) => [`${k} invoices not overdue.`, `${k} invoice not overdue.`], truth: (n, m, k) => k >= 1 && k === n - m },
  { name: 'all open (V2)', sentences: (k) => [`Có ${k} hóa đơn mở, chưa quá hạn.`, `Còn ${k} hóa đơn mở chưa quá hạn.`], truth: (n, m, k) => m === 0 && k === n },
  { name: 'all open, English (E1)', sentences: (k) => [`${k} open invoices, not overdue.`, `${k} open invoice, not overdue.`], truth: (n, m, k) => m === 0 && k === n },
  { name: 'overdue then the rest (V3)', sentences: (k) => [`Có ${k} hóa đơn quá hạn, còn lại chưa quá hạn.`], truth: (n, m, k) => m >= 1 && k === m && n - m >= 1 },
];

describe('the open invoices that are not overdue are N - M of the receivable line', () => {
  it('keeps a sentence exactly when its count is true for the line (an arithmetic oracle over N 1..9, M 0..N, K 0..12)', () => {
    let kept = 0;
    for (let open = 1; open <= 9; open += 1) {
      for (let overdue = 0; overdue <= open; overdue += 1) {
        const fact = lineOf(open, overdue);
        for (const family of FAMILIES) {
          for (let k = 0; k <= 12; k += 1) {
            for (const sentence of family.sentences(k)) {
              for (const form of [sentence, sentence.normalize('NFD')]) {
                const keeps = briefFiguresPaired(form, [fact], undefined, [RECEIVABLE]);
                expect(keeps, `${family.name}: ${form} | N=${open} M=${overdue}`).toBe(family.truth(open, overdue, k));
                if (keeps) kept += 1;
              }
            }
          }
        }
      }
    }
    // 45 cells x 3 + 45 x 2 + 9 x 2 + 9 x 2 + 36 x 1 spellings, each in two forms.
    expect(kept).toBe((45 * 3 + 45 * 2 + 9 * 2 + 9 * 2 + 36) * 2);
  });

  it('reads the count from the words code wrote when a name spells counts, with the typed pieces of the line (the name is taken out first)', () => {
    const name = 'X; 7 open invoices; 6 overdue';
    const fact = lineOf(3, 1, name);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [fact], [[name]], [RECEIVABLE])).toBe(true);
    expect(briefFiguresPaired('Còn 6 hóa đơn chưa quá hạn.', [fact], [[name]], [RECEIVABLE])).toBe(false);
    expect(briefFiguresPaired('Còn 1 hóa đơn chưa quá hạn.', [fact], [[name]], [RECEIVABLE])).toBe(false);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toBe(false);
  });

  it('reads a line with other currencies and with the overdue totals the way the builder writes them', () => {
    const fact = lineOf(5, 2, 'Công ty A', '; +1 other currency');
    expect(briefFiguresPaired('Còn 3 hóa đơn chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toBe(true);
    expect(briefFiguresPaired('Có 2 hóa đơn quá hạn, còn lại chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toBe(true);
    expect(briefFiguresPaired('Còn 5 hóa đơn chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toBe(false);
  });

  it('keeps the sentence next to a cited line that is no labelled fact (a decision, an item), and gives the derived count for the base check', () => {
    const fact = lineOf(3, 1);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', ['Decision of the last meeting: giữ hợp đồng', fact], undefined, ['decision', RECEIVABLE])).toBe(true);
    expect(receivableNotOverdueOf('Còn 2 hóa đơn chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toEqual({ at: 0, notOverdue: '2' });
    expect(receivableNotOverdueOf('Có 1 hóa đơn quá hạn, còn lại chưa quá hạn.', [fact], undefined, [RECEIVABLE])).toEqual({ at: 0, notOverdue: null });
    expect(receivableNotOverdueOf('Còn 2 hóa đơn chưa quá hạn.', ['Decision of the last meeting: giữ hợp đồng', fact], undefined, ['decision', RECEIVABLE])).toEqual({ at: 1, notOverdue: '2' });
  });

  it('keeps a true count in the brief end to end (the derived count lets the figure check read it) and drops a wrong one', () => {
    const fact = { kind: 'customer_receivable', text: lineOf(3, 1), typed: ['Công ty A'] };
    const run = (text: string, facts: readonly object[] = [fact], cites = [1]): number => checkBrief(JSON.stringify({ sentences: [{ text, cites }] }), facts as never).sentences.length;
    expect(run('Còn 2 hóa đơn chưa quá hạn.')).toBe(1);
    expect(run('2 invoices not overdue.')).toBe(1);
    expect(run('Có 1 hóa đơn quá hạn, còn lại chưa quá hạn.')).toBe(1);
    expect(run('Còn 3 hóa đơn chưa quá hạn.')).toBe(0);
    expect(run('Còn 1 hóa đơn chưa quá hạn.')).toBe(0);
    expect(run('Có 3 hóa đơn mở, chưa quá hạn.')).toBe(0);
    expect(run('Còn 2 hóa đơn chưa quá hạn.', [{ kind: 'decision', text: 'Decision of the last meeting: giữ hợp đồng' }, fact], [2])).toBe(1);
    const allOpen = { kind: 'customer_receivable', text: lineOf(2, 0), typed: ['Công ty A'] };
    expect(run('Có 2 hóa đơn mở, chưa quá hạn.', [allOpen])).toBe(1);
    expect(run('Còn 2 hóa đơn chưa quá hạn.', [allOpen])).toBe(1);
    expect(run('Còn 1 hóa đơn chưa quá hạn.', [allOpen])).toBe(0);
  });

  it('keeps each count over its own line when an eSign line and a receivable line are in the same brief and only that one is cited', () => {
    const receivable = { kind: 'customer_receivable', text: lineOf(3, 1), typed: ['Công ty A'] };
    const sign = { kind: 'sign_contract', text: 'eSign contract for Công ty A: Hợp đồng dịch vụ (sent; signed: 1 of 3; expires: 2026-12-31)', typed: ['Công ty A', 'Hợp đồng dịch vụ'] };
    const run = (text: string, cites: number[], facts: readonly object[]): number => checkBrief(JSON.stringify({ sentences: [{ text, cites }] }), facts as never).sentences.length;
    expect(run('Còn 2 người chưa ký.', [2], [receivable, sign])).toBe(1);
    expect(run('Còn 2 hóa đơn chưa quá hạn.', [1], [receivable, sign])).toBe(1);
    expect(run('Còn 2 hóa đơn chưa quá hạn.', [2], [sign, receivable])).toBe(1);
    expect(run('Còn 2 người chưa ký.', [1], [sign, receivable])).toBe(1);
    // the same sentences over both lines cited at once are dropped (the invariant file pins that)
    expect(run('Còn 2 hóa đơn chưa quá hạn.', [1, 2], [receivable, sign])).toBe(0);
    expect(run('Còn 2 người chưa ký.', [1, 2], [receivable, sign])).toBe(0);
  });
});
