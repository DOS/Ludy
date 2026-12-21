// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  ORG_BASE_CURRENCIES,
  ORG_COUNTRIES,
  countryLabel,
  defaultLocaleForPack,
  detectDefaultOrgLocale,
} from '../src/lib/org-locale.ts';

describe('org locale defaults and detection (#11155)', () => {
  it('pre-selects Global + US + USD on app.ludy.so and ludy.so domains', () => {
    expect(detectDefaultOrgLocale('app.ludy.so', '')).toEqual({
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
    expect(detectDefaultOrgLocale('ludy.so', '')).toEqual({
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
    expect(detectDefaultOrgLocale('beta.ludy.so', '')).toEqual({
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
  });

  it('pre-selects Global + US + USD when ?region=global is present on any host', () => {
    expect(detectDefaultOrgLocale('app.ludy.vn', '?region=global')).toEqual({
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
    expect(detectDefaultOrgLocale('localhost', '?foo=1&region=GLOBAL')).toEqual({
      localizationPack: 'global',
      countryCode: 'US',
      baseCurrency: 'USD',
    });
  });

  it('defaults to Vietnam + VN + VND on app.ludy.vn and localhost without region=global', () => {
    expect(detectDefaultOrgLocale('app.ludy.vn', '')).toEqual({
      localizationPack: 'vn',
      countryCode: 'VN',
      baseCurrency: 'VND',
    });
    expect(detectDefaultOrgLocale('localhost', '')).toEqual({
      localizationPack: 'vn',
      countryCode: 'VN',
      baseCurrency: 'VND',
    });
  });

  it('provides consistent pack defaults and supports USD, EUR, GBP, SGD, AUD, JPY, VND', () => {
    expect(defaultLocaleForPack('vn')).toEqual({ localizationPack: 'vn', countryCode: 'VN', baseCurrency: 'VND' });
    expect(defaultLocaleForPack('global')).toEqual({ localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' });
    for (const code of ['USD', 'EUR', 'GBP', 'SGD', 'AUD', 'JPY', 'VND']) {
      expect(ORG_BASE_CURRENCIES).toContain(code);
    }
    expect(ORG_COUNTRIES.some((c) => c.code === 'VN')).toBe(true);
    expect(ORG_COUNTRIES.some((c) => c.code === 'US')).toBe(true);
    expect(countryLabel('US', 'en')).toContain('United States');
    expect(countryLabel('VN', 'vi')).toContain('Việt Nam');
    expect(countryLabel('ZZ', 'en')).toBe('ZZ');
  });
});
