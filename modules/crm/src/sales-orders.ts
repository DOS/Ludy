// SPDX-License-Identifier: AGPL-3.0-only
// Quote acceptance and the sales order (issue #2696, ADR-0050, plan docs/plan/crm-quotes.md sections 4.7 and 6, step Q4): a person records that the customer accepted a
// sent quote, which makes exactly one frozen sales order in the same transaction; or records that the customer declined it. The order is handed to Kế toán as facts
// (`crm.sales_order.handoff`, R0); Kế toán makes the e-invoice draft with its own command on a person's click, and nothing here writes a finance table.
//
// Owners, admins and members write; viewers read; **no agent writes any command of this file** (the commands refuse a caller that is not a person, and the ADR-0029
// allowlist is unchanged). Every command is R1 and internal: it changes only the org's own records, posts nothing, moves no stock and sends nothing. The audit rows hold
// ids and counts, never a customer value, a price or a reason text. The order number comes from the kernel's gapless yearly series (doc type crm.sales_order), taken in the
// same transaction as the order, so a rolled-back accept gives the number back.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { accrueAffiliateCommissionInTrx, clawbackAffiliateCommissionForOrderCancelInTrx } from './affiliates.ts';
import { recordPartyAttributionTouch } from './attribution.ts';
import { restoreGiftCardForTarget } from './gift-cards.ts';
import { loadCompactLoyaltyByPartyIds, loadEffectiveLoyaltyConfig, recomputePartyLoyaltyInTrx } from './loyalty.ts';
import { evaluateAndIssueReferralRewardInTrx, revokeReferralRewardOnOrderCancelInTrx } from './referrals.ts';
import {
  computeMilestoneSummary,
  copyQuoteMilestonesToOrderInTrx,
  insertDirectOrderMilestonesInTrx,
  loadOrderMilestones,
  loadOrderMilestoneSummariesMap,
} from './payment-milestones.ts';
import {
  ATTRIBUTION_CLICK_ID_KINDS,
  CRM_QUOTE_PUBLIC_DECLINED_EVENT,
  CRM_QUOTE_SELF_ACCEPTED_EVENT,
  CRM_SALES_ORDER_COMMISSION_FACTS_MAX,
  CURRENCY_MINOR_UNITS,
  QUOTE_DEFAULT_VAT,
  QUOTE_VAT_RATE_MAX,
  SALES_ORDER_LINE_DELIVERIES_MAX,
  SALES_ORDER_PAGE_SIZE,
  SALES_ORDER_SOURCE_CHANNELS,
  normalizeSelfServiceOrderVipTier,
  sanitizePublicUtmPayload,
  vietnamDayOf,
  vietnamToday,
  zId,
  zQuoteAccept,
  zQuoteDecline,
  zQuotePublicDeclinedEventPayload,
  zQuoteSelfAcceptedEventPayload,
  zSalesOrderCancel,
  zSalesOrderCommissionFactsQuery,
  zSalesOrderConfirm,
  zSalesOrderCreateDirect,
  zSalesOrderDeliver,
  zSalesOrderListQuery,
  zSalesOrderRef,
  zSalesOrderUndeliver,
  type DirectOrderLineInput,
  type MilestoneSummary,
  type OrderLineInvoiceStates,
  type PartyLoyaltyCompact,
  type QuoteAcceptedVia,
  type QuoteCustomerResponseAction,
  type QuoteDecided,
  type QuoteDeclineReasonCode,
  type SalesOrder,
  type SalesOrderBuyer,
  type SalesOrderCommissionFact,
  type SalesOrderCommissionFactsResult,
  type SalesOrderDelivery,
  type SalesOrderDeliveryChanged,
  type SalesOrderDeliveryTotals,
  type SalesOrderHandoff,
  type SalesOrderPage,
  type SalesOrderPaymentPaidSource,
  type SalesOrderPaymentProposedSource,
  type SalesOrderPaymentStatus,
  type SalesOrderSourceChannel,
  type SalesOrderStatus,
  type SalesOrderSummary,
  type SelfServiceOrderVipTier,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { computeLineTotals, Decimal, money, normalizeVatRate, sumLineTotals, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { allocateOrderPaymentCode } from './order-payments.ts';
import { maskGiftCardCode } from './gift-cards.ts';
import { ORDER_ZNS_AUTO_TRIGGER_EVENT } from './order-zns.ts';
import { insertPromoRedemptionRow, releasePromoRedemption, reservePromoCode, transferQuotePromoToOrder } from './promo-codes.ts';
import { getAttestedSentQuoteLogoPdf } from './quote-pdf.ts';
import { resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';
import { logoFileOf } from './quotes.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

type Reader = Pick<QueryContext, 'trx' | 'orgId'>;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const day = (value: Date | string): string => (typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));
const quoteNotFound = () => new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá này');
export const orderNotFound = () => new DomainError('ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
const stale = () => new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');

// The date a person gives for "the customer said yes on": a real calendar day, never after today in Vietnam.
function validDate(value: string): boolean {
  return !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

// ---------------------------------------------------------------------------------------------------------------
// Accept and decline
// ---------------------------------------------------------------------------------------------------------------

interface QuoteForDecision {
  id: string;
  deal_id: string;
  party_id: string;
  status: string;
  payment_status: string;
  payment_paid_amount: string | null;
  payment_paid_at: Date | null;
  version: number;
  valid_until: Date | string;
  currency: string;
  subtotal: string;
  vat_amount: string;
  total: string;
  promo_code_id: string | null;
  promo_code: string | null;
  promo_discount_amount: string;
  gift_card_id: string | null;
  gift_card_code: string | null;
  gift_card_applied_amount: string;
  issuer_entity_id: string | null;
  sent_at: Date | null;
  sent_pdf_sha256: string | null;
  seller_logo_file_id: string | null;
  seller_logo_frozen: boolean;
  buyer_name: string | null;
  buyer_tax_code: string | null;
  buyer_address: string | null;
  buyer_email: string | null;
}

async function loadQuoteForDecision(ctx: Pick<CommandContext, 'trx' | 'orgId'>, quoteId: string): Promise<QuoteForDecision> {
  const quote = await ctx.trx
    .selectFrom('ludy_crm.quote')
    .select(['id', 'deal_id', 'party_id', 'status', 'payment_status', 'payment_paid_amount', 'payment_paid_at', 'version', 'valid_until', 'currency', 'subtotal', 'vat_amount', 'total', 'promo_code_id', 'promo_code', 'promo_discount_amount', 'gift_card_id', 'gift_card_code', 'gift_card_applied_amount', 'issuer_entity_id', 'sent_at', 'sent_pdf_sha256', 'seller_logo_file_id', 'seller_logo_frozen', 'buyer_name', 'buyer_tax_code', 'buyer_address', 'buyer_email'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', quoteId)
    .forUpdate()
    .executeTakeFirst();
  if (!quote) throw quoteNotFound();
  return quote;
}

// The refusals every decision shares, in the order a person should meet them. An accepted quote names its order, so a second accept is told which one.
async function checkDecidable(ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>, quote: QuoteForDecision, version: number): Promise<void> {
  if (quote.status === 'accepted') {
    const order = await ctx.trx.selectFrom('ludy_crm.sales_order').select('number').where('org_id', '=', ctx.orgId).where('quote_id', '=', quote.id).executeTakeFirst();
    throw new DomainError('QUOTE_ALREADY_ACCEPTED', 409, order ? `Báo giá này đã được ghi nhận chấp nhận (đơn ${order.number})` : 'Báo giá này đã được ghi nhận chấp nhận');
  }
  if (quote.status === 'declined') throw new DomainError('QUOTE_ALREADY_DECLINED', 409, 'Báo giá này đã được ghi nhận từ chối');
  if (quote.status !== 'sent') throw new DomainError('QUOTE_NOT_DECIDABLE', 409, 'Chỉ ghi nhận được cho báo giá đã gửi');
  if (quote.version !== version) throw stale();
  // Expiry is derived, never stored: a sent quote whose validity date is before today in Vietnam is expired and is revised, never accepted late.
  if (day(quote.valid_until) < vietnamToday(ctx.now)) throw new DomainError('QUOTE_EXPIRED', 409, 'Báo giá đã hết hạn; hãy tạo bản sửa đổi và gửi lại');
}

export const quoteAccept = defineCommand({
  name: 'crm.quote.accept',
  input: zQuoteAccept,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<QuoteDecided> => {
    const userId = userOf(ctx.actor);
    const today = vietnamToday(ctx.now);
    const acceptedOn = input.acceptedOn ?? today;
    if (!validDate(acceptedOn) || acceptedOn > today) throw new DomainError('ORDER_DATE_INVALID', 422, 'Ngày khách đồng ý không hợp lệ');
    const quote = await loadQuoteForDecision(ctx, input.quoteId);
    await checkDecidable(ctx, quote, input.version);
    // The customer cannot say yes before the quote was sent (Vietnam calendar).
    if (quote.sent_at && acceptedOn < vietnamToday(quote.sent_at)) throw new DomainError('ORDER_DATE_INVALID', 422, 'Ngày khách đồng ý không được trước ngày gửi báo giá');
    // A newer revision (a draft being written or one already sent) replaces this quote: accepting the old one would freeze a price the seller has withdrawn.
    const newer = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('revises_id', '=', quote.id)
      .where('status', 'in', ['draft', 'sent'])
      .executeTakeFirst();
    if (newer) throw new DomainError('QUOTE_HAS_NEWER_REVISION', 409, 'Báo giá này đã có bản sửa đổi mới; hãy ghi nhận trên bản mới nhất');
    if (!quote.issuer_entity_id || !quote.buyer_name) throw new DomainError('QUOTE_INCOMPLETE', 422, 'Báo giá chưa đủ thông tin người bán và người mua');
    const lines = await ctx.trx
      .selectFrom('ludy_crm.quote_line')
      .select(['line_no', 'kind', 'description', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'amount', 'vat_amount', 'stock_item_id', 'quote_preset_id', 'optional', 'selected', 'warranty_months'])
      .where('org_id', '=', ctx.orgId)
      .where('quote_id', '=', quote.id)
      .orderBy('line_no')
      .execute();
    // Manual acceptance confirms the quote's frozen default selection (pre-migration rows default selected = true;
    // post-migration quotes already compute stored totals over selected lines only). accepted_line_nos stays NULL
    // (NotGranted for tenant UPDATE) so loadLines falls back to l.selected, matching the exact sales_order_line set.
    const orderLines = lines.filter((l) => l.kind === 'text' || l.selected);
    // The stored totals must match the sums of the selected lines minus any promo discount: a quote changed behind the command's back is refused, not repaired.
    const sums = sumLineTotals(orderLines.filter((l) => l.kind === 'item').map((l) => ({ amount: l.amount, vatAmount: l.vat_amount })));
    const promoDiscount = money(quote.promo_discount_amount ?? '0');
    const expectedTotal = money(sums.total).minus(promoDiscount);
    if (
      promoDiscount.lessThan(0) ||
      promoDiscount.greaterThan(money(sums.subtotal)) ||
      !money(quote.subtotal).equals(sums.subtotal) ||
      !money(quote.vat_amount).equals(sums.vatAmount) ||
      !money(quote.total).equals(expectedTotal) ||
      !money(quote.total).greaterThan(0)
    ) {
      throw new DomainError('QUOTE_TOTALS_MISMATCH', 409, 'Tổng tiền của báo giá không khớp các dòng; hãy mở lại báo giá');
    }
    const acceptedEnvelopeId = input.acceptedVia === 'esign' ? (input.acceptedEnvelopeId ?? null) : null;
    if (acceptedEnvelopeId) {
      let lookup;
      try {
        lookup = await ctx.query<{ items: SignEnvelopeBySourceItem[] }>('sign.envelope.by_source', {
          sourceKind: 'crm_quote',
          sourceIds: [quote.id],
        });
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          throw new DomainError('ACCEPT_ENVELOPE_UNAVAILABLE', 409, 'Ứng dụng ký điện tử chưa bật cho doanh nghiệp nên không gắn mã hồ sơ ký được');
        }
        throw error;
      }
      if (lookup.status !== 'ok') {
        throw new DomainError('ACCEPT_ENVELOPE_UNAVAILABLE', 409, 'Ứng dụng ký điện tử chưa sẵn sàng nên không gắn mã hồ sơ ký được');
      }
      const matched = lookup.value.items.find(
        (item) => item.envelopeId === acceptedEnvelopeId && item.sourceId === quote.id,
      );
      if (!matched || matched.status !== 'completed') {
        throw new DomainError('ACCEPT_ENVELOPE_INVALID', 422, 'Hồ sơ ký điện tử không hợp lệ hoặc chưa hoàn tất ký cho báo giá này');
      }
      if (quote.sent_at) {
        const createdMs = Date.parse(matched.createdAt);
        if (!Number.isFinite(createdMs) || createdMs < quote.sent_at.getTime()) {
          throw new DomainError('ACCEPT_ENVELOPE_STALE', 409, 'Hồ sơ ký điện tử này được tạo trước khi báo giá được gửi');
        }
      }
      // Bind eSign acceptance to the server-attested PDF digest of the sent quote (#9292, #9264).
      // For multi-document packets (sign.envelope.document.add) or revisions (sign.envelope.create_revision),
      // sign.envelope.by_source resolves Doc 1's effective sourceSha256 (preferring envelope_document doc_index = 1
      // over envelope.source_sha256), so adding supplementary exhibits as Doc 2+ succeeds while removing or
      // reordering Doc 1 away from the sent quote PDF, or replacing Doc 1 on a revision, is refused.
      // Pre-migration legacy quotes have sent_pdf_sha256 = NULL and preserve createdAt >= sent_at validation
      // so already-signed legacy envelopes (e.g. before logo freezing or renderer changes) never fail to record;
      // ludy_crm.quote_guard() enforces non-null 64-hex sent_pdf_sha256 on every post-migration draft -> sent transition.
      if (quote.sent_pdf_sha256) {
        const expectedPlainSha256 = quote.sent_pdf_sha256;
        let attestedLogoSha256: string | null = null;
        const logoFileId = quote.seller_logo_frozen
          ? quote.seller_logo_file_id
          : ((
              await ctx.trx
                .selectFrom('ludy_crm.quote_setting')
                .select('logo_file_id')
                .where('org_id', '=', ctx.orgId)
                .executeTakeFirst()
            )?.logo_file_id ?? null);
        if (logoFileId) {
          const logoFile = await logoFileOf(ctx, logoFileId);
          if (logoFile) {
            attestedLogoSha256 = getAttestedSentQuoteLogoPdf({
              orgId: ctx.orgId,
              quoteId: quote.id,
              logoFileId: logoFile.id,
              logoFileSha256: logoFile.sha256,
            });
          }
        }
        const actualSha256 = matched.sourceSha256?.trim().toLowerCase() ?? null;
        const matchesPlain = actualSha256 !== null && actualSha256 === expectedPlainSha256;
        const matchesLogo = actualSha256 !== null && attestedLogoSha256 !== null && actualSha256 === attestedLogoSha256;
        if (!matchesPlain && !matchesLogo) {
          throw new DomainError(
            'ACCEPT_ENVELOPE_PDF_MISMATCH',
            422,
            'Tài liệu trong hồ sơ ký điện tử không khớp với bản báo giá đã gửi',
          );
        }
      }
    }
    // Lock gift_card before numbering.allocate to match landing_page_checkout lock order and avoid deadlocks.
    if (quote.gift_card_id) {
      await sql`
        SELECT id FROM ludy_crm.gift_card
        WHERE org_id = ${ctx.orgId}::uuid AND id = ${quote.gift_card_id}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
    }
    // The kernel's gapless yearly series of the issuing entity; the number is given back if anything below fails (the last step before the order's insert).
    const orderId = randomUUID();
    const allocated = await ctx.numbering.allocate({ legalEntityId: quote.issuer_entity_id, docType: 'crm.sales_order', documentDate: acceptedOn, targetType: 'crm.sales_order', targetId: orderId });
    const year = /^\d{4}/.test(allocated.periodKey) ? allocated.periodKey.slice(0, 4) : acceptedOn.slice(0, 4);
    const number = `DH-${year}-${String(allocated.number).padStart(4, '0')}`;
    const paymentCode = quote.currency === 'VND' ? await allocateOrderPaymentCode(ctx) : null;
    await ctx.trx
      .insertInto('ludy_crm.sales_order')
      .values({
        org_id: ctx.orgId,
        id: orderId,
        quote_id: quote.id,
        deal_id: quote.deal_id,
        party_id: quote.party_id,
        issuer_entity_id: quote.issuer_entity_id,
        number,
        order_date: acceptedOn,
        currency: quote.currency,
        buyer_name: quote.buyer_name,
        buyer_tax_code: quote.buyer_tax_code,
        buyer_address: quote.buyer_address,
        buyer_email: quote.buyer_email,
        subtotal: quote.subtotal,
        vat_amount: quote.vat_amount,
        total: quote.total,
        promo_code_id: quote.promo_code_id,
        promo_code: quote.promo_code,
        promo_discount_amount: quote.promo_discount_amount,
        gift_card_id: quote.gift_card_id,
        gift_card_code: quote.gift_card_code,
        gift_card_applied_amount: quote.gift_card_applied_amount,
        payment_code: paymentCode,
        accepted_via: input.acceptedVia ?? null,
        conversation_id: null,
        source_channel: null,
        created_by: userId,
      })
      .execute()
      // A second accept of the same quote that raced this one: the quote's unique key lets one in. A number already taken in the entity's series is another thing.
      .catch((error: unknown) => {
        const { code, constraint } = error as { code?: string; constraint?: string };
        if (code === '23505' && constraint === 'sales_order_quote_uq') throw new DomainError('QUOTE_ALREADY_ACCEPTED', 409, 'Báo giá này đã được ghi nhận chấp nhận');
        if (code === '23505' && constraint === 'sales_order_number_uq') throw new DomainError('ORDER_NUMBER_TAKEN', 409, 'Số đơn hàng này đã có; hãy thử lại');
        throw error;
      });
    if (orderLines.length > 0) {
      await ctx.trx
        .insertInto('ludy_crm.sales_order_line')
        .values(
          orderLines.map((l) => ({
            org_id: ctx.orgId,
            order_id: orderId,
            line_no: l.line_no,
            kind: l.kind,
            description: l.description,
            unit: l.unit,
            quantity: l.quantity,
            unit_price: l.unit_price,
            discount_percent: l.discount_percent,
            vat_rate: l.vat_rate,
            amount: l.amount,
            vat_amount: l.vat_amount,
            stock_item_id: l.stock_item_id,
            quote_preset_id: l.quote_preset_id,
            warranty_months: l.warranty_months,
            catalog_item_id: null,
          })),
        )
        .execute();
    }
    if (quote.promo_code_id) {
      await transferQuotePromoToOrder(ctx, { quoteId: quote.id, salesOrderId: orderId });
    }
    await copyQuoteMilestonesToOrderInTrx(ctx, {
      quoteId: quote.id,
      orderId,
      orderTotal: money(quote.total).toFixed(),
      orderDate: acceptedOn,
      currency: quote.currency,
    });
    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({ status: 'accepted', decided_at: ctx.now, accepted_envelope_id: acceptedEnvelopeId, version: quote.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();
    ctx.audit({
      quoteId: quote.id,
      orderId,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      lines: orderLines.length,
      ...(input.acceptedVia ? { acceptedVia: input.acceptedVia } : {}),
      ...(acceptedEnvelopeId ? { acceptedEnvelopeId } : {}),
    });
    await ctx.activity('kernel.party', quote.party_id, 'quote.accepted', 'Ghi nhận khách chấp nhận báo giá');
    if (quote.payment_status === 'paid') {
      await evaluateAndIssueReferralRewardInTrx(ctx, {
        sourceKind: 'sales_order',
        salesOrderId: orderId,
        quoteId: quote.id,
        dealId: quote.deal_id,
        partyId: quote.party_id,
        amount: money(quote.subtotal).toFixed(),
        currency: quote.currency,
        userId,
      });
      await accrueAffiliateCommissionInTrx(ctx, { salesOrderId: orderId, userId });
      const quoteNetPaid = quote.payment_paid_amount ?? money(quote.total).minus(money(quote.gift_card_applied_amount)).toFixed();
      await ctx.emit('crm.sales_order.paid', {
        order_id: orderId,
        party_id: quote.party_id,
        value_amount: money(quoteNetPaid).toFixed(),
        currency: quote.currency,
        paid_at: (quote.payment_paid_at ?? ctx.now).toISOString(),
      });
    }
    await recomputePartyLoyaltyInTrx(ctx, quote.party_id, { userId, newOrderId: orderId });
    // Internal zero-egress trigger for optional automatic Zalo ZNS order confirmation (#8178); feeds crm-order-zns-auto (egress: 'none').
    await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId, noticeType: 'order_confirmed' });
    await ctx.emit('crm.quote.accepted', {
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      salesOrderId: orderId,
    });
    return { quoteId: quote.id, status: 'accepted', orderId, orderNumber: number };
  },
});

export const quoteDecline = defineCommand({
  name: 'crm.quote.decline',
  input: zQuoteDecline,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<QuoteDecided> => {
    const userId = userOf(ctx.actor);
    const quote = await loadQuoteForDecision(ctx, input.quoteId);
    await checkDecidable(ctx, quote, input.version);
    if (quote.payment_status === 'paid') {
      throw new DomainError('QUOTE_ALREADY_PAID', 409, 'Báo giá đã được xác nhận thanh toán nên không thể đánh dấu từ chối');
    }
    if (quote.payment_status === 'proposed') {
      throw new DomainError('QUOTE_PAYMENT_PROPOSAL_PENDING', 409, 'Báo giá đang có đề xuất thanh toán chờ xác nhận; hãy xác nhận hoặc bỏ qua trước khi từ chối');
    }
    const reason = input.reason === undefined || input.reason === null || input.reason === '' ? null : input.reason;
    await releasePromoRedemption(ctx, {
      targetKind: 'quote',
      targetId: quote.id,
      releasedBy: userId,
      reason: 'quote_declined',
    });
    if (quote.gift_card_id && money(quote.gift_card_applied_amount).gt(0)) {
      await restoreGiftCardForTarget(ctx, {
        giftCardId: quote.gift_card_id,
        amount: quote.gift_card_applied_amount,
        quoteId: quote.id,
        partyId: quote.party_id,
        actorUserId: userId,
        note: 'Restored after declining quote',
      });
    }
    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({ status: 'declined', decided_at: ctx.now, decline_reason: reason, version: quote.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();
    ctx.audit({ quoteId: quote.id, dealId: quote.deal_id, partyId: quote.party_id, hasReason: reason !== null });
    await ctx.activity('kernel.party', quote.party_id, 'quote.declined', 'Ghi nhận khách từ chối báo giá');
    return { quoteId: quote.id, status: 'declined', orderId: null, orderNumber: null };
  },
});

const QUOTE_SELF_ACCEPT_WAKE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const QUOTE_SELF_ACCEPT_WAKE_GRANTS_MAX = 20;
const QUOTE_SELF_ACCEPT_RECOVER_BATCH = 50;

export interface CrmQuoteSelfAcceptFinalizeResult {
  quoteId: string;
  dealId: string;
  orderId: string;
  orderNumber: string;
  acceptedOn: string;
  createdOrder: boolean;
  grants: string[];
  dropped: boolean;
}

interface SelfAcceptedQuoteRow {
  id: string;
  deal_id: string;
  party_id: string;
  status: string;
  payment_status: string;
  payment_paid_amount: string | null;
  payment_paid_at: Date | null;
  issuer_entity_id: string | null;
  buyer_name: string | null;
  buyer_tax_code: string | null;
  buyer_address: string | null;
  buyer_email: string | null;
  currency: string;
  subtotal: string;
  vat_amount: string;
  total: string;
  promo_code_id: string | null;
  promo_code: string | null;
  promo_discount_amount: string;
  gift_card_id: string | null;
  gift_card_code: string | null;
  gift_card_applied_amount: string;
  accepted_line_nos: number[] | null;
  accepted_at: Date | null;
  decided_at: Date | null;
  created_by: string;
  updated_by: string | null;
}

/**
 * Shared helper that creates the frozen sales order (`accepted_via = 'public_link'`) for a self-accepted quote
 * if it does not already exist. Uses the exact same stored-line sum parity check (`sumLineTotals`) as both
 * `ludy_crm.quote_link_accept(...)` and manual `crm.quote.accept` so an accepted quote never gets stuck without an order.
 */
async function ensurePublicAcceptedSalesOrder(
  ctx: CommandContext,
  quote: SelfAcceptedQuoteRow,
  acceptedOn: string,
): Promise<{ orderId: string; orderNumber: string; createdOrder: boolean; selectedLineCount: number }> {
  const existingOrder = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select(['id', 'number'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quote.id)
    .executeTakeFirst();
  if (existingOrder) {
    return {
      orderId: existingOrder.id,
      orderNumber: existingOrder.number,
      createdOrder: false,
      selectedLineCount: quote.accepted_line_nos?.length ?? 0,
    };
  }
  if (!quote.accepted_line_nos || quote.accepted_line_nos.length === 0) {
    throw new DomainError('QUOTE_SELECTION_EMPTY', 422, 'Vui lòng chọn ít nhất một mục hàng để chấp nhận báo giá');
  }
  if (!quote.issuer_entity_id || !quote.buyer_name) {
    throw new DomainError('QUOTE_INCOMPLETE', 422, 'Báo giá chưa đủ thông tin người bán và người mua');
  }
  const lines = await ctx.trx
    .selectFrom('ludy_crm.quote_line')
    .select(['line_no', 'kind', 'description', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'amount', 'vat_amount', 'stock_item_id', 'quote_preset_id', 'optional', 'selected', 'warranty_months'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quote.id)
    .orderBy('line_no')
    .execute();

  const itemByNo = new Map<number, (typeof lines)[number]>();
  for (const line of lines) {
    if (line.kind === 'item') itemByNo.set(line.line_no, line);
  }

  const selectedSet = new Set<number>();
  for (const lineNo of quote.accepted_line_nos) {
    if (selectedSet.has(lineNo) || !itemByNo.has(lineNo)) {
      throw new DomainError('QUOTE_LINE_SELECTION_INVALID', 422, 'Danh sách mục hàng được chọn không hợp lệ');
    }
    selectedSet.add(lineNo);
  }
  for (const line of itemByNo.values()) {
    if (!line.optional && !selectedSet.has(line.line_no)) {
      throw new DomainError('QUOTE_MANDATORY_LINE_REQUIRED', 422, 'Không thể bỏ chọn các mục bắt buộc trong báo giá');
    }
  }

  const selectedItems = lines.filter((l) => l.kind === 'item' && selectedSet.has(l.line_no));
  if (selectedItems.length === 0) {
    throw new DomainError('QUOTE_SELECTION_EMPTY', 422, 'Vui lòng chọn ít nhất một mục hàng để chấp nhận báo giá');
  }

  // Verify selected-line stored amounts minus promo discount sum to the persisted NUMERIC totals using decimal.js.
  const totals = sumLineTotals(selectedItems.map((l) => ({ amount: l.amount, vatAmount: l.vat_amount })));
  const promoDiscount = money(quote.promo_discount_amount ?? '0');
  const expectedTotal = money(totals.total).minus(promoDiscount);
  if (
    promoDiscount.lessThan(0) ||
    promoDiscount.greaterThan(money(totals.subtotal)) ||
    !money(quote.subtotal).equals(totals.subtotal) ||
    !money(quote.vat_amount).equals(totals.vatAmount) ||
    !money(quote.total).equals(expectedTotal) ||
    !money(quote.total).greaterThan(0)
  ) {
    throw new DomainError('QUOTE_TOTALS_MISMATCH', 409, 'Tổng tiền của báo giá không khớp các dòng');
  }

  const orderLines = lines.filter((l) => l.kind === 'text' || selectedSet.has(l.line_no));
  const ownerUserId = quote.updated_by ?? quote.created_by;
  const orderId = randomUUID();

  const quoteGiftCardApplied = quote.gift_card_id ? money(quote.gift_card_applied_amount ?? '0') : money('0');
  const orderGiftCardApplied =
    quote.gift_card_id && quoteGiftCardApplied.gt(0) && expectedTotal.gt(0)
      ? (quoteGiftCardApplied.gt(expectedTotal) ? expectedTotal : quoteGiftCardApplied)
      : money('0');
  const orderGiftCardExcess = quoteGiftCardApplied.minus(orderGiftCardApplied);

  // Lock gift_card before number_allocate to match landing_page_checkout lock order and avoid deadlocks.
  if (quote.gift_card_id) {
    await sql`
      SELECT id FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid AND id = ${quote.gift_card_id}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
  }

  const allocated = await ctx.numbering.allocate({
    legalEntityId: quote.issuer_entity_id,
    docType: 'crm.sales_order',
    documentDate: acceptedOn,
    targetType: 'crm.sales_order',
    targetId: orderId,
  });
  const year = /^\d{4}/.test(allocated.periodKey) ? allocated.periodKey.slice(0, 4) : acceptedOn.slice(0, 4);
  const orderNumber = `DH-${year}-${String(allocated.number).padStart(4, '0')}`;
  const paymentCode = quote.currency === 'VND' ? await allocateOrderPaymentCode(ctx) : null;

  await ctx.trx
    .insertInto('ludy_crm.sales_order')
    .values({
      org_id: ctx.orgId,
      id: orderId,
      quote_id: quote.id,
      deal_id: quote.deal_id,
      party_id: quote.party_id,
      issuer_entity_id: quote.issuer_entity_id,
      number: orderNumber,
      order_date: acceptedOn,
      currency: quote.currency,
      buyer_name: quote.buyer_name,
      buyer_tax_code: quote.buyer_tax_code,
      buyer_address: quote.buyer_address,
      buyer_email: quote.buyer_email,
      subtotal: totals.subtotal,
      vat_amount: totals.vatAmount,
      total: expectedTotal.toFixed(),
      promo_code_id: quote.promo_code_id,
      promo_code: quote.promo_code,
      promo_discount_amount: promoDiscount.toFixed(),
      gift_card_id: orderGiftCardApplied.gt(0) ? quote.gift_card_id : null,
      gift_card_code: orderGiftCardApplied.gt(0) ? quote.gift_card_code : null,
      gift_card_applied_amount: orderGiftCardApplied.toFixed(4),
      payment_code: paymentCode,
      accepted_via: 'public_link',
      conversation_id: null,
      source_channel: null,
      created_by: ownerUserId,
    })
    .execute();

  if (quote.gift_card_id && orderGiftCardExcess.gt(0)) {
    await restoreGiftCardForTarget(ctx, {
      giftCardId: quote.gift_card_id,
      amount: orderGiftCardExcess.toFixed(4),
      quoteId: quote.id,
      salesOrderId: orderId,
      partyId: quote.party_id,
      actorUserId: ownerUserId,
      note: 'Restored excess gift card amount after optional quote lines adjustment',
    });
    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({
        gift_card_id: orderGiftCardApplied.gt(0) ? quote.gift_card_id : null,
        gift_card_code: orderGiftCardApplied.gt(0) ? quote.gift_card_code : null,
        gift_card_applied_amount: orderGiftCardApplied.toFixed(4),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();
  }

  if (orderLines.length > 0) {
    await ctx.trx
      .insertInto('ludy_crm.sales_order_line')
      .values(
        orderLines.map((l) => ({
          org_id: ctx.orgId,
          order_id: orderId,
          line_no: l.line_no,
          kind: l.kind,
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unit_price: l.unit_price,
          discount_percent: l.discount_percent,
          vat_rate: l.vat_rate,
          amount: l.amount,
          vat_amount: l.vat_amount,
          stock_item_id: l.stock_item_id,
          quote_preset_id: l.quote_preset_id,
          warranty_months: l.warranty_months,
          catalog_item_id: null,
        })),
      )
      .execute();
  }
  if (quote.promo_code_id) {
    await transferQuotePromoToOrder(ctx, {
      quoteId: quote.id,
      salesOrderId: orderId,
      discountAmount: promoDiscount.toFixed(),
      orderSubtotal: totals.subtotal,
    });
  }
  await copyQuoteMilestonesToOrderInTrx(ctx, {
    quoteId: quote.id,
    orderId,
    orderTotal: expectedTotal.toFixed(),
    orderDate: acceptedOn,
    currency: quote.currency,
  });
  await ctx.activity('kernel.party', quote.party_id, 'quote.self_accepted', 'Khách hàng tự chấp nhận báo giá qua liên kết');
  if (quote.payment_status === 'paid') {
    await evaluateAndIssueReferralRewardInTrx(ctx, {
      sourceKind: 'sales_order',
      salesOrderId: orderId,
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      amount: money(totals.subtotal).toFixed(),
      currency: quote.currency,
      userId: ownerUserId,
    });
    await accrueAffiliateCommissionInTrx(ctx, { salesOrderId: orderId, userId: ownerUserId });
    const publicNetPaid = quote.payment_paid_amount ?? expectedTotal.minus(orderGiftCardApplied).toFixed();
    await ctx.emit('crm.sales_order.paid', {
      order_id: orderId,
      party_id: quote.party_id,
      value_amount: money(publicNetPaid).toFixed(),
      currency: quote.currency,
      paid_at: (quote.payment_paid_at ?? ctx.now).toISOString(),
    });
  }
  await recomputePartyLoyaltyInTrx(ctx, quote.party_id, { userId: ownerUserId, newOrderId: orderId });
  await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId, noticeType: 'order_confirmed' });
  await ctx.emit('crm.quote.accepted', {
    quoteId: quote.id,
    dealId: quote.deal_id,
    partyId: quote.party_id,
    salesOrderId: orderId,
  });

  return { orderId, orderNumber, createdOrder: true, selectedLineCount: selectedItems.length };
}

const zQuotePublicAcceptFinalizeInput = z.strictObject({
  eventId: zId,
  now: z.iso.datetime({ offset: true }),
});

/**
 * Worker finalization for public quote customer self-accept (#9750, docs/plan/crm-quotes.md §8, §10 QT-8/O1).
 * Runs atomically inside Runtime.execute() on ludy_worker from the zero-PII `crm.quote.self_accepted` outbox event
 * emitted by `ludy_crm.quote_link_accept(...)`. Verifies selected-line totals with decimal.js (@ludy/l10n-vn),
 * creates the frozen sales order (`accepted_via = 'public_link'`) with selected lines only (idempotent on retry),
 * writes audit/activity/ZNS trigger, and resolves active company grants for zero-PII `engage.quote_accepted` Dy wake.
 * Core order creation always succeeds even when AI/wake is off or the event is older than the 24h wake freshness window.
 */
export const quotePublicAcceptFinalize = defineCommand({
  name: 'crm.quote.public_accept_finalize',
  input: zQuotePublicAcceptFinalizeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<CrmQuoteSelfAcceptFinalizeResult | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới hoàn tất đơn hàng từ báo giá công khai');
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['type', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event || event.type !== CRM_QUOTE_SELF_ACCEPTED_EVENT) return null;
    const payload = zQuoteSelfAcceptedEventPayload.parse(event.payload);

    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select([
        'id',
        'deal_id',
        'party_id',
        'status',
        'payment_status',
        'payment_paid_amount',
        'payment_paid_at',
        'issuer_entity_id',
        'buyer_name',
        'buyer_tax_code',
        'buyer_address',
        'buyer_email',
        'currency',
        'subtotal',
        'vat_amount',
        'total',
        'promo_code_id',
        'promo_code',
        'promo_discount_amount',
        'gift_card_id',
        'gift_card_code',
        'gift_card_applied_amount',
        'accepted_line_nos',
        'accepted_at',
        'decided_at',
        'created_by',
        'updated_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.quoteId)
      .forUpdate()
      .executeTakeFirst();
    if (!quote || quote.status !== 'accepted' || !quote.accepted_line_nos || quote.accepted_line_nos.length === 0) {
      return null;
    }

    const ensured = await ensurePublicAcceptedSalesOrder(ctx, quote, payload.acceptedOn);

    const stale = Date.parse(input.now) - event.created_at.getTime() > QUOTE_SELF_ACCEPT_WAKE_MAX_AGE_MS;
    const grants = stale
      ? []
      : (
          await sql<{ grant_id: string }>`
            SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, ${QUOTE_SELF_ACCEPT_WAKE_GRANTS_MAX}::int)
          `.execute(ctx.trx)
        ).rows.map((r) => r.grant_id);

    // Zero-PII audit row: IDs and counts only, never customer name, note, or amounts.
    ctx.audit({
      eventId: input.eventId,
      quoteId: quote.id,
      orderId: ensured.orderId,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      linkId: payload.linkId,
      selectedLines: ensured.selectedLineCount,
      acceptedVia: 'public_link',
      createdOrder: ensured.createdOrder,
      dropped: stale,
      grants: grants.length,
    });

    return {
      quoteId: quote.id,
      dealId: quote.deal_id,
      orderId: ensured.orderId,
      orderNumber: ensured.orderNumber,
      acceptedOn: payload.acceptedOn,
      createdOrder: ensured.createdOrder,
      grants,
      dropped: stale,
    };
  },
});

export interface CrmQuotePublicDeclineFinalizeResult {
  quoteId: string;
  dealId: string;
  action: QuoteCustomerResponseAction;
  reasonCode: QuoteDeclineReasonCode;
  respondedOn: string;
  recordedActivity: boolean;
  grants: string[];
  dropped: boolean;
}

/**
 * Worker-side system command (#11935) that runs after `ludy_crm.quote_link_decline(...)` emits
 * `crm.quote.public_declined`: records zero-PII party activity and audit inside Runtime.execute()
 * (idempotent on retry; always succeeds with AI/wake off) and resolves active company grants for
 * zero-PII `engage.quote_declined` / `engage.quote_revision_requested` Dy wake.
 */
export const quotePublicDeclineFinalize = defineCommand({
  name: 'crm.quote.public_decline_finalize',
  input: zQuotePublicAcceptFinalizeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<CrmQuotePublicDeclineFinalizeResult | null> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới hoàn tất phản hồi báo giá công khai');
    }
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['type', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event || event.type !== CRM_QUOTE_PUBLIC_DECLINED_EVENT) return null;
    const payload = zQuotePublicDeclinedEventPayload.parse(event.payload);

    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select([
        'id',
        'deal_id',
        'party_id',
        'status',
        'customer_response_action',
        'customer_response_reason_code',
        'customer_response_at',
        'gift_card_id',
        'gift_card_applied_amount',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.quoteId)
      .forUpdate()
      .executeTakeFirst();
    if (
      !quote ||
      quote.customer_response_action !== payload.action ||
      quote.customer_response_reason_code !== payload.reasonCode ||
      !quote.customer_response_at
    ) {
      return null;
    }

    const activityKind = payload.action === 'decline' ? 'quote.public_declined' : 'quote.revision_requested';
    // Deduplicate strictly per quote/event using prior ok audit rows bounded by event.created_at
    // (hits audit_event_time_idx (org_id, occurred_at DESC)) so rapid responses on two different quotes
    // for the same customer each record their own party activity without scanning old audit history.
    const { rows: priorRows } = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.audit_event
      WHERE org_id = ${ctx.orgId}::uuid
        AND occurred_at >= ${event.created_at}::timestamptz
        AND command = 'crm.quote.public_decline_finalize'
        AND outcome = 'ok'
        AND detail->>'quoteId' = ${quote.id}
        AND (detail->>'recordedActivity')::boolean = true
      LIMIT 1`.execute(ctx.trx);

    let recordedActivity = false;
    if (priorRows.length === 0) {
      if (payload.action === 'decline') {
        await releasePromoRedemption(ctx, {
          targetKind: 'quote',
          targetId: quote.id,
          releasedBy: null,
          reason: 'quote_public_declined',
        });
        if (quote.gift_card_id && money(quote.gift_card_applied_amount).gt(0)) {
          await restoreGiftCardForTarget(ctx, {
            giftCardId: quote.gift_card_id,
            amount: quote.gift_card_applied_amount,
            quoteId: quote.id,
            partyId: quote.party_id,
            actorUserId: null,
            note: 'Restored after public quote decline',
          });
        }
      }
      await ctx.activity(
        'kernel.party',
        quote.party_id,
        activityKind,
        payload.action === 'decline'
          ? 'Khách hàng từ chối báo giá qua liên kết công khai'
          : 'Khách hàng yêu cầu sửa đổi báo giá qua liên kết công khai',
      );
      recordedActivity = true;
    }

    const stale = Date.parse(input.now) - event.created_at.getTime() > QUOTE_SELF_ACCEPT_WAKE_MAX_AGE_MS;
    const grants = stale
      ? []
      : (
          await sql<{ grant_id: string }>`
            SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, ${QUOTE_SELF_ACCEPT_WAKE_GRANTS_MAX}::int)
          `.execute(ctx.trx)
        ).rows.map((r) => r.grant_id);

    // Zero-PII audit row: IDs and closed reason code only, never customer note or name.
    ctx.audit({
      eventId: input.eventId,
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      linkId: payload.linkId,
      action: payload.action,
      reasonCode: payload.reasonCode,
      recordedActivity,
      dropped: stale,
      grants: grants.length,
    });

    return {
      quoteId: quote.id,
      dealId: quote.deal_id,
      action: payload.action,
      reasonCode: payload.reasonCode,
      respondedOn: payload.respondedOn,
      recordedActivity,
      grants,
      dropped: stale,
    };
  },
});

const zQuotePublicAcceptRecoverInput = z.strictObject({});

/**
 * Periodic recovery command (#9750): creates the missing frozen sales_order for any self-accepted quote whose
 * initial notify job was dropped (e.g. CRM briefly switched off or transient worker failure). Idempotent.
 */
export const quotePublicAcceptRecover = defineCommand({
  name: 'crm.quote.public_accept_recover',
  input: zQuotePublicAcceptRecoverInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ recovered: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới khôi phục đơn hàng báo giá công khai');
    }
    const pending = await ctx.trx
      .selectFrom('ludy_crm.quote as q')
      .select([
        'q.id',
        'q.deal_id',
        'q.party_id',
        'q.status',
        'q.payment_status',
        'q.payment_paid_amount',
        'q.payment_paid_at',
        'q.issuer_entity_id',
        'q.buyer_name',
        'q.buyer_tax_code',
        'q.buyer_address',
        'q.buyer_email',
        'q.currency',
        'q.subtotal',
        'q.vat_amount',
        'q.total',
        'q.promo_code_id',
        'q.promo_code',
        'q.promo_discount_amount',
        'q.gift_card_id',
        'q.gift_card_code',
        'q.gift_card_applied_amount',
        'q.accepted_line_nos',
        'q.accepted_at',
        'q.decided_at',
        'q.created_by',
        'q.updated_by',
      ])
      .where('q.org_id', '=', ctx.orgId)
      .where('q.status', '=', 'accepted')
      .where('q.accepted_line_nos', 'is not', null)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('ludy_crm.sales_order as o')
              .select('o.id')
              .whereRef('o.org_id', '=', 'q.org_id')
              .whereRef('o.quote_id', '=', 'q.id'),
          ),
        ),
      )
      .orderBy('q.accepted_at', 'asc')
      .limit(QUOTE_SELF_ACCEPT_RECOVER_BATCH)
      .forUpdate()
      .skipLocked()
      .execute();

    let recovered = 0;
    const recoveredIds: string[] = [];
    for (const quote of pending) {
      const acceptedAt = quote.accepted_at ?? quote.decided_at ?? ctx.now;
      const acceptedOn = vietnamToday(acceptedAt);
      const ensured = await ensurePublicAcceptedSalesOrder(ctx, quote, acceptedOn);
      if (ensured.createdOrder) {
        recovered += 1;
        recoveredIds.push(quote.id);
      }
    }
    if (recovered > 0) {
      ctx.audit({ recovered, quoteIds: recoveredIds, acceptedVia: 'public_link' });
    }
    return { recovered };
  },
});

const MAX_DIRECT_AMOUNT_DIGITS = 16;
const SOURCE_CHANNEL_SET = new Set<string>(SALES_ORDER_SOURCE_CHANNELS);

interface DirectOrderLineRow {
  line_no: number;
  kind: 'item' | 'text';
  description: string;
  unit: string | null;
  quantity: string | null;
  unit_price: string | null;
  discount_percent: string;
  vat_rate: string | null;
  amount: string;
  vat_amount: string;
  stock_item_id: string | null;
  quote_preset_id: string | null;
  warranty_months: number | null;
}

function computeDirectOrderRows(
  lines: readonly DirectOrderLineInput[],
  currency: string,
  defaultVat: string,
): { rows: DirectOrderLineRow[]; subtotal: string; vatAmount: string; total: string } {
  const minorUnits = CURRENCY_MINOR_UNITS[currency] ?? 0;
  const rows: DirectOrderLineRow[] = lines.map((line, idx) => {
    const lineNo = idx + 1;
    if (line.kind === 'text') {
      return {
        line_no: lineNo,
        kind: 'text',
        description: line.description,
        unit: null,
        quantity: null,
        unit_price: null,
        discount_percent: '0',
        vat_rate: null,
        amount: '0',
        vat_amount: '0',
        stock_item_id: null,
        quote_preset_id: null,
        warranty_months: null,
      };
    }
    if (money(line.quantity).lessThanOrEqualTo(0) || money(line.unitPrice).lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_LINE_INVALID', 422, `Dòng ${lineNo}: số lượng và đơn giá phải lớn hơn 0`);
    }
    const discount = line.discountPercent ?? '0';
    if (money(discount).greaterThan(100)) {
      throw new DomainError('ORDER_LINE_INVALID', 422, `Dòng ${lineNo}: giảm giá không được quá 100%`);
    }
    const rawVat = line.vatRate ?? defaultVat;
    const rate = normalizeVatRate(rawVat);
    if (rate === null || rate.length > QUOTE_VAT_RATE_MAX) {
      throw new DomainError('ORDER_VAT_RATE_INVALID', 422, `Dòng ${lineNo}: thuế suất không hợp lệ`);
    }
    const totals = computeLineTotals({
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      discountPercent: discount,
      vatRate: rate,
      minorUnits,
    });
    if (money(totals.amount).toFixed(0).length > MAX_DIRECT_AMOUNT_DIGITS) {
      throw new DomainError('ORDER_TOTAL_TOO_LARGE', 422, 'Số tiền của đơn hàng quá lớn');
    }
    return {
      line_no: lineNo,
      kind: 'item',
      description: line.description,
      unit: line.unit ?? null,
      quantity: line.quantity,
      unit_price: line.unitPrice,
      discount_percent: discount,
      vat_rate: totals.vatRate,
      amount: totals.amount,
      vat_amount: totals.vatAmount,
      stock_item_id: line.stockItemId ?? null,
      quote_preset_id: line.quotePresetId ?? null,
      warranty_months: line.warrantyMonths ?? null,
    };
  });
  const sums = sumLineTotals(rows.filter((r) => r.kind === 'item').map((r) => ({ amount: r.amount, vatAmount: r.vat_amount })));
  if (money(sums.total).toFixed(0).length > MAX_DIRECT_AMOUNT_DIGITS) {
    throw new DomainError('ORDER_TOTAL_TOO_LARGE', 422, 'Số tiền của đơn hàng quá lớn');
  }
  if (!money(sums.total).greaterThan(0)) {
    throw new DomainError('ORDER_TOTAL_INVALID', 422, 'Tổng tiền đơn hàng phải lớn hơn 0');
  }
  return { rows, ...sums };
}

const clipBuyerText = (value: string | null | undefined, max: number, min = 1): string | null => {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '') return null;
  const clipped = Array.from(trimmed).slice(0, max).join('').trim();
  return clipped.length >= min ? clipped : null;
};

// Mirrors ludy_kernel.phone_key(text) / packages/kernel/src/parties.ts so +84/84/0 and punctuation compare equal.
function canonicalPhoneKey(raw: string): string | null {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits === '') return null;
  const intl = /^\s*\+/.test(raw) || digits.startsWith('00');
  const d = digits.startsWith('00') ? digits.slice(2) : digits;
  if (d === '') return null;
  if (d.startsWith('84') && (intl || d.length === 11 || d.length === 12)) {
    return `0${d.slice(2).replace(/^0/, '')}`;
  }
  return d;
}

// Direct Sales Order from Inbox / Chat Commerce (Wave D1, #12121):
// A person creates a confirmed sales order directly from an Inbox conversation (or contact) without a prior quote
// or deal. Auto-creates and links a person contact via kernel.party.create + kernel.conversation.link_contact when
// the conversation has no linked contact yet; allocates the gapless DH-YYYY-NNNN series number; emits zero-PII
// audit, party activity, and optional ZNS order-confirmation trigger.
export const salesOrderCreateDirect = defineCommand({
  name: 'crm.sales_order.create_direct',
  input: zSalesOrderCreateDirect,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = userOf(ctx.actor);
    const today = vietnamToday(ctx.now);
    const orderDate = input.orderDate ?? today;
    if (!validDate(orderDate) || orderDate > today) {
      throw new DomainError('ORDER_DATE_INVALID', 422, 'Ngày đơn hàng không hợp lệ');
    }

    let partyId: string | null = input.partyId ?? null;
    let sourceChannel: SalesOrderSourceChannel | null = null;
    let autoCreatedParty = false;
    let conversationDisplayName: string | null = null;
    let conversationHasLinkedParty = false;

    if (input.conversationId) {
      const convPeek = await ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select(['id', 'identity_id', 'kind', 'channel_connection_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.conversationId)
        .executeTakeFirst();
      if (!convPeek) {
        throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
      }
      const writeAccess = await sql<{ ok: boolean }>`
        SELECT (ludy_kernel.conversation_access(${convPeek.kind}, ${convPeek.channel_connection_id}::uuid, true)
                OR ludy_kernel.ctx_mcp_engage_write()) AS ok`.execute(ctx.trx);
      if (!writeAccess.rows[0]?.ok) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền thao tác trên cuộc trò chuyện này');
      }
      // Lock the target conversation and matching same-kind verified sibling threads in deterministic id order
      // (matching kernel.conversation.link_contact) so concurrent direct orders on an unlinked thread serialize
      // before deciding whether to auto-create a new CRM contact.
      const locked = await sql<{
        id: string;
        party_id: string | null;
        identity_id: string | null;
        kind: string;
        channel_connection_id: string;
        provider: string | null;
        display_name: string | null;
      }>`
        WITH locked AS MATERIALIZED (
          SELECT c.id, c.party_id, c.identity_id, c.kind, c.channel_connection_id
          FROM ludy_kernel.conversation c
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND (
              c.id = ${convPeek.id}::uuid
              OR (
                ${convPeek.identity_id !== null}
                AND c.identity_id = ${convPeek.identity_id}::uuid
                AND c.kind = ${convPeek.kind}
                AND c.sender_unverified = false
              )
            )
          ORDER BY c.id
          FOR UPDATE OF c
        )
        SELECT l.id, l.party_id, l.identity_id, l.kind, l.channel_connection_id, cc.provider, ci.display_name
        FROM locked l
        LEFT JOIN ludy_kernel.channel_connection cc
          ON cc.org_id = ${ctx.orgId}::uuid AND cc.id = l.channel_connection_id
        LEFT JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = ${ctx.orgId}::uuid AND ci.id = l.identity_id
        WHERE l.id = ${convPeek.id}::uuid
        LIMIT 1`.execute(ctx.trx);
      const conv = locked.rows[0];
      if (!conv) {
        throw new DomainError('CONVERSATION_NOT_FOUND', 404, 'Không tìm thấy cuộc trò chuyện này');
      }
      if (
        conv.identity_id !== convPeek.identity_id ||
        conv.kind !== convPeek.kind ||
        conv.channel_connection_id !== convPeek.channel_connection_id
      ) {
        throw new DomainError('RETRY', 409, 'Thao tác đang trùng với cập nhật khác, hãy thử lại');
      }
      if (conv.provider && SOURCE_CHANNEL_SET.has(conv.provider)) {
        sourceChannel = conv.provider as SalesOrderSourceChannel;
      }
      conversationDisplayName = conv.display_name?.trim() || null;
      if (conv.party_id) {
        conversationHasLinkedParty = true;
        if (partyId && partyId !== conv.party_id) {
          throw new DomainError('CONVERSATION_PARTY_MISMATCH', 422, 'Cuộc trò chuyện này đã được gắn với một khách hàng khác');
        }
        partyId = conv.party_id;
      }
    }

    if (!partyId) {
      const buyerNameForCreate = clipBuyerText(input.buyerName ?? conversationDisplayName, 400);
      if (!buyerNameForCreate) {
        throw new DomainError('BUYER_NAME_REQUIRED', 422, 'Cần nhập tên khách hàng để tạo đơn hàng');
      }
      const createdParty = await ctx.run<{ partyId: string; version: number }>('kernel.party.create', {
        kind: 'person',
        name: buyerNameForCreate,
        phone: input.buyerPhone ?? null,
        address: input.buyerAddress ?? null,
        email: input.buyerEmail ?? null,
      });
      partyId = createdParty.partyId;
      autoCreatedParty = true;
      if (input.conversationId && !conversationHasLinkedParty) {
        await ctx.run<{ conversationId: string }>('kernel.conversation.link_contact', {
          conversationId: input.conversationId,
          partyId,
        });
      }
    } else if (input.conversationId && !conversationHasLinkedParty) {
      const existingParty = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .executeTakeFirst();
      if (!existingParty || existingParty.erased_at !== null) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
      }
      await ctx.run<{ conversationId: string }>('kernel.conversation.link_contact', {
        conversationId: input.conversationId,
        partyId,
      });
    }

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'phone', 'tax_code', 'address', 'email', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', partyId)
      .executeTakeFirst();
    if (!party || party.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
    }
    if (!autoCreatedParty && input.buyerPhone !== undefined && input.buyerPhone !== null) {
      const inputPhoneKey = canonicalPhoneKey(input.buyerPhone);
      const partyPhoneKey = party.phone ? canonicalPhoneKey(party.phone) : null;
      const samePhone =
        input.buyerPhone === party.phone ||
        (inputPhoneKey !== null && partyPhoneKey !== null && inputPhoneKey === partyPhoneKey);
      if (!samePhone) {
        throw new DomainError(
          'BUYER_PHONE_CONTACT_EXISTS',
          422,
          'Liên hệ đã tồn tại; hãy cập nhật số điện thoại trên hồ sơ liên hệ thay vì nhập qua đơn hàng',
        );
      }
    }

    if (input.dealId) {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .executeTakeFirst();
      if (!deal) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
      }
      if (deal.party_id !== party.id) {
        throw new DomainError('DEAL_PARTY_MISMATCH', 422, 'Cơ hội này thuộc về khách hàng khác');
      }
    }

    const issuerEntityId = await resolveQuoteIssuerEntityId(ctx);
    if (!issuerEntityId) {
      throw new DomainError('ISSUER_ENTITY_MISSING', 422, 'Doanh nghiệp chưa có pháp nhân phát hành; hãy thiết lập trong Cài đặt');
    }

    const [tenant, quoteSetting] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['base_currency', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.quote_setting')
        .select(['default_vat'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
    ]);
    const currency = (input.currency ?? tenant?.base_currency ?? 'VND').trim().toUpperCase();
    const currencyExists = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select(['code'])
      .where('code', '=', currency)
      .executeTakeFirst();
    if (!currencyExists) {
      throw new DomainError('CURRENCY_INVALID', 422, 'Đơn vị tiền tệ không hợp lệ');
    }
    const defaultVat = quoteSetting?.default_vat ?? (tenant?.localization_pack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
    const computed = computeDirectOrderRows(input.lines, currency, defaultVat);

    const reservedPromo = input.promoCode
      ? await reservePromoCode(ctx, {
          code: input.promoCode,
          partyId: party.id,
          currency,
          subtotal: computed.subtotal,
          vatAmount: computed.vatAmount,
          userId,
        })
      : null;
    const finalTotal = reservedPromo ? reservedPromo.total : computed.total;

    const buyerName = clipBuyerText(input.buyerName ?? party.name, 400);
    if (!buyerName) {
      throw new DomainError('BUYER_NAME_REQUIRED', 422, 'Cần nhập tên khách hàng để tạo đơn hàng');
    }
    const buyerTaxCode = clipBuyerText(party.tax_code, 20);
    const buyerAddress = input.buyerAddress !== undefined ? clipBuyerText(input.buyerAddress, 500) : clipBuyerText(party.address, 500);
    const buyerEmail = input.buyerEmail !== undefined ? clipBuyerText(input.buyerEmail, 254, 3) : clipBuyerText(party.email, 254, 3);
    const acceptedVia = input.acceptedVia ?? (input.conversationId ? 'chat' : null);

    const orderId = randomUUID();
    const allocated = await ctx.numbering.allocate({
      legalEntityId: issuerEntityId,
      docType: 'crm.sales_order',
      documentDate: orderDate,
      targetType: 'crm.sales_order',
      targetId: orderId,
    });
    const year = /^\d{4}/.test(allocated.periodKey) ? allocated.periodKey.slice(0, 4) : orderDate.slice(0, 4);
    const number = `DH-${year}-${String(allocated.number).padStart(4, '0')}`;
    const paymentCode = currency === 'VND' ? await allocateOrderPaymentCode(ctx) : null;

    await ctx.trx
      .insertInto('ludy_crm.sales_order')
      .values({
        org_id: ctx.orgId,
        id: orderId,
        quote_id: null,
        deal_id: input.dealId ?? null,
        party_id: party.id,
        issuer_entity_id: issuerEntityId,
        number,
        order_date: orderDate,
        currency,
        buyer_name: buyerName,
        buyer_tax_code: buyerTaxCode,
        buyer_address: buyerAddress,
        buyer_email: buyerEmail,
        subtotal: computed.subtotal,
        vat_amount: computed.vatAmount,
        total: finalTotal,
        promo_code_id: reservedPromo?.promoCodeId ?? null,
        promo_code: reservedPromo?.code ?? null,
        promo_discount_amount: reservedPromo?.discountAmount ?? '0',
        payment_code: paymentCode,
        accepted_via: acceptedVia,
        conversation_id: input.conversationId ?? null,
        source_channel: sourceChannel,
        created_by: userId,
      })
      .execute()
      .catch((error: unknown) => {
        const { code, constraint } = error as { code?: string; constraint?: string };
        if (code === '23505' && constraint === 'sales_order_number_uq') {
          throw new DomainError('ORDER_NUMBER_TAKEN', 409, 'Số đơn hàng này đã có; hãy thử lại');
        }
        throw error;
      });

    const directPresetIds = [...new Set(computed.rows.map((l) => l.quote_preset_id).filter((id): id is string => id !== null))];
    if (directPresetIds.length > 0) {
      const foundPresets = await ctx.trx
        .selectFrom('ludy_crm.quote_preset')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', directPresetIds)
        .execute();
      if (foundPresets.length !== directPresetIds.length) {
        throw new DomainError('QUOTE_PRESET_NOT_FOUND', 422, 'Không tìm thấy mục hàng mẫu đã chọn trong danh mục của tổ chức');
      }
    }

    await ctx.trx
      .insertInto('ludy_crm.sales_order_line')
      .values(
        computed.rows.map((l) => ({
          org_id: ctx.orgId,
          order_id: orderId,
          line_no: l.line_no,
          kind: l.kind,
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unit_price: l.unit_price,
          discount_percent: l.discount_percent,
          vat_rate: l.vat_rate,
          amount: l.amount,
          vat_amount: l.vat_amount,
          stock_item_id: l.stock_item_id,
          quote_preset_id: l.quote_preset_id,
          warranty_months: l.warranty_months,
          catalog_item_id: null,
        })),
      )
      .execute();

    if (reservedPromo) {
      await insertPromoRedemptionRow(ctx, {
        promoCodeId: reservedPromo.promoCodeId,
        targetKind: 'sales_order',
        quoteId: null,
        salesOrderId: orderId,
        partyId: party.id,
        currency,
        subtotal: computed.subtotal,
        discountAmount: reservedPromo.discountAmount,
        appliedBy: userId,
      });
    }
    if (input.milestones && input.milestones.length > 0) {
      await insertDirectOrderMilestonesInTrx(ctx, {
        orderId,
        orderTotal: finalTotal,
        currency,
        milestones: input.milestones,
      });
    }

    ctx.audit({
      orderId,
      partyId: party.id,
      ...(reservedPromo ? { promoCodeId: reservedPromo.promoCodeId } : {}),
      ...(input.dealId ? { dealId: input.dealId } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(sourceChannel ? { sourceChannel } : {}),
      ...(acceptedVia ? { acceptedVia } : {}),
      lineCount: computed.rows.length,
      autoCreatedParty,
    });
    await ctx.activity('kernel.party', party.id, 'order.created_direct', 'Tạo đơn hàng trực tiếp');
    await recomputePartyLoyaltyInTrx(ctx, party.id, { userId, newOrderId: orderId });
    await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId, noticeType: 'order_confirmed' });
    return loadOrder(ctx, orderId);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------

interface OrderRow {
  id: string;
  number: string;
  quote_id: string | null;
  deal_id: string | null;
  party_id: string;
  buyer_name: string;
  order_date: Date | string;
  currency: string;
  status: string;
  subtotal: string;
  vat_amount: string;
  total: string;
  promo_code_id: string | null;
  promo_code: string | null;
  promo_discount_amount: string;
  gift_card_id: string | null;
  gift_card_code: string | null;
  gift_card_applied_amount: string;
  affiliate_partner_id: string | null;
  affiliate_code: string | null;
  version: number;
  confirmed_at: Date | string;
  cancelled_at: Date | string | null;
  deal_title: string | null;
  quote_number: string | null;
  accepted_via: string | null;
  accepted_envelope_id: string | null;
  conversation_id: string | null;
  landing_page_id: string | null;
  source_channel: string | null;
  payment_code: string | null;
  payment_status: string;
  payment_proposed_at: Date | string | null;
  payment_proposed_source: string | null;
  payment_proposed_ref_id: string | null;
  payment_proposed_amount: string | null;
  payment_paid_at: Date | string | null;
  payment_paid_source: string | null;
  payment_paid_amount: string | null;
  line_count: number;
}

function base(ctx: Reader) {
  return ctx.trx
    .selectFrom('ludy_crm.sales_order as o')
    .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'o.org_id').onRef('d.id', '=', 'o.deal_id'))
    .leftJoin('ludy_crm.quote as q', (j) => j.onRef('q.org_id', '=', 'o.org_id').onRef('q.id', '=', 'o.quote_id'))
    .select([
      'o.id',
      'o.number',
      'o.quote_id',
      'o.deal_id',
      'o.party_id',
      'o.buyer_name',
      'o.order_date',
      'o.currency',
      'o.status',
      'o.subtotal',
      'o.vat_amount',
      'o.total',
      'o.promo_code_id',
      'o.promo_code',
      'o.promo_discount_amount',
      'o.gift_card_id',
      'o.gift_card_code',
      'o.gift_card_applied_amount',
      'o.affiliate_partner_id',
      'o.affiliate_code',
      'o.accepted_via',
      'o.conversation_id',
      'o.landing_page_id',
      'o.source_channel',
      'o.payment_code',
      'o.payment_status',
      'o.payment_proposed_at',
      'o.payment_proposed_source',
      'o.payment_proposed_ref_id',
      'o.payment_proposed_amount',
      'o.payment_paid_at',
      'o.payment_paid_source',
      'o.payment_paid_amount',
      'o.version',
      'o.confirmed_at',
      'o.cancelled_at',
      'd.title as deal_title',
      'q.number as quote_number',
      'q.accepted_envelope_id',
      sql<number>`(SELECT pg_catalog.count(*)::int FROM ludy_crm.sales_order_line l WHERE l.org_id = o.org_id AND l.order_id = o.id)`.as('line_count'),
    ])
    .where('o.org_id', '=', ctx.orgId);
}

function summary(
  r: OrderRow,
  partyLoyalty: PartyLoyaltyCompact | null = null,
  milestoneSummary: MilestoneSummary | null = null,
  maskGiftCard = false,
): SalesOrderSummary {
  return {
    id: r.id,
    number: r.number,
    quoteId: r.quote_id,
    quoteNumber: r.quote_number,
    dealId: r.deal_id,
    dealTitle: r.deal_title,
    partyId: r.party_id,
    buyerName: r.buyer_name,
    orderDate: day(r.order_date),
    currency: r.currency,
    status: r.status as SalesOrderStatus,
    subtotal: money(r.subtotal).toFixed(),
    vatAmount: money(r.vat_amount).toFixed(),
    total: money(r.total).toFixed(),
    promoCodeId: r.promo_code_id ?? null,
    promoCode: r.promo_code ?? null,
    promoDiscountAmount: money(r.promo_discount_amount ?? '0').toFixed(),
    giftCardId: r.gift_card_id ?? null,
    giftCardCode: r.gift_card_code ? (maskGiftCard ? maskGiftCardCode(r.gift_card_code) : r.gift_card_code) : null,
    giftCardAppliedAmount: money(r.gift_card_applied_amount ?? '0').toFixed(),
    affiliatePartnerId: r.affiliate_partner_id ?? null,
    affiliateCode: r.affiliate_code ?? null,
    lineCount: r.line_count,
    version: r.version,
    confirmedAt: iso(r.confirmed_at),
    cancelledAt: r.cancelled_at === null ? null : iso(r.cancelled_at),
    acceptedVia: r.accepted_via as QuoteAcceptedVia | null,
    acceptedEnvelopeId: r.accepted_envelope_id,
    conversationId: r.conversation_id,
    landingPageId: r.landing_page_id,
    sourceChannel: r.source_channel as SalesOrderSourceChannel | null,
    partyLoyalty,
    paymentCode: r.payment_code,
    paymentStatus: r.payment_status as SalesOrderPaymentStatus,
    paymentProposedAt: r.payment_proposed_at === null ? null : iso(r.payment_proposed_at),
    paymentProposedSource: r.payment_proposed_source as SalesOrderPaymentProposedSource | null,
    paymentProposedRefId: r.payment_proposed_ref_id,
    paymentProposedAmount: r.payment_proposed_amount === null ? null : money(r.payment_proposed_amount).toFixed(),
    paymentPaidAt: r.payment_paid_at === null ? null : iso(r.payment_paid_at),
    paymentPaidSource: r.payment_paid_source as SalesOrderPaymentPaidSource | null,
    paymentPaidAmount: r.payment_paid_amount === null ? null : money(r.payment_paid_amount).toFixed(),
    milestoneSummary,
  };
}

async function loadOrderLoyaltyMap(ctx: Reader, partyIds: readonly string[]): Promise<Map<string, PartyLoyaltyCompact>> {
  if (partyIds.length === 0) return new Map();
  const config = await loadEffectiveLoyaltyConfig(ctx);
  return loadCompactLoyaltyByPartyIds(ctx, config, partyIds);
}

// A buyer with a tax code is a business; one without is a consumer (the invoice's own rule for the buyer fields).
export const buyerOf = (r: { buyer_name: string; buyer_tax_code: string | null; buyer_address: string | null; buyer_email: string | null }): SalesOrderBuyer => ({
  kind: r.buyer_tax_code ? 'business' : 'consumer',
  name: r.buyer_name,
  taxCode: r.buyer_tax_code,
  address: r.buyer_address,
  email: r.buyer_email,
});

export async function loadLines(ctx: Reader, orderId: string) {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.sales_order_line')
    .select(['line_no', 'kind', 'description', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'amount', 'vat_amount', 'stock_item_id', 'quote_preset_id', 'warranty_months'])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .orderBy('line_no')
    .execute();
  return rows.map((l) => ({
    lineNo: l.line_no,
    kind: l.kind,
    description: l.description,
    unit: l.unit,
    quantity: l.quantity === null ? null : money(l.quantity).toFixed(),
    unitPrice: l.unit_price === null ? null : money(l.unit_price).toFixed(),
    discountPercent: money(l.discount_percent).toFixed(),
    vatRate: l.vat_rate,
    amount: money(l.amount).toFixed(),
    vatAmount: money(l.vat_amount).toFixed(),
    stockItemId: l.stock_item_id,
    quotePresetId: l.quote_preset_id,
    warrantyMonths: l.warranty_months,
  }));
}

// The delivery batches the order and MCP reads list: per line, the active ones first and then the newest, at most SALES_ORDER_LINE_DELIVERIES_MAX, returned oldest first.
// Taking a batch back makes room for the next active one, so every active batch can be reached (#12061).
export async function loadRecentDeliveries(ctx: Reader, orderId: string): Promise<SalesOrderDelivery[]> {
  const { rows } = await sql<{ id: string; line_no: number; quantity: string; delivered_on: string | null; reversed: boolean }>`
    SELECT ranked.id, ranked.line_no, ranked.quantity::text AS quantity, pg_catalog.to_char(ranked.delivered_on, 'YYYY-MM-DD') AS delivered_on, ranked.reversed
    FROM (
      SELECT d.id, d.line_no, d.quantity, d.delivered_on, d.created_at, r.id IS NOT NULL AS reversed,
             pg_catalog.row_number() OVER (PARTITION BY d.line_no ORDER BY (r.id IS NOT NULL), d.created_at DESC, d.id DESC) AS batch_rank
      FROM ludy_crm.sales_order_delivery d
      LEFT JOIN ludy_crm.sales_order_delivery r
        ON r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.order_id = ${orderId}::uuid
        AND d.kind = 'delivery'
    ) ranked
    WHERE ranked.batch_rank <= ${SALES_ORDER_LINE_DELIVERIES_MAX}
    ORDER BY ranked.line_no, ranked.created_at, ranked.id
  `.execute(ctx.trx);
  return rows.map((r) => ({
    id: r.id,
    lineNo: r.line_no,
    quantity: money(r.quantity).toFixed(),
    deliveredOn: r.delivered_on ?? '',
    reversed: r.reversed,
  }));
}

// What each goods line's whole delivery history adds up to, one row per goods line. `peak` is the highest the active quantity ever was: the running sum of deliveries less reversals in
// the order they were written (a tie counts the delivery first).
export async function loadDeliveryTotals(ctx: Reader, orderId: string, lineNo?: number): Promise<SalesOrderDeliveryTotals[]> {
  const { rows } = await sql<{ line_no: number; ordered: string; delivered: string; reversed: string; delivery_count: number; peak: string }>`
    SELECT l.line_no,
           l.quantity::text AS ordered,
           (COALESCE(h.delivered_total, 0) - COALESCE(h.reversed_total, 0))::text AS delivered,
           COALESCE(h.reversed_total, 0)::text AS reversed,
           COALESCE(h.delivery_count, 0)::int AS delivery_count,
           COALESCE(h.peak, 0)::text AS peak
    FROM ludy_crm.sales_order_line l
    LEFT JOIN (
      SELECT e.line_no,
             pg_catalog.sum(e.quantity) FILTER (WHERE e.kind = 'delivery') AS delivered_total,
             pg_catalog.sum(e.quantity) FILTER (WHERE e.kind = 'reversal') AS reversed_total,
             pg_catalog.count(*) FILTER (WHERE e.kind = 'delivery') AS delivery_count,
             pg_catalog.max(e.running) AS peak
      FROM (
        SELECT d.line_no, d.kind, d.quantity,
               pg_catalog.sum(CASE WHEN d.kind = 'delivery' THEN d.quantity ELSE -d.quantity END)
                 OVER (PARTITION BY d.line_no ORDER BY d.created_at, d.kind, d.id ROWS UNBOUNDED PRECEDING) AS running
        FROM ludy_crm.sales_order_delivery d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.order_id = ${orderId}::uuid
          ${lineNo === undefined ? sql`` : sql`AND d.line_no = ${lineNo}::smallint`}
      ) e
      GROUP BY e.line_no
    ) h ON h.line_no = l.line_no
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.order_id = ${orderId}::uuid
      AND l.kind = 'item'
      AND l.quantity IS NOT NULL
      ${lineNo === undefined ? sql`` : sql`AND l.line_no = ${lineNo}::smallint`}
    ORDER BY l.line_no
  `.execute(ctx.trx);
  return rows.map((r) => {
    const ordered = money(r.ordered);
    const delivered = money(r.delivered);
    return {
      lineNo: r.line_no,
      deliveredQuantity: delivered.toFixed(),
      remainingQuantity: Decimal.max(money('0'), ordered.minus(delivered)).toFixed(),
      reversedQuantity: money(r.reversed).toFixed(),
      deliveryCount: r.delivery_count,
      everFullyDelivered: ordered.greaterThan(0) && money(r.peak).greaterThanOrEqualTo(ordered),
    };
  });
}

async function hasActiveDelivery(ctx: Reader, orderId: string): Promise<boolean> {
  const { rows } = await sql<{ active: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_crm.sales_order_delivery d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.order_id = ${orderId}::uuid
        AND d.kind = 'delivery'
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_crm.sales_order_delivery r
          WHERE r.org_id = d.org_id
            AND r.reverses_id = d.id
            AND r.kind = 'reversal'
        )
    ) AS active
  `.execute(ctx.trx);
  return rows[0]?.active === true;
}

export async function loadOrder(ctx: Reader, orderId: string, maskGiftCard = false): Promise<SalesOrder> {
  const row = await base(ctx).where('o.id', '=', orderId).executeTakeFirst();
  if (!row) throw orderNotFound();
  const [extra, loyaltyMap, lines, deliveries, deliveryTotals, milestones] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['issuer_entity_id', 'buyer_tax_code', 'buyer_address', 'buyer_email', 'cancel_reason'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', orderId)
      .executeTakeFirstOrThrow(),
    loadOrderLoyaltyMap(ctx, [row.party_id]),
    loadLines(ctx, orderId),
    loadRecentDeliveries(ctx, orderId),
    loadDeliveryTotals(ctx, orderId),
    loadOrderMilestones(ctx, orderId),
  ]);
  const milestoneSummary = computeMilestoneSummary(milestones);
  return {
    ...summary(row, loyaltyMap.get(row.party_id) ?? null, milestoneSummary, maskGiftCard),
    issuerEntityId: extra.issuer_entity_id,
    currency: row.currency,
    buyer: buyerOf({ buyer_name: row.buyer_name, buyer_tax_code: extra.buyer_tax_code, buyer_address: extra.buyer_address, buyer_email: extra.buyer_email }),
    acceptedVia: (row.accepted_via as QuoteAcceptedVia | null) ?? null,
    conversationId: row.conversation_id ?? null,
    landingPageId: row.landing_page_id ?? null,
    sourceChannel: (row.source_channel as SalesOrderSourceChannel | null) ?? null,
    cancelReason: extra.cancel_reason,
    lines,
    deliveries,
    deliveryTotals,
    milestones,
  };
}

export const salesOrderGet = defineQuery({
  name: 'crm.sales_order.get',
  input: zSalesOrderRef,
  access: ALL,
  handler: async (ctx, input): Promise<SalesOrder> => loadOrder(ctx, input.orderId, ctx.role === 'viewer'),
});

export const salesOrderList = defineQuery({
  name: 'crm.sales_order.list',
  input: zSalesOrderListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<SalesOrderPage> => {
    const limit = input.limit ?? SALES_ORDER_PAGE_SIZE;
    let q = base(ctx);
    if (input.dealId) q = q.where('o.deal_id', '=', input.dealId);
    if (input.partyId) q = q.where('o.party_id', '=', input.partyId);
    if (input.conversationId) q = q.where('o.conversation_id', '=', input.conversationId);
    if (input.status) q = q.where('o.status', '=', input.status);
    if (input.cursor) q = q.where(sql<boolean>`(o.created_at, o.id) < (${new Date(input.cursor.createdAt)}::timestamptz, ${input.cursor.id}::uuid)`);
    const rows = await q.select('o.created_at').orderBy('o.created_at', 'desc').orderBy('o.id', 'desc').limit(limit + 1).execute();
    const pageRows = rows.slice(0, limit);
    const [loyaltyMap, milestoneMap] = await Promise.all([
      loadOrderLoyaltyMap(ctx, pageRows.map((r) => r.party_id)),
      loadOrderMilestoneSummariesMap(ctx, pageRows.map((r) => r.id)),
    ]);
    const maskGiftCard = ctx.role === 'viewer';
    const items = pageRows.map((r) => summary(r, loyaltyMap.get(r.party_id) ?? null, milestoneMap.get(r.id) ?? null, maskGiftCard));
    const last = pageRows.at(-1);
    return { items, next: rows.length > limit && last ? { createdAt: iso(last.created_at), id: last.id } : null };
  },
});

// The orders of one deal, newest first: the deal panel's tab.
export const dealSalesOrders = defineQuery({
  name: 'crm.deal.sales_orders',
  input: z.strictObject({ dealId: z.uuid() }),
  access: ALL,
  handler: async (ctx, input): Promise<SalesOrderSummary[]> => {
    const rows = await base(ctx).where('o.deal_id', '=', input.dealId).orderBy('o.created_at', 'desc').orderBy('o.id', 'desc').limit(100).execute();
    const [loyaltyMap, milestoneMap] = await Promise.all([
      loadOrderLoyaltyMap(ctx, rows.map((r) => r.party_id)),
      loadOrderMilestoneSummariesMap(ctx, rows.map((r) => r.id)),
    ]);
    const maskGiftCard = ctx.role === 'viewer';
    return rows.map((r) => summary(r, loyaltyMap.get(r.party_id) ?? null, milestoneMap.get(r.id) ?? null, maskGiftCard));
  },
});

// What Kế toán takes to make an e-invoice draft (ADR-0050 point 3): everything it needs and nothing it fills itself. A cancelled order is refused. The discount amount
// is what the percent came to on the line, rounded half up to whole dong as the amounts are (plan 4.4), so Kế toán can take either form of a discount.
export const salesOrderHandoff = defineQuery({
  name: 'crm.sales_order.handoff',
  input: zSalesOrderRef,
  access: ALL,
  handler: async (ctx, input): Promise<SalesOrderHandoff> => {
    const order = await loadOrder(ctx, input.orderId);
    if (order.status === 'pending_confirmation') {
      throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Đơn hàng đang chờ xác nhận; hãy xác nhận đơn hàng trước khi lập hóa đơn');
    }
    if (order.status !== 'confirmed') throw new DomainError('ORDER_CANCELLED', 409, 'Đơn hàng đã hủy nên không lập hóa đơn được');
    const minorUnits = CURRENCY_MINOR_UNITS[order.currency] ?? 0;
    return {
      orderId: order.id,
      orderNumber: order.number,
      orderDate: order.orderDate,
      legalEntityId: order.issuerEntityId,
      currency: order.currency,
      buyer: order.buyer,
      lines: order.lines.map((l) => ({
        lineNo: l.lineNo,
        kind: l.kind,
        stockItemId: l.stockItemId,
        description: l.description,
        unit: l.unit,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        discountPercent: l.discountPercent,
        discountAmount:
          l.kind === 'item' && l.quantity !== null && l.unitPrice !== null
            ? money(l.quantity).times(money(l.unitPrice)).times(money(l.discountPercent)).dividedBy(100).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP).toFixed()
            : '0',
        amount: l.amount,
        vatRate: l.vatRate,
        vatAmount: l.vatAmount,
      })),
      subtotal: order.subtotal,
      vatAmount: order.vatAmount,
      total: order.total,
      promoCode: order.promoCode ?? null,
      promoDiscountAmount: order.promoDiscountAmount ?? '0',
    };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------------------------------------------

// Serialize crm.sales_order.cancel and finance.einvoice.draft_from_order on the same (orgId, orderId) so a
// concurrent cancel and fresh e-invoice draft cannot both succeed (#8198, ADR-0050 open point A7).
function orderEinvoiceLockKey(orgId: string, orderId: string): string {
  return `crm.sales_order.einvoice:${orgId.toLowerCase()}:${orderId.toLowerCase()}`;
}

// Refuse cancellation when Kế toán holds a drafted or issued e-invoice line for this order (#8198, ADR-0050 A7).
// Reads Finance strictly through ctx.query('finance.einvoice_draft.order_lines') (zero cross-module table reads).
// When Finance is not installed or disabled for the org, skips the check and lets cancellation proceed as today.
async function assertOrderNotInvoiced(ctx: CommandContext, orderId: string): Promise<void> {
  if (!ctx.installed('finance')) return;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return;
  // Require whole-org legal-entity scope ('*') while Finance is enabled so Finance's le_scope RLS cannot hide an
  // e-invoice draft or issued invoice stored under another legal entity (for example legacy rows or rows created
  // while CRM was disabled) and let a partial-scope caller bypass the cancel guard.
  const { rows: scopeRows } = await sql<{ scope: string[] | null }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(ctx.trx);
  const scope = (scopeRows[0]?.scope ?? []).map((entry) => entry.toLowerCase());
  if (!scope.includes('*')) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên có phạm vi toàn doanh nghiệp mới có thể hủy đơn hàng khi bật Kế toán để kiểm tra đủ hóa đơn ở mọi pháp nhân',
    );
  }
  const lookup = await ctx.query<OrderLineInvoiceStates>('finance.einvoice_draft.order_lines', { orderIds: [orderId] });
  if (lookup.status !== 'ok') return;
  const orderEntry = lookup.value.orders.find((entry) => entry.orderId === orderId);
  if (!orderEntry || orderEntry.lines.length === 0) return;
  if (orderEntry.lines.some((line) => line.state === 'issued')) {
    throw new DomainError(
      'ORDER_INVOICED',
      409,
      'Đơn hàng đã có hóa đơn điện tử phát hành nên không thể hủy; hãy lập hóa đơn điều chỉnh hoặc thay thế bên Kế toán',
    );
  }
  throw new DomainError(
    'ORDER_HAS_INVOICE_DRAFT',
    409,
    'Đơn hàng đang có nháp hóa đơn bên Kế toán, cần xóa hoặc xử lý nháp hóa đơn trước khi hủy',
  );
}

// A confirmed order is cancelled with a reason, once. An order with a delivery that was not taken back is refused here
// (and by the database guard). When Kế toán is installed and enabled, an order with an issued or drafted e-invoice line
// is also refused here via Finance's read-only query `finance.einvoice_draft.order_lines` under a shared per-order
// advisory lock with `finance.einvoice.draft_from_order` (#8198, closing ADR-0050 open point A7).
// A person confirms a self-service pending_confirmation sales order (#12504, Wave G1).
// Never auto-posts to Finance ledger, e-invoice, or stock; stamps confirmed_at, recomputes loyalty,
// and emits ORDER_ZNS_AUTO_TRIGGER_EVENT so optional order-confirmation ZNS can queue when configured.
export const salesOrderConfirm = defineCommand({
  name: 'crm.sales_order.confirm',
  input: zSalesOrderConfirm,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrderSummary> => {
    const userId = userOf(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'deal_id', 'party_id', 'landing_page_id', 'status', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status === 'confirmed') {
      throw new DomainError('ORDER_ALREADY_CONFIRMED', 409, 'Đơn hàng này đã được xác nhận');
    }
    if (order.status === 'cancelled') {
      throw new DomainError('ORDER_ALREADY_CANCELLED', 409, 'Đơn hàng này đã hủy nên không thể xác nhận');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác sửa; hãy mở lại để xem bản mới');
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({
        status: 'confirmed',
        confirmed_at: ctx.now,
        version: order.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({ orderId: order.id, dealId: order.deal_id, partyId: order.party_id, landingPageId: order.landing_page_id });
    await ctx.activity(
      'kernel.party',
      order.party_id,
      'order.confirmed',
      order.landing_page_id ? 'Xác nhận đơn hàng tự đặt từ trang đích' : 'Xác nhận đơn hàng',
    );
    await recomputePartyLoyaltyInTrx(ctx, order.party_id, { userId, newOrderId: order.id });
    await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: order.id, noticeType: 'order_confirmed' });

    const [row, loyaltyMap] = await Promise.all([
      base(ctx).where('o.id', '=', order.id).executeTakeFirstOrThrow(),
      loadOrderLoyaltyMap(ctx, [order.party_id]),
    ]);
    return summary(row, loyaltyMap.get(order.party_id) ?? null);
  },
});

export interface CrmSelfServiceOrderFinalizeResult {
  finalized: boolean;
  partyId: string | null;
  grants: string[];
  wake: {
    orderId: string;
    pageId: string;
    placedOn: string;
    amount: string;
    currency: string;
    vipTier: SelfServiceOrderVipTier;
  } | null;
}

const zSalesOrderFinalizeSelfService = z.strictObject({
  orderId: zId,
  pageId: zId,
  pageSlug: z.string().max(64).nullable().optional(),
  utmSource: z.string().max(120).nullable().optional(),
  utmMedium: z.string().max(120).nullable().optional(),
  utmCampaign: z.string().max(120).nullable().optional(),
  utmContent: z.string().max(120).nullable().optional(),
  utmTerm: z.string().max(120).nullable().optional(),
  referrerHost: z.string().max(253).nullable().optional(),
  clickId: z.string().max(256).nullable().optional(),
  clickIdKind: z.enum(ATTRIBUTION_CLICK_ID_KINDS).nullable().optional(),
});

// System worker command triggered after public landing-page checkout (#12504, Wave G1):
// records Wave F4 party attribution, writes a PII-free party timeline activity, and returns
// the zero-PII wake payload (including Wave F5 VIP tier) for immediate `engage.self_service_order_placed`.
export const salesOrderFinalizeSelfService = defineCommand({
  name: 'crm.sales_order.finalize_self_service',
  input: zSalesOrderFinalizeSelfService,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<CrmSelfServiceOrderFinalizeResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới chạy được việc này');
    }
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'number', 'party_id', 'landing_page_id', 'total', 'currency', 'created_at', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!order) {
      return { finalized: false, partyId: null, grants: [], wake: null };
    }

    const pageId = order.landing_page_id ?? input.pageId;
    const utm = sanitizePublicUtmPayload({
      utmSource: input.utmSource ?? null,
      utmMedium: input.utmMedium ?? null,
      utmCampaign: input.utmCampaign ?? null,
      utmContent: input.utmContent ?? null,
      referrerHost: input.referrerHost ?? null,
      clickId: input.clickId ?? null,
      clickIdKind: input.clickIdKind ?? null,
    });
    // Compare timestamps in SQL (microsecond precision) to detect whether landing_page_checkout
    // created a fresh untrusted party in the same transaction or matched a pre-existing contact.
    // Hold click IDs out of canonical attribution on pre-existing unverified matches (#13167).
    const partyMatch = await sql<{ created_with_order: boolean }>`
      SELECT (
        o.source_channel = 'landing_page'
        AND p.source_trust = 'external'
        AND p.actor_origin = 'ui'
        AND p.verified_at IS NULL
        AND p.created_at = o.created_at
      ) AS created_with_order
      FROM ludy_crm.sales_order o
      JOIN ludy_kernel.party p
        ON p.org_id = o.org_id AND p.id = o.party_id
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.id = ${order.id}::uuid
    `.execute(ctx.trx);
    const partyCreatedWithOrder = partyMatch.rows[0]?.created_with_order === true;

    await recordPartyAttributionTouch(ctx, {
      partyId: order.party_id,
      sourceKind: 'landing_page',
      sourceRefId: input.pageSlug ?? pageId,
      utmSource: utm.utmSource,
      utmMedium: utm.utmMedium,
      utmCampaign: utm.utmCampaign,
      utmContent: utm.utmContent,
      referrerHost: utm.referrerHost,
      clickId: partyCreatedWithOrder ? (utm.clickId ?? null) : null,
      clickIdKind: partyCreatedWithOrder ? (utm.clickIdKind ?? null) : null,
      touchedAt: new Date(order.created_at),
    });

    const activitySummary = `Khách tự đặt đơn hàng ${order.number} từ trang đích`;
    const existingActivity = await ctx.trx
      .selectFrom('ludy_kernel.activity')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('record_type', '=', 'kernel.party')
      .where('record_id', '=', order.party_id)
      .where('kind', '=', 'order.self_service_placed')
      .where('summary', '=', activitySummary)
      .executeTakeFirst();
    if (!existingActivity) {
      await ctx.activity('kernel.party', order.party_id, 'order.self_service_placed', activitySummary);
    }
    const loyaltyMap = await loadOrderLoyaltyMap(ctx, [order.party_id]);
    const vipTier = normalizeSelfServiceOrderVipTier(loyaltyMap.get(order.party_id)?.tierCode);
    const grants =
      order.status === 'cancelled'
        ? []
        : (
            await sql<{ grant_id: string }>`
              SELECT grant_id FROM ludy_kernel.mcp_wake_company_targets(${ctx.orgId}::uuid, ${QUOTE_SELF_ACCEPT_WAKE_GRANTS_MAX}::int)
            `.execute(ctx.trx)
          ).rows.map((r) => r.grant_id);

    ctx.audit({ orderId: order.id, pageId, partyId: order.party_id, vipTier, grants: grants.length });
    return {
      finalized: true,
      partyId: order.party_id,
      grants,
      wake:
        order.status === 'cancelled'
          ? null
          : {
              orderId: order.id,
              pageId,
              placedOn: vietnamDayOf(order.created_at),
              amount: money(order.total).toFixed(),
              currency: order.currency,
              vipTier,
            },
    };
  },
});

export const salesOrderCancel = defineCommand({
  name: 'crm.sales_order.cancel',
  input: zSalesOrderCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrderSummary> => {
    const userId = userOf(ctx.actor);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${orderEinvoiceLockKey(ctx.orgId, input.orderId)}, 0))`.execute(ctx.trx);
    const orderRef = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'quote_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!orderRef) throw orderNotFound();

    // Lock linked quote before sales_order to match quoteConfirmPayment / salesOrderSetMilestones lock order
    // (#12798) and prevent AB-BA deadlocks while serializing cancellation against quote payment transitions.
    let linkedQuote: { id: string; payment_status: string } | undefined;
    if (orderRef.quote_id !== null) {
      linkedQuote = await ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'payment_status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', orderRef.quote_id)
        .forUpdate()
        .executeTakeFirst();
    }

    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'quote_id', 'deal_id', 'party_id', 'landing_page_id', 'status', 'payment_status', 'total', 'version', 'gift_card_id', 'gift_card_applied_amount'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed' && order.status !== 'pending_confirmation') throw new DomainError('ORDER_ALREADY_CANCELLED', 409, 'Đơn hàng này đã hủy');
    if (order.version !== input.version) throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác sửa; hãy mở lại để xem bản mới');
    if (order.payment_status === 'paid') {
      throw new DomainError('ORDER_ALREADY_PAID', 409, 'Đơn hàng đã được xác nhận thanh toán nên không thể hủy');
    }
    if (order.payment_status === 'proposed') {
      throw new DomainError('ORDER_PAYMENT_PROPOSAL_PENDING', 409, 'Đơn hàng đang có đề xuất khớp thanh toán chờ xác nhận; hãy xác nhận hoặc bỏ qua trước khi hủy');
    }
    if (order.quote_id !== null) {
      if (!linkedQuote || linkedQuote.id !== order.quote_id) {
        throw new DomainError('ORDER_ALREADY_PAID', 409, 'Trạng thái báo giá liên kết vừa thay đổi; hãy tải lại đơn hàng trước khi hủy');
      }
      if (linkedQuote.payment_status === 'paid') {
        throw new DomainError('ORDER_ALREADY_PAID', 409, 'Báo giá liên kết đã được xác nhận thanh toán nên không thể hủy đơn hàng');
      }
      if (linkedQuote.payment_status !== 'unpaid') {
        throw new DomainError(
          'ORDER_PAYMENT_PROPOSAL_PENDING',
          409,
          'Báo giá liên kết đang có đề xuất khớp thanh toán chờ xác nhận; hãy xác nhận hoặc bỏ qua trước khi hủy đơn hàng',
        );
      }
    }
    const orderMilestones = await loadOrderMilestones(ctx, order.id);
    if (orderMilestones.some((m) => m.status === 'paid')) {
      throw new DomainError('ORDER_MILESTONE_ALREADY_PAID', 409, 'Đơn hàng đã có đợt thanh toán được xác nhận nên không thể hủy');
    }
    if (orderMilestones.some((m) => m.proposedRefId !== null)) {
      throw new DomainError('ORDER_PAYMENT_PROPOSAL_PENDING', 409, 'Đơn hàng đang có đợt thanh toán chờ xác nhận khớp sao kê; hãy xác nhận hoặc bỏ qua trước khi hủy');
    }
    const { rows: collRows } = await sql<{ collected: boolean | null }>`
      SELECT ludy_crm.sales_order_has_collection(${ctx.orgId}::uuid, ${order.id}::uuid) AS collected
    `.execute(ctx.trx);
    const collected = collRows[0]?.collected ?? null;
    if (collected === null) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có quyền xem khoản thu của pháp nhân bán đơn hàng này nên không thể hủy đơn hàng',
      );
    }
    if (collected !== false) {
      throw new DomainError(
        'ORDER_ALREADY_PAID',
        409,
        'Đơn hàng đã ghi nhận khoản thu từ cổng thanh toán nên không thể hủy',
      );
    }
    // A delivery nobody took back means goods left: the order is kept (the database guard says the same).
    if (await hasActiveDelivery(ctx, order.id)) throw new DomainError('ORDER_DELIVERED', 409, 'Đơn hàng đã giao hàng nên không hủy được');
    await assertOrderNotInvoiced(ctx, order.id);
    // Release reserved limited-drop catalog slots BEFORE locking promo_code and gift_card so lock order
    // matches the Social landing-page checkout RPC (catalog items ASC -> promo_code -> gift_card) with zero AB-BA deadlock (#12849).
    if (order.landing_page_id !== null && ctx.installed('social')) {
      const reservedLines = await ctx.trx
        .selectFrom('ludy_crm.sales_order_line')
        .select(['catalog_item_id', 'quantity'])
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', order.id)
        .where('catalog_item_id', 'is not', null)
        .execute();
      const releaseItems: { catalogItemId: string; quantity: number }[] = [];
      for (const line of reservedLines) {
        if (!line.catalog_item_id || !line.quantity) continue;
        const qtyDec = money(line.quantity);
        if (qtyDec.isInteger() && qtyDec.gt(0) && qtyDec.lte(1_000_000)) {
          releaseItems.push({
            catalogItemId: line.catalog_item_id,
            quantity: qtyDec.toNumber(),
          });
        }
      }
      if (releaseItems.length > 0) {
        try {
          await ctx.run('social.catalog_item.release_reservation', {
            pageId: order.landing_page_id,
            items: releaseItems,
          });
        } catch (error) {
          if (
            !(
              error instanceof DomainError &&
              (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')
            )
          ) {
            throw error;
          }
        }
      }
    }
    await releasePromoRedemption(ctx, {
      targetKind: 'sales_order',
      targetId: order.id,
      releasedBy: userId,
      reason: 'order_cancelled',
    });
    let giftCardRestoreSkippedReason: string | undefined;
    if (order.gift_card_id && money(order.gift_card_applied_amount).gt(0)) {
      const restoreRes = await restoreGiftCardForTarget(ctx, {
        giftCardId: order.gift_card_id,
        amount: order.gift_card_applied_amount,
        quoteId: order.quote_id,
        salesOrderId: order.id,
        partyId: order.party_id,
        actorUserId: userId,
        note: 'Restored after cancelling sales order',
        strict: true,
      });
      if (restoreRes.skippedReason) {
        giftCardRestoreSkippedReason = restoreRes.skippedReason;
      }
    }
    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({ status: 'cancelled', cancelled_at: ctx.now, cancel_reason: input.reason, version: order.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();
    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      ...(giftCardRestoreSkippedReason ? { giftCardRestoreSkippedReason } : {}),
    });
    await ctx.activity('kernel.party', order.party_id, 'order.cancelled', 'Hủy một đơn hàng');
    if (money(order.total).greaterThan(0)) {
      await revokeReferralRewardOnOrderCancelInTrx(ctx, { salesOrderId: order.id, dealId: order.deal_id, userId });
    }
    await clawbackAffiliateCommissionForOrderCancelInTrx(ctx, { salesOrderId: order.id, userId });
    await recomputePartyLoyaltyInTrx(ctx, order.party_id, { userId });
    const row = await base(ctx).where('o.id', '=', order.id).executeTakeFirstOrThrow();
    return summary(row);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Delivery (Q4b, #2697, #11937, ADR-0050 point 4)
// ---------------------------------------------------------------------------------------------------------------

function pgErrorInfo(error: unknown): { code: string | undefined; message: string | undefined } {
  if (typeof error !== 'object' || error === null) return { code: undefined, message: undefined };
  const rec = error as { code?: unknown; message?: unknown };
  return {
    code: typeof rec.code === 'string' ? rec.code : undefined,
    message: typeof rec.message === 'string' ? rec.message : undefined,
  };
}

// Locks the order, then finds the goods line: the lock makes deliveries, reversals and cancellations of the same order take turns. A cancelled order, a service line and a line that does
// not exist are each refused with their own error, nothing written.
async function lockedGoodsLine(ctx: Pick<CommandContext, 'trx' | 'orgId'>, orderId: string, lineNo: number) {
  const order = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select(['id', 'party_id', 'status', 'order_date'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', orderId)
    .forUpdate()
    .executeTakeFirst();
  if (!order) throw orderNotFound();
  if (order.status === 'pending_confirmation') {
    throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Đơn hàng đang chờ xác nhận; hãy xác nhận đơn hàng trước khi ghi giao hàng');
  }
  if (order.status !== 'confirmed') throw new DomainError('ORDER_CANCELLED', 409, 'Đơn hàng đã hủy nên không ghi giao hàng được');
  const line = await ctx.trx
    .selectFrom('ludy_crm.sales_order_line')
    .select(['line_no', 'kind', 'quantity'])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .where('line_no', '=', lineNo)
    .executeTakeFirst();
  if (!line) throw new DomainError('ORDER_LINE_NOT_FOUND', 404, 'Đơn hàng không có dòng này');
  if (line.kind !== 'item' || line.quantity === null) throw new DomainError('ORDER_LINE_NOT_DELIVERABLE', 422, 'Dòng ghi chú không có hàng để giao');
  return { order, lineQuantity: money(line.quantity) };
}

// The time of a delivery or reversal row: when it is written, after the order lock, not the column's default (when the transaction began, before it waited for the lock). So the rows of a
// line sort in the order they took effect, which `everFullyDelivered` depends on. Clamped inside the one minute the insert policy allows around the transaction's start.
const writtenAfterLock = sql<Date>`GREATEST(pg_catalog.now() - pg_catalog.make_interval(secs => 55), LEAST(pg_catalog.clock_timestamp(), pg_catalog.now() + pg_catalog.make_interval(secs => 55)))`;

async function activeLineDeliveredQty(ctx: Pick<CommandContext, 'trx' | 'orgId'>, orderId: string, lineNo: number): Promise<DecimalValue> {
  const { rows } = await sql<{ delivered_qty: string }>`
    SELECT COALESCE(pg_catalog.sum(d.quantity), 0)::text AS delivered_qty
    FROM ludy_crm.sales_order_delivery d
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.order_id = ${orderId}::uuid
      AND d.line_no = ${lineNo}::smallint
      AND d.kind = 'delivery'
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_crm.sales_order_delivery r
        WHERE r.org_id = d.org_id
          AND r.reverses_id = d.id
          AND r.kind = 'reversal'
      )
  `.execute(ctx.trx);
  return money(rows[0]?.delivered_qty ?? '0');
}

async function allOrderItemLinesDelivered(ctx: Pick<CommandContext, 'trx' | 'orgId'>, orderId: string): Promise<boolean> {
  const { rows } = await sql<{ all_delivered: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ludy_crm.sales_order_line l
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.order_id = ${orderId}::uuid
          AND l.kind = 'item'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_crm.sales_order_line l
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.order_id = ${orderId}::uuid
          AND l.kind = 'item'
          AND (
            l.quantity IS NULL
            OR COALESCE((
              SELECT pg_catalog.sum(d.quantity)
              FROM ludy_crm.sales_order_delivery d
              WHERE d.org_id = l.org_id
                AND d.order_id = l.order_id
                AND d.line_no = l.line_no
                AND d.kind = 'delivery'
                AND NOT EXISTS (
                  SELECT 1
                  FROM ludy_crm.sales_order_delivery r
                  WHERE r.org_id = d.org_id
                    AND r.reverses_id = d.id
                    AND r.kind = 'reversal'
                )
            ), 0) < l.quantity
          )
      )
    ) AS all_delivered
  `.execute(ctx.trx);
  return rows[0]?.all_delivered === true;
}

// A person marks a goods line of a confirmed order delivered (full remaining quantity by default, or a positive partial quantity up to remaining). The command records it and
// nothing else: no stock moves here (Kế toán's own command does that, run by the screen with the line from `crm.sales_order.handoff`, ADR-0050 point 4). Reversed deliveries free
// up their quantity for re-delivery, and the DB guard trigger serializes concurrent inserts so active delivered quantity can never exceed the line's quantity (#11937).
export const salesOrderDeliver = defineCommand({
  name: 'crm.sales_order.deliver',
  input: zSalesOrderDeliver,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrderDeliveryChanged> => {
    const userId = userOf(ctx.actor);
    const { order, lineQuantity } = await lockedGoodsLine(ctx, input.orderId, input.lineNo);
    const today = vietnamToday(ctx.now);
    const deliveredOn = input.deliveredOn ?? today;
    if (!validDate(deliveredOn)) throw new DomainError('VALIDATION', 400, 'Ngày giao hàng không hợp lệ');
    if (deliveredOn > today) throw new DomainError('ORDER_DELIVERY_DATE_FUTURE', 422, 'Ngày giao hàng không được sau hôm nay');
    if (deliveredOn < day(order.order_date)) throw new DomainError('ORDER_DELIVERY_DATE_BEFORE_ORDER', 422, 'Ngày giao hàng không được trước ngày đặt hàng');
    const activeDelivered = await activeLineDeliveredQty(ctx, input.orderId, input.lineNo);
    const remaining = lineQuantity.minus(activeDelivered);
    if (remaining.lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_LINE_ALREADY_DELIVERED', 409, 'Dòng này đã được ghi giao hàng đủ số lượng');
    }
    const qty = input.quantity !== undefined ? money(input.quantity) : remaining;
    if (!qty.isFinite() || qty.lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_LINE_QUANTITY_INVALID', 422, 'Số lượng giao phải lớn hơn 0');
    }
    if (qty.greaterThan(remaining)) {
      throw new DomainError('ORDER_LINE_OVER_DELIVERY', 422, 'Số lượng giao vượt quá số lượng còn lại của dòng hàng');
    }
    const deliveryId = randomUUID();
    const qtyText = qty.toFixed();
    try {
      await ctx.trx
        .insertInto('ludy_crm.sales_order_delivery')
        .values({
          org_id: ctx.orgId,
          id: deliveryId,
          order_id: input.orderId,
          line_no: input.lineNo,
          kind: 'delivery',
          quantity: qtyText,
          delivered_on: deliveredOn,
          reverses_id: null,
          created_by: userId,
          created_at: writtenAfterLock,
        })
        .execute();
    } catch (error) {
      const pg = pgErrorInfo(error);
      if (pg.code === '23514' && pg.message?.includes('ORDER_LINE_OVER_DELIVERY')) {
        throw new DomainError('ORDER_LINE_OVER_DELIVERY', 422, 'Số lượng giao vượt quá số lượng còn lại của dòng hàng');
      }
      throw error;
    }
    const newDelivered = activeDelivered.plus(qty);
    const newRemaining = Decimal.max(money('0'), lineQuantity.minus(newDelivered));
    ctx.audit({ orderId: input.orderId, lineNo: input.lineNo, deliveryId, partyId: order.party_id });
    await ctx.activity('kernel.party', order.party_id, 'order.delivered', 'Giao hàng một dòng đơn hàng');
    if (await allOrderItemLinesDelivered(ctx, input.orderId)) {
      await ctx.emit(ORDER_ZNS_AUTO_TRIGGER_EVENT, { orderId: input.orderId, noticeType: 'order_delivered' });
    }
    return {
      orderId: input.orderId,
      lineNo: input.lineNo,
      delivery: { id: deliveryId, lineNo: input.lineNo, quantity: qtyText, deliveredOn, reversed: false },
      deliveredQuantity: newDelivered.toFixed(),
      remainingQuantity: newRemaining.toFixed(),
    };
  },
});

// A person takes a delivery back (it was marked by mistake, or the goods came back): a reversing row naming the exact delivery, never a deletion. One reversal per delivery;
// the freed quantity can then be re-delivered. When `deliveryId` is omitted, reverses the single active delivery on the line (or refuses if multiple active batches exist).
export const salesOrderUndeliver = defineCommand({
  name: 'crm.sales_order.undeliver',
  input: zSalesOrderUndeliver,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrderDeliveryChanged> => {
    const userId = userOf(ctx.actor);
    const { order } = await lockedGoodsLine(ctx, input.orderId, input.lineNo);
    let target: { id: string; quantity: DecimalValue; deliveredOn: string };
    if (input.deliveryId !== undefined) {
      const targetId = input.deliveryId.toLowerCase();
      const found = await ctx.trx
        .selectFrom('ludy_crm.sales_order_delivery as d')
        .leftJoin('ludy_crm.sales_order_delivery as r', (j) =>
          j.onRef('r.org_id', '=', 'd.org_id').onRef('r.reverses_id', '=', 'd.id').on('r.kind', '=', 'reversal'),
        )
        .select(['d.id', 'd.quantity', 'd.delivered_on', 'r.id as reversal_id'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.order_id', '=', input.orderId)
        .where('d.line_no', '=', input.lineNo)
        .where('d.kind', '=', 'delivery')
        .where('d.id', '=', targetId)
        .executeTakeFirst();
      if (!found || found.delivered_on === null) {
        throw new DomainError('ORDER_LINE_DELIVERY_NOT_FOUND', 404, 'Không tìm thấy lần giao hàng này trên dòng đơn hàng');
      }
      if (found.reversal_id !== null) {
        throw new DomainError('ORDER_LINE_DELIVERY_REVERSED', 409, 'Lần giao hàng này đã được hoàn giao rồi');
      }
      target = { id: found.id, quantity: money(found.quantity), deliveredOn: day(found.delivered_on) };
    } else {
      const active = await ctx.trx
        .selectFrom('ludy_crm.sales_order_delivery as d')
        .leftJoin('ludy_crm.sales_order_delivery as r', (j) =>
          j.onRef('r.org_id', '=', 'd.org_id').onRef('r.reverses_id', '=', 'd.id').on('r.kind', '=', 'reversal'),
        )
        .select(['d.id', 'd.quantity', 'd.delivered_on'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.order_id', '=', input.orderId)
        .where('d.line_no', '=', input.lineNo)
        .where('d.kind', '=', 'delivery')
        .where('r.id', 'is', null)
        .orderBy('d.created_at')
        .orderBy('d.id')
        .limit(2)
        .execute();
      if (active.length === 0) {
        const anyDelivery = await ctx.trx
          .selectFrom('ludy_crm.sales_order_delivery')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('order_id', '=', input.orderId)
          .where('line_no', '=', input.lineNo)
          .where('kind', '=', 'delivery')
          .limit(1)
          .executeTakeFirst();
        if (!anyDelivery) {
          throw new DomainError('ORDER_LINE_NOT_DELIVERED', 409, 'Dòng này chưa được ghi giao hàng');
        }
        throw new DomainError('ORDER_LINE_DELIVERY_REVERSED', 409, 'Lần giao hàng này đã được hoàn giao rồi');
      }
      if (active.length > 1) {
        throw new DomainError('ORDER_LINE_MULTIPLE_ACTIVE_DELIVERIES', 409, 'Dòng này có nhiều lần giao hàng; hãy chọn đúng lần giao cần hoàn');
      }
      const single = active[0]!;
      if (single.delivered_on === null) {
        throw new DomainError('ORDER_LINE_DELIVERY_NOT_FOUND', 404, 'Không tìm thấy lần giao hàng này trên dòng đơn hàng');
      }
      target = { id: single.id, quantity: money(single.quantity), deliveredOn: day(single.delivered_on) };
    }
    const currentDelivered = await activeLineDeliveredQty(ctx, input.orderId, input.lineNo);
    const { rows: claimRows } = await sql<{ open_count: string; active_qty: string }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE c.status IN ('submitted', 'reviewing'))::text AS open_count,
        COALESCE(
          pg_catalog.sum(c.quantity) FILTER (
            WHERE c.status IN ('submitted', 'reviewing', 'approved_exchange', 'approved_credit', 'approved_refund_pending', 'warranty_repair')
              OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
              OR (
                c.replacement_order_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM ludy_crm.sales_order ro
                  WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
                )
              )
          ),
          0
        )::text AS active_qty
      FROM ludy_crm.order_return_claim c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.sales_order_id = ${input.orderId}::uuid
        AND c.line_no = ${input.lineNo}
        AND c.erased_at IS NULL`.execute(ctx.trx);
    const openClaims = Number(claimRows[0]?.open_count ?? '0');
    const activeClaimQty = money(claimRows[0]?.active_qty ?? '0');
    if (openClaims > 0 || currentDelivered.minus(target.quantity).lessThan(activeClaimQty)) {
      throw new DomainError(
        'ORDER_LINE_HAS_RETURN_CLAIM',
        409,
        'Dòng hàng đang có yêu cầu đổi trả / bảo hành; hãy xử lý hoặc đóng yêu cầu trước khi hoàn giao',
      );
    }
    const qtyText = target.quantity.toFixed();
    try {
      await ctx.trx
        .insertInto('ludy_crm.sales_order_delivery')
        .values({
          org_id: ctx.orgId,
          id: randomUUID(),
          order_id: input.orderId,
          line_no: input.lineNo,
          kind: 'reversal',
          quantity: qtyText,
          delivered_on: null,
          reverses_id: target.id,
          created_by: userId,
          created_at: writtenAfterLock,
        })
        .execute();
    } catch (error) {
      const pg = pgErrorInfo(error);
      if (pg.code === '23505') {
        throw new DomainError('ORDER_LINE_DELIVERY_REVERSED', 409, 'Lần giao hàng này đã được hoàn giao rồi');
      }
      throw error;
    }
    const [totals] = await loadDeliveryTotals(ctx, input.orderId, input.lineNo);
    if (!totals) throw new DomainError('ORDER_LINE_NOT_FOUND', 404, 'Đơn hàng không có dòng này');
    ctx.audit({ orderId: input.orderId, lineNo: input.lineNo, deliveryId: target.id, partyId: order.party_id });
    await ctx.activity('kernel.party', order.party_id, 'order.delivery_reversed', 'Hoàn giao một dòng đơn hàng');
    return {
      orderId: input.orderId,
      lineNo: input.lineNo,
      delivery: { id: target.id, lineNo: input.lineNo, quantity: qtyText, deliveredOn: target.deliveredOn, reversed: true },
      deliveredQuantity: totals.deliveredQuantity,
      remainingQuantity: totals.remainingQuantity,
      everFullyDelivered: totals.everFullyDelivered,
    };
  },
});

// Bounded read-only sales-order facts for HR Stage 39C commission attribution (#10856).
// Returns order financial totals and owner user id without raw buyer PII; strictly owner/admin.
export const salesOrderCommissionFacts = defineQuery({
  name: 'crm.sales_order.commission_facts',
  input: zSalesOrderCommissionFactsQuery,
  access: ADMINS,
  handler: async (ctx, input): Promise<SalesOrderCommissionFactsResult> => {
    userOf(ctx.actor);
    const limit = Math.min(input.limit ?? CRM_SALES_ORDER_COMMISSION_FACTS_MAX, CRM_SALES_ORDER_COMMISSION_FACTS_MAX);
    let q = ctx.trx
      .selectFrom('ludy_crm.sales_order as o')
      .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'o.org_id').onRef('d.id', '=', 'o.deal_id'))
      .select([
        'o.id',
        'o.number',
        'o.deal_id',
        'o.party_id',
        'o.issuer_entity_id',
        'd.owner_user_id',
        'o.created_by',
        'o.order_date',
        'o.status',
        'o.source_channel',
        'o.currency',
        'o.subtotal',
        'o.promo_discount_amount',
        'o.vat_amount',
        'o.total',
        'o.confirmed_at',
        'o.cancelled_at',
      ])
      .where('o.org_id', '=', ctx.orgId);

    if (input.issuerEntityId) {
      q = q.where('o.issuer_entity_id', '=', input.issuerEntityId);
    }
    if (input.periodMonth) {
      const [yearStr, monthStr] = input.periodMonth.split('-');
      const year = Number(yearStr);
      const month = Number(monthStr);
      const monthStart = `${input.periodMonth}-01`;
      const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const monthEnd = `${input.periodMonth}-${String(lastDay).padStart(2, '0')}`;
      q = q.where('o.order_date', '>=', monthStart).where('o.order_date', '<=', monthEnd);
    } else if (input.fromDate && input.toDate) {
      q = q.where('o.order_date', '>=', input.fromDate).where('o.order_date', '<=', input.toDate);
    }
    if (input.orderIds && input.orderIds.length > 0) {
      const uniqueIds = [...new Set(input.orderIds)];
      q = q.where('o.id', 'in', uniqueIds);
    }
    if (input.excludeOrderIds && input.excludeOrderIds.length > 0) {
      const uniqueExclude = [...new Set(input.excludeOrderIds)];
      q = q.where('o.id', 'not in', uniqueExclude);
    }
    if (input.ownerUserIds && input.ownerUserIds.length > 0) {
      const uniqueOwners = [...new Set(input.ownerUserIds)];
      q = q.where(
        sql<boolean>`coalesce(d.owner_user_id, CASE WHEN o.source_channel = 'landing_page' THEN NULL ELSE o.created_by END) = ANY(${sql.val(uniqueOwners)}::uuid[])`,
      );
    }
    if (input.cursor) {
      const { orderDate: cursorDate, orderId: cursorId } = input.cursor;
      q = q.where((eb) =>
        eb.or([
          eb('o.order_date', '>', cursorDate),
          eb.and([eb('o.order_date', '=', cursorDate), eb('o.id', '>', cursorId)]),
        ]),
      );
    }
    q = input.includeCancelled
      ? q.where('o.status', 'in', ['confirmed', 'cancelled'])
      : q.where('o.status', '=', 'confirmed');

    const rows = await q
      .orderBy('o.order_date', 'asc')
      .orderBy('o.id', 'asc')
      .limit(limit + 1)
      .execute();

    const truncated = rows.length > limit;
    const items: SalesOrderCommissionFact[] = rows.slice(0, limit).map((r) => {
      const netSubtotal = money(r.subtotal).minus(money(r.promo_discount_amount));
      return {
        orderId: r.id,
        orderNumber: r.number,
        dealId: r.deal_id,
        partyId: r.party_id,
        issuerEntityId: r.issuer_entity_id ?? null,
        ownerUserId: r.owner_user_id ?? null,
        createdBy: r.created_by ?? null,
        orderDate: day(r.order_date),
        status: r.status as SalesOrderStatus,
        sourceChannel: (r.source_channel as SalesOrderSourceChannel | null) ?? null,
        currency: r.currency,
        subtotal: (netSubtotal.lessThan(0) ? money('0') : netSubtotal).toFixed(),
        vatAmount: r.vat_amount,
        total: r.total,
        confirmedAt: iso(r.confirmed_at),
        cancelledAt: r.cancelled_at === null ? null : iso(r.cancelled_at),
      };
    });

    return { items, truncated };
  },
});

export const salesOrderCommands = [quoteAccept, quoteDecline, quotePublicAcceptFinalize, quotePublicAcceptRecover, quotePublicDeclineFinalize, salesOrderCreateDirect, salesOrderConfirm, salesOrderFinalizeSelfService, salesOrderCancel, salesOrderDeliver, salesOrderUndeliver];
export const salesOrderQueries = [salesOrderGet, salesOrderList, dealSalesOrders, salesOrderHandoff, salesOrderCommissionFacts];
