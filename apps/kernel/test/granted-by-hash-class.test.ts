// SPDX-License-Identifier: AGPL-3.0-only
// The keyed hash of who granted a connection carries one data class in the kernel manifest and in the Ads manifest (#2355).
import { describe, expect, it } from 'vitest';
import { kernelManifest } from '@ludy/kernel';
import { adsManifest } from '@ludy/mod-ads';

describe('granted_by_hash data class', () => {
  it('is the same in the kernel and the Ads manifests', () => {
    const kernel = (kernelManifest.tables.ludy_kernel.channel_connection as Record<string, string>).granted_by_hash;
    const ads = (adsManifest.tables.ludy_ads.ad_account as Record<string, string>).granted_by_hash;
    expect(kernel).toBe('pii');
    expect(kernel).toBe(ads);
  });
});
