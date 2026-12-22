// SPDX-License-Identifier: AGPL-3.0-only
// A caller that gives neither the typed pieces nor the kinds of its cited facts (the project-status, customer-voice and open-focus readers, #11771) cannot tell the words code wrote in a line of the brief's builder from a
// name or a title a person typed in it: a name that spells a label ("Bơ (9 unpaid bills)") next to the real one ("3 unpaid bills") must not make a claim of 9 pass, nor a title that spells a label the real line does not
// write at all. A count against a line that opens like a line of the builder is dropped when the caller gives neither (fail closed), however the line is spelled (a lead of blanks, a bullet, hidden characters, NBSP, NFD,
// full-width forms, case). Only what must be dropped is here (what is kept is in test/brief-untyped-builder-label.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const PAYABLE = 'Supplier payable for Bơ (9 unpaid bills): 36.500.000 VND; 3 unpaid bills; since 2026-10-02';
const RECEIVABLE = 'Customer receivable for Bơ (9 open invoices): 12.000.000 VND; 2 open invoices; 1 overdue';
const OBLIGATION = 'Confirmed obligation for Bơ: Hợp đồng (9 pending obligations (9 overdue)) (value: 1.000 VND; 2 pending obligations (1 overdue); Giao bơ due 2026-12-01)';
const NO_PENDING = 'Confirmed obligation for Bơ: Hợp đồng (9 pending obligations (9 overdue)) (value: 1.000 VND; Giao bơ due 2026-12-01)';
const NO_OPEN = 'Customer receivable for Bơ (9 open invoices): 12.000.000 VND';
const CASES: ReadonlyArray<{ readonly line: string; readonly sentence: string }> = [
  { line: NO_PENDING, sentence: 'Còn 9 nghĩa vụ chờ xử lý, 9 quá hạn.' },
  { line: NO_OPEN, sentence: 'Còn 9 hóa đơn mở.' },
  { line: PAYABLE, sentence: 'Còn 9 hóa đơn chưa trả.' },
  { line: RECEIVABLE, sentence: 'Còn 9 hóa đơn mở.' },
  { line: OBLIGATION, sentence: 'Còn 9 nghĩa vụ chờ xử lý, 9 quá hạn.' },
];

// The spellings of the line, each one a way to hide that it is a line of the builder.
const SPELLINGS: ReadonlyArray<(line: string) => string> = [
  (line) => line,
  (line) => `   ${line}`,
  (line) => `- ${line}`,
  (line) => `\u2022 ${line}`,
  (line) => `\u200b${line}`,
  (line) => `\u00a0${line}`,
  (line) => `\ufeff${line}`,
  (line) => `\u00ad${line}`,
  (line) => `\u2060${line}`,
  (line) => line.toUpperCase(),
  (line) => line.toLowerCase(),
  (line) => line.normalize('NFD'),
  (line) => line.replace(/^(\S+) (\S+)/u, '$1\u200b $2'),
  (line) => line.replace(/^(\S+) (\S+)/u, '$1  $2'),
  (line) => line.replace(/^[A-Za-z]+ [a-z]+/u, (head) => head.replace(/[A-Za-z]/gu, (ch) => String.fromCodePoint(ch.codePointAt(0)! + 0xfee0))),
];

describe('a builder line read with no typed pieces and no kinds', () => {
  for (const [i, spell] of SPELLINGS.entries()) {
    for (const { line, sentence } of CASES) {
      it(`drops a count that a typed name or title spells as a label (spelling ${i}: ${line.slice(0, 12)})`, () => {
        expect(briefFiguresPaired(sentence, [spell(line)])).toBe(false);
      });
    }
  }
});
