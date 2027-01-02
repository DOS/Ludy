// SPDX-License-Identifier: AGPL-3.0-only
// The sales order inputs and the hand-off schema (#2696, #11937, ADR-0050): an accept names a quote and the version the caller read, a date is a day, how the yes arrived is one of
// seven, a cancellation needs a reason, a delivery names a line (with optional day and positive decimal quantity), an undeliver names a line (with optional deliveryId), and the hand-off carries decimal strings only.
import { describe, expect, it } from 'vitest';
import { CHAT_ORDER_PRICE_FROM, QUOTE_ACCEPTED_VIA, SALES_ORDER_REASON_MAX, SALES_ORDER_SOURCE_CHANNELS, hasOrderPaymentProposalExternalLink, zChatOrderSuggestInput, zChatOrderSuggested, zQuoteAccept, zQuoteAcceptProposal, zQuoteDecline, zSalesOrder, zSalesOrderCancel, zSalesOrderCreateDirect, zSalesOrderCreateDirectProposal, zSalesOrderCreateDirectRpc, zSalesOrderDeliver, zSalesOrderHandoff, zSalesOrderListQuery, zSalesOrderSendPaymentLinkProposal, zSalesOrderSummary, zSalesOrderUndeliver } from '../src/crm-sales-orders.ts';

const id = () => crypto.randomUUID();

describe('quote acceptance inputs', () => {
  it('needs the quote and the version the caller read', () => {
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 2 }).success).toBe(true);
    expect(zQuoteAccept.safeParse({ quoteId: id() }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 0 }).success).toBe(false);
    expect(zQuoteDecline.safeParse({ quoteId: id() }).success).toBe(false);
  });

  it('takes a day and one of six ways the yes arrived (with envelope id only for esign), nothing else', () => {
    const envelopeId = id();
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedOn: '2026-11-08', acceptedVia: 'phone' }).success).toBe(true);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedOn: '2026-12-16', acceptedVia: 'esign', acceptedEnvelopeId: envelopeId }).success).toBe(true);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedOn: '2026-12-16', acceptedVia: 'esign' }).success).toBe(true);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedEnvelopeId: envelopeId }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedVia: 'chat', acceptedEnvelopeId: envelopeId }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedOn: '08/11/2026' }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedVia: 'carrier pigeon' }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, acceptedVia: 'public_link' }).success).toBe(false);
    expect(zQuoteAccept.safeParse({ quoteId: id(), version: 1, total: '1' }).success).toBe(false);
    expect(QUOTE_ACCEPTED_VIA).toEqual(['chat', 'email', 'phone', 'in_person', 'other', 'esign', 'public_link']);
  });

  it('excludes esign and acceptedEnvelopeId from AI proposal acceptance inputs', () => {
    expect(zQuoteAcceptProposal.safeParse({ quoteId: id(), version: 1, messageId: id(), acceptedVia: 'chat' }).success).toBe(true);
    expect(zQuoteAcceptProposal.safeParse({ quoteId: id(), version: 1, messageId: id(), acceptedVia: 'esign' }).success).toBe(false);
    expect(zQuoteAcceptProposal.safeParse({ quoteId: id(), version: 1, messageId: id(), acceptedEnvelopeId: id() }).success).toBe(false);
  });

  it('accepts optional acceptedVia and acceptedEnvelopeId on SalesOrderSummary and SalesOrder', () => {
    const summaryBase = {
      id: id(),
      number: 'DH-2026-0001',
      quoteId: id(),
      quoteNumber: 'BG-2026-0001',
      dealId: id(),
      dealTitle: 'Gói năm',
      partyId: id(),
      buyerName: 'Công ty ABC',
      orderDate: '2026-12-16',
      status: 'confirmed' as const,
      subtotal: '3000000',
      vatAmount: '300000',
      total: '3300000',
      lineCount: 1,
      version: 1,
      confirmedAt: '2026-12-16T02:00:00.000Z',
      cancelledAt: null,
    };
    const envId = id();
    expect(zSalesOrderSummary.safeParse({ ...summaryBase, acceptedVia: 'esign', acceptedEnvelopeId: envId }).success).toBe(true);
    expect(
      zSalesOrder.safeParse({
        ...summaryBase,
        acceptedVia: 'esign',
        acceptedEnvelopeId: envId,
        issuerEntityId: id(),
        currency: 'VND',
        buyer: { kind: 'business', name: 'Công ty ABC', taxCode: '0312345678', address: null, email: null },
        cancelReason: null,
        lines: [],
        deliveries: [],
        deliveryTotals: [{ lineNo: 1, deliveredQuantity: '4', remainingQuantity: '6', reversedQuantity: '0', deliveryCount: 1, everFullyDelivered: false }],
      }).success,
    ).toBe(true);
  });

  it('keeps a decline reason and a cancel reason within their column', () => {
    expect(zQuoteDecline.safeParse({ quoteId: id(), version: 1, reason: 'x'.repeat(SALES_ORDER_REASON_MAX) }).success).toBe(true);
    expect(zQuoteDecline.safeParse({ quoteId: id(), version: 1, reason: 'x'.repeat(SALES_ORDER_REASON_MAX + 1) }).success).toBe(false);
    expect(zSalesOrderCancel.safeParse({ orderId: id(), version: 1, reason: 'Khách đổi ý' }).success).toBe(true);
    expect(zSalesOrderCancel.safeParse({ orderId: id(), version: 1, reason: '   ' }).success).toBe(false);
  });

  it('lists by deal, customer or status, and pages by cursor', () => {
    expect(zSalesOrderListQuery.safeParse({ status: 'confirmed', limit: 20, cursor: { createdAt: new Date().toISOString(), id: id() } }).success).toBe(true);
    expect(zSalesOrderListQuery.safeParse({ status: 'open' }).success).toBe(false);
  });
});

describe('the hand-off to Kế toán', () => {
  const line = { lineNo: 1, kind: 'item', stockItemId: null, description: 'x', unit: 'gói', quantity: '2', unitPrice: '1500000', discountPercent: '0', discountAmount: '0', amount: '3000000', vatRate: '10%', vatAmount: '300000' };
  const handoff = {
    orderId: id(),
    orderNumber: 'DH-2026-0001',
    orderDate: '2026-11-08',
    legalEntityId: id(),
    currency: 'VND',
    buyer: { kind: 'business', name: 'Công ty ABC', taxCode: '0312345678', address: null, email: null },
    lines: [line],
    subtotal: '3000000',
    vatAmount: '300000',
    total: '3300000',
  };

  it('accepts the shape of the plan and nothing the order does not carry', () => {
    expect(zSalesOrderHandoff.safeParse(handoff).success).toBe(true);
    expect(zSalesOrderHandoff.safeParse({ ...handoff, currency: 'USD' }).success).toBe(true);
    expect(zSalesOrderHandoff.safeParse({ ...handoff, currency: 'XXX' }).success).toBe(false);
    expect(zSalesOrderHandoff.safeParse({ ...handoff, series: 'C26TAA' }).success).toBe(false);
    expect(zSalesOrderHandoff.safeParse({ ...handoff, buyer: { ...handoff.buyer, kind: 'robot' } }).success).toBe(false);
  });

  it('holds money as strings: a number is refused', () => {
    expect(zSalesOrderHandoff.safeParse({ ...handoff, total: 3300000 }).success).toBe(false);
    expect(zSalesOrderHandoff.safeParse({ ...handoff, lines: [{ ...line, amount: 3000000 }] }).success).toBe(false);
  });
});

describe('delivery inputs (#2697)', () => {
  it('names an order and a line, with a day if the goods left on another one', () => {
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1 }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 3, deliveredOn: '2026-11-08' }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId: id() }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 0 }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 101 }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1.5 }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, deliveredOn: '08/11/2026' }).success).toBe(false);
  });

  it('accepts positive decimal delivery quantities and optional undeliver deliveryId, and rejects invalid quantities or extra fields (#11937)', () => {
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: '1' }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: '0.123456' }).success).toBe(true);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: '0' }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: '-1' }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: '1.1234567' }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, quantity: 1 }).success).toBe(false);
    expect(zSalesOrderDeliver.safeParse({ orderId: id(), lineNo: 1, stockItemId: id() }).success).toBe(false);
    expect(zSalesOrderUndeliver.safeParse({ orderId: id(), lineNo: 1 }).success).toBe(true);
    expect(zSalesOrderUndeliver.safeParse({ orderId: id(), lineNo: 1, deliveryId: id() }).success).toBe(true);
    expect(zSalesOrderUndeliver.safeParse({ orderId: id(), lineNo: 1, deliveryId: 'not-a-uuid' }).success).toBe(false);
    expect(zSalesOrderUndeliver.safeParse({ orderId: id(), lineNo: 1, deliveredOn: '2026-11-08' }).success).toBe(false);
  });
});

describe('direct Sales Orders from Inbox / Chat Commerce (#12121)', () => {
  const line = { kind: 'item' as const, description: 'Áo thun trắng size M', unit: 'cái', quantity: '2', unitPrice: '250000', vatRate: '10%' };

  it('accepts direct order inputs with lines and optional buyer fields, and validates optional idempotencyKey on RPC', () => {
    const convId = id();
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: convId, buyerName: 'Chị Lan', buyerPhone: '0912345678', buyerAddress: '12 Lê Lợi', lines: [line] }).success).toBe(true);
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: convId, partyId: id(), lines: [line], currency: 'USD' }).success).toBe(true);
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: convId, lines: [] }).success).toBe(false);
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: convId, lines: [{ ...line, unitPrice: 250000 }] }).success).toBe(false);
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: convId, lines: [line], sourceChannel: 'zalo_oa' }).success).toBe(false);

    expect(zSalesOrderCreateDirectRpc.safeParse({ conversationId: convId, buyerName: 'Chị Lan', lines: [line], idempotencyKey: id() }).success).toBe(true);
    expect(zSalesOrderCreateDirectRpc.safeParse({ conversationId: convId, buyerName: 'Chị Lan', lines: [line] }).success).toBe(true);
    expect(zSalesOrderCreateDirectRpc.safeParse({ conversationId: convId, buyerName: 'Chị Lan', lines: [line], idempotencyKey: 'not-a-uuid' }).success).toBe(false);
  });

  it('requires messageId on the AI proposal schema and rejects extra keys', () => {
    const convId = id();
    const msgId = id();
    expect(zSalesOrderCreateDirectProposal.safeParse({ conversationId: convId, messageId: msgId, currency: 'VND', lines: [line] }).success).toBe(true);
    expect(zSalesOrderCreateDirectProposal.safeParse({ conversationId: convId, currency: 'VND', lines: [line] }).success).toBe(false);
    expect(zSalesOrderCreateDirectProposal.safeParse({ conversationId: convId, messageId: 'bad', currency: 'VND', lines: [line] }).success).toBe(false);
    expect(zSalesOrderCreateDirectProposal.safeParse({ conversationId: convId, messageId: msgId, currency: 'VND', lines: [line], idempotencyKey: id() }).success).toBe(false);
  });

  it('requires an explicit currency and per-line VAT rate on the AI proposal so later org defaults cannot change the total (#12309)', () => {
    const base = { conversationId: id(), messageId: id() };
    const { vatRate: _vatRate, ...noVat } = line;
    expect(zSalesOrderCreateDirectProposal.safeParse({ ...base, lines: [line] }).success).toBe(false);
    expect(zSalesOrderCreateDirectProposal.safeParse({ ...base, currency: 'VND', lines: [noVat] }).success).toBe(false);
    expect(zSalesOrderCreateDirectProposal.safeParse({ ...base, currency: 'VND', lines: [line, { kind: 'text', description: 'Ghi chú' }] }).success).toBe(true);
    // A person creating the order from the screen still gets the org defaults.
    expect(zSalesOrderCreateDirect.safeParse({ conversationId: base.conversationId, lines: [noVat] }).success).toBe(true);
  });

  it('supports nullable quoteId/dealId/dealTitle plus conversationId and sourceChannel on SalesOrderSummary and SalesOrder', () => {
    const convId = id();
    const directSummary = {
      id: id(),
      number: 'DH-2026-0042',
      quoteId: null,
      quoteNumber: null,
      dealId: null,
      dealTitle: null,
      partyId: id(),
      buyerName: 'Chị Lan',
      orderDate: '2026-12-23',
      status: 'confirmed' as const,
      subtotal: '500000',
      vatAmount: '50000',
      total: '550000',
      lineCount: 1,
      version: 1,
      confirmedAt: '2026-12-23T02:00:00.000Z',
      cancelledAt: null,
      conversationId: convId,
      sourceChannel: 'zalo_oa' as const,
    };
    expect(zSalesOrderSummary.safeParse(directSummary).success).toBe(true);
    expect(zSalesOrderSummary.safeParse({ ...directSummary, sourceChannel: 'unknown_channel' }).success).toBe(false);
    expect(SALES_ORDER_SOURCE_CHANNELS).toContain('zalo_oa');
    expect(SALES_ORDER_SOURCE_CHANNELS).toContain('facebook_page');
    expect(
      zSalesOrder.safeParse({
        ...directSummary,
        issuerEntityId: id(),
        currency: 'VND',
        buyer: { kind: 'consumer', name: 'Chị Lan', taxCode: null, address: '12 Lê Lợi', email: null },
        acceptedVia: 'chat',
        cancelReason: null,
        lines: [],
        deliveries: [],
        deliveryTotals: [],
      }).success,
    ).toBe(true);
    expect(zSalesOrderListQuery.safeParse({ conversationId: convId }).success).toBe(true);
  });

  it('validates Dy chat order suggestion input and tainted proposal output', () => {
    expect(zChatOrderSuggestInput.safeParse({ conversationId: id() }).success).toBe(true);
    expect(zChatOrderSuggestInput.safeParse({ conversationId: id(), currency: 'VND' }).success).toBe(true);
    expect(zChatOrderSuggestInput.safeParse({ conversationId: 'not-a-uuid' }).success).toBe(false);
    expect(CHAT_ORDER_PRICE_FROM).toEqual(['earlier', 'preset', 'message', 'catalog', 'price_list']);
    expect(
      zChatOrderSuggested.safeParse({
        ai: 'used',
        tainted: true,
        buyerName: 'Chị Lan',
        buyerPhone: '0912345678',
        buyerAddress: '12 Lê Lợi',
        citedMessageId: id(),
        lines: [{ description: 'Áo thun', unit: 'cái', quantity: '2', unitPrice: '250000', priceFrom: 'message', vatRate: '10%' }],
      }).success,
    ).toBe(true);
    expect(
      zChatOrderSuggested.safeParse({
        ai: 'used',
        tainted: false,
        buyerName: null,
        buyerPhone: null,
        buyerAddress: null,
        citedMessageId: null,
        lines: [],
      }).success,
    ).toBe(false);
  });
});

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
