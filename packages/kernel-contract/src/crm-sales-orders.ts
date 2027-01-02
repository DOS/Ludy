// SPDX-License-Identifier: AGPL-3.0-only
// CRM sales orders (issue #2696, ADR-0050, plan docs/plan/crm-quotes.md sections 4.7 and 6, step Q4): a person records that a customer accepted a quote, which makes one
// frozen sales order; the order is handed to Kế toán as facts (`SalesOrderHandoff`) that a person turns into an e-invoice draft with Kế toán's own command. Every amount and
// quantity is a decimal string, never a number. No agent holds a command of this file.
import { z } from 'zod';
import { zPartyLoyaltyCompact } from './crm-loyalty.ts';
import {
  MILESTONE_MAX_COUNT,
  MILESTONE_MIN_COUNT,
  zMilestoneSummary,
  zSalesOrderPaymentMilestone,
  zSalesOrderPaymentMilestoneInput,
  type MilestoneSummary,
  type PublicSalesOrderMilestone,
} from './crm-payment-milestones.ts';
import {
  zWarrantyMonthsOptional,
  type OrderWarrantyPublicStatus,
  type PublicOrderReturnClaim,
} from './crm-order-returns.ts';
import { zResolvedPartyPriceListInfo, zSuggestedBundle } from './crm-price-lists.ts';
import {
  zChatOrderSuggestedPromo,
  zPromoCodeValue,
} from './crm-promo-codes.ts';
import {
  QUOTE_DESCRIPTION_MAX,
  QUOTE_LINE_KINDS,
  QUOTE_LINES_MAX,
  QUOTE_PAYMENT_PAID_SOURCES,
  QUOTE_PAYMENT_PROPOSED_SOURCES,
  QUOTE_PAYMENT_STATUSES,
  QUOTE_STOCK_WARNING_KINDS,
  QUOTE_SUGGEST_STATES,
  QUOTE_UNIT_MAX,
  QUOTE_VAT_RATE_MAX,
  zQuoteLine,
  type QuoteLineKind,
  type QuotePaymentPaidSource,
  type QuotePaymentProposedSource,
  type QuotePaymentStatus,
} from './crm-quotes.ts';
import { markHiddenText } from './invisible-chars.ts';
import { zPublicPaymentCollectionView, type PublicPaymentCollectionView } from './payment-collection.ts';
import { zBaseCurrency, zId, type LocalizationPack } from './schemas.ts';

// The sets are the product's: the CHECK constraints of ludy_crm.sales_order say the same (packages/db/test/check-unions.db.test.ts compares them).
export const SALES_ORDER_STATUSES = ['pending_confirmation', 'confirmed', 'cancelled'] as const;
export type SalesOrderStatus = (typeof SALES_ORDER_STATUSES)[number];
// Source channel of a direct chat-commerce or self-service landing-page sales order (#12121, #12504).
export const SALES_ORDER_SOURCE_CHANNELS = [
  'zalo_oa',
  'facebook_page',
  'instagram',
  'whatsapp',
  'telegram',
  'threads',
  'youtube',
  'google_business',
  'tiktok_shop',
  'email',
  'bio_inquiry',
  'web_chat',
  'landing_page',
  'web_inquiry',
  'sandbox',
] as const;
export type SalesOrderSourceChannel = (typeof SALES_ORDER_SOURCE_CHANNELS)[number];
// How the customer's yes arrived: a record of it, not a proof (ADR-0050 point 1; Wave 1B-1 #9222 adds 'esign'; #9750 adds 'public_link').
export const QUOTE_ACCEPTED_VIA = ['chat', 'email', 'phone', 'in_person', 'other', 'esign', 'public_link'] as const;
export type QuoteAcceptedVia = (typeof QUOTE_ACCEPTED_VIA)[number];
export const QUOTE_ACCEPTED_VIA_MANUAL = ['chat', 'email', 'phone', 'in_person', 'other', 'esign'] as const;
const QUOTE_ACCEPTED_VIA_PROPOSAL = ['chat', 'email', 'phone', 'in_person', 'other'] as const;
export const SALES_ORDER_PAGE_SIZE = 50;
export const SALES_ORDER_REASON_MAX = 200;

// Sales Order VietQR transfer code, public payment/tracking link, and payment status (#12303, Wave E1).
export const ORDER_PAYMENT_CODE_PREFIX = 'LDYDH' as const;
export const ORDER_PAYMENT_CODE_PATTERN = /^LDYDH[A-Z0-9]{8}$/;
export const ORDER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const ORDER_PAGE_PATH = '/-/order' as const;
export const ORDER_LINK_DEFAULT_DAYS = 90;
export const ORDER_LINK_MIN_DAYS = 1;
export const ORDER_LINK_MAX_DAYS = 180;
export const ORDER_LINKS_MAX = 20;
export const ORDER_UNPAID_WAKE_HOURS = 24;
export const ORDER_PAYMENT_REMINDER_MAX = 1500;
export const ORDER_FULFILLMENT_STATUSES = ['pending', 'partial', 'delivered'] as const;
export type OrderFulfillmentStatus = (typeof ORDER_FULFILLMENT_STATUSES)[number];
export const ORDER_PAYMENT_REMINDER_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed', 'refused'] as const;
export type OrderPaymentReminderAiState = (typeof ORDER_PAYMENT_REMINDER_AI_STATES)[number];
export type SalesOrderPaymentStatus = QuotePaymentStatus;
export type SalesOrderPaymentProposedSource = QuotePaymentProposedSource;
export type SalesOrderPaymentPaidSource = QuotePaymentPaidSource;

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
export const zSalesOrderConfirm = z.strictObject({ orderId: zId, version: z.number().int().min(1) });
export type SalesOrderConfirm = z.infer<typeof zSalesOrderConfirm>;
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
  conversationId: zId.optional(),
  status: z.enum(SALES_ORDER_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.strictObject({ createdAt: z.iso.datetime(), id: zId }).optional(),
});

// An order without its lines, for lists and the deal's tab. The invoiced and delivered state of its lines is read from Kế toán and is not part of it (ADR-0050 point 2).
// Direct chat-commerce orders (#12121) have quoteId = null, dealId = null, dealTitle = null, and optional conversationId / sourceChannel attribution.
export const zSalesOrderSummary = z.strictObject({
  id: z.string(),
  number: z.string(),
  quoteId: z.string().nullable(),
  quoteNumber: z.string().nullable(),
  dealId: z.string().nullable(),
  dealTitle: z.string().nullable(),
  partyId: z.string(),
  buyerName: z.string(),
  orderDate: z.string(),
  status: z.enum(SALES_ORDER_STATUSES),
  currency: z.string().optional(),
  subtotal: z.string(),
  vatAmount: z.string(),
  total: z.string(),
  promoCodeId: zId.nullable().optional(),
  promoCode: z.string().nullable().optional(),
  promoDiscountAmount: z.string().optional(),
  giftCardId: zId.nullable().optional(),
  giftCardCode: z.string().nullable().optional(),
  giftCardAppliedAmount: z.string().optional(),
  affiliatePartnerId: zId.nullable().optional(),
  affiliateCode: z.string().nullable().optional(),
  lineCount: z.number().int(),
  version: z.number().int(),
  confirmedAt: z.string(),
  cancelledAt: z.string().nullable(),
  acceptedVia: z.enum(QUOTE_ACCEPTED_VIA).nullable().optional(),
  acceptedEnvelopeId: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  landingPageId: z.string().nullable().optional(),
  sourceChannel: z.enum(SALES_ORDER_SOURCE_CHANNELS).nullable().optional(),
  partyLoyalty: zPartyLoyaltyCompact.nullable().optional(),
  paymentCode: z.string().nullable().optional(),
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES).optional(),
  paymentProposedAt: z.string().nullable().optional(),
  paymentProposedSource: z.enum(QUOTE_PAYMENT_PROPOSED_SOURCES).nullable().optional(),
  paymentProposedRefId: z.string().nullable().optional(),
  paymentProposedAmount: z.string().nullable().optional(),
  paymentPaidAt: z.string().nullable().optional(),
  paymentPaidSource: z.enum(QUOTE_PAYMENT_PAID_SOURCES).nullable().optional(),
  paymentPaidAmount: z.string().nullable().optional(),
  milestoneSummary: zMilestoneSummary.nullable().optional(),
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
  milestones: z.array(zSalesOrderPaymentMilestone).optional(),
});
export type SalesOrder = z.infer<typeof zSalesOrder>;
export const zSalesOrderPage = z.strictObject({ items: z.array(zSalesOrderSummary), next: z.strictObject({ createdAt: z.string(), id: z.string() }).nullable() });
export type SalesOrderPage = z.infer<typeof zSalesOrderPage>;

// Direct Sales Orders from Inbox / Chat Commerce (Wave D1, #12121):
// A human creates a confirmed sales order directly from a conversation (or contact) without a prior quote or deal.
const zDirectQuantity = z.string().regex(/^\d{1,14}(?:\.\d{1,6})?$/, 'decimal string, at most six decimals');
const zDirectUnitPrice = z.string().regex(/^\d{1,16}(?:\.\d{1,8})?$/, 'decimal string, at most eight decimals');
const zDirectDiscount = z.string().regex(/^\d{1,3}(?:\.\d{1,2})?$/, 'decimal string, at most two decimals');
const DIRECT_VAT_RATE_INPUT_MAX = QUOTE_VAT_RATE_MAX - 1;

const zDirectOrderItemLineInput = z.strictObject({
  kind: z.literal('item'),
  description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().trim().min(1).max(QUOTE_UNIT_MAX).nullable().optional(),
  quantity: zDirectQuantity,
  unitPrice: zDirectUnitPrice,
  discountPercent: zDirectDiscount.optional(),
  vatRate: z.string().trim().min(1).max(DIRECT_VAT_RATE_INPUT_MAX).optional(),
  stockItemId: zId.nullable().optional(),
  quotePresetId: zId.nullable().optional(),
  warrantyMonths: zWarrantyMonthsOptional,
});
const zDirectOrderTextLineInput = z.strictObject({
  kind: z.literal('text'),
  description: z.string().trim().min(1).max(QUOTE_DESCRIPTION_MAX),
});

export const zDirectOrderLineInput = z.discriminatedUnion('kind', [zDirectOrderItemLineInput, zDirectOrderTextLineInput]);
// An AI proposal states the VAT rate on every priced line, and the published JSON Schema says so (#12309).
const zProposalOrderLineInput = z.discriminatedUnion('kind', [
  zDirectOrderItemLineInput.extend({
    vatRate: z
      .string({ error: 'Đề xuất đơn hàng từ AI phải ghi rõ thuế suất cho từng dòng hàng; hãy đề xuất lại' })
      .trim()
      .min(1)
      .max(DIRECT_VAT_RATE_INPUT_MAX),
  }),
  zDirectOrderTextLineInput,
]);
export type DirectOrderLineInput = z.infer<typeof zDirectOrderLineInput>;

const zSalesOrderCreateDirectShape = z.strictObject({
  conversationId: zId.optional(),
  partyId: zId.optional(),
  dealId: zId.optional(),
  buyerName: z.string().trim().min(1).max(400).optional(),
  buyerPhone: z.string().trim().min(1).max(40).nullable().optional(),
  buyerAddress: z.string().trim().min(1).max(500).nullable().optional(),
  buyerEmail: z.string().trim().min(3).max(254).nullable().optional(),
  orderDate: zDate.optional(),
  currency: zBaseCurrency.optional(),
  acceptedVia: z.enum(QUOTE_ACCEPTED_VIA_PROPOSAL).optional(),
  promoCode: zPromoCodeValue.nullable().optional(),
  lines: z.array(zDirectOrderLineInput).min(1).max(QUOTE_LINES_MAX),
  milestones: z
    .array(zSalesOrderPaymentMilestoneInput)
    .refine((items) => items.length === 0 || (items.length >= MILESTONE_MIN_COUNT && items.length <= MILESTONE_MAX_COUNT), {
      message: `milestones must be empty or have between ${MILESTONE_MIN_COUNT} and ${MILESTONE_MAX_COUNT} tranches`,
    })
    .optional(),
});

function validateDirectOrder(
  v: z.infer<typeof zSalesOrderCreateDirectShape>,
  ctx: z.RefinementCtx,
): void {
  if (!v.lines.some((line) => line.kind === 'item')) {
    ctx.addIssue({ code: 'custom', message: 'at least one priced item line is required', path: ['lines'] });
  }
  if (v.partyId === undefined && v.conversationId === undefined && v.buyerName === undefined) {
    ctx.addIssue({ code: 'custom', message: 'partyId, conversationId, or buyerName is required', path: ['buyerName'] });
  }
}

export const zSalesOrderCreateDirect = zSalesOrderCreateDirectShape.superRefine(validateDirectOrder);
export type SalesOrderCreateDirect = z.infer<typeof zSalesOrderCreateDirect>;

export const zSalesOrderCreateDirectRpc = zSalesOrderCreateDirectShape
  .extend({ idempotencyKey: z.uuid().optional() })
  .superRefine(validateDirectOrder);
export type SalesOrderCreateDirectRpc = z.infer<typeof zSalesOrderCreateDirectRpc>;

export const DIRECT_ORDER_PROPOSAL_LINES_MAX = 20;
// Keep serialized proposal lines strictly below the Inbox engage view cap (VALUE_MAX = 8000) so approvers always see 100% of every line without truncation, even after hidden-char expansion.
export const DIRECT_ORDER_PROPOSAL_LINES_MAX_CHARS = 7500;

export function findDirectOrderProposalLinesIssue(lines: readonly DirectOrderLineInput[]): string | null {
  if (!Array.isArray(lines) || lines.length === 0) {
    return 'Đơn hàng phải có ít nhất 1 dòng hàng hóa';
  }
  if (lines.length > DIRECT_ORDER_PROPOSAL_LINES_MAX) {
    return `Đề xuất đơn hàng từ AI chỉ hỗ trợ tối đa ${DIRECT_ORDER_PROPOSAL_LINES_MAX} dòng hàng để người duyệt xem đầy đủ`;
  }
  if (!lines.some((line) => line.kind === 'item')) {
    return 'Đơn hàng phải có ít nhất 1 dòng hàng hóa có đơn giá';
  }
  const serialized = JSON.stringify(lines);
  if (
    serialized.length > DIRECT_ORDER_PROPOSAL_LINES_MAX_CHARS ||
    markHiddenText(serialized).length > DIRECT_ORDER_PROPOSAL_LINES_MAX_CHARS
  ) {
    return 'Nội dung các dòng hàng trong đề xuất quá dài; hãy rút gọn xuống tối đa 7.500 ký tự để người duyệt xem đầy đủ';
  }
  return null;
}

// Proposal-only twin for an AI coworker proposing a direct sales order from a customer chat message (#12121, ADR-0051).
// Requires both conversationId and the cited customer messageId; the twin verifies the citation, strips messageId,
// and delegates to crm.sales_order.create_direct as the approving human.
export const zSalesOrderCreateDirectProposal = z
  .strictObject({
    conversationId: zId,
    messageId: zId,
    partyId: zId.optional(),
    dealId: zId.optional(),
    buyerName: z.string().trim().min(1).max(400).optional(),
    buyerPhone: z.string().trim().min(1).max(40).nullable().optional(),
    buyerAddress: z.string().trim().min(1).max(500).nullable().optional(),
    buyerEmail: z.string().trim().min(3).max(254).nullable().optional(),
    orderDate: zDate.optional(),
    // Required here, optional for a person: a proposal waits for approval, and an omitted currency or VAT rate would be
    // filled from the org defaults of that later moment, so the approved total could differ from the stored order (#12309).
    currency: zBaseCurrency,
    acceptedVia: z.enum(QUOTE_ACCEPTED_VIA_PROPOSAL).optional(),
    lines: z.array(zProposalOrderLineInput).min(1).max(DIRECT_ORDER_PROPOSAL_LINES_MAX),
  })
  .superRefine((v, ctx) => {
    const issue = findDirectOrderProposalLinesIssue(v.lines);
    if (issue) {
      ctx.addIssue({ code: 'custom', message: issue, path: ['lines'] });
    }
  });
export type SalesOrderCreateDirectProposal = z.infer<typeof zSalesOrderCreateDirectProposal>;

// Dy's tainted order draft extracted from recent inbound customer messages in an Inbox conversation (#12121):
// read-only, metered under crm.chat_order_suggest, never writes to the database; human reviews and submits.
export const CHAT_ORDER_PRICE_FROM = ['earlier', 'preset', 'message', 'catalog', 'price_list'] as const;
export type ChatOrderPriceFrom = (typeof CHAT_ORDER_PRICE_FROM)[number];

export const zChatOrderSuggestInput = z.strictObject({
  conversationId: zId,
  currency: zBaseCurrency.optional(),
});
export type ChatOrderSuggestInput = z.infer<typeof zChatOrderSuggestInput>;

export const zChatOrderSuggestedLine = z.strictObject({
  description: z.string().min(1).max(QUOTE_DESCRIPTION_MAX),
  unit: z.string().max(QUOTE_UNIT_MAX).nullable(),
  quantity: z.string(),
  unitPrice: z.string().nullable(),
  priceFrom: z.enum(CHAT_ORDER_PRICE_FROM).nullable(),
  vatRate: z.string().max(QUOTE_VAT_RATE_MAX).nullable(),
  stockItemId: zId.nullable().optional(),
  stockSku: z.string().max(100).nullable().optional(),
  stockOnHand: z.string().nullable().optional(),
  stockWarning: z.enum(QUOTE_STOCK_WARNING_KINDS).nullable().optional(),
  stockProvisional: z.boolean().optional(),
  floorUnitPrice: z.string().nullable().optional(),
  belowFloor: z.boolean().optional(),
  matchedMinQuantity: z.string().nullable().optional(),
});
export type ChatOrderSuggestedLine = z.infer<typeof zChatOrderSuggestedLine>;

export const zChatOrderSuggested = z.strictObject({
  ai: z.enum(QUOTE_SUGGEST_STATES),
  tainted: z.literal(true),
  buyerName: z.string().max(400).nullable(),
  buyerPhone: z.string().max(40).nullable(),
  buyerAddress: z.string().max(500).nullable(),
  citedMessageId: z.string().nullable(),
  lines: z.array(zChatOrderSuggestedLine),
  suggestedPromo: zChatOrderSuggestedPromo.nullable().optional(),
  appliedPriceList: zResolvedPartyPriceListInfo.nullable().optional(),
  suggestedBundles: z.array(zSuggestedBundle).optional(),
});
export type ChatOrderSuggested = z.infer<typeof zChatOrderSuggested>;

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
  promoCode: z.string().nullable().optional(),
  promoDiscountAmount: z.string().optional(),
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
  dealId: z.uuid().nullable(),
  partyId: z.uuid(),
  issuerEntityId: z.uuid().nullable(),
  ownerUserId: z.uuid().nullable(),
  createdBy: z.uuid().nullable(),
  orderDate: z.string(),
  status: z.enum(SALES_ORDER_STATUSES),
  sourceChannel: z.enum(SALES_ORDER_SOURCE_CHANNELS).nullable().optional(),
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

// Sales Order VietQR, public tracking/payment link (/-/order#<token>), and Dy payment reminder contracts (#12303, Wave E1).
export const zPublicOrderVietQr = z.strictObject({
  status: z.enum(['pending', 'paid']),
  transferCode: z.string().regex(ORDER_PAYMENT_CODE_PATTERN),
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  bankCode: z.string().min(1).max(32).nullable(),
  accountNumber: z.string().min(1).max(40).nullable(),
  qrData: z.string().min(1).max(1024).nullable(),
  paidAt: z.string().nullable(),
});
export type PublicOrderVietQr = z.infer<typeof zPublicOrderVietQr>;

export interface PublicOrderShipment {
  carrier: string;
  status: string;
  trackingCode: string | null;
  expectedDeliveryAt: string | null;
  statusAt: string | null;
}

// Public order document served by POST /api/order/view (ludy_crm.sales_order_link_view):
// strictly zero buyer PII, zero recipient PII, and zero internal UUIDs.
export interface OrderPublicDocument {
  number: string;
  orderDate: string;
  status: SalesOrderStatus;
  confirmedAt: string;
  cancelledAt: string | null;
  currency: string;
  localizationPack: LocalizationPack;
  subtotal: string;
  vatAmount: string;
  promoCode?: string | null;
  promoDiscountAmount?: string;
  giftCardCode?: string | null;
  giftCardAppliedAmount?: string;
  total: string;
  paymentCode: string | null;
  paymentStatus: SalesOrderPaymentStatus;
  paymentPaidAt: string | null;
  seller: {
    name: string;
    taxCode: string | null;
    address: string | null;
    phone: string | null;
    email: string | null;
    bankNote: string | null;
  };
  hasLogo: boolean;
  lines: {
    lineNo: number;
    kind: QuoteLineKind;
    description: string;
    unit: string | null;
    quantity: string | null;
    unitPrice: string | null;
    discountPercent: string;
    vatRate: string | null;
    amount: string;
    vatAmount: string;
    deliveredQuantity: string;
    deliveredOn?: string | null;
    warrantyMonths?: number | null;
    warrantyExpiresOn?: string | null;
    warrantyStatus?: OrderWarrantyPublicStatus;
    hasOpenClaim?: boolean;
  }[];
  fulfillment: {
    status: OrderFulfillmentStatus;
    deliveredLines: number;
    totalLines: number;
    shipments: PublicOrderShipment[];
  };
  returnClaims?: PublicOrderReturnClaim[];
  paymentCollection: PublicPaymentCollectionView | null;
  vietQr: PublicOrderVietQr | null;
  hasPartialCollection?: boolean;
  milestones?: PublicSalesOrderMilestone[];
  milestoneSummary?: MilestoneSummary | null;
}

export const zOrderLinkCreate = z.strictObject({
  orderId: zId,
  rotate: z.boolean().optional(),
  expiresInDays: z.number().int().min(ORDER_LINK_MIN_DAYS).max(ORDER_LINK_MAX_DAYS).optional(),
});
export type OrderLinkCreate = z.infer<typeof zOrderLinkCreate>;

export const zOrderLinkCreated = z.strictObject({
  linkId: z.string(),
  orderId: z.string(),
  token: z.string(),
  expiresAt: z.string(),
  path: z.string(),
  paymentCode: z.string().nullable(),
});
export type OrderLinkCreated = z.infer<typeof zOrderLinkCreated>;

export const zOrderLinkRevoke = z.strictObject({
  linkId: zId,
});
export type OrderLinkRevoke = z.infer<typeof zOrderLinkRevoke>;

export const zOrderLinkRevoked = z.strictObject({
  linkId: z.string(),
  revoked: z.literal(true),
});
export type OrderLinkRevoked = z.infer<typeof zOrderLinkRevoked>;

export const zOrderLinkSummary = z.strictObject({
  id: z.string(),
  expiresAt: z.string(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  firstViewedAt: z.string().nullable(),
  views: z.number().int().min(0),
  active: z.boolean(),
});
export type OrderLinkSummary = z.infer<typeof zOrderLinkSummary>;

export const zOrderPaymentInfo = z.strictObject({
  orderId: z.string(),
  orderNumber: z.string(),
  status: z.enum(SALES_ORDER_STATUSES),
  version: z.number().int().min(1),
  currency: zBaseCurrency,
  total: z.string(),
  giftCardCode: z.string().nullable().optional(),
  giftCardAppliedAmount: z.string().optional(),
  amountDue: z.string().optional(),
  paymentCode: z.string().nullable(),
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES),
  linkedQuotePaymentStatus: z.enum(QUOTE_PAYMENT_STATUSES).nullable().optional(),
  paymentProposedAt: z.string().nullable(),
  paymentProposedSource: z.enum(QUOTE_PAYMENT_PROPOSED_SOURCES).nullable(),
  paymentProposedRefId: z.string().nullable(),
  paymentProposedAmount: z.string().nullable(),
  paymentPaidAt: z.string().nullable(),
  paymentPaidSource: z.enum(QUOTE_PAYMENT_PAID_SOURCES).nullable(),
  paymentPaidAmount: z.string().nullable(),
  bankNote: z.string().nullable(),
  vietQr: zPublicOrderVietQr.nullable(),
  paymentCollection: zPublicPaymentCollectionView.nullable(),
  hasPartialCollection: z.boolean().optional(),
  milestones: z.array(zSalesOrderPaymentMilestone).optional(),
  milestoneSummary: zMilestoneSummary.nullable().optional(),
  links: z.array(zOrderLinkSummary),
});
export type OrderPaymentInfo = z.infer<typeof zOrderPaymentInfo>;

export const zOrderConfirmPayment = z.strictObject({
  orderId: zId,
  version: z.number().int().min(1),
  mode: z.enum(['confirm_proposal', 'manual']).default('confirm_proposal'),
});
export type OrderConfirmPayment = z.infer<typeof zOrderConfirmPayment>;

export const zOrderDismissPaymentProposal = z.strictObject({
  orderId: zId,
  version: z.number().int().min(1),
});
export type OrderDismissPaymentProposal = z.infer<typeof zOrderDismissPaymentProposal>;

export const zOrderSyncPaymentMatches = z.strictObject({
  orderId: zId.optional(),
  referenceId: z.string().trim().min(1).max(128).optional(),
});
export type OrderSyncPaymentMatches = z.infer<typeof zOrderSyncPaymentMatches>;

export const zOrderSyncPaymentMatchesResult = z.strictObject({
  checked: z.number().int().min(0),
  proposed: z.number().int().min(0),
  proposedOrderIds: z.array(zId),
});
export type OrderSyncPaymentMatchesResult = z.infer<typeof zOrderSyncPaymentMatchesResult>;

// Cross-module deterministic Finance query contracts for Sales Order VietQR & bank-feed matching (#12303).
export const zFinanceOrderPaymentMatchCandidate = z.strictObject({
  orderId: zId,
  issuerEntityId: zId,
  paymentCode: z.string().regex(ORDER_PAYMENT_CODE_PATTERN),
  quoteId: zId.nullable().optional(),
  quotePaymentCode: z.string().regex(/^LDYQ[A-Z0-9]{8}$/).nullable().optional(),
  total: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: z.literal('VND'),
  confirmedOn: zDate,
});
export type FinanceOrderPaymentMatchCandidate = z.infer<typeof zFinanceOrderPaymentMatchCandidate>;

export const zFinanceOrderPaymentMatchQuery = z.strictObject({
  orders: z.array(zFinanceOrderPaymentMatchCandidate).max(200),
});
export type FinanceOrderPaymentMatchQuery = z.infer<typeof zFinanceOrderPaymentMatchQuery>;

export const zFinanceOrderPaymentMatchItem = z.strictObject({
  orderId: zId,
  source: z.enum(QUOTE_PAYMENT_PROPOSED_SOURCES),
  refId: zId,
  amount: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  matchedOn: zDate,
});
export type FinanceOrderPaymentMatchItem = z.infer<typeof zFinanceOrderPaymentMatchItem>;

export const zFinanceOrderPaymentMatchResult = z.strictObject({
  matches: z.array(zFinanceOrderPaymentMatchItem),
});
export type FinanceOrderPaymentMatchResult = z.infer<typeof zFinanceOrderPaymentMatchResult>;

export const zFinanceOrderVietQrInfoQuery = z.strictObject({
  orderId: zId,
  issuerEntityId: zId,
  quoteId: zId.nullable().optional(),
  quotePaymentCode: z.string().regex(/^LDYQ[A-Z0-9]{8}$/).nullable().optional(),
  paymentCode: z.string().regex(ORDER_PAYMENT_CODE_PATTERN).nullable(),
  total: z.string().regex(/^\d{1,16}(\.\d{1,4})?$/),
  currency: zBaseCurrency,
  paymentStatus: z.enum(QUOTE_PAYMENT_STATUSES),
  hasMilestones: z.boolean().optional(),
});
export type FinanceOrderVietQrInfoQuery = z.infer<typeof zFinanceOrderVietQrInfoQuery>;

export const zFinanceOrderVietQrInfoResult = z.strictObject({
  bankCandidates: z.array(z.strictObject({ bankCode: z.string(), accountNumber: z.string() })).max(10),
  paymentCollection: zPublicPaymentCollectionView.nullable(),
  hasPartialCollection: z.boolean(),
});
export type FinanceOrderVietQrInfoResult = z.infer<typeof zFinanceOrderVietQrInfoResult>;

const ORDER_PAYMENT_PROPOSAL_BIDI_RE = /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/;
// Matches scheme URLs, www. hosts, internal /-/order paths, bare dotted hosts followed by a path
// (e.g. "bit.ly/abc", "evil.shop/pay", "sub.evil.invalid/auth", "evil.shop:8080/pay"), or bare hosts
// with common TLDs. Requiring an alphabetic/punycode TLD before `/` avoids false positives on ordinary
// numbers, dates, decimals, and version strings such as "1.5/2", "1.000.000/tháng", "05.12/2027", or "v1.2/v1.3".
// Matches scheme URLs, www. hosts, internal /-/order paths, and bare hosts with common TLDs in linear time.
export const ORDER_PAYMENT_PROPOSAL_URL_RE =
  /(?:https?:\/\/|www\.|\/-\/order\b|\b[a-z0-9-]+\.(?:com|vn|net|org|io|co|me|so|app|xyz|info|biz|example)\b)/i;

const HOST_LABEL_CHAR_RE = /^[\p{L}\p{N}-]$/u;
const HOST_TLD_RE = /^(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu;
const ASCII_DIGIT_RE = /^[0-9]$/;
const SPACE_CHAR_RE = /^\s$/u;

// Linear O(N) backward scan from '/', '?', and '#' delimiters to catch bare dotted host+path/query/hash
// patterns (e.g. "bit.ly/abc", "evil.shop?pay=1", "evil.shop#pay", "evil.рф/pay", "evil.shop:8080/pay")
// without backtracking on long dotted inputs or falsely flagging numbers/decimals/versions ("1.5/2", "v1.2/v1.3").
function hasBareDottedHostDelimiter(value: string): boolean {
  const chars = Array.from(value);
  let lastDelimiter = -1;
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] as string;
    if (ch !== '/' && ch !== '?' && ch !== '#') continue;
    const prevBreak = lastDelimiter;
    lastDelimiter = i;
    if ((ch === '?' || ch === '#') && (i + 1 >= chars.length || SPACE_CHAR_RE.test(chars[i + 1] as string))) {
      continue;
    }
    let end = i;
    let portStart = end;
    while (portStart > prevBreak + 1 && ASCII_DIGIT_RE.test(chars[portStart - 1] as string) && end - portStart < 6) {
      portStart -= 1;
    }
    if (portStart < end && end - portStart <= 5 && portStart > prevBreak + 1 && chars[portStart - 1] === ':') {
      end = portStart - 1;
    }
    if (end > prevBreak + 1 && chars[end - 1] === '.') end -= 1;
    const tldEnd = end;
    let p = end;
    while (p > prevBreak + 1 && HOST_LABEL_CHAR_RE.test(chars[p - 1] as string)) {
      p -= 1;
    }
    if (p === tldEnd) continue;
    if (!HOST_TLD_RE.test(chars.slice(p, tldEnd).join(''))) continue;
    if (p <= prevBreak + 1 || chars[p - 1] !== '.') continue;
    const prevLabelEnd = p - 1;
    if (prevLabelEnd > prevBreak + 1 && HOST_LABEL_CHAR_RE.test(chars[prevLabelEnd - 1] as string)) {
      return true;
    }
  }
  return false;
}

export function hasOrderPaymentProposalExternalLink(value: string): boolean {
  const normalized = value.normalize('NFKC');
  // Exempt unambiguous Vietnamese city abbreviation "TP.HCM/" (".hcm" is not a public TLD)
  // and missing-space salutation ".Anh/chị", while keeping scheme, www, subdomain, and chained-URL checks intact.
  const sanitized = normalized
    .replace(/(?<![a-z0-9-/:.])TP\.HCM(?=\/(?!\/))/gi, ' ')
    .replace(/(?<=\p{L}\.)anh(?=\/chị(?!\p{L}))/giu, ' ');
  return ORDER_PAYMENT_PROPOSAL_URL_RE.test(sanitized) || hasBareDottedHostDelimiter(sanitized);
}

function hasOrderPaymentProposalControlChar(value: string): boolean {
  if (ORDER_PAYMENT_PROPOSAL_BIDI_RE.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) return true;
  }
  return false;
}

// Dy proposal-only action: send an order payment/tracking reminder link into a customer conversation (R2, human-approved).
export const zSalesOrderSendPaymentLinkProposal = z
  .strictObject({
    orderId: zId,
    conversationId: zId,
    milestoneId: zId.optional(),
    message: z.string().trim().min(1).max(ORDER_PAYMENT_REMINDER_MAX),
    lastSeenSeq: z.number().int().min(0).optional(),
  })
  .superRefine((val, ctx) => {
    // Do not run link/control scans on already-oversized values rejected by .max(ORDER_PAYMENT_REMINDER_MAX).
    if (val.message.length > ORDER_PAYMENT_REMINDER_MAX) return;
    if (hasOrderPaymentProposalControlChar(val.message)) {
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'Reminder message must not contain control or hidden characters',
      });
    }
    if (hasOrderPaymentProposalExternalLink(val.message)) {
      ctx.addIssue({
        code: 'custom',
        path: ['message'],
        message: 'Reminder message must not contain links or domains; Ludy appends the official order link automatically',
      });
    }
  });
export type SalesOrderSendPaymentLinkProposal = z.infer<typeof zSalesOrderSendPaymentLinkProposal>;

// On-demand Dy reminder drafting for a confirmed sales order (read-only, metered, deterministic fallback with AI off).
export const zOrderPaymentReminderDraftInput = z.strictObject({
  orderId: zId,
  milestoneId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
  publicUrl: z.string().trim().max(500).optional(),
});
export type OrderPaymentReminderDraftInput = z.infer<typeof zOrderPaymentReminderDraftInput>;

export const zOrderPaymentReminderDraft = z.strictObject({
  ai: z.enum(ORDER_PAYMENT_REMINDER_AI_STATES),
  tainted: z.boolean(),
  message: z.string(),
  orderNumber: z.string(),
  total: z.string(),
  currency: zBaseCurrency,
  paymentCode: z.string().nullable(),
  milestonePosition: z.number().int().nullable().optional(),
  milestoneLabel: z.string().nullable().optional(),
  milestoneDueDate: z.string().nullable().optional(),
});
export type OrderPaymentReminderDraft = z.infer<typeof zOrderPaymentReminderDraft>;
