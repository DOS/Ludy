// SPDX-License-Identifier: AGPL-3.0-only
// The keyed hash of who granted a connection carries one data class in the kernel manifest and in the Ads manifest (#2355).
import { describe, expect, it } from 'vitest';
import { kernelManifest } from '@ludy/kernel';
import { adsManifest } from '@ludy/mod-ads';

describe('granted_by_hash data class', () => {
  it('is the same in the kernel and the Ads manifests', () => {
    const kernel = (kernelManifest.tables.ludy_kernel.channel_connection as Record<string, string>).granted_by_hash;
    const ads = (adsManifest.tables.ludy_ads.ad_account as Record<string, string>).granted_by_hash;
    // The stricter class: a keyed hash of who granted a connection is never copied into search, logs, exports or prompts.
    expect(kernel).toBe('sensitive');
    expect(kernel).toBe(ads);
    expect((adsManifest.tables.ludy_ads.ad_account as Record<string, string>).write_granted_by_hash).toBe('sensitive');
  });
});
