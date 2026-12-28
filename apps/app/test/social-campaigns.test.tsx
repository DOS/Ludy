// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified Multi-Channel Campaign Workspace helpers, compact layout (#13421),
// deterministic AI-off parity, Vietnamese/English i18n coverage, and Vy-only coworker rule (#12848, Wave I4).
import { readFileSync } from 'node:fs';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  MARKETING_CAMPAIGN_OCCASION_PRESETS,
  buildDeterministicCampaignKit,
  buildDeterministicCampaignRoiBrief,
  getMarketingCampaignPresetMeta,
  normalizeMarketingCampaignUtm,
  resolveScopedCampaignOutput,
  zMarketingCampaignKitDraftContent,
  type MarketingCampaignDetail,
  type MarketingCampaignRoi,
  type MarketingCampaignSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const apiState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string | undefined>;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to.replace('$slug', params?.slug ?? '');
    if (search) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(search)) {
        if (typeof v === 'string' && v.length > 0) sp.set(k, v);
      }
      const qs = sp.toString();
      if (qs) href = `${href}?${qs}`;
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.client = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => Promise.resolve(undefined),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: apiState.client,
    errorMessage: (err: unknown) => String(err),
  };
});

const {
  SocialCampaignsPage,
  applyPresetToForm,
  emptyCampaignForm,
  resolveCampaignWorkspaceView,
} = await import('../src/routes/social-campaigns.tsx');

function renderCampaignsPage(locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={apiState.client}>
        <SocialCampaignsPage />
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const SAMPLE_CAMPAIGN_ID = '01950000-0000-7000-8000-000000000101';

const SAMPLE_SUMMARY: MarketingCampaignSummary = {
  id: SAMPLE_CAMPAIGN_ID,
  name: 'Siêu hội 10/10 2026',
  occasionPreset: 'sale_10_10',
  utmCampaign: 'sale-10-10-2026',
  status: 'active',
  startsAt: '2026-10-01T00:00:00+07:00',
  endsAt: '2026-10-12T23:59:59+07:00',
  goalSummary: 'Tăng đơn xác nhận dịp 10/10',
  budgetAmount: '5000000',
  currency: 'VND',
  archivedAt: null,
  assetCounts: {
    socialPost: 1,
    emailCampaign: 1,
    adsCampaign: 0,
    landingPage: 1,
    campaignQr: 0,
    promoCode: 0,
    total: 3,
  },
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const SAMPLE_DETAIL: MarketingCampaignDetail = {
  ...SAMPLE_SUMMARY,
  items: [],
  checklist: [],
  warningCount: 0,
  unapprovedCount: 0,
  roi: {
    fromDay: '2026-10-01',
    toDay: '2026-10-12',
    crmAvailable: true,
    adsAvailable: true,
    emailAvailable: true,
    hasConnectedAds: false,
    qrScans: 12,
    leads: 5,
    bookings: 2,
    deals: 3,
    wonDeals: 2,
    confirmedOrders: 2,
    promoRedemptions: 1,
    emailRecipients: 80,
    emailOpens: 34,
    revenueByCurrency: [],
    adSpendByCurrency: [],
    roasByCurrency: [],
  },
};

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

  it('classifies campaign workspace view states cleanly without duplicate empty boxes (#13421)', () => {
    expect(
      resolveCampaignWorkspaceView({
        isPending: true,
        isError: false,
        itemCount: 0,
        hasActiveFilters: false,
        hasSelection: false,
      }),
    ).toBe('loading');
    expect(
      resolveCampaignWorkspaceView({
        isPending: false,
        isError: true,
        itemCount: 0,
        hasActiveFilters: false,
        hasSelection: false,
      }),
    ).toBe('error');
    expect(
      resolveCampaignWorkspaceView({
        isPending: false,
        isError: false,
        itemCount: 0,
        hasActiveFilters: false,
        hasSelection: false,
      }),
    ).toBe('unfiltered-empty');
    expect(
      resolveCampaignWorkspaceView({
        isPending: false,
        isError: false,
        itemCount: 0,
        hasActiveFilters: true,
        hasSelection: false,
      }),
    ).toBe('filtered-empty');
    expect(
      resolveCampaignWorkspaceView({
        isPending: false,
        isError: false,
        itemCount: 2,
        hasActiveFilters: false,
        hasSelection: true,
      }),
    ).toBe('workspace');
    // Retaining an active selection across filter edits keeps the workspace visible.
    expect(
      resolveCampaignWorkspaceView({
        isPending: false,
        isError: false,
        itemCount: 0,
        hasActiveFilters: true,
        hasSelection: true,
      }),
    ).toBe('workspace');
  });

  it('prefills and switches occasion presets in the campaign form while preserving manual edits (#13421)', () => {
    const initial = emptyCampaignForm();
    const first = applyPresetToForm(initial, 'sale_10_10', 'vi', 2026);
    expect(first.occasionPreset).toBe('sale_10_10');
    expect(first.name).toBe('Siêu hội 10/10 2026');
    expect(first.utmCampaign).toBe('sale-10-10-2026');
    expect(first.goalSummary.length).toBeGreaterThan(5);

    // Switching presets while untouched updates all auto-filled fields cleanly.
    const switched = applyPresetToForm(first, 'sale_11_11', 'vi', 2026);
    expect(switched.occasionPreset).toBe('sale_11_11');
    expect(switched.name).toBe('Siêu hội 11/11 2026');
    expect(switched.utmCampaign).toBe('sale-11-11-2026');

    // User-customized fields are preserved when picking another preset.
    const customized = { ...switched, name: 'Chiến dịch riêng của shop' };
    const afterCustom = applyPresetToForm(customized, 'tet', 'vi', 2026);
    expect(afterCustom.occasionPreset).toBe('tet');
    expect(afterCustom.name).toBe('Chiến dịch riêng của shop');
    expect(afterCustom.utmCampaign).toBe('tet-2026');

    // Clearing the preset keeps existing fields intact.
    const cleared = applyPresetToForm(afterCustom, '', 'vi', 2026);
    expect(cleared.occasionPreset).toBe('');
    expect(cleared.name).toBe('Chiến dịch riêng của shop');
  });

  it('renders one unified empty state with inline presets and compact toolbar when 0 campaigns exist (#13421)', () => {
    apiState.client.clear();
    apiState.client.setQueryData(['org', 'get'], { role: 'owner', slug: 'acme' });
    apiState.client.setQueryData(
      ['social', 'campaigns', 'list', { limit: 100, offset: 0 }],
      { items: [], activeCount: 0, totalCount: 0, hasMore: false },
    );

    const html = renderCampaignsPage('vi');
    expect(html).toContain('data-testid="campaigns-toolbar"');
    expect(html).toContain('0/100 hoạt động');
    expect(html).toContain('Báo cáo nguồn &amp; ROI');
    expect(html).toContain('data-testid="campaigns-empty-state"');
    expect(html).toContain('data-testid="campaigns-preset-bar"');
    expect(html).toContain('data-testid="campaign-preset-sale_10_10"');
    expect(html).toContain('data-testid="campaign-preset-product_launch"');
    // Zero competing right-hand placeholder or stacked filter box in empty state.
    expect(html).not.toContain('Chọn một chiến dịch để xem chi tiết');
    expect(html).not.toContain('data-testid="campaigns-filter-bar"');
    expect(html).not.toContain('data-testid="campaigns-preset-menu-trigger"');
    expect(html).not.toContain('Mẫu dịp bán hàng hằng tháng');
  });

  it('renders compact toolbar preset menu and inline horizontal filter bar with zero permanent preset banner when campaigns exist (#13421)', () => {
    apiState.client.clear();
    apiState.client.setQueryData(['org', 'get'], { role: 'owner', slug: 'acme' });
    apiState.client.setQueryData(
      ['social', 'campaigns', 'list', { limit: 100, offset: 0 }],
      { items: [SAMPLE_SUMMARY], activeCount: 1, totalCount: 1, hasMore: false },
    );
    apiState.client.setQueryData(
      ['social', 'campaigns', 'get', { id: SAMPLE_CAMPAIGN_ID }],
      { item: SAMPLE_DETAIL },
    );

    const html = renderCampaignsPage('vi');
    expect(html).toContain('data-testid="campaigns-toolbar"');
    expect(html).toContain('1/100 hoạt động');
    expect(html).toContain('data-testid="campaigns-preset-menu-trigger"');
    expect(html).toContain('Dùng mẫu dịp');
    expect(html).toContain('data-testid="campaigns-workspace"');
    expect(html).toContain('data-testid="campaigns-filter-bar"');
    expect(html).toContain('maxlength="120"');
    expect(html).toContain('aria-label="Tìm chiến dịch"');
    expect(html).toContain('aria-label="Trạng thái"');
    expect(html).toContain('data-testid="campaigns-list"');
    expect(html).toContain(`data-testid="campaign-card-${SAMPLE_CAMPAIGN_ID}"`);
    expect(html).toContain('data-testid="campaign-detail-header"');
    // Permanent top preset banner is eliminated from the populated view.
    expect(html).not.toContain('data-testid="campaigns-preset-bar"');
    expect(html).not.toContain('data-testid="campaigns-empty-state"');
    // Verify new i18n keys exist in both VI and EN catalogs.
    expect(viMessages.social.campaigns.activeQuotaShort).toBeTruthy();
    expect(en.social.campaigns.activeQuotaShort).toBeTruthy();
    expect(viMessages.social.campaigns.openAttributionShort).toBeTruthy();
    expect(en.social.campaigns.openAttributionShort).toBeTruthy();
    expect(viMessages.social.campaigns.presets.menuButton).toBeTruthy();
    expect(en.social.campaigns.presets.menuButton).toBeTruthy();
    expect(viMessages.social.campaigns.presets.quickPickLabel).toBeTruthy();
    expect(en.social.campaigns.presets.quickPickLabel).toBeTruthy();
    expect(viMessages.social.campaigns.filters.clearFilters).toBeTruthy();
    expect(en.social.campaigns.filters.clearFilters).toBeTruthy();
    expect(viMessages.social.campaigns.empty.viewArchived).toBeTruthy();
    expect(en.social.campaigns.empty.viewArchived).toBeTruthy();
  });
});
