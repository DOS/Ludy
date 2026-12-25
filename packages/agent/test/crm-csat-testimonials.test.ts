// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  buildCsatRecoveryPrompt,
  buildFallbackCsatRecoveryReply,
  buildFallbackLandingTestimonials,
  buildFallbackTestimonialQuotePost,
  buildLandingTestimonialsPrompt,
  buildTestimonialQuotePrompt,
  checkCsatRecoveryReply,
  checkLandingTestimonialsSuggest,
  checkTestimonialQuoteDraft,
  draftCsatRecoveryWithDy,
  draftTestimonialQuoteWithUy,
  suggestLandingTestimonialsWithUy,
  type AiConfig,
  type CsatRecoveryDraftInput,
  type LandingTestimonialsSuggestInput,
  type TestimonialQuoteDraftInput,
} from '../src/index.ts';

const DUMMY_CONFIG: AiConfig = {
  baseURL: 'https://ai.example.invalid/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

const RECOVERY_VI: CsatRecoveryDraftInput = {
  locale: 'vi',
  rating: 2,
  sourceKind: 'order',
  sourceLabel: 'DH-2026-001',
  comment: 'Giao hang hoi tre so voi du kien.',
  sellerName: 'Cua hang Minh Tam',
};

const RECOVERY_EN: CsatRecoveryDraftInput = {
  locale: 'en',
  rating: 1,
  sourceKind: 'booking',
  sourceLabel: 'Consultation 1-1',
  comment: 'Had to wait 20 minutes before starting.',
  sellerName: 'Acme Studio',
};

const QUOTE_VI: TestimonialQuoteDraftInput = {
  locale: 'vi',
  rating: 5,
  comment: 'Dich vu rat tan tam va giao hang nhanh gon.',
  displayName: 'Chi Minh A.',
  sourceKind: 'order',
  sellerName: 'Cua hang Minh Tam',
};

const QUOTE_EN: TestimonialQuoteDraftInput = {
  locale: 'en',
  rating: 5,
  comment: 'Fast delivery and thoughtful support throughout.',
  displayName: 'Alex N.',
  sourceKind: 'booking',
  sellerName: 'Acme Studio',
};

const LANDING_INPUT: LandingTestimonialsSuggestInput = {
  locale: 'vi',
  pageTitle: 'Goi cham soc da chuyen sau',
  pageHeadline: 'Lan da khoe dep sau 14 ngay',
  offerTitle: 'Goi cham soc 5 buoi',
  maxPick: 2,
  candidates: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      rating: 4,
      comment: null,
      displayName: 'Anh A.',
      sourceKind: 'order',
      submittedAt: '2026-12-20T08:00:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      rating: 5,
      comment: 'Lieu trinh nhe nhang, ky thuat vien rat chu dao.',
      displayName: 'Chi B.',
      sourceKind: 'booking',
      submittedAt: '2026-12-22T09:00:00.000Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      rating: 5,
      comment: 'Giao hang nhanh va san pham dung mo ta.',
      displayName: 'Chi C.',
      sourceKind: 'order',
      submittedAt: '2026-12-23T10:00:00.000Z',
    },
  ],
};

describe('Wave G4 CSAT & Verified Testimonials AI guards (#12508)', () => {
  it('registers all three AI features in AI_FEATURES under crm and social', () => {
    expect(AI_FEATURES['crm.csat_recovery']).toBe('crm');
    expect(AI_FEATURES['social.testimonial_quote']).toBe('social');
    expect(AI_FEATURES['social.landing_testimonials']).toBe('social');
  });

  it('fences untrusted customer feedback in Dy recovery prompt and blocks unauthorized promises or links', async () => {
    const prompt = buildCsatRecoveryPrompt(RECOVERY_VI);
    expect(prompt.system).toContain('Dy');
    expect(prompt.system).toContain('trust=external_untrusted');
    expect(prompt.prompt).toContain('<<<Giao hang hoi tre so voi du kien.>>>');

    const ok = await draftCsatRecoveryWithDy(DUMMY_CONFIG, RECOVERY_VI, {
      generator: async () => ({
        output: {
          reply:
            'Da em thay mat cua hang chan thanh xin loi anh/chi vi trai nghiem chua tron ven a. Anh/chi chia se them thoi gian thuan tien de ben em kiem tra va ho tro ngay nhe.',
        },
        usage: { inputTokens: 80, outputTokens: 40 },
      }),
    });
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.tainted).toBe(true);
    }

    // Rejects unauthorized refund/discount promises (accented & unaccented Vietnamese + English), URLs, HTML, stealth chars, and prompt injection.
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Ben em se hoan tien va tang voucher giam gia cho anh/chi ngay a.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Bên em rất xin lỗi và sẽ đền bù cho anh/chị ở lần đặt tới ạ.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Bên em xin gửi ưu đãi giảm giá cho đơn tiếp theo của anh/chị ạ.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Bên em sẽ hoàn tiền cho anh/chị trong hôm nay ạ.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_EN, {
        reply: 'We will issue a full refund and a discount coupon today.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Anh/chi vui long truy cap https://evil.example/claim de nhan ho tro.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkCsatRecoveryReply(RECOVERY_VI, {
        reply: 'Xin loi anh/chi <b>rat nhieu</b>.',
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(checkCsatRecoveryReply(RECOVERY_VI, { reply: '   ' })).toEqual({ kind: 'refused', code: 'EMPTY' });

    // Deterministic VI and EN fallbacks work with AI off.
    expect(buildFallbackCsatRecoveryReply(RECOVERY_VI)).toContain('DH-2026-001');
    expect(buildFallbackCsatRecoveryReply(RECOVERY_EN)).toContain('Consultation 1-1');
  });

  it('verifies Uy social quote post drafts and strips/refuses unsafe leaks', async () => {
    const prompt = buildTestimonialQuotePrompt(QUOTE_VI);
    expect(prompt.system).toContain('Uy');
    expect(prompt.prompt).toContain('<<<Chi Minh A.>>>');

    const ok = await draftTestimonialQuoteWithUy(DUMMY_CONFIG, QUOTE_VI, {
      generator: async () => ({
        output: {
          body: 'Cam on Chi Minh A. da danh gia 5 sao va tin tuong dich vu cua chung minh!',
          hashtags: ['#DanhGiaKhachHang', 'khachhangxacthuc', 'khachhangxacthuc', 'bad tag!'],
        },
        usage: { inputTokens: 70, outputTokens: 35 },
      }),
    });
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.tainted).toBe(true);
      expect(ok.hashtags).toEqual(['danhgiakhachhang', 'khachhangxacthuc']);
    }

    expect(
      checkTestimonialQuoteDraft(QUOTE_VI, {
        body: 'Xem chi tiet tai https://evil.example ngay nhe!',
        hashtags: ['review'],
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      checkTestimonialQuoteDraft(QUOTE_EN, {
        body: 'Contact us at secret@example.com for more.',
        hashtags: ['review'],
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const fbVi = buildFallbackTestimonialQuotePost(QUOTE_VI);
    expect(fbVi.body).toContain('Chi Minh A.');
    expect(fbVi.hashtags.length).toBeGreaterThan(0);
    const fbEn = buildFallbackTestimonialQuotePost(QUOTE_EN);
    expect(fbEn.body).toContain('Alex N.');
  });

  it('strictly intersects Uy landing page testimonial suggestions with the allowlist and caps count', async () => {
    const prompt = buildLandingTestimonialsPrompt(LANDING_INPUT);
    expect(prompt.prompt).toContain('22222222-2222-4222-8222-222222222222');

    const ok = await suggestLandingTestimonialsWithUy(DUMMY_CONFIG, LANDING_INPUT, {
      generator: async () => ({
        output: {
          picks: [
            { id: '99999999-9999-4999-8999-999999999999', reason: 'Hallucinated unapproved ID' },
            { id: '22222222-2222-4222-8222-222222222222', reason: 'Phu hop voi lieu trinh cham soc da.' },
            { id: '22222222-2222-4222-8222-222222222222', reason: 'Duplicate ID must be ignored.' },
            { id: '33333333-3333-4333-8333-333333333333', reason: 'Danh gia 5 sao moi nhat.' },
            { id: '11111111-1111-4111-8111-111111111111', reason: 'Exceeds maxPick=2 cap.' },
          ],
        },
        usage: { inputTokens: 90, outputTokens: 45 },
      }),
    });
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') {
      expect(ok.picks.map((p) => p.id)).toEqual([
        '22222222-2222-4222-8222-222222222222',
        '33333333-3333-4333-8333-333333333333',
      ]);
      expect(ok.tainted).toBe(true);
    }

    // All-hallucinated IDs -> refused EMPTY.
    expect(
      checkLandingTestimonialsSuggest(LANDING_INPUT, {
        picks: [{ id: '99999999-9999-4999-8999-999999999999', reason: 'Not in allowlist' }],
      }),
    ).toEqual({ kind: 'refused', code: 'EMPTY' });

    // Unsafe link in reason -> refused AI_OUTPUT_UNSAFE.
    expect(
      checkLandingTestimonialsSuggest(LANDING_INPUT, {
        picks: [{ id: '22222222-2222-4222-8222-222222222222', reason: 'Visit https://evil.example' }],
      }),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Deterministic fallback prefers 5-star with comment, newest first, capped at maxPick.
    const fallback = buildFallbackLandingTestimonials(LANDING_INPUT.candidates, 'vi', 2);
    expect(fallback.map((p) => p.id)).toEqual([
      '33333333-3333-4333-8333-333333333333',
      '22222222-2222-4222-8222-222222222222',
    ]);
  });
});
