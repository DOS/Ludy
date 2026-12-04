// SPDX-License-Identifier: AGPL-3.0-only
// Empty states say what will fill them (DESIGN.md 5.3, #6250): the matched bank lines and my payslips pass a hint under the empty title, and the hint exists in both catalogs without dashes.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';

function readSrc(file: string): string {
  return readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8');
}

describe('empty states with a hint (#6250)', () => {
  it('bank-matched and hr-my pass a hint to their Empty', () => {
    expect(readSrc('bank-matched.tsx')).toContain("<Empty title={t('empty')} hint={t('emptyHint')} />");
    expect(readSrc('hr-my.tsx')).toContain("<Empty title={t('payslips.empty')} hint={t('payslips.emptyHint')} />");
  });

  it('the hints exist in vi and en, with no em or en dashes', () => {
    const hints = [
      viCatalog.bank.matched.emptyHint,
      en.bank.matched.emptyHint,
      viCatalog.hrMy.payslips.emptyHint,
      en.hrMy.payslips.emptyHint,
    ];
    for (const hint of hints) {
      expect(hint.length).toBeGreaterThan(10);
      expect(hint).not.toMatch(/[–—]/);
    }
  });
});
