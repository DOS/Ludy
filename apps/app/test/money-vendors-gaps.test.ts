// SPDX-License-Identifier: AGPL-3.0-only
// The vendors and supplier-payment screens against the written rules of DESIGN.md: a search field with a name (4.2, 7), the re-export button shown busy with `loading` (4.1), and no ISO date in the bank panel (5.5).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

describe('vendors and supplier payment screens (DESIGN.md 4.1, 4.2, 5.5, 7)', () => {
  it('names the vendor search field for a screen reader', () => {
    const src = read('routes/vendors.tsx');
    expect(src).toContain("const searchLabel = isGlobalOrg ? t('global.search') : t('search');");
    expect(src).toMatch(/<Input type="search" placeholder=\{searchLabel\} aria-label=\{searchLabel\} value=/);
  });

  it('shows the re-export button busy with loading, not just disabled', () => {
    const source = read('components/supplier-payments-panel.tsx');
    const at = source.indexOf('data-testid="supplier-payments-reexport"');
    expect(at).toBeGreaterThan(0);
    const button = source.slice(source.lastIndexOf('<Button', at), at);
    expect(button).toContain('loading={download.isPending}');
    expect(button).not.toContain('disabled={download.isPending}');
  });

  it('the bank panel formats days through useFormat and keeps no ISO slice', () => {
    const source = read('components/supplier-bank-panel.tsx');
    expect(source).not.toMatch(/slice\(0, 10\)/);
    expect(source).toContain('useFormat()');
  });
});
