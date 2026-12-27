// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Cross-Channel Attribution contract helpers (#12390, Wave F4):
// - UTM parameter sanitization (length cap, control/HTML stripping, referrer host normalization).
// - URL query & Referer extraction, merge precedence, and PostgreSQL GUC JSON serialization.
// - Formula-safe CSV export neutralizing Excel/Sheets formula prefixes and separating multi-currency rows.
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION_UTM_MAX,
  buildAttributionReportCsv,
  extractUtmFromUrl,
  mergePublicUtm,
  sanitizePublicUtmPayload,
  sanitizeReferrerHost,
  sanitizeUtmValue,
  serializePublicUtmGuc,
  zAttributionRecordInput,
  zBookingRequest,
  type AttributionReport,
} from '../src/index.ts';

describe('CRM attribution UTM sanitization (#12390)', () => {
  it('strips control characters, HTML tags, collapses whitespace, and caps tokens at 120 chars', () => {
    expect(sanitizeUtmValue('  <b>facebook</b>\r\n\tads  ')).toBe('facebook ads');
    expect(sanitizeUtmValue('\u0000\u001f')).toBeNull();
    expect(sanitizeUtmValue('   ')).toBeNull();
    const longVal = 'a'.repeat(ATTRIBUTION_UTM_MAX + 50);
    expect(sanitizeUtmValue(longVal)?.length).toBe(ATTRIBUTION_UTM_MAX);
  });

  it('normalizes referrer host to bare hostname only (stripping path, query, credentials, and fragments)', () => {
    expect(sanitizeReferrerHost('https://user:pass@L.Facebook.COM:443/path?secret=token#frag')).toBe('l.facebook.com');
    expect(sanitizeReferrerHost('google.com.vn/search?q=pii')).toBe('google.com.vn');
    expect(sanitizeReferrerHost('javascript:alert(1)')).toBeNull();
    expect(sanitizeReferrerHost('data:text/html,hi')).toBeNull();
    expect(sanitizeReferrerHost('not a host!')).toBeNull();
    expect(sanitizeReferrerHost('bareword')).toBeNull();
  });

  it('extracts UTMs from URL query parameters, ignores same-origin Referer, and accepts snake_case & camelCase payloads', () => {
    const fromUrl = extractUtmFromUrl(
      'https://ludy.vn/b/shop-hoa?utm_source=zalo&utm_medium=oa&utm_campaign=tet_2027&utm_content=banner_1',
      'https://chat.zalo.me/thread/123?token=abc',
    );
    expect(fromUrl).toEqual({
      utmSource: 'zalo',
      utmMedium: 'oa',
      utmCampaign: 'tet_2027',
      utmContent: 'banner_1',
      referrerHost: 'chat.zalo.me',
    });

    const sameOriginRef = extractUtmFromUrl('https://ludy.vn/b/shop-hoa/inquiry', 'https://ludy.vn/b/shop-hoa');
    expect(sameOriginRef.referrerHost).toBeNull();

    const fromBody = sanitizePublicUtmPayload({
      utm_source: 'facebook',
      utmCampaign: 'spring_promo',
      referrer_host: 'l.facebook.com',
    });
    const merged = mergePublicUtm(fromBody, fromUrl);
    expect(merged).toEqual({
      utmSource: 'facebook',
      utmMedium: 'oa',
      utmCampaign: 'spring_promo',
      utmContent: 'banner_1',
      referrerHost: 'l.facebook.com',
    });

    expect(
      zBookingRequest.safeParse({
        startsAt: '2027-06-10T09:00:00+07:00',
        name: 'Khach',
        email: 'khach@example.com',
        timeZone: 'Asia/Ho_Chi_Minh',
        utm_source: 'facebook',
        utm_campaign: 'tet_2027',
        referrer_host: 'l.facebook.com',
      }).success,
    ).toBe(true);
    expect(
      zAttributionRecordInput.safeParse({
        partyId: '00000000-0000-4000-8000-000000000001',
        sourceKind: 'landing_page',
        utm_source: 'facebook',
        referrer_host: 'l.facebook.com',
      }).success,
    ).toBe(true);

    expect(JSON.parse(serializePublicUtmGuc(merged))).toEqual({
      utm_source: 'facebook',
      utm_medium: 'oa',
      utm_campaign: 'spring_promo',
      utm_content: 'banner_1',
      referrer_host: 'l.facebook.com',
    });
    expect(serializePublicUtmGuc(sanitizePublicUtmPayload(null))).toBe('');

    const fbUrl = extractUtmFromUrl('https://ludy.vn/p/sale?fbclid=IwAR0abc_123-XYZ');
    expect(fbUrl).toEqual({
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
      referrerHost: null,
      clickId: 'IwAR0abc_123-XYZ',
      clickIdKind: 'fbclid',
    });
    expect(JSON.parse(serializePublicUtmGuc(fbUrl))).toEqual({
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      utm_content: null,
      referrer_host: null,
      click_id: 'IwAR0abc_123-XYZ',
      click_id_kind: 'fbclid',
    });

    const gclidUrl = extractUtmFromUrl('https://ludy.vn/book/shop/tu-van?gclid=Cj0KCQiA123');
    expect(gclidUrl.clickId).toBe('Cj0KCQiA123');
    expect(gclidUrl.clickIdKind).toBe('gclid');

    const ttclidMerged = mergePublicUtm(
      sanitizePublicUtmPayload({ utm_source: 'tiktok' }),
      extractUtmFromUrl('https://ludy.vn/b/shop?ttclid=E.C.P.tt_999'),
    );
    expect(ttclidMerged.clickId).toBe('E.C.P.tt_999');
    expect(ttclidMerged.clickIdKind).toBe('ttclid');
  });
});

describe('CRM attribution CSV export (#12390)', () => {
  it('neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR) and keeps currencies separate', () => {
    const report: AttributionReport = {
      days: 30,
      model: 'first',
      from: '2027-01-01',
      to: '2027-01-31',
      hasConnectedAds: true,
      truncated: false,
      totals: {
        leads: 10,
        deals: 4,
        wonDeals: 2,
        conversionPct: '20.0',
        revenueByCurrency: [
          { currency: 'VND', revenue: '25000000', wonDeals: 1 },
          { currency: 'USD', revenue: '1200.50', wonDeals: 1 },
        ],
        adSpendByCurrency: [{ currency: 'VND', spend: '5000000' }],
      },
      rows: [
        {
          sourceKind: 'landing_page',
          utmSource: '=CMD|calc',
          utmMedium: '+SUM(A1:A2)',
          utmCampaign: '@evil_campaign',
          leads: 6,
          deals: 3,
          wonDeals: 2,
          conversionPct: '33.3',
          revenueByCurrency: [
            { currency: 'VND', revenue: '25000000', wonDeals: 1 },
            { currency: 'USD', revenue: '1200.50', wonDeals: 1 },
          ],
          adSpendByCurrency: [{ currency: 'VND', spend: '5000000' }],
          roasByCurrency: [{ currency: 'VND', roas: '5.00' }],
        },
        {
          sourceKind: 'web_chat',
          utmSource: '-negative',
          utmMedium: '\tleading_tab',
          utmCampaign: null,
          leads: 4,
          deals: 1,
          wonDeals: 0,
          conversionPct: '0.0',
          revenueByCurrency: [],
          adSpendByCurrency: [],
          roasByCurrency: [],
        },
      ],
    };

    const csv = buildAttributionReportCsv(
      report,
      {
        sourceKind: 'source_kind',
        utmSource: 'utm_source',
        utmMedium: 'utm_medium',
        utmCampaign: 'utm_campaign',
        leads: 'leads',
        deals: 'deals',
        wonDeals: 'won_deals',
        conversionPct: 'conversion_pct',
        currency: 'currency',
        revenue: 'confirmed_revenue',
        adSpend: 'ad_spend',
        roas: 'roas',
      },
      (k) => k,
    );
    const lines = csv.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines[0]).toBe(
      'source_kind,utm_source,utm_medium,utm_campaign,leads,deals,won_deals,conversion_pct,currency,confirmed_revenue,ad_spend,roas',
    );
    expect(csv).toContain("'=CMD|calc");
    expect(csv).toContain("'+SUM(A1:A2)");
    expect(csv).toContain("'@evil_campaign");
    expect(csv).toContain("'-negative");
    // Multi-currency row emits separate currency rows (never summed into one cell).
    expect(csv).toContain('VND,25000000,5000000,5.00');
    expect(csv).toContain('USD,1200.50,0,');
    // Zero-conversion row still emits cleanly with 0.0 and zero revenue/spend/empty roas.
    expect(csv).toContain('4,1,0,0.0,,0,0,');
  });
});
