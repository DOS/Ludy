// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode v1 Slice 1 (#11155): org locale defaults, domain/query detection, and selectable country/currency lists.
import { CURRENCY_MINOR_UNITS, type LocalizationPack } from '@ludy/kernel-contract';

export interface OrgLocaleDefaults {
  localizationPack: LocalizationPack;
  countryCode: string;
  baseCurrency: string;
}

export interface OrgCountryOption {
  code: string;
  labelEn: string;
  labelVi: string;
}

export const ORG_COUNTRIES: readonly OrgCountryOption[] = [
  { code: 'VN', labelEn: 'Vietnam (VN)', labelVi: 'Việt Nam (VN)' },
  { code: 'US', labelEn: 'United States (US)', labelVi: 'Hoa Kỳ (US)' },
  { code: 'GB', labelEn: 'United Kingdom (GB)', labelVi: 'Vương quốc Anh (GB)' },
  { code: 'SG', labelEn: 'Singapore (SG)', labelVi: 'Singapore (SG)' },
  { code: 'AU', labelEn: 'Australia (AU)', labelVi: 'Úc (AU)' },
  { code: 'CA', labelEn: 'Canada (CA)', labelVi: 'Canada (CA)' },
  { code: 'JP', labelEn: 'Japan (JP)', labelVi: 'Nhật Bản (JP)' },
  { code: 'KR', labelEn: 'South Korea (KR)', labelVi: 'Hàn Quốc (KR)' },
  { code: 'DE', labelEn: 'Germany (DE)', labelVi: 'Đức (DE)' },
  { code: 'FR', labelEn: 'France (FR)', labelVi: 'Pháp (FR)' },
  { code: 'NL', labelEn: 'Netherlands (NL)', labelVi: 'Hà Lan (NL)' },
  { code: 'TH', labelEn: 'Thailand (TH)', labelVi: 'Thái Lan (TH)' },
  { code: 'CN', labelEn: 'China (CN)', labelVi: 'Trung Quốc (CN)' },
  { code: 'KW', labelEn: 'Kuwait (KW)', labelVi: 'Kuwait (KW)' },
  { code: 'BH', labelEn: 'Bahrain (BH)', labelVi: 'Bahrain (BH)' },
];

export const ORG_BASE_CURRENCIES: readonly string[] = [
  'USD',
  'EUR',
  'GBP',
  'SGD',
  'AUD',
  'CAD',
  'JPY',
  'VND',
  'KRW',
  'CNY',
  'THB',
  'KWD',
  'BHD',
  'CLF',
].filter((code) => CURRENCY_MINOR_UNITS[code] !== undefined);

export function defaultLocaleForPack(pack: LocalizationPack): OrgLocaleDefaults {
  if (pack === 'global') {
    return { localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' };
  }
  return { localizationPack: 'vn', countryCode: 'VN', baseCurrency: 'VND' };
}

export function detectDefaultOrgLocale(hostname: string, search: string): OrgLocaleDefaults {
  const host = hostname.trim().toLowerCase();
  const params = new URLSearchParams(search);
  const regionParam = params.get('region')?.trim().toLowerCase();
  const isGlobalHost = host === 'app.ludy.so' || host === 'ludy.so' || host.endsWith('.ludy.so');
  if (isGlobalHost || regionParam === 'global') {
    return defaultLocaleForPack('global');
  }
  return defaultLocaleForPack('vn');
}

export function currentBrowserDefaultOrgLocale(): OrgLocaleDefaults {
  if (typeof window === 'undefined' || !window.location) {
    return defaultLocaleForPack('vn');
  }
  return detectDefaultOrgLocale(window.location.hostname, window.location.search);
}

export function countryLabel(code: string, locale: string): string {
  const normalized = code.toUpperCase();
  const found = ORG_COUNTRIES.find((c) => c.code === normalized);
  if (!found) return normalized;
  return locale.startsWith('vi') ? found.labelVi : found.labelEn;
}
