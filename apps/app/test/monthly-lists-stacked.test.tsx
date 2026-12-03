// SPDX-License-Identifier: AGPL-3.0-only
// The monthly list screens read as cards on a phone (#6192, DESIGN.md 4.3 and 7; plan: docs/plan/ui-ux-review-2026-11-23.md section 4): each list table opts in with `stacked`, and every
// value cell names its column with `data-label`, because the header row is left out below `sm`. From `sm` up they stay the tables they were.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
}

// Per screen: how many of its list tables opt in, and the labelled cells that table family needs at least.
const SCREENS: Array<[file: string, stackedTables: number, labels: number]> = [
  ['customers.tsx', 1, 4],
  ['vendors.tsx', 1, 4],
  // bank: the lines table only; the statement import preview (up to 300 rows) stays a table, as cards it would be a very long scroll.
  ['bank.tsx', 1, 13],
  ['bank-matched.tsx', 1, 6],
  ['payment-reminders.tsx', 1, 5],
  ['vat.tsx', 3, 14],
  ['ledger.tsx', 1, 9],
];

describe('monthly list screens stack into cards on a phone (#6192)', () => {
  for (const [file, tables, labels] of SCREENS) {
    it(`${file}: ${tables} stacked list table(s), value cells carry data-label`, () => {
      const source = readSrc(file);
      const stacked = source.match(/<DataTable(?:(?!<DataTable)[\s\S])*?\bstacked\b/g) ?? [];
      expect(stacked.length).toBeGreaterThanOrEqual(tables);
      expect(source.match(/data-label=/g)?.length ?? 0).toBeGreaterThanOrEqual(labels);
    });
  }

  it('no label is a literal English string: every data-label comes from the catalog', () => {
    for (const [file] of SCREENS) {
      expect(readSrc(file), file).not.toMatch(/data-label="/);
    }
  });
});
