// SPDX-License-Identifier: AGPL-3.0-only
// Top-15 Country Finance Preset Packs + Vietnam + Global fallback (Refs #11253, #11290).
// Deterministically resolves an organization's countryCode to its default accounting standard,
// currency, fiscal year-end month, consumption tax label, standard tax rate, and locale.
import { z } from 'zod';
import { zAccountingRegime } from './accounting-standards.ts';

export const TOP_15_COUNTRY_CODES = [
  'US',
  'GB',
  'SG',
  'AU',
  'CA',
  'DE',
  'FR',
  'NL',
  'IE',
  'JP',
  'HK',
  'AE',
  'NZ',
  'KR',
  'IN',
] as const;
export type Top15CountryCode = (typeof TOP_15_COUNTRY_CODES)[number];

export const GLOBAL_FALLBACK_COUNTRY_CODE = 'XX' as const;

export const PRESET_COUNTRY_CODES = [...TOP_15_COUNTRY_CODES, 'VN', GLOBAL_FALLBACK_COUNTRY_CODE] as const;
export type PresetCountryCode = (typeof PRESET_COUNTRY_CODES)[number];

export const zCountryFinancePreset = z.object({
  countryCode: z.string().regex(/^[A-Z]{2}$/),
  countryName: z.string().min(1),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/),
  defaultRegime: zAccountingRegime,
  fiscalYearEndMonth: z.number().int().min(1).max(12),
  taxSystemLabel: z.string().min(1),
  standardTaxRate: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  defaultLocale: z.string().min(2),
});
export type CountryFinancePreset = z.infer<typeof zCountryFinancePreset>;

export const COUNTRY_FINANCE_PRESETS: Readonly<Record<PresetCountryCode, CountryFinancePreset>> = {
  US: {
    countryCode: 'US',
    countryName: 'United States',
    defaultCurrency: 'USD',
    defaultRegime: 'us_gaap',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'Sales Tax',
    standardTaxRate: '0',
    defaultLocale: 'en-US',
  },
  GB: {
    countryCode: 'GB',
    countryName: 'United Kingdom',
    defaultCurrency: 'GBP',
    defaultRegime: 'uk_gaap',
    fiscalYearEndMonth: 3,
    taxSystemLabel: 'VAT',
    standardTaxRate: '20',
    defaultLocale: 'en-GB',
  },
  SG: {
    countryCode: 'SG',
    countryName: 'Singapore',
    defaultCurrency: 'SGD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'GST',
    standardTaxRate: '9',
    defaultLocale: 'en-SG',
  },
  AU: {
    countryCode: 'AU',
    countryName: 'Australia',
    defaultCurrency: 'AUD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 6,
    taxSystemLabel: 'GST',
    standardTaxRate: '10',
    defaultLocale: 'en-AU',
  },
  CA: {
    countryCode: 'CA',
    countryName: 'Canada',
    defaultCurrency: 'CAD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'GST / HST',
    standardTaxRate: '5',
    defaultLocale: 'en-CA',
  },
  DE: {
    countryCode: 'DE',
    countryName: 'Germany',
    defaultCurrency: 'EUR',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT (MwSt)',
    standardTaxRate: '19',
    defaultLocale: 'de-DE',
  },
  FR: {
    countryCode: 'FR',
    countryName: 'France',
    defaultCurrency: 'EUR',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT (TVA)',
    standardTaxRate: '20',
    defaultLocale: 'fr-FR',
  },
  NL: {
    countryCode: 'NL',
    countryName: 'Netherlands',
    defaultCurrency: 'EUR',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT (BTW)',
    standardTaxRate: '21',
    defaultLocale: 'nl-NL',
  },
  IE: {
    countryCode: 'IE',
    countryName: 'Ireland',
    defaultCurrency: 'EUR',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT',
    standardTaxRate: '23',
    defaultLocale: 'en-IE',
  },
  JP: {
    countryCode: 'JP',
    countryName: 'Japan',
    defaultCurrency: 'JPY',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 3,
    taxSystemLabel: 'Consumption Tax',
    standardTaxRate: '10',
    defaultLocale: 'ja-JP',
  },
  HK: {
    countryCode: 'HK',
    countryName: 'Hong Kong',
    defaultCurrency: 'HKD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'No VAT/GST',
    standardTaxRate: '0',
    defaultLocale: 'en-HK',
  },
  AE: {
    countryCode: 'AE',
    countryName: 'United Arab Emirates',
    defaultCurrency: 'AED',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT',
    standardTaxRate: '5',
    defaultLocale: 'en-AE',
  },
  NZ: {
    countryCode: 'NZ',
    countryName: 'New Zealand',
    defaultCurrency: 'NZD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 3,
    taxSystemLabel: 'GST',
    standardTaxRate: '15',
    defaultLocale: 'en-NZ',
  },
  KR: {
    countryCode: 'KR',
    countryName: 'South Korea',
    defaultCurrency: 'KRW',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT',
    standardTaxRate: '10',
    defaultLocale: 'ko-KR',
  },
  IN: {
    countryCode: 'IN',
    countryName: 'India',
    defaultCurrency: 'INR',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 3,
    taxSystemLabel: 'GST',
    standardTaxRate: '18',
    defaultLocale: 'en-IN',
  },
  VN: {
    countryCode: 'VN',
    countryName: 'Vietnam',
    defaultCurrency: 'VND',
    defaultRegime: 'tt133',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT (GTGT)',
    standardTaxRate: '10',
    defaultLocale: 'vi-VN',
  },
  XX: {
    countryCode: 'XX',
    countryName: 'Global',
    defaultCurrency: 'USD',
    defaultRegime: 'ifrs_sme',
    fiscalYearEndMonth: 12,
    taxSystemLabel: 'VAT / Sales Tax',
    standardTaxRate: '0',
    defaultLocale: 'en-US',
  },
};

/**
 * Resolves a country's default Finance preset case-insensitively.
 * Unknown, empty, or missing country codes fall back to the Global preset ('XX').
 */
export function getCountryFinancePreset(countryCode: string | null | undefined): CountryFinancePreset {
  if (typeof countryCode !== 'string') {
    return COUNTRY_FINANCE_PRESETS.XX;
  }
  const normalized = countryCode.trim().toUpperCase();
  if (Object.hasOwn(COUNTRY_FINANCE_PRESETS, normalized)) {
    return COUNTRY_FINANCE_PRESETS[normalized as PresetCountryCode];
  }
  return COUNTRY_FINANCE_PRESETS.XX;
}
