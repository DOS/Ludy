// SPDX-License-Identifier: AGPL-3.0-only
// The second slice of the phone cards (#6201, after #6192): HR payroll and payslips, tasks, stock items, fixed assets and the marketplace balance read as cards below `sm`. Each list table
// opts in with `stacked`, and each value cell names its column with `data-label` (the header row is left out on a phone). A wider statutory or report table stays a table: the
// declaration sheet (dynamic columns), the attendance month, the stock report (12 columns), the opening-balance preview, and the inbox, which has its own phone list.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
}

const SCREENS: Array<[file: string, stackedTables: number, labels: number]> = [
  ['hr-payroll.tsx', 2, 12],
  ['hr-my.tsx', 1, 2],
  ['tasks.tsx', 1, 3],
  ['stock.tsx', 1, 3],
  ['fixed-assets.tsx', 1, 5],
  ['marketplace-balance.tsx', 1, 4],
];

describe('operational list screens stack into cards on a phone (#6201)', () => {
  for (const [file, tables, labels] of SCREENS) {
    it(`${file}: ${tables} stacked list table(s), value cells carry data-label`, () => {
      const source = readSrc(file);
      const stacked = source.match(/<DataTable(?:(?!<DataTable)[\s\S])*?\bstacked\b/g) ?? [];
      expect(stacked.length).toBeGreaterThanOrEqual(tables);
      expect(source.match(/data-label=\{/g)?.length ?? 0).toBeGreaterThanOrEqual(labels);
      expect(source).not.toMatch(/data-label="/);
    });
  }
});
