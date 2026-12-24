// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit tests for fixed keyword/FAQ normalization, matching, anti-loop gates, PII scrubbing, and clustering (#12306, Wave E4).
import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_FAQ_ALLOWED_CHANNELS,
  CONVERSATION_FAQ_STARTER_TEMPLATES,
  zConversationFaqRuleCreate,
} from '@ludy/kernel-contract';
import {
  clusterRepeatedQuestions,
  evaluateFaqReplyGate,
  hasUnfilledFaqPlaceholder,
  matchFaqRule,
  normalizeFaqKeywords,
  normalizeFaqText,
  scrubFaqMiningText,
  vietnamIsoWeekKey,
  type FaqReplyGateInput,
  type FaqRuleCandidate,
} from '../src/conversation-faq.ts';

function approvedRule(overrides: Partial<FaqRuleCandidate> = {}): FaqRuleCandidate {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    name: 'Giờ mở cửa',
    priority: 10,
    matchMode: 'contains',
    keywords: ['giờ mở cửa', 'mấy giờ mở'],
    replyText: 'Cửa hàng mở cửa từ 08:30 đến 17:30 mỗi ngày.',
    channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
    enabled: true,
    approved: true,
    approvedAt: '2026-12-20T00:00:00.000Z',
    approvedBy: '00000000-0000-4000-8000-000000000001',
    ...overrides,
  };
}

function gateInput(overrides: Partial<FaqReplyGateInput> = {}): FaqReplyGateInput {
  const now = new Date('2026-12-24T04:00:00.000Z');
  return {
    settings: { enabled: true, cooldownMinutes: 15, humanSilenceMinutes: 60 },
    rules: [approvedRule()],
    provider: 'facebook_page',
    conversationKind: 'direct',
    direction: 'in',
    fromBot: false,
    isHistorySync: false,
    messageSentAt: now,
    messageBody: 'Shop ơi cho hỏi gio mo cua hom nay nha?',
    removed: false,
    edited: false,
    hiddenOnly: false,
    predatesResolution: false,
    replyWindowClosed: false,
    replyWindowUntil: new Date(now.getTime() + 24 * 3_600_000),
    lastInboundAt: now,
    lastHumanReplyAt: null,
    lastAnyFaqHitAt: null,
    recentRuleIds24h: new Set<string>(),
    now,
    ...overrides,
  };
}

describe('fixed FAQ normalization & linear-time matching (#12306)', () => {
  it('normalizes Vietnamese diacritics, đ/Đ, case, and punctuation deterministically in linear time', () => {
    expect(normalizeFaqText('  Địa chỉ ở đâu vậy???  ')).toBe('dia chi o dau vay');
    expect(normalizeFaqText('ĐỊA CHỈ shop ở ĐÂU!')).toBe('dia chi shop o dau');
    expect(normalizeFaqText('Giá bao nhiêu / phí ship?')).toBe('gia bao nhieu phi ship');

    // Adversarial long input must remain bounded and fast (ReDoS-free).
    const start = Date.now();
    const huge = `${'a!'.repeat(20_000)} giờ mở cửa`;
    const norm = normalizeFaqText(huge);
    expect(norm.length).toBeLessThanOrEqual(10_000);
    expect(Date.now() - start).toBeLessThan(250);
  });

  it('deduplicates keywords by normalized form', () => {
    expect(normalizeFaqKeywords(['Giờ mở cửa', 'gio mo cua', 'Mấy giờ mở', '   '])).toEqual([
      'Giờ mở cửa',
      'Mấy giờ mở',
    ]);
  });

  it('supports exact and word-boundary contains modes without false substring hits', () => {
    const priceRule = approvedRule({
      id: 'rule-price',
      name: 'Báo giá',
      matchMode: 'contains',
      keywords: ['giá'],
      replyText: 'Bảng giá chi tiết...',
    });
    const exactHello = approvedRule({
      id: 'rule-exact',
      name: 'Chào chính xác',
      matchMode: 'exact',
      keywords: ['xin chào'],
      replyText: 'Chào bạn!',
    });

    // 'giá' must NOT match inside 'giao hàng' (word-boundary protection).
    expect(matchFaqRule([priceRule], 'Phí giao hàng bao nhiêu?', 'facebook_page')).toBeNull();
    // 'giá' DOES match standalone token 'gia' (diacritic-insensitive).
    expect(matchFaqRule([priceRule], 'Cho mình hỏi gia sản phẩm', 'facebook_page')?.rule.id).toBe('rule-price');

    // Exact mode matches whole normalized message only.
    expect(matchFaqRule([exactHello], 'Xin chào!', 'zalo_oa')?.rule.id).toBe('rule-exact');
    expect(matchFaqRule([exactHello], 'Xin chào shop ơi', 'zalo_oa')).toBeNull();

    // Channel filter respected.
    const fbOnly = approvedRule({ channels: ['facebook_page'] });
    expect(matchFaqRule([fbOnly], 'giờ mở cửa', 'zalo_oa')).toBeNull();
    expect(matchFaqRule([fbOnly], 'giờ mở cửa', 'facebook_page')?.rule.id).toBe(fbOnly.id);
  });

  it('ships four starter templates and rejects WhatsApp in contract channels', () => {
    expect(CONVERSATION_FAQ_STARTER_TEMPLATES.map((t) => t.key)).toEqual(['hours', 'address', 'shipping', 'pricing']);
    const bad = zConversationFaqRuleCreate.safeParse({
      name: 'Test',
      keywords: ['giá'],
      replyText: 'Trả lời cố định',
      channels: ['whatsapp'],
    });
    expect(bad.success).toBe(false);
  });
});

describe('fixed FAQ anti-loop & policy gate (#12306)', () => {
  it('sends fixed owner-approved text when all deterministic guards pass', () => {
    const res = evaluateFaqReplyGate(gateInput());
    expect(res).toEqual({
      send: true,
      ruleId: '00000000-0000-4000-8000-000000000010',
      ruleName: 'Giờ mở cửa',
      matchedKeyword: 'giờ mở cửa',
      text: 'Cửa hàng mở cửa từ 08:30 đến 17:30 mỗi ngày.',
    });
  });

  it('enforces every anti-loop, channel, window, approval, cooldown, and human-silence guard', () => {
    const now = new Date('2026-12-24T04:00:00.000Z');

    expect(evaluateFaqReplyGate(gateInput({ settings: { enabled: false, cooldownMinutes: 15, humanSilenceMinutes: 60 } }))).toEqual({
      send: false,
      reason: 'disabled',
    });
    expect(evaluateFaqReplyGate(gateInput({ direction: 'out' }))).toEqual({ send: false, reason: 'not_inbound' });
    expect(evaluateFaqReplyGate(gateInput({ conversationKind: 'comment_thread' }))).toEqual({ send: false, reason: 'not_direct' });
    expect(evaluateFaqReplyGate(gateInput({ fromBot: true }))).toEqual({ send: false, reason: 'from_bot' });
    expect(evaluateFaqReplyGate(gateInput({ isHistorySync: true }))).toEqual({ send: false, reason: 'history_sync' });
    expect(evaluateFaqReplyGate(gateInput({ removed: true }))).toEqual({ send: false, reason: 'not_new_message' });
    expect(evaluateFaqReplyGate(gateInput({ edited: true }))).toEqual({ send: false, reason: 'not_new_message' });
    expect(evaluateFaqReplyGate(gateInput({ provider: 'whatsapp' }))).toEqual({ send: false, reason: 'channel_not_allowed' });

    // Messenger 24h standard window only (25h-old inbound refused even if 7d HUMAN_AGENT replyWindowUntil is future).
    expect(
      evaluateFaqReplyGate(
        gateInput({
          now,
          provider: 'facebook_page',
          lastInboundAt: new Date(now.getTime() - 25 * 3_600_000),
          replyWindowUntil: new Date(now.getTime() + 5 * 24 * 3_600_000),
        }),
      ),
    ).toEqual({ send: false, reason: 'window_closed' });

    // Zalo OA 48h window allows 30h-old lastInboundAt while still inside 48h.
    expect(
      evaluateFaqReplyGate(
        gateInput({
          now,
          provider: 'zalo_oa',
          lastInboundAt: new Date(now.getTime() - 30 * 3_600_000),
          replyWindowUntil: new Date(now.getTime() + 18 * 3_600_000),
        }),
      ),
    ).toMatchObject({ send: true });

    // Stale message > 15 min skipped.
    expect(
      evaluateFaqReplyGate(gateInput({ now, messageSentAt: new Date(now.getTime() - 20 * 60_000) })),
    ).toEqual({ send: false, reason: 'stale_message' });

    // Human replied within silence window (60 min) -> suppress.
    expect(
      evaluateFaqReplyGate(gateInput({ now, lastHumanReplyAt: new Date(now.getTime() - 30 * 60_000) })),
    ).toEqual({ send: false, reason: 'human_replied_recently' });
    // Human replied > 60 min ago -> allowed.
    expect(
      evaluateFaqReplyGate(gateInput({ now, lastHumanReplyAt: new Date(now.getTime() - 65 * 60_000) })),
    ).toMatchObject({ send: true });

    // Global cooldown (15 min) -> suppress.
    expect(
      evaluateFaqReplyGate(gateInput({ now, lastAnyFaqHitAt: new Date(now.getTime() - 10 * 60_000) })),
    ).toEqual({ send: false, reason: 'global_cooldown' });

    // Per-rule 24h cap -> suppress.
    expect(
      evaluateFaqReplyGate(gateInput({ recentRuleIds24h: new Set(['00000000-0000-4000-8000-000000000010']) })),
    ).toEqual({ send: false, reason: 'rule_cooldown_24h' });

    // Unapproved rule is never eligible even if enabled=true in memory.
    expect(
      evaluateFaqReplyGate(gateInput({ rules: [approvedRule({ approved: false, approvedAt: null, approvedBy: null })] })),
    ).toEqual({ send: false, reason: 'no_match' });
  });
});

describe('PII scrubbing and deterministic repeated-question clustering (AI-off parity)', () => {
  it('detects unfilled bracket placeholders before owner approval', () => {
    expect(hasUnfilledFaqPlaceholder('Cửa hàng mở cửa từ [giờ mở cửa] đến [giờ đóng cửa].')).toBe(true);
    expect(hasUnfilledFaqPlaceholder('Cửa hàng mở cửa từ 08:30 đến 17:30 mỗi ngày.')).toBe(false);
    expect(hasUnfilledFaqPlaceholder('Sản phẩm mẫu [a]')).toBe(false);
  });

  it('scrubs URLs, emails, phone numbers, order codes, addresses, and personal names without corrupting normal Vietnamese questions', () => {
    const out = scrubFaqMiningText(
      'Chào shop, ông Nam và anh Minh (em tên lan) ở 123 Đường Lê Lợi, Phường Bến Nghé hoặc 12 duong nguyen trai muốn kiểm tra đơn #DH-9912, gọi 0901 234 567 hoặc email khach@example.com, link https://shop.vn/a',
    );
    expect(out).not.toContain('0901');
    expect(out).not.toContain('khach@example.com');
    expect(out).not.toContain('https://shop.vn');
    expect(out).not.toContain('#DH-9912');
    expect(out).not.toContain('Lê Lợi');
    expect(out).not.toContain('nguyen trai');
    expect(out).not.toContain('ông Nam');
    expect(out).not.toContain('anh Minh');
    expect(out).not.toContain('tên lan');
    expect(out).toContain('[SDT]');
    expect(out).toContain('[EMAIL]');
    expect(out).toContain('[LINK]');
    expect(out).toContain('[MA]');
    expect(out).toContain('[DIA_CHI]');
    expect(out).toContain('[KHACH]');

    // Ordinary unaccented Vietnamese questions must NEVER be corrupted into [DIA_CHI].
    expect(scrubFaqMiningText('Cho minh hoi tinh phi ship the nao?')).toBe('Cho minh hoi tinh phi ship the nao?');
    expect(scrubFaqMiningText('Shop co quan ao size M khong?')).toBe('Shop co quan ao size M khong?');
  });

  it('computes Vietnam ISO week key consistently', () => {
    expect(vietnamIsoWeekKey(new Date('2026-12-24T04:00:00.000Z'))).toBe('2026-W52');
  });

  it('clusters repeated questions across >= 2 distinct conversations, matches via matchFaqRule, and honors excludedClusterKeys', () => {
    const samples = [
      // Same conversation repeating twice -> counts as 1 (not enough alone)
      { conversationId: 'c1', provider: 'zalo_oa', body: 'Bảo hành sản phẩm mấy tháng vậy shop?' },
      { conversationId: 'c1', provider: 'zalo_oa', body: 'Bảo hành sản phẩm mấy tháng vậy shop?' },
      // Distinct conversations asking about warranty -> cluster count 2
      { conversationId: 'c2', provider: 'zalo_oa', body: 'Sản phẩm bảo hành mấy tháng ạ?' },
      // Already covered by existing keyword 'giờ mở cửa' -> skipped
      { conversationId: 'c3', provider: 'facebook_page', body: 'Giờ mở cửa hôm nay thế nào?' },
      { conversationId: 'c4', provider: 'facebook_page', body: 'Cho hỏi giờ mở cửa với ạ' },
      // Distinct conversations on Facebook -> attributed to Uy
      { conversationId: 'c5', provider: 'facebook_page', body: 'Phí giao hàng nội thành bao nhiêu?' },
      { conversationId: 'c6', provider: 'facebook_page', body: 'Giao hàng nội thành phí bao nhiêu ạ?' },
    ];
    const clusters = clusterRepeatedQuestions(samples, new Set(['gio mo cua']));

    expect(clusters.length).toBe(2);
    expect(clusters.every((c) => !c.keywords.some((k) => normalizeFaqText(k).includes('gio mo cua')))).toBe(true);
    const fbCluster = clusters.find((c) => c.coworker === 'uy');
    const zaloCluster = clusters.find((c) => c.coworker === 'dy');
    expect(fbCluster?.sampleCount).toBe(2);
    expect(zaloCluster?.sampleCount).toBe(2);

    // Every mined cluster's keywords must actually trigger matchFaqRule on its sample questions.
    for (const c of clusters) {
      const candidateRule = approvedRule({ keywords: c.keywords, matchMode: 'contains' });
      const ch = c.coworker === 'uy' ? 'facebook_page' : 'zalo_oa';
      expect(c.sampleQuestions.every((q) => matchFaqRule([candidateRule], q, ch) !== null)).toBe(true);
    }

    // Passing excludedClusterKeys suppresses already-pending or recently dismissed clusters before ranking.
    const filtered = clusterRepeatedQuestions(samples, new Set(['gio mo cua']), new Set([zaloCluster!.clusterKey]));
    expect(filtered.some((c) => c.clusterKey === zaloCluster!.clusterKey)).toBe(false);
    expect(filtered.some((c) => c.clusterKey === fbCluster!.clusterKey)).toBe(true);

    // Non-contiguous words across numbers or scrub markers must never be glued into fake keywords.
    const nonContiguous = clusterRepeatedQuestions(
      [
        { conversationId: 'n1', provider: 'zalo_oa', body: 'size 40 giay https://shop.vn/a' },
        { conversationId: 'n2', provider: 'zalo_oa', body: 'size 40 giay https://shop.vn/b' },
      ],
      new Set(),
    );
    expect(nonContiguous).toHaveLength(0);
  });
});
