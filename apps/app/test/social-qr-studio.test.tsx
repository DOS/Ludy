// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Offline-to-Online Campaign QR Studio helpers, local QR SVG/PNG rendering,
// printable A6/table-tent HTML sanitization, i18n coverage, and Vy-only coworker rule (#12630, Wave H4).
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDeterministicCampaignQrCopy,
  normalizeCampaignQrUtm,
  type CampaignQrSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  buildCampaignQrCardPrintHtml,
  buildCampaignQrPngBytes,
  buildCampaignQrSvgMarkup,
  campaignQrPublicUrl,
  openCampaignQrPrintHtml,
  summarizeCampaignQrTotals,
} from '../src/lib/social-campaign-qr.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Campaign QR Studio helpers and printable cards (#12630)', () => {
  it('builds canonical /q/<code> public URLs and strips unsafe characters', () => {
    expect(campaignQrPublicUrl('AbC12345', 'https://app.ludy.vn/')).toBe('https://app.ludy.vn/q/AbC12345');
    expect(campaignQrPublicUrl('AbC-123_45?x=1', 'https://app.ludy.vn')).toBe('https://app.ludy.vn/q/AbC12345x1');
  });

  it('normalizes Vietnamese campaign names to safe lowercase utm_campaign slugs', () => {
    expect(normalizeCampaignQrUtm('Standee Quầy Khai Trương Đợt 1')).toBe('standee-quay-khai-truong-dot-1');
    expect(normalizeCampaignQrUtm('   !!!   ')).toBeNull();
  });

  it('renders local QR SVG and PNG with zero third-party URLs', () => {
    const url = 'https://app.ludy.vn/q/QrTest1234';
    const svg = buildCampaignQrSvgMarkup(url, 512);
    expect(svg).toBeTruthy();
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="512" height="512"');
    expect(svg).not.toContain('chart.googleapis.com');
    expect(svg).not.toContain('qrserver.com');
    expect(svg).not.toContain('<script');

    const png = buildCampaignQrPngBytes(url, 6);
    expect(png).not.toBeNull();
    // Standard PNG magic header: 89 50 4E 47 0D 0A 1A 0A
    expect(Array.from(png!.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('generates CSP-safe escaped printable HTML for A6 and table-tent cards with zero inline styles, scripts, or cross-origin links', () => {
    const a6 = buildCampaignQrCardPrintHtml({
      brandName: 'Tiệm Bánh <script>alert(1)</script>',
      campaignName: 'Thẻ cảm ơn Tết',
      placementLabel: 'Thẻ cảm ơn trong hộp hàng',
      headline: 'Cảm ơn "bạn" đã đặt hàng!',
      ctaText: 'Quét mã <b>ngay</b>',
      publicUrl: 'https://app.ludy.vn/q/PackQr2026#secret-should-strip',
      format: 'a6',
      locale: 'vi',
      origin: 'https://app.ludy.vn',
      stylesheetHrefs: ['/assets/index.css', 'https://evil.example/inject.css'],
    });
    expect(a6).toContain('campaign-qr-sheet-a6');
    expect(a6).toContain('campaign-qr-print-tip');
    expect(a6).toContain('<link rel="stylesheet" href="https://app.ludy.vn/assets/index.css" />');
    expect(a6).not.toContain('evil.example');
    expect(a6).not.toMatch(/<style\b/i);
    expect(a6).not.toMatch(/\bstyle=/i);
    expect(a6).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(a6).toContain('&quot;bạn&quot;');
    expect(a6).toContain('&lt;b&gt;ngay&lt;/b&gt;');
    expect(a6).not.toContain('<script');
    expect(a6).not.toContain('secret-should-strip');
    expect(a6).toContain('https://app.ludy.vn/q/PackQr2026');

    const tent = buildCampaignQrCardPrintHtml({
      brandName: 'Acme Coffee',
      campaignName: 'Counter Standee',
      placementLabel: 'Counter standee',
      headline: 'Scan at the counter for offers',
      ctaText: 'Open phone camera to scan',
      publicUrl: 'https://app.ludy.vn/q/TentQr2026',
      format: 'table_tent',
      locale: 'en',
      origin: 'https://app.ludy.vn',
      stylesheetHrefs: ['/assets/index.css'],
    });
    expect(tent).toContain('campaign-qr-sheet-table-tent');
    expect(tent).toContain('Fold along this line for counter table-tent');
    expect(tent).not.toMatch(/<style\b/i);
    expect(tent).not.toMatch(/\bstyle=/i);
    expect(tent).not.toContain('<script');
  });

  it('provides deterministic AI-off print copy across all placements', () => {
    expect(
      buildDeterministicCampaignQrCopy({ placement: 'counter_standee', targetKind: 'landing_page', language: 'vi' })
        .headline.length,
    ).toBeGreaterThan(5);
    expect(
      buildDeterministicCampaignQrCopy({ placement: 'packaging_card', targetKind: 'feedback', language: 'en' })
        .ctaText.length,
    ).toBeGreaterThan(5);
  });

  it('defines complete Vietnamese and English i18n keys and keeps zero coworker chat buttons', () => {
    expect(viMessages.nav.engageSidebar.socialQrStudio).toBeTruthy();
    expect(en.nav.engageSidebar.socialQrStudio).toBeTruthy();
    expect(viMessages.nav.socialQrStudio).toBeTruthy();
    expect(en.nav.socialQrStudio).toBeTruthy();
    expect(viMessages.aiMeter.features.social_campaign_qr_copy_draft).toBeTruthy();
    expect(en.aiMeter.features.social_campaign_qr_copy_draft).toBeTruthy();
    expect(viMessages.reports.attribution.offlineQr.title).toBeTruthy();
    expect(en.reports.attribution.offlineQr.title).toBeTruthy();
    expect(viMessages.social.qrStudio.pageTitle).toBeTruthy();
    expect(en.social.qrStudio.pageTitle).toBeTruthy();

    // Vy-only chat rule: zero "Hỏi Uy" or "Ask Uy" buttons in QR Studio UI.
    const routeSource = readFileSync(new URL('../src/routes/social-qr-studio.tsx', import.meta.url), 'utf8');
    expect(routeSource).not.toMatch(/Hỏi\s+Uy|Ask\s+Uy/i);
    expect(JSON.stringify(viMessages.social.qrStudio)).not.toMatch(/Hỏi\s+\{marketing\}|Hỏi\s+Uy/i);
    expect(JSON.stringify(en.social.qrStudio)).not.toMatch(/Ask\s+\{marketing\}|Ask\s+Uy/i);
  });

  it('opens printable HTML safely without noopener-returning-null bug and handles popup blocking', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:ludy-qr-print');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const replace = vi.fn();
    const fakeWin = { opener: {} as unknown, location: { replace } };
    const setTimeoutSpy = vi.fn();
    const openSuccess = vi.fn().mockReturnValue(fakeWin);
    vi.stubGlobal('window', { open: openSuccess, setTimeout: setTimeoutSpy });

    expect(openCampaignQrPrintHtml('<html><body>QR</body></html>')).toBe(true);
    expect(openSuccess).toHaveBeenCalledWith('', '_blank');
    expect(fakeWin.opener).toBeNull();
    expect(replace).toHaveBeenCalledWith('blob:ludy-qr-print');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

    // Blocked popup returns false and immediately revokes blob URL.
    const openBlocked = vi.fn().mockReturnValue(null);
    vi.stubGlobal('window', { open: openBlocked, setTimeout: setTimeoutSpy });
    expect(openCampaignQrPrintHtml('<html><body>QR</body></html>')).toBe(false);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:ludy-qr-print');
    expect(createObjectURL).toHaveBeenCalledTimes(2);
  });

  it('sums scans per QR code while deduplicating attributed leads, won deals, and revenue across codes sharing utmCampaign', () => {
    const base: CampaignQrSummary = {
      id: '11111111-1111-4111-8111-111111111111',
      code: 'QrOne1234',
      name: 'Standee Quầy',
      placement: 'counter_standee',
      targetKind: 'landing_page',
      targetSlug: 'tet-2027',
      targetPath: '/p/tet-2027',
      publicPath: '/q/QrOne1234',
      utmCampaign: 'tet-2027',
      headline: 'Quét mã',
      ctaText: 'Xem ngay',
      status: 'active',
      archivedAt: null,
      totalScans: 40,
      scans30d: 15,
      leadsCount: 6,
      wonDealsCount: 2,
      revenueByCurrency: [{ currency: 'VND', revenue: '3000000', wonDeals: 2 }],
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
    };
    const siblingSameUtm: CampaignQrSummary = {
      ...base,
      id: '22222222-2222-4222-8222-222222222222',
      code: 'QrTwo5678',
      name: 'Thẻ Hộp Hàng',
      placement: 'packaging_card',
      publicPath: '/q/QrTwo5678',
      totalScans: 25,
      scans30d: 10,
    };
    const distinctUtm: CampaignQrSummary = {
      ...base,
      id: '33333333-3333-4333-8333-333333333333',
      code: 'QrThr9012',
      utmCampaign: 'su-kien-t12',
      totalScans: 12,
      scans30d: 12,
      leadsCount: 3,
      wonDealsCount: 1,
      revenueByCurrency: [{ currency: 'VND', revenue: '1500000', wonDeals: 1 }],
    };

    const summary = summarizeCampaignQrTotals([base, siblingSameUtm, distinctUtm]);
    expect(summary.totalScans).toBe(77);
    expect(summary.scans30d).toBe(37);
    expect(summary.leads).toBe(9);
    expect(summary.wonDeals).toBe(3);
    expect(summary.revenueCurrencies).toEqual([['VND', '4500000']]);
  });
});
