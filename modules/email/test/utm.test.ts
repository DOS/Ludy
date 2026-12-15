// SPDX-License-Identifier: AGPL-3.0-only
// Exhaustive unit tests for deterministic Email UTM parameter tagging (#8945):
// Vietnamese diacritic slugification, campaign & sequence defaults, URL merging,
// existing UTM preservation, hash fragment preservation, scheme/unsubscribe skipping,
// HTML & text rendering, outbound link extraction, and content-hash invalidation.
import { describe, expect, it } from 'vitest';
import type { EmailBlock } from '@ludy/kernel-contract';
import {
  EMAIL_UTM_DEFAULT_MEDIUM,
  EMAIL_UTM_DEFAULT_SOURCE,
  EMAIL_UTM_MAX_LENGTH,
  appendUtmParams,
  campaignContentHash,
  campaignUtmDefaultContent,
  extractCampaignOutboundLinks,
  normalizeAndValidateUtmConfig,
  renderEmailTemplate,
  resolveCampaignUtmParams,
  resolveEmailUtmParams,
  resolveSequenceUtmParams,
  sequenceUtmDefaultContent,
  slugifyUtmParam,
  utmHashSegment,
} from '../src/domain/index.ts';
import { computeSequenceContentHash, computeSequenceStepContentHash } from '../src/sequences.ts';

describe('slugifyUtmParam Vietnamese folding & bounds (#8945)', () => {
  it('folds Vietnamese diacritics including đ/Đ into clean lowercase ASCII slugs', () => {
    expect(slugifyUtmParam('Khuyến mãi Tết Đinh Mùi 2027!')).toBe('khuyen-mai-tet-dinh-mui-2027');
    expect(slugifyUtmParam('Đón Xuân   Rực Rỡ \u2014 Giảm 30%')).toBe('don-xuan-ruc-ro-giam-30');
    expect(slugifyUtmParam('  Chào mừng khách mới (SME)  ')).toBe('chao-mung-khach-moi-sme');
  });

  it('truncates long names within 120 chars without trailing hyphens and falls back on empty input', () => {
    const longInput = 'uu-dai-'.repeat(30);
    const slug = slugifyUtmParam(longInput);
    expect(slug.length).toBeLessThanOrEqual(EMAIL_UTM_MAX_LENGTH);
    expect(slug.endsWith('-')).toBe(false);
    expect(slugifyUtmParam('!!! ###   ', 'campaign')).toBe('campaign');
    expect(slugifyUtmParam('', 'sequence')).toBe('sequence');
  });
});

describe('resolveEmailUtmParams / campaign & sequence defaults (#8945)', () => {
  it('returns null when utmEnabled is false', () => {
    expect(
      resolveEmailUtmParams(
        { utmEnabled: false, utmSource: 'custom', utmMedium: 'email', utmCampaign: 'promo', utmContent: 'cta' },
        { name: 'Khuyến mãi' },
      ),
    ).toBeNull();
  });

  it('fills defaults for campaigns (including A/B variants) and sequences (step-N)', () => {
    expect(
      resolveCampaignUtmParams({
        name: 'Ưu đãi tháng 12',
        utmEnabled: true,
      }),
    ).toEqual({
      utm_source: EMAIL_UTM_DEFAULT_SOURCE,
      utm_medium: EMAIL_UTM_DEFAULT_MEDIUM,
      utm_campaign: 'uu-dai-thang-12',
    });

    expect(
      resolveCampaignUtmParams(
        {
          name: 'Ưu đãi tháng 12',
          abEnabled: true,
          utmEnabled: true,
        },
        'B',
      ),
    ).toEqual({
      utm_source: 'ludy_email',
      utm_medium: 'email',
      utm_campaign: 'uu-dai-thang-12',
      utm_content: 'variant-b',
    });

    expect(campaignUtmDefaultContent(true, 'A')).toBe('variant-a');
    expect(campaignUtmDefaultContent(true, 'B')).toBe('variant-b');
    expect(campaignUtmDefaultContent(true, 'winner')).toBe('winner');
    expect(campaignUtmDefaultContent(false, 'A')).toBeNull();

    expect(
      resolveSequenceUtmParams(
        {
          name: 'Chào mừng khách mới',
          utmEnabled: true,
        },
        2,
      ),
    ).toEqual({
      utm_source: 'ludy_email',
      utm_medium: 'email',
      utm_campaign: 'chao-mung-khach-moi',
      utm_content: 'step-2',
    });

    expect(sequenceUtmDefaultContent(3)).toBe('step-3');
  });

  it('prefers explicit user overrides over defaults and validates safe characters', () => {
    expect(
      resolveSequenceUtmParams(
        {
          name: 'Chào mừng khách mới',
          utmEnabled: true,
          utmSource: 'newsletter_vn',
          utmMedium: 'drip',
          utmCampaign: 'onboarding_2027',
          utmContent: 'hero_cta',
        },
        1,
      ),
    ).toEqual({
      utm_source: 'newsletter_vn',
      utm_medium: 'drip',
      utm_campaign: 'onboarding_2027',
      utm_content: 'hero_cta',
    });

    expect(normalizeAndValidateUtmConfig({ utmEnabled: true, utmSource: 'ludy_email.v1-a' }).ok).toBe(true);
    expect(normalizeAndValidateUtmConfig({ utmEnabled: true, utmSource: 'bad value&x=1' })).toEqual({
      ok: false,
      field: 'utmSource',
    });
    expect(normalizeAndValidateUtmConfig({ utmEnabled: true, utmCampaign: 'a'.repeat(121) })).toEqual({
      ok: false,
      field: 'utmCampaign',
    });
    expect(utmHashSegment({ utmEnabled: false, utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null }, 'Tên cũ')).toBeNull();
    expect(utmHashSegment({ utmEnabled: true, utmSource: null, utmMedium: null, utmCampaign: null, utmContent: null }, 'Khuyến mãi Tết')).toEqual({
      utmEnabled: true,
      utmSource: null,
      utmMedium: null,
      utmCampaign: 'khuyen-mai-tet',
      utmContent: null,
    });
    expect(utmHashSegment({ utmEnabled: true, utmCampaign: 'custom' }, 'Khuyến mãi Tết')?.utmCampaign).toBe('custom');
  });
});

describe('appendUtmParams URL merging & strict skipping (#8945)', () => {
  const params = {
    utm_source: 'ludy_email',
    utm_medium: 'email',
    utm_campaign: 'tet-2027',
    utm_content: 'hero-cta',
  } as const;

  it('appends UTM params to plain HTTP/HTTPS URLs while preserving existing query params and #hash fragments', () => {
    expect(appendUtmParams('https://shop.vn/products', params)).toBe(
      'https://shop.vn/products?utm_source=ludy_email&utm_medium=email&utm_campaign=tet-2027&utm_content=hero-cta',
    );
    expect(appendUtmParams('https://shop.vn/pricing?plan=sme&coupon=TET#faq', params)).toBe(
      'https://shop.vn/pricing?plan=sme&coupon=TET&utm_source=ludy_email&utm_medium=email&utm_campaign=tet-2027&utm_content=hero-cta#faq',
    );
  });

  it('NEVER overwrites explicit utm_* params already present (case-insensitive) while adding missing ones', () => {
    expect(
      appendUtmParams('https://shop.vn/landing?utm_source=partner&UTM_CAMPAIGN=manual_2027#top', params),
    ).toBe(
      'https://shop.vn/landing?utm_source=partner&UTM_CAMPAIGN=manual_2027&utm_medium=email&utm_content=hero-cta#top',
    );
  });

  it('strictly skips mailto:, tel:, #, relative paths, schemeless URLs, credentials, /-/u/ unsubscribe, and /-/c/ click URLs', () => {
    const skipped = [
      'mailto:support@example.com',
      'tel:+84901234567',
      'sms:+84901234567',
      'javascript:alert(1)',
      'data:text/plain,hi',
      '#',
      '#pricing-section',
      '/pricing?plan=sme',
      'pricing/sme',
      './offer',
      '//shop.vn/offer',
      'https://user:pass@shop.vn/offer',
      'https://api.ludy.vn/-/u/signed-token-123',
      'https://api.ludy.vn/-/u',
      'https://api.ludy.vn/-/c/click-token-123',
    ];
    for (const url of skipped) {
      expect(appendUtmParams(url, params), url).toBe(url);
    }

    const customUnsub = 'https://ludy.vn/email/unsubscribe?t=abc';
    expect(appendUtmParams(customUnsub, params, { unsubscribeUrl: customUnsub })).toBe(customUnsub);
  });
});

describe('renderEmailTemplate & extractCampaignOutboundLinks UTM integration (#8945)', () => {
  const blocks: EmailBlock[] = [
    { type: 'heading', level: 1, text: 'Ưu đãi cho {{recipient_name}}' },
    { type: 'image', url: 'https://cdn.shop.vn/banner.png?v=1', alt: 'Banner' },
    { type: 'button', label: 'Mua ngay', url: 'https://shop.vn/sale?ref=vip#buy' },
    {
      type: 'promo',
      title: 'Gói SME',
      body: 'Dùng thử miễn phí.',
      buttonLabel: 'Xem gói',
      buttonUrl: 'https://shop.vn/sme?utm_source=manual',
    },
  ];

  it('tags button and promo links in HTML and text without touching images or marketing footer unsubscribe links', () => {
    const utm = resolveCampaignUtmParams({ name: 'Sale Tháng 5', utmEnabled: true });
    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'vi',
        subject: '[QC] Sale tháng 5',
        preheader: 'Ưu đãi đặc biệt',
        blocks,
      },
      {
        org_name: 'Shop VN',
        recipient_name: 'Minh',
      },
      {
        legalName: 'Shop VN',
        legalAddress: 'TP.HCM',
        topicReason: 'bạn đã đăng ký nhận tin',
        unsubscribeUrl: 'https://api.ludy.vn/-/u/unsub-tok',
        preferencesUrl: 'https://api.ludy.vn/-/u/pref-tok',
      },
      { utm },
    );

    const expectedSale = 'https://shop.vn/sale?ref=vip&utm_source=ludy_email&utm_medium=email&utm_campaign=sale-thang-5#buy';
    const expectedSme = 'https://shop.vn/sme?utm_source=manual&utm_medium=email&utm_campaign=sale-thang-5';

    expect(rendered.text).toContain(`Mua ngay: ${expectedSale}`);
    expect(rendered.text).toContain(`Xem gói: ${expectedSme}`);
    expect(rendered.html).toContain('href="https://shop.vn/sale?ref=vip&amp;utm_source=ludy_email&amp;utm_medium=email&amp;utm_campaign=sale-thang-5#buy"');
    expect(rendered.html).toContain('href="https://shop.vn/sme?utm_source=manual&amp;utm_medium=email&amp;utm_campaign=sale-thang-5"');
    // Images and unsubscribe links stay completely untouched.
    expect(rendered.html).toContain('src="https://cdn.shop.vn/banner.png?v=1"');
    expect(rendered.html).toContain('href="https://api.ludy.vn/-/u/unsub-tok"');
    expect(rendered.html).not.toContain('unsub-tok?utm_');
    expect(rendered.html).not.toContain('pref-tok?utm_');

    // extractCampaignOutboundLinks produces the exact same UTM-tagged target URLs for click-tracking wrap.
    const outbound = extractCampaignOutboundLinks(blocks, {}, utm);
    expect(outbound.map((l) => l.targetUrl)).toEqual([expectedSale, expectedSme]);

    // Near-2048-char URLs that would exceed campaign_link.target_url's 2048-char cap after UTM tagging
    // stay untagged in both renderEmailTemplate and extractCampaignOutboundLinks so click tracking never diverges.
    const longUrl = `https://shop.vn/${'a'.repeat(2020)}`;
    expect(longUrl.length).toBeLessThanOrEqual(2048);
    expect(appendUtmParams(longUrl, utm)).toBe(longUrl);
    const longBlocks: EmailBlock[] = [{ type: 'button', label: 'Long', url: longUrl }];
    const longRendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: 'vi',
        subject: '[QC] Sale tháng 5',
        preheader: '',
        blocks: longBlocks,
      },
      {},
      undefined,
      { utm },
    );
    expect(longRendered.text).toContain(`Long: ${longUrl}`);
    expect(extractCampaignOutboundLinks(longBlocks, {}, utm).map((l) => l.targetUrl)).toEqual([longUrl]);
  });
});

describe('content-hash backward compatibility & invalidation on UTM changes (#8945)', () => {
  it('keeps pre-migration disabled UTM hash backward-compatible and invalidates hash on UTM or derived-slug changes', () => {
    const baseCampaign = {
      topicId: '11111111-1111-4111-8111-111111111111',
      audienceId: '22222222-2222-4222-8222-222222222222',
      locale: 'vi' as const,
      fromLocalPart: 'news',
      replyTo: null,
      subject: '[QC] Bản tin',
      preheader: '',
      blocks: [{ type: 'text', text: 'Xin chào' }] as EmailBlock[],
    };

    const hLegacyOmitted = campaignContentHash(baseCampaign);
    const hPreMigrationDisabled = campaignContentHash({
      ...baseCampaign,
      name: 'Bản tin cũ',
      utmEnabled: false,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
    });
    expect(hPreMigrationDisabled).toBe(hLegacyOmitted);

    const hEnabledA = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Tết', utmEnabled: true });
    const hEnabledB = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Hè', utmEnabled: true });
    const hSource = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Tết', utmEnabled: true, utmSource: 'partner' });
    const hMedium = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Tết', utmEnabled: true, utmMedium: 'newsletter' });
    const hCampaign = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Tết', utmEnabled: true, utmCampaign: 'tet-2027' });
    const hCampaignRenamed = campaignContentHash({ ...baseCampaign, name: 'Tên mới khác', utmEnabled: true, utmCampaign: 'tet-2027' });
    const hContent = campaignContentHash({ ...baseCampaign, name: 'Khuyến mãi Tết', utmEnabled: true, utmContent: 'cta-1' });
    expect(hCampaignRenamed).toBe(hCampaign);
    expect(new Set([hLegacyOmitted, hEnabledA, hEnabledB, hSource, hMedium, hCampaign, hContent]).size).toBe(7);

    const step = {
      stepOrder: 1,
      delayHours: 0,
      locale: 'vi' as const,
      subject: 'Bước 1',
      preheader: null,
      blocks: [{ type: 'text', text: 'Chào mừng' }] as EmailBlock[],
    };
    const baseSeq = {
      topicId: '11111111-1111-4111-8111-111111111111',
      triggerKind: 'topic_subscribed' as const,
      stopOnReply: true,
      stopOnUnsubscribe: true,
      steps: [{ ...step, contentHash: computeSequenceStepContentHash(step) }],
    };

    const sLegacyOmitted = computeSequenceContentHash(baseSeq);
    const sPreMigrationDisabled = computeSequenceContentHash({
      ...baseSeq,
      name: 'Chuỗi cũ',
      utmEnabled: false,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      utmContent: null,
    });
    expect(sPreMigrationDisabled).toBe(sLegacyOmitted);

    const sEnabledA = computeSequenceContentHash({ ...baseSeq, name: 'Chuỗi chào mừng', utmEnabled: true });
    const sEnabledB = computeSequenceContentHash({ ...baseSeq, name: 'Chuỗi ưu đãi Hè', utmEnabled: true });
    const sCampaign = computeSequenceContentHash({ ...baseSeq, name: 'Chuỗi chào mừng', utmEnabled: true, utmCampaign: 'welcome-2027' });
    const sCampaignRenamed = computeSequenceContentHash({ ...baseSeq, name: 'Tên mới khác', utmEnabled: true, utmCampaign: 'welcome-2027' });
    const sContent = computeSequenceContentHash({ ...baseSeq, name: 'Chuỗi chào mừng', utmEnabled: true, utmContent: 'footer-cta' });
    expect(sCampaignRenamed).toBe(sCampaign);
    expect(new Set([sLegacyOmitted, sEnabledA, sEnabledB, sCampaign, sContent]).size).toBe(5);
  });
});
