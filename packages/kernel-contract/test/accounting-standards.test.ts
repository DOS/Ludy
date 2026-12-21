// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  ACCOUNTING_REGIMES,
  ACCOUNTING_STANDARD_META,
  COUNTRY_FINANCE_PRESETS,
  getAccountingStandardMeta,
  getCountryFinancePreset,
  GLOBAL_FALLBACK_COUNTRY_CODE,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  isAccountingRegime,
  isInternationalRegime,
  isVnAccountingRegime,
  PRESET_COUNTRY_CODES,
  TOP_15_COUNTRY_CODES,
  VN_ACCOUNTING_REGIMES,
  zAccountingRegime,
  zAccountingStandardMeta,
  zCountryFinancePreset,
  zInternationalAccountingRegime,
  zVnAccountingRegime,
} from '../src/index.ts';

describe('accounting-standards contract (#11290)', () => {
  it('defines Vietnam, international, and combined accounting regimes consistently', () => {
    expect(VN_ACCOUNTING_REGIMES).toEqual(['tt133', 'tt99']);
    expect(INTERNATIONAL_ACCOUNTING_REGIMES).toEqual(['us_gaap', 'uk_gaap', 'ifrs_sme']);
    expect(ACCOUNTING_REGIMES).toEqual(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']);
  });

  it('validates regimes with Zod schemas and type guards', () => {
    for (const regime of VN_ACCOUNTING_REGIMES) {
      expect(zVnAccountingRegime.safeParse(regime).success).toBe(true);
      expect(zInternationalAccountingRegime.safeParse(regime).success).toBe(false);
      expect(zAccountingRegime.safeParse(regime).success).toBe(true);
      expect(isVnAccountingRegime(regime)).toBe(true);
      expect(isInternationalRegime(regime)).toBe(false);
      expect(isAccountingRegime(regime)).toBe(true);
    }

    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(zVnAccountingRegime.safeParse(regime).success).toBe(false);
      expect(zInternationalAccountingRegime.safeParse(regime).success).toBe(true);
      expect(zAccountingRegime.safeParse(regime).success).toBe(true);
      expect(isVnAccountingRegime(regime)).toBe(false);
      expect(isInternationalRegime(regime)).toBe(true);
      expect(isAccountingRegime(regime)).toBe(true);
    }

    for (const invalid of ['', 'tt200', 'US_GAAP', 'ifrs', 'household']) {
      expect(zAccountingRegime.safeParse(invalid).success).toBe(false);
      expect(isAccountingRegime(invalid)).toBe(false);
      expect(isInternationalRegime(invalid)).toBe(false);
      expect(isVnAccountingRegime(invalid)).toBe(false);
    }
  });

  it('provides valid metadata and statement titles for all 5 standards', () => {
    for (const regime of ACCOUNTING_REGIMES) {
      const meta = getAccountingStandardMeta(regime);
      expect(meta).toBe(ACCOUNTING_STANDARD_META[regime]);
      expect(zAccountingStandardMeta.parse(meta)).toEqual(meta);
      expect(meta.regime).toBe(regime);
      expect(meta.isInternational).toBe(isInternationalRegime(regime));
      expect(meta.statementTitles.balanceSheet.length).toBeGreaterThan(0);
      expect(meta.statementTitles.incomeStatement.length).toBeGreaterThan(0);
      expect(meta.statementTitles.cashFlow.length).toBeGreaterThan(0);
      expect(meta.statementTitles.trialBalance.length).toBeGreaterThan(0);
    }

    expect(getAccountingStandardMeta('us_gaap').statementTitles.incomeStatement).toBe('Income Statement');
    expect(getAccountingStandardMeta('uk_gaap').statementTitles.incomeStatement).toBe('Profit and Loss Account');
    expect(getAccountingStandardMeta('ifrs_sme').statementTitles.balanceSheet).toBe('Statement of Financial Position');
  });
});

describe('country-presets contract (#11290)', () => {
  it('contains all Top-15 countries plus VN and Global fallback XX', () => {
    expect(TOP_15_COUNTRY_CODES).toHaveLength(15);
    expect(TOP_15_COUNTRY_CODES).toEqual([
      'US', 'GB', 'SG', 'AU', 'CA', 'DE', 'FR', 'NL', 'IE', 'JP', 'HK', 'AE', 'NZ', 'KR', 'IN',
    ]);
    expect(GLOBAL_FALLBACK_COUNTRY_CODE).toBe('XX');
    expect(PRESET_COUNTRY_CODES).toHaveLength(17);

    for (const code of PRESET_COUNTRY_CODES) {
      const preset = COUNTRY_FINANCE_PRESETS[code];
      expect(zCountryFinancePreset.parse(preset)).toEqual(preset);
      expect(preset.countryCode).toBe(code);
    }
  });

  it('resolves Top-15 countries, VN, and XX case-insensitively with whitespace trimming', () => {
    expect(getCountryFinancePreset('us')).toMatchObject({
      countryCode: 'US',
      defaultCurrency: 'USD',
      defaultRegime: 'us_gaap',
      fiscalYearEndMonth: 12,
      taxSystemLabel: 'Sales Tax',
    });
    expect(getCountryFinancePreset('  gb ')).toMatchObject({
      countryCode: 'GB',
      defaultCurrency: 'GBP',
      defaultRegime: 'uk_gaap',
      fiscalYearEndMonth: 3,
      taxSystemLabel: 'VAT',
    });
    expect(getCountryFinancePreset('Au')).toMatchObject({
      countryCode: 'AU',
      defaultCurrency: 'AUD',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 6,
      taxSystemLabel: 'GST',
    });
    expect(getCountryFinancePreset('jp')).toMatchObject({
      countryCode: 'JP',
      defaultCurrency: 'JPY',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 3,
    });
    expect(getCountryFinancePreset('in')).toMatchObject({
      countryCode: 'IN',
      defaultCurrency: 'INR',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 3,
      taxSystemLabel: 'GST',
    });
    expect(getCountryFinancePreset('hk')).toMatchObject({
      countryCode: 'HK',
      defaultCurrency: 'HKD',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 12,
      standardTaxRate: '0',
    });
    expect(getCountryFinancePreset('ae')).toMatchObject({
      countryCode: 'AE',
      defaultCurrency: 'AED',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 12,
    });
    expect(getCountryFinancePreset('nz')).toMatchObject({
      countryCode: 'NZ',
      defaultCurrency: 'NZD',
      defaultRegime: 'ifrs_sme',
      fiscalYearEndMonth: 3,
    });
    expect(getCountryFinancePreset('vn')).toMatchObject({
      countryCode: 'VN',
      defaultCurrency: 'VND',
      defaultRegime: 'tt133',
      fiscalYearEndMonth: 12,
    });
  });

  it('falls back to Global preset XX for unknown, empty, null, undefined, or prototype keys', () => {
    for (const input of [null, undefined, '', '   ', 'ZZ', 'BR', 'toString', 'constructor', '__proto__']) {
      expect(getCountryFinancePreset(input)).toEqual(COUNTRY_FINANCE_PRESETS.XX);
    }
  });
});
