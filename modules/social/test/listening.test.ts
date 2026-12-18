// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Vietnamese + English social listening sentiment classification (#9894).
import { describe, expect, it } from 'vitest';
import {
  classifyListeningItem,
  foldListeningText,
  isListeningSpike,
  maskSecretHint,
  sanitizeListeningUrl,
} from '../src/domain/listening.ts';

describe('social listening deterministic classifier (#9894)', () => {
  it('folds Vietnamese diacritics and đ/Đ reliably', () => {
    expect(foldListeningText('Đặt hàng LỪA ĐẢO quá chậm!')).toBe('dat hang lua dao qua cham');
  });

  it('classifies urgent Vietnamese and English complaints', () => {
    const vn = classifyListeningItem({
      body: 'Shop này lừa đảo, giao hàng giả, tôi yêu cầu hoàn tiền ngay lập tức!',
      rating: 1,
    });
    expect(vn.sentiment).toBe('urgent_complaint');

    const en = classifyListeningItem({
      body: 'Total scam! Requesting a chargeback and filing a complaint today.',
      rating: 1,
    });
    expect(en.sentiment).toBe('urgent_complaint');
  });

  it('classifies negative reviews with low ratings or negative keywords', () => {
    const neg = classifyListeningItem({
      body: 'Giao hàng quá chậm, đóng gói sơ sài.',
      rating: 2,
      keywords: ['giao hàng'],
      negativeKeywords: ['sơ sài'],
    });
    expect(neg.sentiment).toBe('negative');
    expect(neg.matchedKeywords).toContain('giao hàng');
    expect(neg.matchedKeywords).toContain('sơ sài');
  });

  it('classifies positive reviews and neutral mentions cleanly', () => {
    const pos = classifyListeningItem({
      body: 'Sản phẩm tuyệt vời, nhân viên nhiệt tình và giao nhanh!',
      rating: 5,
    });
    expect(pos.sentiment).toBe('positive');

    const neutral = classifyListeningItem({
      body: 'Cửa hàng mở cửa từ 8 giờ sáng đến 9 giờ tối tại quận 1.',
    });
    expect(neutral.sentiment).toBe('neutral');
  });

  it('handles Vietnamese negation before positive words without falsely calling it positive', () => {
    const negated = classifyListeningItem({
      body: 'Sản phẩm không tốt như quảng cáo, dịch vụ chưa hài lòng.',
    });
    expect(negated.sentiment === 'negative' || negated.sentiment === 'urgent_complaint').toBe(true);
  });

  it('sanitizes external URLs to http/https only and masks secret hints', () => {
    expect(sanitizeListeningUrl('https://example.com/review/1')).toBe('https://example.com/review/1');
    expect(sanitizeListeningUrl('https://example.com/review 1')).toBeNull();
    expect(sanitizeListeningUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeListeningUrl('data:text/html,hi')).toBeNull();
    expect(sanitizeListeningUrl('   ')).toBeNull();

    expect(maskSecretHint('abcdef123456')).toBe('...3456');
    expect(maskSecretHint('ab')).toBe('****');
  });

  it('evaluates spike thresholds accurately', () => {
    expect(isListeningSpike(2, 3)).toBe(false);
    expect(isListeningSpike(3, 3)).toBe(true);
    expect(isListeningSpike(5, 3)).toBe(true);
  });
});
