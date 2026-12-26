// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Vietnamese phone anti-sniping detection, PII redaction,
// keyword comment-to-DM matching, STOP/HỦY opt-out parsing, private reply composition,
// and uncaptured comment intent clustering (#12845, Wave I1).
import { describe, expect, it } from 'vitest';
import {
  clusterUncapturedComments,
  composeCommentPrivateReplyText,
  detectVietnamesePhoneNumbers,
  isCommentDmOptOutText,
  matchCommentRule,
  normalizeCommentKeywords,
  redactVietnamesePhones,
  type CommentRuleCandidate,
} from '../src/conversation-comment-automation.ts';

// Synthetic non-MST-valid 10-digit Vietnamese phone fixtures (pii-scan + mst-fixture-guard safe).
const PHONE_09 = '0900000111';
const PHONE_03 = '0380000111';
const PHONE_05 = '0560000111';
const PHONE_07 = '0700000111';
const PHONE_08 = '0810000111';
const PHONE_LANDLINE = '02800001111';

function makeRule(overrides: Partial<CommentRuleCandidate> = {}): CommentRuleCandidate {
  return {
    id: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a10',
    name: 'Hỏi giá',
    priority: 100,
    matchMode: 'contains',
    keywords: ['giá', 'ib giá'],
    replyText: 'Chào bạn, bảng giá chi tiết ở đây nhé.',
    channels: ['facebook_page', 'instagram'],
    linkKind: null,
    linkSlug: null,
    enabled: true,
    approved: true,
    approvedAt: '2026-12-20T00:00:00.000Z',
    approvedBy: '0197a1c2-7b3e-7c11-9a55-3f2d8e6b4a11',
    ...overrides,
  };
}

describe('detectVietnamesePhoneNumbers & redactVietnamesePhones (#12845)', () => {
  it('detects standard Vietnamese mobile and landline numbers and returns only { matched, count }', () => {
    for (const phone of [PHONE_09, PHONE_03, PHONE_05, PHONE_07, PHONE_08, PHONE_LANDLINE]) {
      const res = detectVietnamesePhoneNumbers(`Shop gọi mình qua ${phone} nha`);
      expect(res).toEqual({ matched: true, count: 1 });
      expect(Object.keys(res).sort()).toEqual(['count', 'matched']);
    }
  });

  it('detects +84/84, dotted/spaced/dashed, parenthesized, fullwidth, zero-width, and adjacent-digit order comments', () => {
    const cases = [
      'Gọi +84 900 000 111 giúp mình',
      'SĐT 84-900-000-111 nhé',
      '(+84) 380.000.111 tư vấn',
      '0900.000.111',
      '0900 000 111',
      '0900_000_111',
      '０９０００００１１１',
      '090\u200B0000\u200C111',
      '0900000111 2 cái',
      'size 0 0900000111',
      '+84900000111 2 cái',
      '028 0000 1111 5 hộp',
    ];
    for (const sample of cases) {
      expect(detectVietnamesePhoneNumbers(sample), sample).toEqual({ matched: true, count: 1 });
    }
    expect(detectVietnamesePhoneNumbers(`Số 1: ${PHONE_09}, số 2: ${PHONE_03}`)).toEqual({ matched: true, count: 2 });
  });

  it('ignores prices, dates, short hotlines, URLs, order tags, 12-digit CCCD, and invalid prefixes', () => {
    const nonPhones = [
      'Giá 150.000đ hay 1.250.000 đ vậy shop?',
      'Ngày giao 25/12/2026 hoặc 2026-12-25',
      'Hotline 1900 1234',
      'Mã đơn #0900000111 đã thanh toán',
      'Xem tại https://example.com/order/0900000111 nhé',
      'CCCD 079095012345 không phải số điện thoại',
      'Đơn DH0900000111 chưa giao',
      'Số sai đầu 0100000111 và 0400000111 và 0600000111',
    ];
    for (const sample of nonPhones) {
      expect(detectVietnamesePhoneNumbers(sample), sample).toEqual({ matched: false, count: 0 });
    }
  });

  it('redacts Vietnamese phone numbers to [SDT] while preserving surrounding text and adjacent quantities', () => {
    expect(redactVietnamesePhones(`Chốt đơn giúp mình ${PHONE_09} và +84 380.000.111`)).toBe(
      'Chốt đơn giúp mình [SDT] và [SDT]',
    );
    expect(redactVietnamesePhones(`${PHONE_09} 2 cái`)).toBe('[SDT] 2 cái');
    expect(redactVietnamesePhones(`size 0 ${PHONE_09}`)).toBe('size 0 [SDT]');
    expect(redactVietnamesePhones('Giá 250.000đ ship Q1')).toBe('Giá 250.000đ ship Q1');
  });
});

describe('matchCommentRule & normalizeCommentKeywords (#12845)', () => {
  it('matches diacritic-insensitively across contains and exact modes and honors channel filters', () => {
    const rules = [
      makeRule({ id: 'r-exact', matchMode: 'exact', keywords: ['bao gia'], channels: ['facebook_page'] }),
      makeRule({ id: 'r-contains', matchMode: 'contains', keywords: ['giá', 'ship'], channels: ['facebook_page', 'instagram'] }),
    ];

    expect(matchCommentRule(rules, 'Báo giá', 'facebook_page')?.rule.id).toBe('r-exact');
    expect(matchCommentRule(rules, 'Báo giá', 'instagram')?.rule.id).toBe('r-contains');
    expect(matchCommentRule(rules, 'Cho mình hỏi gia bao nhiêu?', 'instagram')?.rule.id).toBe('r-contains');
    expect(matchCommentRule(rules, 'Đẹp quá shop ơi', 'facebook_page')).toBeNull();
  });

  it('deduplicates normalized keywords while preserving display form', () => {
    expect(normalizeCommentKeywords(['  Giá  ', 'gia', 'IB', 'ib'])).toEqual(['Giá', 'IB']);
  });
});

describe('isCommentDmOptOutText & composeCommentPrivateReplyText (#12845)', () => {
  it('recognizes Vietnamese and English opt-out phrases and ignores normal questions', () => {
    for (const phrase of ['STOP', 'stop', 'Hủy', 'huỷ nhận', 'ngừng gửi', 'không nhận tin', 'unsubscribe']) {
      expect(isCommentDmOptOutText(phrase), phrase).toBe(true);
    }
    for (const normal of ['Cho mình xin giá', 'Shop có ship tỉnh không?', 'Stop thinking and buy this!']) {
      expect(isCommentDmOptOutText(normal), normal).toBe(false);
    }
  });

  it('appends verified same-org links cleanly and respects Instagram 1000-char limit', () => {
    expect(composeCommentPrivateReplyText('Chào bạn!', 'https://ludy.vn/p/bang-gia', 'facebook_page')).toBe(
      'Chào bạn!\nhttps://ludy.vn/p/bang-gia',
    );
    const longReply = 'A'.repeat(1200);
    const igComposed = composeCommentPrivateReplyText(longReply, 'https://ludy.vn/p/bang-gia', 'instagram');
    expect(igComposed.length).toBeLessThanOrEqual(1000);
    expect(igComposed.endsWith('\nhttps://ludy.vn/p/bang-gia')).toBe(true);
  });
});

describe('clusterUncapturedComments (#12845)', () => {
  it('clusters repeated uncaptured comments deterministically and strips all phone PII from samples', () => {
    const clusters = clusterUncapturedComments(
      [
        { messageId: 'm1', conversationId: 'c1', provider: 'facebook_page', body: `Tư vấn size áo giúp mình ${PHONE_09}` },
        { messageId: 'm2', conversationId: 'c2', provider: 'instagram', body: 'Tư vấn size áo với shop ơi' },
        { messageId: 'm3', conversationId: 'c3', provider: 'facebook_page', body: 'Hỏi giá sản phẩm này' },
      ],
      new Set(['gia']),
    );
    expect(clusters.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(clusters);
    expect(serialized).not.toContain(PHONE_09);
  });

  it('extracts high-intent unigrams from multi-word comments regardless of position', () => {
    const clusters = clusterUncapturedComments(
      [
        { messageId: 'm1', conversationId: 'c1', provider: 'facebook_page', body: 'Cho mình xin link với shop ơi' },
        { messageId: 'm2', conversationId: 'c2', provider: 'instagram', body: 'Shop gửi link đặt hàng nhé' },
      ],
      new Set(),
    );
    expect(clusters.some((c) => c.clusterKey === 'link' && c.sampleCount === 2)).toBe(true);
  });
});
