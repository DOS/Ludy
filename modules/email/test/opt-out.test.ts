// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic opt-out detection on campaign replies (#9834): strips quoted original campaign messages
// (so campaign unsubscribe footers never trigger false positives) and matches explicit Vietnamese/English
// stop-sending requests while guarding against negations and non-email cancellations.
import { describe, expect, it } from 'vitest';
import { detectDeterministicOptOut, stripQuotedEmailReply } from '../src/domain/opt-out.ts';

describe('stripQuotedEmailReply (#9834)', () => {
  it('strips Gmail/Outlook English and Vietnamese quoted history and signatures', () => {
    const gmail = [
      'Cảm ơn shop, cho tôi báo giá gói 5kg nhé.',
      '',
      'On Mon, Dec 14, 2026 at 10:00 AM Shop <news@shop.example> wrote:',
      '> Ưu đãi tháng 12!',
      '> Nhấn hủy đăng ký để ngừng nhận email này.',
    ].join('\n');
    expect(stripQuotedEmailReply(gmail)).toBe('Cảm ơn shop, cho tôi báo giá gói 5kg nhé.');

    const viGmail = [
      'Vâng cảm ơn ạ.',
      'Vào Th 2, 14 thg 12, 2026 vào lúc 09:00 Shop <news@shop.example> đã viết:',
      '> Nếu không muốn nhận email nữa vui lòng unsubscribe.',
    ].join('\n');
    expect(stripQuotedEmailReply(viGmail)).toBe('Vâng cảm ơn ạ.');

    const outlook = [
      'Tôi muốn hỏi thêm về chương trình này.',
      '-----Original Message-----',
      'From: Shop <news@shop.example>',
      'Unsubscribe anytime',
    ].join('\n');
    expect(stripQuotedEmailReply(outlook)).toBe('Tôi muốn hỏi thêm về chương trình này.');

    const sig = [
      'Gửi bảng giá giúp mình.',
      '-- ',
      'Unsubscribe footer in signature',
    ].join('\n');
    expect(stripQuotedEmailReply(sig)).toBe('Gửi bảng giá giúp mình.');
  });

  it('ignores quoted footer text even when wrapped with > prefixes', () => {
    const body = [
      'Ok bạn gửi mẫu dùng thử nhé.',
      '> To stop receiving these emails, click unsubscribe.',
    ].join('\n');
    expect(stripQuotedEmailReply(body)).toBe('Ok bạn gửi mẫu dùng thử nhé.');
  });
});

describe('detectDeterministicOptOut (#9834)', () => {
  it('matches explicit Vietnamese and English stop-sending phrases', () => {
    const positives = [
      'Ngừng gửi email quảng cáo cho tôi nhé',
      'Vui lòng hủy đăng ký nhận tin giúp mình',
      'Đừng gửi thư cho tôi nữa',
      'Khong nhan email nua nhe',
      'Xóa khỏi danh sách gửi mail đi bạn',
      'Làm ơn đừng spam email nữa',
      'Unsubscribe me please',
      'Please remove me from your mailing list',
      'Stop emailing me!',
      'Opt out',
      'No more emails please',
      'Do not email me again',
      'Stop',
    ];
    for (const body of positives) {
      const res = detectDeterministicOptOut(null, body);
      expect(res.matched, `expected match for: ${body}`).toBe(true);
      expect(res.rule).not.toBeNull();
    }
  });

  it('does NOT trigger on campaign unsubscribe footers inside quoted original mail', () => {
    const body = [
      'Chào bạn, gửi mình báo giá sỉ nhé!',
      '',
      'On Tue, Dec 15, 2026 at 8:00 AM Brand <news@brand.example> wrote:',
      '> Để hủy đăng ký nhận tin hoặc unsubscribe, nhấn vào đây.',
    ].join('\n');
    const res = detectDeterministicOptOut('Re: Ưu đãi tháng 12', body);
    expect(res.matched).toBe(false);
  });

  it('does NOT false-positive on negations, product questions, or order cancellations', () => {
    const negatives = [
      'Tôi không muốn hủy đăng ký, chỉ hỏi thêm giá thôi.',
      'Please do not unsubscribe me, I love these updates.',
      'Tôi muốn hủy đơn hàng #1234 giúp tôi.',
      'Nhờ shop ngừng gửi hàng đợt 2 vì kho đang đầy.',
      'Tôi muốn hủy lịch hẹn ngày mai nhé.',
      'Cảm ơn, gửi thêm thông tin về gói năm giúp mình.',
      'Tôi không nhận email xác nhận đơn hàng.',
      'Sao k gửi cho tôi báo giá mới?',
    ];
    for (const body of negatives) {
      const res = detectDeterministicOptOut(null, body);
      expect(res.matched, `expected no match for: ${body}`).toBe(false);
    }
  });

  it('falls back to a non-Re subject only when the reply body is empty', () => {
    expect(detectDeterministicOptOut('Unsubscribe', '').matched).toBe(true);
    expect(detectDeterministicOptOut('Hủy đăng ký nhận tin', '').matched).toBe(true);
    // Re: subject alone with empty body should not trigger (could be original campaign subject).
    expect(detectDeterministicOptOut('Re: Unsubscribe tips', '').matched).toBe(false);
  });
});
