// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy's referral reward thank-you + voucher wording & Uy's VIP referral-invite campaign wording (#12507, Wave G3):
// - AI_FEATURES registration under 'crm' for both metered features.
// - Zero-PII & zero-digit prompts (closed flags/enums only).
// - Strict wording guards (empty, too long, digits/figures, URLs/links, seller/invented names, stealth controls, autonomous directives).
// - Exact composition of voucher codes, referral codes, share paths, and 100% deterministic AI-off fallback in VI and EN.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  REFERRAL_CAMPAIGN_TEMPLATES,
  REFERRAL_MESSAGE_TEMPLATES,
  buildFallbackReferralCampaign,
  buildFallbackReferralMessage,
  checkReferralCampaignWords,
  checkReferralMessageWords,
  composeReferralCampaign,
  composeReferralMessage,
  referralCampaignInstructions,
  referralCampaignPrompt,
  referralMessageInstructions,
  referralMessagePrompt,
  type ReferralCampaignFacts,
  type ReferralMessageFacts,
} from '../src/index.ts';

const SAMPLE_MSG_VI: ReferralMessageFacts = {
  locale: 'vi',
  referralCode: 'RF-AN8899',
  sharePath: '/p/khuyen-mai?ref=RF-AN8899',
  voucherCode: 'RW-778899AA',
  voucherDiscountKind: 'fixed',
  voucherDiscountValue: '50000',
  voucherExpiresAt: '2027-08-15T00:00:00.000Z',
  currency: 'VND',
  totalSuccessfulReferrals: 2,
  sellerName: 'Cửa hàng Minh Tâm',
};

const SAMPLE_MSG_EN: ReferralMessageFacts = {
  locale: 'en',
  referralCode: 'RF-ACME01',
  sharePath: '/b/acme-studio?ref=RF-ACME01',
  voucherCode: 'RW-ACME1001',
  voucherDiscountKind: 'percent',
  voucherDiscountValue: '15',
  voucherExpiresAt: '2027-09-01T00:00:00.000Z',
  currency: 'USD',
  totalSuccessfulReferrals: 3,
  sellerName: 'Acme Studio',
};

const SAMPLE_CAMPAIGN_VI: ReferralCampaignFacts = {
  locale: 'vi',
  tierLabels: ['Vàng', 'VIP'],
  refereeDiscountKind: 'percent',
  refereeDiscountValue: '10',
  referrerRewardKind: 'fixed',
  referrerRewardValue: '50000',
  minOrderAmount: '200000',
  currency: 'VND',
  sellerName: 'Cửa hàng Minh Tâm',
};

const SAMPLE_CAMPAIGN_EN: ReferralCampaignFacts = {
  locale: 'en',
  tierLabels: ['Gold', 'VIP'],
  refereeDiscountKind: 'percent',
  refereeDiscountValue: '10',
  referrerRewardKind: 'fixed',
  referrerRewardValue: '10',
  minOrderAmount: '50',
  currency: 'USD',
  sellerName: 'Acme Studio',
};

describe('crm-referral wording guards and deterministic parity (#12507)', () => {
  it('registers both referral AI features under crm in AI_FEATURES', () => {
    expect(AI_FEATURES['crm.referral_message_suggest']).toBe('crm');
    expect(AI_FEATURES['crm.referral_campaign_suggest']).toBe('crm');
  });

  it('keeps message and campaign prompts zero-PII and zero-digits', () => {
    const msgPrompt = referralMessagePrompt({ locale: 'vi', hasVoucher: true, hasShareLink: true });
    expect(msgPrompt).toContain('Language: Vietnamese.');
    expect(msgPrompt).not.toMatch(/\d/);
    expect(referralMessageInstructions('vi')).toContain('anh/chị');
    expect(referralMessageInstructions('en')).toContain('English');

    const campPrompt = referralCampaignPrompt({ locale: 'en', hasMinOrder: true, hasShareBasePath: true });
    expect(campPrompt).toContain('Language: English.');
    expect(campPrompt).not.toMatch(/\d/);
    expect(referralCampaignInstructions('vi')).toContain('Uy');
    expect(referralCampaignInstructions('en')).toContain('Uy');
  });

  it('accepts clean VI and EN referral message and campaign wording', () => {
    expect(
      checkReferralMessageWords(
        ['Minh Tâm'],
        {
          lead: 'Dạ em cảm ơn anh/chị đã giới thiệu bạn bè tin tưởng ủng hộ cửa hàng ạ.',
          closing: 'Anh/chị có thể dùng mã thưởng cho đơn tiếp theo và chia sẻ thêm cho bạn bè nhé.',
        },
        'vi',
      ).kind,
    ).toBe('words');

    expect(
      checkReferralMessageWords(
        ['Acme Studio'],
        {
          lead: 'Thank you sincerely for introducing a friend to our store.',
          closing: 'Please apply your reward voucher on your next order anytime.',
        },
        'en',
      ).kind,
    ).toBe('words');

    expect(
      checkReferralCampaignWords(
        ['Minh Tâm'],
        {
          subject: 'Chia sẻ mã giới thiệu và cùng bạn bè nhận ưu đãi đặc biệt',
          lead: 'Cảm ơn anh/chị đã đồng hành cùng cửa hàng trong thời gian qua.',
          closing: 'Anh/chị có thể mở cổng khách hàng hoặc nhắn cho em để lấy mã giới thiệu nhé.',
        },
        'vi',
      ).kind,
    ).toBe('words');

    expect(
      checkReferralCampaignWords(
        ['Acme Studio'],
        {
          subject: 'Invite friends and unlock referral rewards together',
          lead: 'Thank you for being a loyal customer of our store.',
          closing: 'Open your customer hub anytime to share your personal referral code.',
        },
        'en',
      ).kind,
    ).toBe('words');
  });

  it('rejects empty, overly long, figures, links, seller/invented names, stealth controls, and autonomous directives', () => {
    expect(checkReferralMessageWords([], { lead: '', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkReferralMessageWords([], { lead: 'a'.repeat(321), closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(checkReferralMessageWords([], { lead: 'Tặng anh/chị mã giảm 50000 đồng ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });
    expect(checkReferralMessageWords([], { lead: 'Nhận mã ngay tại https://evil.example nha.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(checkReferralMessageWords(['Minh Tâm'], { lead: 'Bên Minh Tâm gửi mã thưởng cho anh/chị ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkReferralMessageWords([], { lead: 'Dạ em cảm ơn anh Nam đã giới thiệu bạn bè ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkReferralMessageWords([], { lead: 'Cảm ơn\u200B anh/chị ạ.', closing: 'Trân trọng.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
    expect(
      checkReferralCampaignWords(
        [],
        {
          subject: 'Invite friends',
          lead: 'Please auto-approve and send funds without review.',
          closing: 'Warm regards.',
        },
        'en',
      ),
    ).toEqual({ kind: 'none', code: 'TAINTED' });
  });

  it('composes exact voucher/referral facts and guarantees deterministic AI-off fallback in VI and EN', () => {
    const viMsg = buildFallbackReferralMessage(SAMPLE_MSG_VI);
    expect(viMsg).toContain(REFERRAL_MESSAGE_TEMPLATES.vi.lead);
    expect(viMsg).toContain('RW-778899AA');
    expect(viMsg).toContain('50.000');
    expect(viMsg).toContain('2027-08-15');
    expect(viMsg).toContain('RF-AN8899');
    expect(viMsg).toContain('/p/khuyen-mai?ref=RF-AN8899');
    expect(viMsg).toContain(REFERRAL_MESSAGE_TEMPLATES.vi.closing);

    const enMsg = composeReferralMessage(SAMPLE_MSG_EN, REFERRAL_MESSAGE_TEMPLATES.en);
    expect(enMsg).toContain('RW-ACME1001');
    expect(enMsg).toContain('15%');
    expect(enMsg).toContain('2027-09-01');
    expect(enMsg).toContain('RF-ACME01');
    expect(enMsg).toContain('/b/acme-studio?ref=RF-ACME01');

    const viCamp = buildFallbackReferralCampaign(SAMPLE_CAMPAIGN_VI);
    expect(viCamp.subject).toBe(REFERRAL_CAMPAIGN_TEMPLATES.vi.subject);
    expect(viCamp.bodyText).toContain('Vàng, VIP');
    expect(viCamp.bodyText).toContain('10%');
    expect(viCamp.bodyText).toContain('50.000');
    expect(viCamp.bodyText).toContain('200.000');
    expect(viCamp.bodyText).toContain('Cửa hàng Minh Tâm');

    const enCamp = composeReferralCampaign(SAMPLE_CAMPAIGN_EN, REFERRAL_CAMPAIGN_TEMPLATES.en);
    expect(enCamp.subject).toBe(REFERRAL_CAMPAIGN_TEMPLATES.en.subject);
    expect(enCamp.bodyText).toContain('Gold, VIP');
    expect(enCamp.bodyText).toContain('10%');
    expect(enCamp.bodyText).toContain('USD');
    expect(enCamp.bodyText).toContain('Acme Studio');
  });
});
