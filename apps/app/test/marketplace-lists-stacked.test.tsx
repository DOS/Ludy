// SPDX-License-Identifier: AGPL-3.0-only
// The marketplace tables read as cards on a phone (#6225, the third slice after #6192 and #6201; DESIGN.md 4.3 and 7; plan: docs/plan/ui-ux-review-2026-11-23.md section 4): each list table opts in with `stacked`,
// and every value cell names its column with `data-label` (the header row is left out below `sm`) from the catalog key its table head uses. From `sm` up they stay the tables they were. The rows of a staged
// bank statement stay a table: a statement can hold hundreds of rows.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8');
}

// Per file: how many list tables opt in, and the labelled cells they need at least (one fewer than the columns, the first cell is the card's title).
const FILES: Array<[file: string, stackedTables: number, labels: number]> = [
  // settlements (3), returns (4), payouts (3), half-reversed (2), accrual reversals (3), accruals (2), invoices (2).
  ['marketplace-actions.tsx', 7, 19],
  // unassigned lines (2), orders (3).
  ['marketplace-orders.tsx', 2, 5],
];

describe('marketplace tables stack into cards on a phone (#6225)', () => {
  for (const [file, tables, labels] of FILES) {
    it(`${file}: ${tables} stacked list table(s), value cells carry data-label`, () => {
      const source = readSrc(file);
      const stacked = source.match(/<DataTable(?:(?!<DataTable)[\s\S])*?\bstacked\b/g) ?? [];
      expect(stacked).toHaveLength(tables);
      expect(source.match(/<DataTable/g)).toHaveLength(tables);
      expect(source.match(/data-label=/g)?.length ?? 0).toBeGreaterThanOrEqual(labels);
    });
  }

  it('every label comes from the catalog, and the title cell and the action cells carry none', () => {
    for (const [file] of FILES) {
      const source = readSrc(file);
      expect(source, file).not.toMatch(/data-label="/);
      expect(source, file).not.toMatch(/data-label=\{t\(''\)\}/);
    }
  });

  it('keeps the staged statement rows a table on a phone, and says why', () => {
    const source = readSrc('staged-statements.tsx');
    expect(source).not.toMatch(/<DataTable[^>]*\bstacked\b/);
    expect(source).toContain('Not `stacked` (#6225)');
  });
});
