// SPDX-License-Identifier: AGPL-3.0-only
// The fourth slice of the phone cards (#6259, after #6192, #6201 and #6225): the leave entries of a month, the payslip receipts, the policy acknowledgements and the lines of a counted
// stock sheet read as cards below `sm`. Each table opts in with `stacked`, and each value cell names its column with `data-label` (the header row is left out on a phone). Two long
// tables stay tables on a phone: the stock count entry grid (one input per item) and the timekeeping import preview (hundreds of rows).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8');
}

const PANELS: Array<[file: string, stackedTables: number, labels: number]> = [
  ['hr-leave-panel.tsx', 1, 4],
  ['hr-stage7e-payroll-panels.tsx', 2, 6],
  ['stock-counts.tsx', 1, 5],
];

describe('panel lists stack into cards on a phone (#6259)', () => {
  for (const [file, tables, labels] of PANELS) {
    it(`${file}: ${tables} stacked table(s), value cells carry data-label`, () => {
      const source = readSrc(file);
      const stacked = source.match(/<DataTable(?:(?!<DataTable)[\s\S])*?\bstacked\b/g) ?? [];
      expect(stacked.length).toBeGreaterThanOrEqual(tables);
      expect(source.match(/data-label=\{/g)?.length ?? 0).toBeGreaterThanOrEqual(labels);
      expect(source).not.toMatch(/data-label="/);
    });
  }

  it('the long tables stay tables', () => {
    const entry = readSrc('stock-counts.tsx').match(/<DataTable head=\{\[t\('code'\), t\('name'\), t\('book'\), t\('counted'\), t\('unitCost'\)\]\}/g);
    expect(entry).toHaveLength(1);
    expect(readSrc('hr-timekeeping-panel.tsx')).not.toMatch(/\bstacked\b/);
  });
});
