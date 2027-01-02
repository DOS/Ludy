// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant (#12425): payment-reminder proposals must reject external links including bare
// dotted host+path/query/hash patterns, leading-dot/full-width/IDN evasions, and oversized inputs
// in linear time without falsely rejecting ordinary Vietnamese copy, decimals, dates, units,
// version strings, TP.HCM/ abbreviations, or missing-space .Anh/chị salutations.
// Self-contained: imports only vitest and the contract module under test.
import { describe, expect, it } from 'vitest';
import {
  hasOrderPaymentProposalExternalLink,
  zSalesOrderSendPaymentLinkProposal,
} from '../../src/crm-sales-orders.ts';

const id = () => crypto.randomUUID();

describe('payment-reminder external link filter (#12425)', () => {
  const baseProposal = () => ({
    orderId: id(),
    conversationId: id(),
  });

  it('rejects bare dotted host+path links, scheme URLs, www, internal order paths, known TLDs, and full-width evasions', () => {
    const blocked = [
      'Anh/chị thanh toán tại bit.ly/abc nhé.',
      'Xem chi tiết evil.shop/pay',
      'Vào sub.evil.invalid/auth để xác nhận',
      'Mở (bit.ly/abc) ngay',
      'EVIL.SHOP/PAY',
      'Thanh toán qua evil.shop:8080/pay',
      'Mở bit.ly/',
      'Mở evil.shop./pay',
      'Mở bit.ly./abc',
      'Mở evil.shop.:8080/pay',
      'Thanh toán nhé...bit.ly/abc',
      'Nhé…bit.ly/abc',
      '.evil.shop/pay',
      'Giao tại TP.HCM/bit.ly/abc',
      'Xem https://tp.hcm/pay',
      'Xem www.tp.hcm/pay',
      'Xem evil.shop?pay=1',
      'Xem evil.shop#pay',
      'Mở evil.рф/pay',
      'Truy cập evil.xn--p1ai/pay',
      'Mở t.co/xyz',
      'Xem ｂｉｔ．ｌｙ／ａｂｃ',
      'Xem https://evil.example/pay',
      'Xem http://evil.shop/pay',
      'Xem www.evil.shop',
      'Đường dẫn /-/order#secret',
      'Chuyển qua evil.com',
      'Mở shop.vn',
    ];
    for (const message of blocked) {
      expect(hasOrderPaymentProposalExternalLink(message), message).toBe(true);
      expect(zSalesOrderSendPaymentLinkProposal.safeParse({ ...baseProposal(), message }).success, message).toBe(false);
    }
  });

  it('allows ordinary Vietnamese copy, numbers, decimals, dates, units, and version strings without false positives', () => {
    const allowed = [
      'Anh/chị vui lòng kiểm tra và thanh toán đơn hàng DH-2027-0001.',
      'Tỷ lệ 1.5/2 đã hoàn thành.',
      'Đơn giá 1.000.000/tháng hoặc 200.000/cái.',
      'Hạn thanh toán đợt 05.12/2027.',
      'Ghi chú v1.2/v1.3 và v2.0/beta.',
      'Quy cách 1.5kg/túi, liều dùng 1.5ml/lần.',
      'Phiên bản 2.1.0, điểm đánh giá 2.5/3.',
      'Giao tại TP.HCM/Hà Nội.',
      'Khu vực TP.HCM/Q1.',
      'Cảm ơn quý khách.Anh/chị vui lòng thanh toán',
      'Cảm ơn đơn hàng.Anh/chị kiểm tra giúp em.',
      'Anh/chị phản hồi giúp em trong ngày hôm nay ạ.',
    ];
    for (const message of allowed) {
      expect(hasOrderPaymentProposalExternalLink(message), message).toBe(false);
      expect(zSalesOrderSendPaymentLinkProposal.safeParse({ ...baseProposal(), message }).success, message).toBe(true);
    }
  });

  it('handles oversized dotted input in linear time and short-circuits validation before link scanning', () => {
    const dotted = 'a.'.repeat(30_000);
    const start = Date.now();
    expect(hasOrderPaymentProposalExternalLink(dotted)).toBe(false);
    expect(zSalesOrderSendPaymentLinkProposal.safeParse({ ...baseProposal(), message: dotted }).success).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
