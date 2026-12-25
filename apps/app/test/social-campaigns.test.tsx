// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified Multi-Channel Campaign Workspace helpers, deterministic AI-off parity,
// Vietnamese/English i18n coverage, and Vy-only coworker rule (#12848, Wave I4).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MARKETING_CAMPAIGN_OCCASION_PRESETS,
  buildDeterministicCampaignKit,
  buildDeterministicCampaignRoiBrief,
  getMarketingCampaignPresetMeta,
  normalizeMarketingCampaignUtm,
  resolveScopedCampaignOutput,
  zMarketingCampaignKitDraftContent,
  type MarketingCampaignRoi,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

describe('Unified Multi-Channel Campaign Workspace helpers and compliance (#12848)', () => {
  it('normalizes Vietnamese campaign names to canonical lowercase utm_campaign slugs', () => {
    expect(normalizeMarketingCampaignUtm('Sale Ngày Đôi 10/10 - Đợt 1')).toBe('sale-ngay-doi-10-10-dot-1');
    expect(normalizeMarketingCampaignUtm('Tết Nguyên Đán 2027!')).toBe('tet-nguyen-dan-2027');
    expect(normalizeMarketingCampaignUtm('   !!!   ')).toBeNull();
  });

  it('defines metadata for every Vietnamese monthly occasion preset', () => {
    for (const preset of MARKETING_CAMPAIGN_OCCASION_PRESETS) {
      const meta = getMarketingCampaignPresetMeta(preset.id);
      expect(meta.labelVi.length).toBeGreaterThan(2);
      expect(meta.labelEn.length).toBeGreaterThan(2);
      expect(meta.utmPrefix).toMatch(/^[a-z0-9-]+$/);
      expect(meta.promoPrefix).toMatch(/^[A-Z0-9]+$/);
    }
  });

  it('builds complete deterministic starter campaign kits in VI and EN within contract schema bounds', () => {
    const schema = zMarketingCampaignKitDraftContent.omit({ tainted: true });
    const viKit = buildDeterministicCampaignKit({
      campaignName: 'Sale 10.10 2027',
      utmCampaign: 'sale-10-10-2027',
      occasionPreset: 'sale_10_10',
      offerHint: 'Giảm 15% toàn bộ gói dịch vụ',
      language: 'vi',
    });
    expect(() => schema.parse(viKit)).not.toThrow();
    expect(viKit.landingPage.title).toContain('Sale 10.10 2027');
    expect(viKit.socialPosts).toHaveLength(3);
    expect(viKit.email.subject).toContain('Sale 10.10 2027');
    expect(viKit.promoSuggestion.suggestedCode).toMatch(/^[A-Z0-9]+$/);

    const enKit = buildDeterministicCampaignKit({
      campaignName: '11.11 Sale 2027',
      utmCampaign: 'sale-11-11-2027',
      occasionPreset: 'sale_11_11',
      language: 'en',
    });
    expect(() => schema.parse(enKit)).not.toThrow();
    expect(enKit.landingPage.ctaLabel.length).toBeGreaterThan(3);
    expect(enKit.socialPosts).toHaveLength(3);
    expect(enKit.email.name).toContain('11.11 Sale 2027');

    // Max-length inputs (name 160, goalSummary 500, offerHint 300) must clamp cleanly to schema bounds.
    const maxVi = buildDeterministicCampaignKit({
      campaignName: 'A'.repeat(160),
      utmCampaign: 'sale-max-length',
      occasionPreset: 'tet',
      goalSummary: 'B'.repeat(500),
      offerHint: 'C'.repeat(300),
      language: 'vi',
    });
    expect(() => schema.parse(maxVi)).not.toThrow();
    const maxEn = buildDeterministicCampaignKit({
      campaignName: 'A'.repeat(160),
      utmCampaign: 'sale-max-length',
      occasionPreset: 'tet',
      goalSummary: 'B'.repeat(500),
      offerHint: 'C'.repeat(300),
      language: 'en',
    });
    expect(() => schema.parse(maxEn)).not.toThrow();
  });

  it('builds currency-safe deterministic ROI briefs without ever summing distinct currencies', () => {
    const roi: MarketingCampaignRoi = {
      fromDay: '2027-10-01',
      toDay: '2027-10-15',
      crmAvailable: true,
      adsAvailable: true,
      emailAvailable: true,
      hasConnectedAds: true,
      qrScans: 42,
      leads: 18,
      bookings: 6,
      deals: 10,
      wonDeals: 5,
      confirmedOrders: 7,
      promoRedemptions: 4,
      emailRecipients: 320,
      emailOpens: 112,
      revenueByCurrency: [
        { currency: 'USD', amount: '250.00', count: 2 },
        { currency: 'VND', amount: '12500000', count: 5 },
      ],
      adSpendByCurrency: [
        { currency: 'USD', amount: '50.00', count: 1 },
        { currency: 'VND', amount: '2500000', count: 1 },
      ],
      roasByCurrency: [
        { currency: 'USD', spend: '50.00', revenue: '250.00', roas: '5.00' },
        { currency: 'VND', spend: '2500000', revenue: '12500000', roas: '5.00' },
      ],
    };
    const brief = buildDeterministicCampaignRoiBrief({
      campaignName: 'Sale 10.10',
      utmCampaign: 'sale_10_10_2027',
      roi,
      warningCount: 1,
      language: 'vi',
    });
    expect(brief.summary).toContain('250.00 USD');
    expect(brief.summary).toContain('12500000 VND');
    expect(brief.takeaways.join(' ')).toContain('5.00x (USD)');
    expect(brief.takeaways.join(' ')).toContain('5.00x (VND)');
    expect(brief.takeaways.length).toBeLessThanOrEqual(4);
  });

  it('defines complete Vietnamese and English i18n keys and enforces the Vy-only chat rule (#1210)', () => {
    expect(viMessages.nav.engageSidebar.socialCampaigns).toBeTruthy();
    expect(en.nav.engageSidebar.socialCampaigns).toBeTruthy();
    expect(viMessages.nav.socialCampaigns).toBeTruthy();
    expect(en.nav.socialCampaigns).toBeTruthy();
    expect(viMessages.aiMeter.features.social_marketing_campaign_kit_draft).toBeTruthy();
    expect(en.aiMeter.features.social_marketing_campaign_kit_draft).toBeTruthy();
    expect(viMessages.aiMeter.features.social_marketing_campaign_roi_brief).toBeTruthy();
    expect(en.aiMeter.features.social_marketing_campaign_roi_brief).toBeTruthy();
    expect(viMessages.social.campaigns.pageTitle).toBeTruthy();
    expect(en.social.campaigns.pageTitle).toBeTruthy();
    expect(viMessages.kernelErrors.codes.CAMPAIGN_UTM_TAKEN).toBeTruthy();
    expect(en.kernelErrors.codes.CAMPAIGN_UTM_TAKEN).toBeTruthy();
    expect(viMessages.kernelErrors.codes.CAMPAIGN_NOT_FOUND).toBeTruthy();
    expect(en.kernelErrors.codes.CAMPAIGN_NOT_FOUND).toBeTruthy();
    expect(viMessages.kernelErrors.codes.CRM_RANGE_INVALID).toBeTruthy();
    expect(en.kernelErrors.codes.CRM_RANGE_INVALID).toBeTruthy();
    expect(en.errors.CAMPAIGN_NOT_FOUND).toBeTruthy();

    // Vy-only chat rule (#1210 / DESIGN.md 1.1): zero "Hỏi Uy" / "Ask Uy" buttons or drawers.
    const routeSource = readFileSync(new URL('../src/routes/social-campaigns.tsx', import.meta.url), 'utf8');
    expect(routeSource).toContain('CoworkerAttribution');
    expect(routeSource).toContain('ProposalSurface');
    expect(routeSource).toContain('resolveScopedCampaignOutput');
    expect(routeSource).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    expect(routeSource).not.toContain('\u2014');
    expect(JSON.stringify(viMessages.social.campaigns)).not.toMatch(/Hỏi\s+\{marketing\}|Hỏi\s+Uy/i);
    expect(JSON.stringify(en.social.campaigns)).not.toMatch(/Ask\s+\{marketing\}|Ask\s+Uy/i);
  });

  it('scopes AI starter kit and ROI brief outputs strictly to the active campaign ID on archive or filter changes', () => {
    const campaignA = '01950000-0000-7000-8000-00000000000a';
    const campaignB = '01950000-0000-7000-8000-00000000000b';
    const kitForA = { campaignId: campaignA, state: 'ok', summary: 'Kit A' };
    expect(resolveScopedCampaignOutput(campaignA, kitForA)).toBe(kitForA);
    // Switching, filtering, or archiving campaign A so campaign B becomes active hides A's outputs.
    expect(resolveScopedCampaignOutput(campaignB, kitForA)).toBeNull();
    expect(resolveScopedCampaignOutput(null, kitForA)).toBeNull();
    expect(resolveScopedCampaignOutput(campaignA, null)).toBeNull();
  });
});
