// SPDX-License-Identifier: AGPL-3.0-only
// The bank, bank feed, chart of accounts and CIT estimate screens against the written rules of DESIGN.md: a failed read shows its error with a retry (5.3), dates are dd/mm/yyyy (5.5), and a link-styled
// control is the shared Button with a 44 px phone target (4.1, 7).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

describe('bank and books screens (DESIGN.md 4.1, 5.3, 5.5, 7)', () => {
  it('shows a failed read with a retry, not a bare message', () => {
    expect(read('routes/bank-matched.tsx')).toContain('<LoadError error={matched.error}');
    expect(read('routes/accounts.tsx')).toContain('<LoadError error={accounts.error}');
    expect(read('routes/bank.tsx')).toContain('<LoadError error={made.error}');
    expect(read('components/bank-match-groups.tsx')).toContain('<LoadError error={groups.error}');
    const feeds = read('routes/bank-feeds.tsx');
    for (const query of ['status', 'listed', 'accounts', 'failure']) expect(feeds, query).toContain(query === 'failure' ? '<LoadError error={failure}' : `<LoadError error={${query}.error}`);
  });

  it('keeps cached rows on screen when only a background read failed', () => {
    expect(read('components/bank-match-groups.tsx')).toContain('groups.error && !groups.data');
    const feeds = read('routes/bank-feeds.tsx');
    expect(feeds).toContain('status.error && !status.data');
    expect(feeds).toContain('listed.error && !listed.data');
  });

  it('stops the feed mapping form on a half-typed day instead of sending the old one', () => {
    expect(read('routes/bank-feeds.tsx')).toMatch(/if \(hasInvalidDate\(event\.currentTarget\)\)/);
  });

  it('has no native date input in the bank feed and CIT cards, and no raw link-styled button in the bank screens', () => {
    expect(read('routes/bank-feeds.tsx')).not.toContain('type="date"');
    expect(read('routes/cit-estimate-card.tsx')).not.toContain('type="date"');
    for (const file of ['routes/bank.tsx', 'components/bank-match-groups.tsx']) {
      const source = read(file);
      expect(source, file).not.toMatch(/<button type="button" className="[^"]*text-link/);
    }
  });
});
