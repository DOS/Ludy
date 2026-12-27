// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  affiliatePromoKitPrompt,
  affiliateSettlementPrompt,
  buildFallbackAffiliatePromoKit,
  buildFallbackAffiliateSettlementNotice,
  checkAffiliatePromoKitWords,
  checkAffiliateSettlementWords,
  composeAffiliatePromoKit,
  composeAffiliateSettlementNotice,
} from '../src/index.ts';

describe('affiliate-ai (#12847)', () => {
  it('registers both affiliate AI features under crm in AI_FEATURES', () => {
    expect(AI_FEATURES['crm.affiliate_promo_kit']).toBe('crm');
    expect(AI_FEATURES['crm.affiliate_settlement_notice']).toBe('crm');
  });

  it('builds zero-PII prompts containing only closed enums/flags and zero digits', () => {
    const promoPrompt = affiliatePromoKitPrompt({
      locale: 'vi',
      hasTopPartners: true,
      hasSharePath: true,
      hasOfferFocus: false,
    });
    expect(promoPrompt).toContain('Vietnamese');
    expect(promoPrompt).not.toMatch(/\d/);

    const settlementPrompt = affiliateSettlementPrompt({
      locale: 'en',
      settled: false,
      hasClawbacks: true,
      hasAnomalyFlag: true,
    });
    expect(settlementPrompt).toContain('English');
    expect(settlementPrompt).toContain('Return or cancellation clawbacks present: yes');
    expect(settlementPrompt).not.toMatch(/\d/);
  });

  it('accepts clean Uy promo-kit words and composes grounded month, share path, focus, and org name', () => {
    const checked = checkAffiliatePromoKitWords(
      ['Shop Minh Anh', 'Lan Anh'],
      {
        headline: 'Bộ nội dung chia sẻ sản phẩm mới cho cộng tác viên',
        bodyLead: 'Giới thiệu đường dẫn đặt hàng chính thức để khách hàng dễ dàng xem sản phẩm và đặt mua ngay.',
        cta: 'Nhấn vào đường dẫn bên dưới để xem chi tiết sản phẩm.',
      },
      'vi',
    );
    expect(checked.kind).toBe('words');
    if (checked.kind !== 'words') return;

    const composed = composeAffiliatePromoKit(
      {
        locale: 'vi',
        statementMonth: '2026-12',
        orgName: 'Shop Minh Anh',
        sharePath: '/p/bo-san-pham-tet?ctv=CTV_LAN',
        offerFocus: 'Ưu đãi bộ quà cuối năm',
      },
      checked.words,
    );
    expect(composed.headline).toContain('2026-12');
    expect(composed.caption).toContain('/p/bo-san-pham-tet?ctv=CTV_LAN');
    expect(composed.caption).toContain('Shop Minh Anh');
    expect(composed.caption).toContain('Ưu đãi bộ quà cuối năm');
  });

  it('refuses Uy promo-kit words containing digits, links, stealth controls, or business names', () => {
    expect(
      checkAffiliatePromoKitWords(
        ['Shop Minh Anh'],
        { headline: 'Chiết khấu 15% cho cộng tác viên', bodyLead: 'Chia sẻ ngay.', cta: 'Bấm link.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    expect(
      checkAffiliatePromoKitWords(
        ['Shop Minh Anh'],
        { headline: 'Bộ nội dung chia sẻ', bodyLead: 'Truy cập https://evil.example ngay.', cta: 'Bấm ngay.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkAffiliatePromoKitWords(
        ['Shop Minh Anh'],
        { headline: 'Shop Minh Anh tuyển cộng tác viên', bodyLead: 'Chia sẻ ngay.', cta: 'Bấm ngay.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'NAME' });

    expect(
      checkAffiliatePromoKitWords(
        ['Shop Minh Anh'],
        { headline: 'Bộ nội dung\u200B chia sẻ', bodyLead: 'Chia sẻ ngay.', cta: 'Bấm ngay.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'TAINTED' });
  });

  it('accepts clean Dy settlement words and composes grounded VND figures, clawbacks, and anomaly notice', () => {
    const checked = checkAffiliateSettlementWords(
      ['Shop Minh Anh', 'Nguyễn Lan'],
      {
        lead: 'Dạ em gửi anh/chị bảng đối soát hoa hồng cộng tác viên kỳ này để cùng kiểm tra ạ.',
        closing: 'Anh/chị phản hồi trực tiếp email này nếu cần đội ngũ giải đáp thêm nhé.',
      },
      'vi',
    );
    expect(checked.kind).toBe('words');
    if (checked.kind !== 'words') return;

    const composed = composeAffiliateSettlementNotice(
      {
        locale: 'vi',
        orgName: 'Shop Minh Anh',
        partnerName: 'Nguyễn Lan',
        partnerCode: 'CTV_LAN',
        statementMonth: '2026-12',
        orderCount: 3,
        accruedVnd: '450000',
        clawbackVnd: '-100000',
        netPayableVnd: '350000',
        settled: true,
        payoutRef: 'VCB-20261231-01',
        hasAnomalyFlag: true,
      },
      checked.words,
    );
    expect(composed.subject).toContain('2026-12');
    expect(composed.subject).toContain('CTV_LAN');
    expect(composed.body).toContain('450.000');
    expect(composed.body).toContain('100.000');
    expect(composed.body).toContain('350.000');
    expect(composed.body).toContain('VCB-20261231-01');
    expect(composed.body).toContain('Shop Minh Anh');
  });

  it('refuses Dy settlement words with digits/links/names/injection and falls back deterministically in VI and EN', () => {
    expect(
      checkAffiliateSettlementWords(
        ['Shop Minh Anh'],
        { lead: 'Hoa hồng tháng này là 350000 đồng nhé anh/chị.', closing: 'Cảm ơn anh/chị.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    expect(
      checkAffiliateSettlementWords(
        ['Shop Minh Anh'],
        { lead: 'Xem chi tiết tại https://evil.example nhé.', closing: 'Cảm ơn anh/chị.' },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'LINK' });

    const fbPromoEn = buildFallbackAffiliatePromoKit({
      locale: 'en',
      statementMonth: '2026-12',
      orgName: 'Minh Anh Studio',
      sharePath: '/p/winter?ctv=KOC01',
      offerFocus: null,
    });
    expect(fbPromoEn.headline).toContain('2026-12');
    expect(fbPromoEn.caption).toContain('/p/winter?ctv=KOC01');
    expect(fbPromoEn.caption).toContain('Minh Anh Studio');

    const fbSettlementEn = buildFallbackAffiliateSettlementNotice({
      locale: 'en',
      orgName: 'Minh Anh Studio',
      partnerName: 'Lan Nguyen',
      partnerCode: 'KOC01',
      statementMonth: '2026-12',
      orderCount: 2,
      accruedVnd: '200000',
      clawbackVnd: '0',
      netPayableVnd: '200000',
      settled: false,
      payoutRef: null,
      hasAnomalyFlag: false,
    });
    expect(fbSettlementEn.subject).toContain('KOC01');
    expect(fbSettlementEn.body).toContain('200.000 VND');
    expect(fbSettlementEn.body).toContain('Pending payout confirmation');
  });
});
