// SPDX-License-Identifier: AGPL-3.0-only
// HR percents and scores the API sends as decimal strings show in the reader's separator (#6262, after #6253): "62.5" is "62,5" in vi and "62.5" in en. The screens format them
// through useFormat().decimal; none of them prints such a string raw.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatDecimal } from '../src/lib/format.ts';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/components/${file}`, import.meta.url), 'utf8');
}

describe('decimal strings of the HR screens (#6262)', () => {
  it('formatDecimal uses the locale separator and keeps the value', () => {
    expect(formatDecimal('62.5', 'vi', 2)).toBe('62,5');
    expect(formatDecimal('62.5', 'en', 2)).toBe('62.5');
    expect(formatDecimal('75', 'vi', 2)).toBe('75');
    expect(formatDecimal('4.50', 'vi', 2)).toBe('4,5');
  });

  const FILES = ['hr-okr-panel.tsx', 'hr-stage8d-panels.tsx', 'hr-recruiting-stage5d.tsx', 'hr-recruiting-stage7f.tsx', 'hr-recruiting-stage9d.tsx'];
  for (const file of FILES) {
    it(`${file} prints no percent or score decimal string raw`, () => {
      const source = readSrc(file);
      expect(source).not.toMatch(/\$\{[\w.]*(progressPct|ProgressPct|conversionPct|dropOffPct|hireRatePct)\}%/);
      expect(source).not.toMatch(/\{[\w.]*(progressPct|ProgressPct)\}%/);
      // An object argument, one line or several: `avg: x.averageScore,` or `pct: x.progressPct }` is raw (f.decimal( has a bracket).
      expect(source).not.toMatch(/\b(avg|pct):\s*[\w.?]*(Pct|Score)\s*[,}\n]/i);
      expect(source).not.toMatch(/\$\{[\w.?]*(averageScore|enpsScore)( \?\? '0')?\}/);
      expect(source).not.toMatch(/\{(agg|resultsQ\.data)\.enpsScore \?\? '0'\}/);
    });
  }
});
