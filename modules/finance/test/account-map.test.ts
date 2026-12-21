// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNTING_REGIMES,
  INTERNATIONAL_ACCOUNTING_REGIMES,
} from '@ludy/kernel-contract';
import {
  ACCOUNT_CLASSES,
  ACCOUNT_NORMAL_SIDES,
  ACCOUNT_ROLES,
  accountFor,
  accountPrefix,
  internationalChartSeed,
  isInternationalRegime,
} from '../src/domain/account-map.ts';

function extractSeededCodes(relativeMigrationPath: string): Set<string> {
  const fullPath = fileURLToPath(new URL(`../../../supabase/migrations/${relativeMigrationPath}`, import.meta.url));
  const sql = readFileSync(fullPath, 'utf8');
  const codes = new Set<string>();
  for (const match of sql.matchAll(/\('([0-9]{3,6})',\s*'[^']+',\s*(?:NULL|'[0-9]{3,6}')\)/g)) {
    const code = match[1];
    if (code) codes.add(code);
  }
  return codes;
}

describe('regime account-map (#11290)', () => {
  it('resolves every AccountRole across all 5 regimes without throwing or returning empty', () => {
    expect(ACCOUNT_ROLES.length).toBeGreaterThanOrEqual(45);
    for (const regime of ACCOUNTING_REGIMES) {
      for (const role of ACCOUNT_ROLES) {
        const code = accountFor(regime, role);
        const prefix = accountPrefix(regime, role);
        expect(typeof code, `${regime}:${role}`).toBe('string');
        expect(code.length, `${regime}:${role}`).toBeGreaterThanOrEqual(3);
        expect(prefix, `${regime}:${role}`).toBe(code);
      }
    }
  });

  it('re-exports isInternationalRegime accurately', () => {
    expect(isInternationalRegime('tt133')).toBe(false);
    expect(isInternationalRegime('tt99')).toBe(false);
    expect(isInternationalRegime('us_gaap')).toBe(true);
    expect(isInternationalRegime('uk_gaap')).toBe(true);
    expect(isInternationalRegime('ifrs_sme')).toBe(true);
  });

  it('produces valid, unique 4-digit international chart seeds (1000..8999, parentCode: null) with zero duplicate roles', () => {
    const validClasses = new Set<string>(ACCOUNT_CLASSES);
    const validSides = new Set<string>(ACCOUNT_NORMAL_SIDES);

    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      const seed = internationalChartSeed(regime);
      expect(seed).toHaveLength(ACCOUNT_ROLES.length);

      const seenCodes = new Set<string>();
      const seenRoles = new Set<string>();

      for (const row of seed) {
        expect(row.code, `${regime}:${row.role}`).toMatch(/^[1-8][0-9]{3}$/);
        const numericCode = Number(row.code);
        expect(numericCode).toBeGreaterThanOrEqual(1000);
        expect(numericCode).toBeLessThanOrEqual(8999);
        expect(row.parentCode, `${regime}:${row.role}`).toBeNull();
        expect(row.name.trim().length, `${regime}:${row.role}`).toBeGreaterThan(0);
        expect(validClasses.has(row.accountClass), `${regime}:${row.role}`).toBe(true);
        expect(validSides.has(row.normalSide), `${regime}:${row.role}`).toBe(true);
        expect(seenCodes.has(row.code), `duplicate code ${row.code} in ${regime}`).toBe(false);
        expect(seenRoles.has(row.role), `duplicate role ${row.role} in ${regime}`).toBe(false);
        expect(accountFor(regime, row.role), `${regime}:${row.role}`).toBe(row.code);
        seenCodes.add(row.code);
        seenRoles.add(row.role);
      }
    }
  });

  it('uses standard-authentic account labels across US GAAP, UK GAAP, and IFRS for SMEs', () => {
    const byRole = (regime: (typeof INTERNATIONAL_ACCOUNTING_REGIMES)[number]) =>
      new Map(internationalChartSeed(regime).map((r) => [r.role, r.name]));

    const us = byRole('us_gaap');
    const uk = byRole('uk_gaap');
    const ifrs = byRole('ifrs_sme');

    expect(us.get('operating_revenue')).toBe('Operating Revenue');
    expect(uk.get('operating_revenue')).toBe('Turnover');
    expect(ifrs.get('operating_revenue')).toBe('Revenue');

    expect(us.get('accounts_receivable')).toBe('Accounts Receivable');
    expect(uk.get('accounts_receivable')).toBe('Trade Debtors');
    expect(ifrs.get('accounts_receivable')).toBe('Trade Receivables');

    expect(us.get('accounts_payable')).toBe('Accounts Payable');
    expect(uk.get('accounts_payable')).toBe('Trade Creditors');
    expect(ifrs.get('accounts_payable')).toBe('Trade Payables');
  });

  it('matches 100% of seeded Vietnam TT133 and TT99 chart account codes from SQL migrations', () => {
    const tt133Seeded = extractSeededCodes('20261019060000_crove_finance_sub_accounts.sql');
    const tt99Seeded = extractSeededCodes('20261103020000_crove_finance_books_regime.sql');

    expect(tt133Seeded.size).toBeGreaterThan(80);
    expect(tt99Seeded.size).toBeGreaterThan(150);

    for (const role of ACCOUNT_ROLES) {
      const tt133Code = accountFor('tt133', role);
      const tt99Code = accountFor('tt99', role);
      expect(tt133Seeded.has(tt133Code), `TT133 code ${tt133Code} for ${role} not in migration`).toBe(true);
      expect(tt99Seeded.has(tt99Code), `TT99 code ${tt99Code} for ${role} not in migration`).toBe(true);
    }

    // Verify key TT133 vs TT99 statutory differences
    expect(accountFor('tt133', 'selling_expense')).toBe('6421');
    expect(accountFor('tt99', 'selling_expense')).toBe('641');
    expect(accountFor('tt133', 'admin_expense')).toBe('6422');
    expect(accountFor('tt99', 'admin_expense')).toBe('642');
    expect(accountFor('tt133', 'security_deposits_paid')).toBe('1386');
    expect(accountFor('tt99', 'security_deposits_paid')).toBe('244');
    expect(accountFor('tt133', 'security_deposits_received')).toBe('3386');
    expect(accountFor('tt99', 'security_deposits_received')).toBe('344');
    expect(accountFor('tt133', 'intangible_assets')).toBe('2113');
    expect(accountFor('tt99', 'intangible_assets')).toBe('213');
    expect(accountFor('tt133', 'sales_deductions')).toBe('511');
    expect(accountFor('tt99', 'sales_deductions')).toBe('521');
    expect(accountFor('tt133', 'cash_in_transit')).toBe('112');
    expect(accountFor('tt99', 'cash_in_transit')).toBe('113');
  });
});
