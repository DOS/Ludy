// SPDX-License-Identifier: AGPL-3.0-only
// Cross-package parity test keeping @ludy/kernel-contract campaign rules, @ludy/ad-platform writer capabilities,
// @ludy/mod-ads launch helpers, and @ludy/agent creative checks in lockstep across all writable ad platforms.
import { describe, expect, it } from 'vitest';
import {
  GOOGLE_BUDGET_CURRENCIES,
  GoogleAdWriter,
  META_BUDGET_CURRENCIES,
  MetaAdWriter,
  TIKTOK_BUDGET_CURRENCIES,
  TikTokAdWriter,
  XAdWriter,
  sandboxAdWriter,
} from '@ludy/ad-platform';
import { AdsCampaignWriter, type CampaignDraftPlan } from '@ludy/agent';
import {
  AD_PLATFORM_CAMPAIGN_RULES,
  ADS_CALLS_TO_ACTION,
  adProviderRequiresFacebookPage,
  normalizeAdCampaignProvider,
} from '@ludy/kernel-contract';
import { launchRequiresFacebookPage } from '@ludy/mod-ads';

const CONFIG = { baseURL: 'http://localhost:1/v1', apiKey: null, model: 'test' };
const BRIEF = 'Spring campaign at https://shop.example.com/offer';

function makeAgentPlan(over: Partial<CampaignDraftPlan> = {}): CampaignDraftPlan {
  return {
    name: 'Spring Sale',
    durationDays: 7,
    targeting: { locations: [{ country: 'VN', region: null }], ageMin: 18, ageMax: 34, gender: 'all', interests: [] },
    linkUrl: 'https://shop.example.com/offer',
    variants: [{ headline: 'Spring Sale Headline', primaryText: 'Short primary text for campaign.', callToAction: 'learn_more' }],
    ...over,
  };
}

describe('multi-platform campaign rule parity (W6d, #9085)', () => {
  it('matches @ludy/kernel-contract capabilities against every @ludy/ad-platform writer', () => {
    const writers = {
      sandbox_ads: sandboxAdWriter,
      meta_ads: new MetaAdWriter({ appSecret: '' }),
      google_ads: new GoogleAdWriter({ hubBacked: true }),
      tiktok_ads: new TikTokAdWriter({}),
      x_ads: new XAdWriter({ hubBacked: true }),
    } as const;

    // Google, TikTok, X and Sandbox writers match objectives, media support and currency lists identically.
    for (const platform of ['sandbox_ads', 'google_ads', 'tiktok_ads', 'x_ads'] as const) {
      const rule = AD_PLATFORM_CAMPAIGN_RULES[platform];
      const caps = writers[platform].capabilities;
      expect([...caps.objectives].sort(), `${platform} objectives`).toEqual([...rule.objectives].sort());
      expect(caps.media, `${platform} media`).toBe(rule.supportsMedia);
      if (caps.currencies === null) {
        expect(rule.currencies, `${platform} currencies`).toBeNull();
      } else {
        expect([...(rule.currencies ?? [])].sort(), `${platform} currencies`).toEqual([...caps.currencies].sort());
      }
    }

    // Meta builder drafts support W1 objectives while MetaAdWriter capabilities pin launch currencies and media.
    const metaRule = AD_PLATFORM_CAMPAIGN_RULES.meta_ads;
    expect(writers.meta_ads.capabilities.media).toBe(metaRule.supportsMedia);
    expect([...(metaRule.currencies ?? [])].sort()).toEqual([...META_BUDGET_CURRENCIES].sort());
    expect([...(AD_PLATFORM_CAMPAIGN_RULES.google_ads.currencies ?? [])].sort()).toEqual([...GOOGLE_BUDGET_CURRENCIES].sort());
    expect([...(AD_PLATFORM_CAMPAIGN_RULES.tiktok_ads.currencies ?? [])].sort()).toEqual([...TIKTOK_BUDGET_CURRENCIES].sort());
  });

  it('keeps Facebook Page requirements consistent across @ludy/kernel-contract and @ludy/mod-ads', () => {
    for (const [provider, expected] of [
      ['meta_ads', true],
      ['metawrite_ads', true],
      ['sandbox_ads', true],
      ['sandboxwrite_ads', true],
      ['google_ads', false],
      ['googlewrite_ads', false],
      ['tiktok_ads', false],
      ['tiktokwrite_ads', false],
      ['x_ads', false],
      ['xwrite_ads', false],
    ] as const) {
      expect(adProviderRequiresFacebookPage(provider), provider).toBe(expected);
      expect(launchRequiresFacebookPage(provider), provider).toBe(expected);
      expect(AD_PLATFORM_CAMPAIGN_RULES[normalizeAdCampaignProvider(provider)].requiresFacebookPage).toBe(expected);
    }
  });

  it('keeps @ludy/agent deterministic checks aligned with AD_PLATFORM_CAMPAIGN_RULES (objectives & CTAs)', async () => {
    for (const platform of ['sandbox_ads', 'meta_ads', 'google_ads', 'tiktok_ads', 'x_ads'] as const) {
      const rule = AD_PLATFORM_CAMPAIGN_RULES[platform];
      const allObjectives = ['traffic', 'engagement', 'messenger'] as const;
      for (const objective of allObjectives) {
        const writer = new AdsCampaignWriter(CONFIG, async () => ({
          output: makeAgentPlan({
            variants: [{ headline: 'Ok', primaryText: 'Ok', callToAction: rule.callsToAction[0] ?? 'learn_more' }],
          }),
        }));
        const res = await writer.draft({ objective, brief: BRIEF, language: 'en', provider: platform });
        if (rule.objectives.includes(objective)) {
          expect(res.kind, `${platform}:${objective}`).toBe('draft');
        } else {
          expect(res, `${platform}:${objective}`).toEqual({ kind: 'none', code: 'INVALID' });
        }
      }
      for (const cta of ADS_CALLS_TO_ACTION) {
        const writer = new AdsCampaignWriter(CONFIG, async () => ({
          output: makeAgentPlan({
            variants: [{ headline: 'Ok', primaryText: 'Ok', callToAction: cta }],
          }),
        }));
        const res = await writer.draft({ objective: 'traffic', brief: BRIEF, language: 'en', provider: platform });
        if (rule.callsToAction.includes(cta)) {
          expect(res.kind, `${platform}:${cta}`).toBe('draft');
        } else {
          expect(res, `${platform}:${cta}`).toEqual({ kind: 'none', code: 'INVALID' });
        }
      }
    }
  });
});
