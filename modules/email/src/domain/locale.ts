// SPDX-License-Identifier: AGPL-3.0-only
// Global Mode email compliance and URL defaults (#11195):
// - Decree 91/2020 [QC] subject prefix defaults on for 'vn' orgs and off for 'global' orgs (admins may toggle either way).
// - Fallback public URLs resolve to https://ludy.so for 'global' orgs, https://ludy.vn for 'vn' orgs, or a custom self-hosted PUBLIC_URL.
import type { EmailTemplateLocale, LocalizationPack } from '@ludy/kernel-contract';

export const DEFAULT_VN_PUBLIC_URL = 'https://ludy.vn';
export const DEFAULT_GLOBAL_PUBLIC_URL = 'https://ludy.so';

const COUNTRY_NAME_EN: Readonly<Record<string, string>> = {
  VN: 'Vietnam',
  US: 'United States',
  GB: 'United Kingdom',
  SG: 'Singapore',
  AU: 'Australia',
  CA: 'Canada',
  JP: 'Japan',
  KR: 'South Korea',
  DE: 'Germany',
  FR: 'France',
  NL: 'Netherlands',
  TH: 'Thailand',
  CN: 'China',
  KW: 'Kuwait',
  BH: 'Bahrain',
};

const COUNTRY_NAME_VI: Readonly<Record<string, string>> = {
  VN: 'Việt Nam',
  US: 'Hoa Kỳ',
  GB: 'Vương quốc Anh',
  SG: 'Singapore',
  AU: 'Úc',
  CA: 'Canada',
  JP: 'Nhật Bản',
  KR: 'Hàn Quốc',
  DE: 'Đức',
  FR: 'Pháp',
  NL: 'Hà Lan',
  TH: 'Thái Lan',
  CN: 'Trung Quốc',
  KW: 'Kuwait',
  BH: 'Bahrain',
};

export function normalizeLocalizationPack(raw: string | null | undefined): LocalizationPack {
  return raw === 'global' ? 'global' : 'vn';
}

export function defaultQcLabelForPack(pack: LocalizationPack | null | undefined): boolean {
  return pack !== 'global';
}

export function defaultPublicUrlForPack(pack: LocalizationPack | null | undefined): string {
  return pack === 'global' ? DEFAULT_GLOBAL_PUBLIC_URL : DEFAULT_VN_PUBLIC_URL;
}

export function trimTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

function isLocalPublicUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    const h = hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

function isLudyBrandPublicUrl(raw: string): boolean {
  try {
    const { hostname } = new URL(raw);
    const h = hostname.toLowerCase();
    return h === 'ludy.vn' || h.endsWith('.ludy.vn') || h === 'ludy.so' || h.endsWith('.ludy.so');
  } catch {
    return false;
  }
}

function adaptLudyBrandUrlForPack(raw: string, pack: LocalizationPack): string {
  try {
    const parsed = new URL(raw);
    const h = parsed.hostname.toLowerCase();
    if (pack === 'global') {
      if (h === 'ludy.vn') {
        parsed.hostname = 'ludy.so';
      } else if (h.endsWith('.ludy.vn')) {
        parsed.hostname = `${h.slice(0, -'.ludy.vn'.length)}.ludy.so`;
      }
    } else if (h === 'ludy.so') {
      parsed.hostname = 'ludy.vn';
    } else if (h.endsWith('.ludy.so')) {
      parsed.hostname = `${h.slice(0, -'.ludy.so'.length)}.ludy.vn`;
    }
    return trimTrailingSlashes(parsed.toString());
  } catch {
    return defaultPublicUrlForPack(pack);
  }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function resolveEmailDefaultPublicUrl(options?: {
  explicitPublicUrl?: string | null | undefined;
  configuredPublicUrl?: string | null | undefined;
  localizationPack?: LocalizationPack | null | undefined;
}): string {
  const explicit = options?.explicitPublicUrl?.trim();
  if (explicit && isValidHttpUrl(explicit) && !isLocalPublicUrl(explicit)) {
    if (options?.localizationPack && isLudyBrandPublicUrl(explicit)) {
      return adaptLudyBrandUrlForPack(explicit, options.localizationPack);
    }
    return trimTrailingSlashes(explicit);
  }

  const configured = options?.configuredPublicUrl?.trim();
  if (configured && isValidHttpUrl(configured) && !isLocalPublicUrl(configured) && !isLudyBrandPublicUrl(configured)) {
    return trimTrailingSlashes(configured);
  }

  return defaultPublicUrlForPack(options?.localizationPack);
}

export function defaultLegalAddressForPack(
  pack: LocalizationPack | null | undefined,
  locale: EmailTemplateLocale,
  countryCode?: string | null | undefined,
): string {
  const normalizedCountry = countryCode?.trim().toUpperCase();
  if (normalizedCountry) {
    const mapped = locale === 'vi' ? COUNTRY_NAME_VI[normalizedCountry] : COUNTRY_NAME_EN[normalizedCountry];
    if (mapped) return mapped;
    if (pack === 'global') return normalizedCountry;
  }
  if (pack === 'global') {
    return locale === 'vi' ? 'Quốc tế' : 'International';
  }
  return locale === 'vi' ? 'Việt Nam' : 'Vietnam';
}
