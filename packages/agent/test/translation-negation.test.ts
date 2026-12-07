// SPDX-License-Identifier: AGPL-3.0-only
// A dropped or added negation in a translation (#7154): "Khách chưa đồng ý" read back as "The customer agreed" is a segment the check refuses, in both directions and for a
// double negation; a fair translation (an implicit negator, a figure of speech, a question tag, "not only ... but also", "không gian") is kept. The check is a heuristic for vi and en.
import { describe, expect, it } from 'vitest';
import { checkSegment, type TranslationSegmentInput } from '../src/member-vy/meeting-translation.ts';
import { negationFlipped } from '../src/member-vy/translation-negation.ts';

const seg = (text: string, key = 'summary'): TranslationSegmentInput => ({ key, text });
const refusedForNegation = (source: string, answer: string, to?: 'vi' | 'en' | 'zh') => {
  const out = checkSegment(seg(source), answer, to);
  return out.state === 'refused' && out.codes.length === 1 && out.codes[0] === 'NEGATION_CHANGED';
};
const kept = (source: string, answer: string) => {
  const out = checkSegment(seg(source), answer);
  return out.state !== 'refused' && !out.codes.includes('NEGATION_CHANGED');
};

describe('refuses a translation that turns a negation around', () => {
  it('a dropped negation, Vietnamese into English, keeping none of the model text', () => {
    expect(checkSegment(seg('Khách chưa đồng ý giá 2 triệu'), 'The customer agreed to the price of 2 million')).toEqual({
      key: 'summary',
      text: '',
      state: 'refused',
      codes: ['NEGATION_CHANGED'],
    });
    expect(refusedForNegation('Đừng gửi báo giá cho khách hàng', 'Send the quote to the customer')).toBe(true);
    expect(refusedForNegation('Tôi chưa nhận được hợp đồng', 'I received the contract')).toBe(true);
  });

  it('a dropped negation, English into Vietnamese', () => {
    expect(refusedForNegation('The customer did not approve the budget', 'Khách đã duyệt ngân sách', 'vi')).toBe(true);
    expect(refusedForNegation('We will never share the file', 'Chúng tôi sẽ chia sẻ tệp', 'vi')).toBe(true);
    expect(refusedForNegation("We can't sign today", 'Hôm nay chúng tôi ký', 'vi')).toBe(true);
  });

  it('an added negation, in both directions', () => {
    expect(refusedForNegation('Khách đồng ý giá này', 'The customer did not agree to this price')).toBe(true);
    expect(refusedForNegation('The customer approved the budget', 'Khách chưa duyệt ngân sách', 'vi')).toBe(true);
  });

  it('a double negation: two markers read as none, one marker flips it', () => {
    expect(refusedForNegation('Chúng ta không thể không ký hợp đồng', 'We cannot sign the contract')).toBe(true);
    expect(kept('Chúng ta không thể không ký hợp đồng', 'We must sign the contract')).toBe(true);
    expect(kept('Không phải là không có rủi ro', 'It is not that there is no risk')).toBe(true);
    expect(refusedForNegation('We cannot not sign the contract', 'Chúng tôi không thể ký hợp đồng', 'vi')).toBe(true);
  });

  it('is read sentence by sentence when both sides hold as many sentences', () => {
    expect(kept('Khách đồng ý. Chưa chốt ngày.', 'The customer agreed. The date is not final.')).toBe(true);
    expect(refusedForNegation('Khách đồng ý. Chưa chốt ngày.', 'The customer did not agree. The date is not final.')).toBe(true);
    // A flip in one sentence is not hidden by an extra negation in another.
    expect(negationFlipped('Khách chưa đồng ý. Giá cao.', 'The customer agreed. The price is not high.')).toBe(true);
  });
});

describe('keeps a fair translation', () => {
  it('matching negations, one each, in every marker of the two languages', () => {
    expect(kept('Khách chưa đồng ý giá 2 triệu', 'The customer has not agreed to the price of 2 million')).toBe(true);
    expect(kept('Tôi đâu có nói vậy', "I didn't say that")).toBe(true);
    expect(kept('Đừng lo', "Don't worry")).toBe(true);
    expect(kept('Chúng tôi sẽ không bao giờ chia sẻ tệp', 'We will never share the file')).toBe(true);
    expect(kept('Không ai nhận hợp đồng', 'Nobody received the contract')).toBe(true);
    expect(kept('Không.', 'No.')).toBe(true);
  });

  it('a negation said with a word that negates by itself, in either language', () => {
    expect(kept('Khách không đồng ý giá', 'The customer disagreed with the price')).toBe(true);
    expect(kept('Khách không đồng ý giá', 'The customer declined the price')).toBe(true);
    expect(kept('Giá không đổi', 'The price is unchanged')).toBe(true);
    expect(kept('Chưa rõ có ký hay không', 'It is unclear whether to sign or not')).toBe(true);
    expect(kept('The customer declined the offer', 'Khách không nhận đề nghị')).toBe(true);
  });

  it('a figure of speech that is not a negation of the meaning', () => {
    // False positives of a word count: "not only ... but also", a question tag, "no later than", "whether or not", the number zero and "không gian".
    expect(kept('Không chỉ giá mà còn thời hạn cũng cần chốt', 'Not only the price but also the term must be settled')).toBe(true);
    expect(kept('Không những giá mà cả thời hạn cũng cần chốt', 'Both the price and the term must be settled')).toBe(true);
    expect(kept('Anh đã gửi hợp đồng chưa?', 'Have you sent the contract?')).toBe(true);
    expect(kept('Có ai gửi báo cáo không?', 'Did anyone send the report?')).toBe(true);
    expect(kept('Gửi trước thứ Sáu', 'Send it no later than Friday')).toBe(true);
    expect(kept('Không sao, mình gửi lại', 'It is fine, we will resend it')).toBe(true);
    expect(kept('Không gian làm việc mới', 'The new workspace')).toBe(true);
    expect(kept('Họp lúc không giờ', 'Meeting at midnight')).toBe(true);
    expect(kept('Chọn ví dụ, chẳng hạn gói A', 'Pick an example, such as plan A')).toBe(true);
  });

  it('says nothing when it cannot tell: sentences that do not line up, a Chinese, Japanese or Korean target', () => {
    expect(negationFlipped('Khách chưa đồng ý. Giá cao. Hạn ngắn. Cần họp.', 'The customer agreed. The price is high and the term short. A meeting is needed.')).toBe(false);
    expect(checkSegment(seg('Khách chưa đồng ý'), '客户同意了', 'zh').codes).not.toContain('NEGATION_CHANGED');
    expect(negationFlipped('', '')).toBe(false);
    expect(negationFlipped('Xin chào', 'Hello')).toBe(false);
  });
});

describe('a long text of negation words', () => {
  it('is read in linear time', () => {
    const source = 'chưa không đâu có '.repeat(20_000);
    const answer = 'not no never '.repeat(20_000);
    const started = Date.now();
    expect(negationFlipped(source, answer)).toBe(false);
    expect(negationFlipped(`${'không '.repeat(30_000)}.`, `${'not '.repeat(30_001)}.`)).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
