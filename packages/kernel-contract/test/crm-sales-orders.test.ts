// SPDX-License-Identifier: AGPL-3.0-only
// The sales order inputs and the hand-off schema (#2696, #11937, ADR-0050): an accept names a quote and the version the caller read, a date is a day, how the yes arrived is one of
// seven, a cancellation needs a reason, a delivery names a line (with optional day and positive decimal quantity), an undeliver names a line (with optional deliveryId), and the hand-off carries decimal strings only.
import { describe, expect, it } from 'vitest';
import { QUOTE_ACCEPTED_VIA, SALES_ORDER_REASON_MAX, zQuoteAccept, zQuoteAcceptProposal, zQuoteDecline, zSalesOrder, zSalesOrderCancel, zSalesOrderDeliver, zSalesOrderHandoff, zSalesOrderListQuery, zSalesOrderSummary, zSalesOrderUndeliver } from '../src/crm-sales-orders.ts';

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
