// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Hermes Android startup crash when Intl.supportedValuesOf is unavailable (#14112).
import { describe, expect, it, vi } from 'vitest';
import { resolveSupportedIsoCurrencies, zAdsCapRequest } from '../src/ads.ts';

describe('ads ISO currency guard for Hermes (#14112)', () => {
  it('validates ISO 4217 currency codes on Node.js', () => {
    expect(
      zAdsCapRequest.safeParse({ scope: 'org', period: 'daily', amount: '100000', currency: 'VND' }).success,
    ).toBe(true);
    expect(
      zAdsCapRequest.safeParse({ scope: 'org', period: 'monthly', amount: '250.50', currency: 'USD' }).success,
    ).toBe(true);
    expect(
      zAdsCapRequest.safeParse({ scope: 'org', period: 'daily', amount: '100000', currency: 'VDN' }).success,
    ).toBe(false);
  });

  it('returns null when Intl or Intl.supportedValuesOf is missing, empty, or throws', () => {
    expect(resolveSupportedIsoCurrencies(undefined)).toBeNull();
    expect(resolveSupportedIsoCurrencies(null)).toBeNull();
    expect(resolveSupportedIsoCurrencies({})).toBeNull();
    expect(resolveSupportedIsoCurrencies({ supportedValuesOf: undefined })).toBeNull();
    expect(
      resolveSupportedIsoCurrencies({
        supportedValuesOf: () => {
          throw new Error('unsupported');
        },
      }),
    ).toBeNull();
    expect(resolveSupportedIsoCurrencies({ supportedValuesOf: () => [] })).toBeNull();
    const custom = resolveSupportedIsoCurrencies({ supportedValuesOf: () => ['VND', 'USD'] });
    expect(custom?.has('VND')).toBe(true);
    expect(custom?.has('USD')).toBe(true);
    expect(custom?.has('VDN')).toBe(false);
  });

  it('loads ads.ts without throwing when Intl.supportedValuesOf is undefined', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(Intl, 'supportedValuesOf');
    Object.defineProperty(Intl, 'supportedValuesOf', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      vi.resetModules();
      const hermesAds = await import('../src/ads.ts');
      expect(
        hermesAds.zAdsCapRequest.safeParse({ scope: 'org', period: 'daily', amount: '100000', currency: 'VND' }).success,
      ).toBe(true);
      expect(
        hermesAds.zAdsCapRequest.safeParse({ scope: 'org', period: 'daily', amount: '100000', currency: 'vn' }).success,
      ).toBe(false);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(Intl, 'supportedValuesOf', originalDescriptor);
      } else {
        delete (Intl as { supportedValuesOf?: unknown }).supportedValuesOf;
      }
      vi.resetModules();
    }
  });
});
