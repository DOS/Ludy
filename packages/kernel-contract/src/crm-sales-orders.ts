// SPDX-License-Identifier: AGPL-3.0-only
// CRM sales orders (issue #2696, ADR-0050, plan docs/plan/crm-quotes.md sections 4.7 and 6, step Q4): a person records that a customer accepted a quote, which makes one
// frozen sales order; the order is handed to Kế toán as facts (`SalesOrderHandoff`) that a person turns into an e-invoice draft with Kế toán's own command. Every amount and
// quantity is a decimal string, never a number. No agent holds a command of this file.
import { z } from 'zod';
import { QUOTE_DESCRIPTION_MAX, QUOTE_LINE_KINDS, QUOTE_UNIT_MAX, zQuoteLine } from './crm-quotes.ts';
import { zBaseCurrency, zId } from './schemas.ts';

// The sets are the product's: the CHECK constraints of ludy_crm.sales_order say the same (packages/db/test/check-unions.db.test.ts compares them).
export const SALES_ORDER_STATUSES = ['confirmed', 'cancelled'] as const;
export type SalesOrderStatus = (typeof SALES_ORDER_STATUSES)[number];
// How the customer's yes arrived: a record of it, not a proof (ADR-0050 point 1; Wave 1B-1 #9222 adds 'esign'; #9750 adds 'public_link').
export const QUOTE_ACCEPTED_VIA = ['chat', 'email', 'phone', 'in_person', 'other', 'esign', 'public_link'] as const;
export type QuoteAcceptedVia = (typeof QUOTE_ACCEPTED_VIA)[number];
export const QUOTE_ACCEPTED_VIA_MANUAL = ['chat', 'email', 'phone', 'in_person', 'other', 'esign'] as const;
const QUOTE_ACCEPTED_VIA_PROPOSAL = ['chat', 'email', 'phone', 'in_person', 'other'] as const;
export const SALES_ORDER_PAGE_SIZE = 50;
export const SALES_ORDER_REASON_MAX = 200;

const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
// Positive decimal string with up to 14 integer digits and 6 fractional digits (matching numeric(20,6)).
const zDeliveryQuantity = z
  .string()
  .regex(/^\d{1,14}(?:\.\d{1,6})?$/, 'positive decimal')
  .refine((v) => /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/.test(v), 'quantity must be greater than 0');

// A person records the acceptance of a sent quote: the version the caller read (a second person's change in between is refused), the day the customer said yes (today in
// Vietnam's calendar by default, never in the future) and how it arrived (optionally citing the completed eSign envelope when acceptedVia = 'esign'). The client's idempotency
// key replays the same order after a lost answer.
export const zQuoteAccept = z
  .strictObject({
    quoteId: zId,
    version: z.number().int().min(1),
    acceptedOn: zDate.optional(),
    acceptedVia: z.enum(QUOTE_ACCEPTED_VIA_MANUAL).optional(),
    acceptedEnvelopeId: zId.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.acceptedEnvelopeId !== undefined && v.acceptedVia !== 'esign') {
      ctx.addIssue({ code: 'custom', message: 'acceptedEnvelopeId requires acceptedVia = esign', path: ['acceptedEnvelopeId'] });
    }
  });
export type QuoteAccept = z.infer<typeof zQuoteAccept>;
// What an AI coworker proposes when a customer wrote that they accept a sent quote (#6820, owner decision 2026-12-06): the original's own input plus the id of the customer's message it
// cites (keeping only messaging/manual channels; eSign acceptance stays a person's direct action in UI). The twin checks the citation, drops it, and runs `crm.quote.accept` with the
// rest as the approver, so every check of the original still runs then.
export const zQuoteAcceptProposal = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  acceptedOn: zDate.optional(),
  acceptedVia: z.enum(QUOTE_ACCEPTED_VIA_PROPOSAL).optional(),
  messageId: zId,
});
export type QuoteAcceptProposal = z.infer<typeof zQuoteAcceptProposal>;
export const zQuoteDecline = z.strictObject({
  quoteId: zId,
  version: z.number().int().min(1),
  reason: z.string().trim().max(SALES_ORDER_REASON_MAX).nullable().optional(),
});
export type QuoteDecline = z.infer<typeof zQuoteDecline>;
export const zQuoteDecided = z.strictObject({ quoteId: z.string(), status: z.enum(['accepted', 'declined']), orderId: z.string().nullable(), orderNumber: z.string().nullable() });
export type QuoteDecided = z.infer<typeof zQuoteDecided>;

export const zSalesOrderRef = z.strictObject({ orderId: zId });
export const zSalesOrderCancel = z.strictObject({ orderId: zId, version: z.number().int().min(1), reason: z.string().trim().min(1).max(SALES_ORDER_REASON_MAX) });
// A person marks a goods line of a confirmed order delivered (full remaining quantity by default, or a positive partial quantity up to remaining; today in Vietnam's calendar
// by default, not before the order's day, never after today) or takes back a specific delivery (a reversing row, never a deletion) and may re-deliver up to remaining quantity (#2697, #11937, ADR-0050 point 4).
export const zSalesOrderDeliver = z.strictObject({
  orderId: zId,
  lineNo: z.number().int().min(1).max(100),
  quantity: zDeliveryQuantity.optional(),
  deliveredOn: zDate.optional(),
});
export type SalesOrderDeliver = z.infer<typeof zSalesOrderDeliver>;
export const zSalesOrderUndeliver = z.strictObject({
  orderId: zId,
  lineNo: z.number().int().min(1).max(100),
  deliveryId: zId.optional(),
});
export type SalesOrderUndeliver = z.infer<typeof zSalesOrderUndeliver>;
// One delivery batch of an order line as stored and returned by the order read: its id, line number, decimal quantity, delivery day, and whether it was reversed.
export const zSalesOrderDelivery = z.strictObject({
  id: z.string(),
  lineNo: z.number().int(),
  quantity: z.string(),
  deliveredOn: z.string(),
  reversed: z.boolean(),
});
export type SalesOrderDelivery = z.infer<typeof zSalesOrderDelivery>;
// The order read lists at most this many delivery batches per line: the batches still active first, then the newest. Every quantity is in `deliveryTotals`, never a sum of the listed batches.
export const SALES_ORDER_LINE_DELIVERIES_MAX = 20;
// What one goods line's whole delivery history adds up to, computed by the database (#12061). `everFullyDelivered`: the active quantity reached the ordered quantity at some moment, even
// if batches were taken back since. The screen records the whole-line stock-out only at that moment, so a line that never got there has no stock to return.
export const zSalesOrderDeliveryTotals = z.strictObject({
  lineNo: z.number().int(),
  deliveredQuantity: z.string(),
  remainingQuantity: z.string(),
  reversedQuantity: z.string(),
  deliveryCount: z.number().int(),
  everFullyDelivered: z.boolean(),
});
export type SalesOrderDeliveryTotals = z.infer<typeof zSalesOrderDeliveryTotals>;
export const zSalesOrderDeliveryChanged = z.strictObject({
  orderId: z.string(),
  lineNo: z.number().int(),
  delivery: zSalesOrderDelivery,
  deliveredQuantity: z.string(),
  remainingQuantity: z.string(),
  // Set by `crm.sales_order.undeliver` only: see zSalesOrderDeliveryTotals.
  everFullyDelivered: z.boolean().optional(),
});
export type SalesOrderDeliveryChanged = z.infer<typeof zSalesOrderDeliveryChanged>;
export const zSalesOrderListQuery = z.strictObject({
  dealId: zId.optional(),
  partyId: zId.optional(),
  status: z.enum(SALES_ORDER_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.strictObject({ createdAt: z.iso.datetime(), id: zId }).optional(),
});

// An order without its lines, for lists and the deal's tab. The invoiced and delivered state of its lines is read from Kế toán and is not part of it (ADR-0050 point 2).
export const zSalesOrderSummary = z.strictObject({
  id: z.string(),
  number: z.string(),
  quoteId: z.string(),
  quoteNumber: z.string().nullable(),
  dealId: z.string(),
  dealTitle: z.string(),
  partyId: z.string(),
  buyerName: z.string(),
  orderDate: z.string(),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string().optional(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  lineCount: z.number().int(),
  version: z.number().int(),
  confirmedAt: z.string(),
  cancelledAt: z.string().nullable(),
  acceptedVia: z.enum(QUOTE_ACCEPTED_VIA).nullable().optional(),
  acceptedEnvelopeId: z.string().nullable().optional(),
});
export type SalesOrderSummary = z.infer<typeof zSalesOrderSummary>;

export const zSalesOrderBuyer = z.strictObject({
  kind: z.enum(['business', 'consumer']),
  name: z.string(),
  taxCode: z.string().nullable(),
  address: z.string().nullable(),
  email: z.string().nullable(),
});
export type SalesOrderBuyer = z.infer<typeof zSalesOrderBuyer>;

export const zSalesOrder = zSalesOrderSummary.extend({
  issuerEntityId: z.string(),
  currency: zBaseCurrency,
  buyer: zSalesOrderBuyer,
  acceptedVia: z.enum(QUOTE_ACCEPTED_VIA).nullable(),
  cancelReason: z.string().nullable(),
  lines: z.array(zQuoteLine),
  // The delivery batches, at most SALES_ORDER_LINE_DELIVERIES_MAX per line; a reversed one is marked, so the screen can say it was taken back.
  deliveries: z.array(zSalesOrderDelivery),
  // One entry per goods line, delivered or not, over its whole history.
  deliveryTotals: z.array(zSalesOrderDeliveryTotals),
});
export type SalesOrder = z.infer<typeof zSalesOrder>;
export const zSalesOrderPage = z.strictObject({ items: z.array(zSalesOrderSummary), next: z.strictObject({ createdAt: z.string(), id: z.string() }).nullable() });
export type SalesOrderPage = z.infer<typeof zSalesOrderPage>;

// What Kế toán takes to make an e-invoice draft (ADR-0050 point 3, plan 6.1): everything it needs and nothing it fills itself (the series, the template, the payment
// method). Read by `crm.sales_order.handoff` (R0, refuses a cancelled order) and carried by the browser to Kế toán's own command, which re-checks all of it.
export const zSalesOrderHandoffLine = z.strictObject({
  lineNo: z.number().int(),
  kind: z.enum(QUOTE_LINE_KINDS),
  stockItemId: zId.nullable(),
  description: z.string().max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().max(QUOTE_UNIT_MAX).nullable(),
  quantity: z.string().nullable(),
  unitPrice: z.string().nullable(),
  discountPercent: z.string(),
  // What the percent came to on the line, rounded half up (plan 4.4), so Kế toán can take either form of a discount.
  discountAmount: z.string(),
  amount: z.string(),
  vatRate: z.string().nullable(),
  vatAmount: z.string(),
});
export const zSalesOrderHandoff = z.strictObject({
  orderId: zId,
  orderNumber: z.string(),
  orderDate: z.string(),
  legalEntityId: zId,
  currency: zBaseCurrency,
  buyer: zSalesOrderBuyer,
  lines: z.array(zSalesOrderHandoffLine),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
});
export type SalesOrderHandoff = z.infer<typeof zSalesOrderHandoff>;
export type SalesOrderHandoffLine = z.infer<typeof zSalesOrderHandoffLine>;

// Bounded read-only sales-order facts for HR Stage 39C commission attribution (#10856).
// Zero buyer PII (no buyer name/tax code/address/email); capped at 500 rows per call.
export const CRM_SALES_ORDER_COMMISSION_FACTS_MAX = 500;

export const zSalesOrderCommissionFactsQuery = z
  .strictObject({
    periodMonth: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'YYYY-MM')
      .optional(),
    fromDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
      .optional(),
    toDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
      .optional(),
    issuerEntityId: z.uuid().optional(),
    orderIds: z
      .array(z.uuid())
      .min(1)
      .max(CRM_SALES_ORDER_COMMISSION_FACTS_MAX)
      .optional(),
    excludeOrderIds: z.array(z.uuid()).max(2000).optional(),
    ownerUserIds: z.array(z.uuid()).min(1).max(500).optional(),
    cursor: z
      .strictObject({
        orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD'),
        orderId: z.uuid(),
      })
      .optional(),
    includeCancelled: z.boolean().default(true),
    limit: z
      .number()
      .int()
      .min(1)
      .max(CRM_SALES_ORDER_COMMISSION_FACTS_MAX)
      .default(CRM_SALES_ORDER_COMMISSION_FACTS_MAX),
  })
  .refine(
    (v) =>
      v.periodMonth !== undefined ||
      (v.fromDate !== undefined && v.toDate !== undefined) ||
      (v.orderIds !== undefined && v.orderIds.length > 0),
    { message: 'periodMonth, fromDate/toDate, or orderIds is required' },
  );
export type SalesOrderCommissionFactsQuery = z.input<typeof zSalesOrderCommissionFactsQuery>;

export const zSalesOrderCommissionFact = z.strictObject({
  orderId: z.uuid(),
  orderNumber: z.string(),
  dealId: z.uuid(),
  partyId: z.uuid(),
  issuerEntityId: z.uuid().nullable(),
  ownerUserId: z.uuid().nullable(),
  createdBy: z.uuid().nullable(),
  orderDate: z.string(),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string().optional(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  confirmedAt: z.string(),
  cancelledAt: z.string().nullable(),
});
export type SalesOrderCommissionFact = z.infer<typeof zSalesOrderCommissionFact>;

export const zSalesOrderCommissionFactsResult = z.strictObject({
  items: z.array(zSalesOrderCommissionFact),
  truncated: z.boolean(),
});
export type SalesOrderCommissionFactsResult = z.infer<typeof zSalesOrderCommissionFactsResult>;
