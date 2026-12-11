// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { isProviderSharedApp, launchRequiresFacebookPage } from '../src/index.ts';

describe('per-provider shared-app resolution (isProviderSharedApp)', () => {
  it('treats omitted or boolean true as Meta-only so non-Meta read connections are never disconnected', () => {
    for (const option of [undefined, true] as const) {
      expect(isProviderSharedApp(option, 'metawrite_ads')).toBe(true);
      expect(isProviderSharedApp(option, 'sandboxwrite_ads')).toBe(false);
      expect(isProviderSharedApp(option, 'googlewrite_ads')).toBe(false);
      expect(isProviderSharedApp(option, 'tiktokwrite_ads')).toBe(false);
      expect(isProviderSharedApp(option, 'xwrite_ads')).toBe(false);
    }
  });

  it('treats boolean false as non-shared for every provider', () => {
    for (const provider of ['metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads']) {
      expect(isProviderSharedApp(false, provider)).toBe(false);
    }
  });

  it('honors per-provider shared-app flags independently and never marks sandbox as shared', () => {
    const metaOnly = { metawrite_ads: true, googlewrite_ads: false, tiktokwrite_ads: false, xwrite_ads: false };
    expect(isProviderSharedApp(metaOnly, 'metawrite_ads')).toBe(true);
    expect(isProviderSharedApp(metaOnly, 'googlewrite_ads')).toBe(false);
    expect(isProviderSharedApp(metaOnly, 'tiktokwrite_ads')).toBe(false);
    expect(isProviderSharedApp(metaOnly, 'xwrite_ads')).toBe(false);

    const googleOnly = { metawrite_ads: false, googlewrite_ads: true, sandboxwrite_ads: true };
    expect(isProviderSharedApp(googleOnly, 'metawrite_ads')).toBe(false);
    expect(isProviderSharedApp(googleOnly, 'googlewrite_ads')).toBe(true);
    expect(isProviderSharedApp(googleOnly, 'sandboxwrite_ads')).toBe(false);
    expect(isProviderSharedApp(googleOnly, 'tiktokwrite_ads')).toBe(false);
    expect(isProviderSharedApp(googleOnly, 'xwrite_ads')).toBe(false);
  });
});

describe('Facebook Page requirement by write provider (launchRequiresFacebookPage)', () => {
  it('requires a Facebook Page for Meta and sandbox, and not for Google, TikTok, or X', () => {
    expect(launchRequiresFacebookPage('metawrite_ads')).toBe(true);
    expect(launchRequiresFacebookPage('sandboxwrite_ads')).toBe(true);
    expect(launchRequiresFacebookPage('googlewrite_ads')).toBe(false);
    expect(launchRequiresFacebookPage('tiktokwrite_ads')).toBe(false);
    expect(launchRequiresFacebookPage('xwrite_ads')).toBe(false);
  });
});
