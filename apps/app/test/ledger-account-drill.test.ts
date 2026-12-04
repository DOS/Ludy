// SPDX-License-Identifier: AGPL-3.0-only
// An account on the trial balance opens that account's general ledger in one tap (#6267): the code is a button that sets the tab and the account in the address.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { parseLedgerSearch } from '../src/lib/ledger.ts';

const source = readFileSync(new URL('../src/routes/ledger.tsx', import.meta.url), 'utf8');

describe('trial balance account drill-down (#6267)', () => {
  it('the account code is a button that opens the general ledger of that account', () => {
    expect(source).toMatch(/onClick=\{\(\) => setSearch\(\{ report: 'generalLedger', account: row\.accountCode \}\)\}/);
    expect(source).toMatch(/aria-label=\{t\('openAccountLedger', \{ code: row\.accountCode \}\)\}/);
    // A 44 px target on a phone.
    expect(source).toMatch(/max-md:min-h-11[^"]*"\s+aria-label=\{t\('openAccountLedger'/);
  });

  it('the label exists in both languages and names the account', () => {
    expect(vi.ledger.openAccountLedger).toContain('{code}');
    expect(en.ledger.openAccountLedger).toContain('{code}');
  });

  it('the address a tap makes is a valid ledger search', () => {
    expect(parseLedgerSearch({ report: 'generalLedger', account: '1111' })).toEqual({ report: 'generalLedger', account: '1111' });
  });
});
