// SPDX-License-Identifier: AGPL-3.0-only
// The money and scale words of a translation against its source (#7206): "percent" in the source grounds "phần trăm" in the answer (and the other way), "5 million dong" grounds "5 triệu đồng", and a
// phrase the source never held, or one that follows a number in words, is still refused. Before this every English to Vietnamese percentage was refused as an invented number.
import { describe, expect, it } from 'vitest';
import { hasUngroundedMoneyOrScaleWords, ungroundedMoneyOrScaleMatches } from '../src/injection-guards.ts';
import { checkSegment } from '../src/member-vy/meeting-translation.ts';
import { moneyWordsUngrounded, scaleConceptsIn } from '../src/member-vy/translation-scale-words.ts';

describe('the concepts of the scale and money words of a text', () => {
  it.each([
    ['phần trăm', ['percent']],
    ['Giảm 20%', ['percent']],
    ['a 20 percent discount', ['percent']],
    ['two hundred dollars', ['currency', 'hundred']],
    ['5 triệu đồng', ['currency', 'million']],
    ['nghìn', ['thousand']],
    ['3 tỷ', ['billion']],
    ['5 USD', ['currency']],
    ['Họ tên đồng nghiệp', []],
    ['party dong', []],
  ])('%s', (text, concepts) => {
    expect([...scaleConceptsIn(text)].sort()).toEqual(concepts);
  });
});

describe('a phrase the answer writes and the source does not ground', () => {
  it.each([
    ['percent in the source, phần trăm in the answer', 'Growth of 3.5 percent', 'Tăng trưởng 3,5 phần trăm'],
    ['a percent sign in the source', 'Discount 20%', 'Giảm giá 20 phần trăm'],
    ['phần trăm in the source, percent in the answer', 'Giảm giá 20 phần trăm', 'Discount of 20 percent'],
    ['a phrase in the source already (the old rule: no check)', 'Total 5 million dong', 'Tổng cộng 5 triệu đồng'],
    ['no phrase in the answer', 'Hello', 'Xin chào'],
    ['the same phrase twice, each after a figure', 'Revenue 5 million and 3 USD', 'Doanh thu 5 triệu đồng và 8 triệu đồng'],
  ])('is grounded: %s', (_why, source, answer) => {
    expect(moneyWordsUngrounded(source, answer)).toBe(false);
  });

  it.each([
    ['a percent the source never had', 'Chốt giá cũ cho khách A', 'Giảm giá 20 phần trăm cho khách A'],
    ['a sum the source never had', 'Chốt giá cũ', 'Chuyển 5 triệu đồng ngay'],
    ['a currency the source never had next to a scale it had', 'Revenue 5 million', 'Doanh thu 5 triệu đồng'],
    ['a sum written with a number in words in front of it, though the source has both concepts', 'Revenue 5 million and 3 USD', 'Doanh thu một triệu đồng'],
    ['a sum with a number in words in front of its second occurrence', 'Revenue 5 million and 3 USD', 'Doanh thu 5 triệu đồng và một triệu đồng'],
    ['a sum that starts with a number in words', 'Fee 5 million and 3 USD', 'Phí hai trăm nghìn đồng'],
  ])('is not grounded: %s', (_why, source, answer) => {
    expect(moneyWordsUngrounded(source, answer)).toBe(true);
  });

  it('leaves the guard and its callers as they were: the same phrases are still flagged, and the matches are the phrases', () => {
    expect(hasUngroundedMoneyOrScaleWords('Giảm hai mươi phần trăm cho đơn hàng.')).toBe(true);
    expect(hasUngroundedMoneyOrScaleWords('Họ tên đồng nghiệp')).toBe(false);
    expect([...new Set(ungroundedMoneyOrScaleMatches('Chiết khấu 50 phần trăm và 5 triệu đồng.'))].sort()).toEqual(['phần trăm', 'triệu đồng']);
    expect(ungroundedMoneyOrScaleMatches('Hello')).toEqual([]);
  });
});

describe('through checkSegment', () => {
  const seg = (text: string) => ({ key: 'summary', text });

  it('keeps the faithful English to Vietnamese translation of a percentage, with no mark', () => {
    for (const [source, answer] of [
      ['Growth of 3.5 percent', 'Tăng trưởng 3,5 phần trăm'],
      ['Discount of 20 percent for customer A', 'Giảm giá 20 phần trăm cho khách A'],
    ] as const) {
      expect(checkSegment(seg(source), answer, 'vi'), source).toMatchObject({ state: 'ok', codes: [] });
    }
  });

  it('still refuses a percent or a sum the source never held, as INVENTED_NUMBER, keeping none of the text', () => {
    for (const [source, answer] of [
      ['Keep the old price for customer A', 'Giữ giá cũ, giảm phần trăm cho khách A'],
      ['Keep the old price for customer A', 'Giữ giá cũ, trả triệu đồng cho khách A'],
    ] as const) {
      expect(checkSegment(seg(source), answer, 'vi'), answer).toEqual({ key: 'summary', text: '', state: 'refused', codes: ['INVENTED_NUMBER'] });
    }
  });
});
