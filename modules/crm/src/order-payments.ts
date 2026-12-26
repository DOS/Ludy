// SPDX-License-Identifier: AGPL-3.0-only
// Sales Order VietQR transfer codes, public payment/tracking links (/-/order#<token>),
// deterministic bank-feed match proposals, and strictly human-only paid confirmation (Issue #12303, Wave E1).
// - Opaque 43-char 256-bit base64url tokens are stored SHA-256 hashed only (`ludy_crm.sales_order_link`);
//   raw tokens are returned once on create/rotate and never persisted or logged.
// - AI/MCP/system actors NEVER mark a sales order paid (enforced here AND by `ludy_crm.sales_order_guard()` trigger).
// - Deterministic matching runs via Finance port `finance.bank.order_payment_matches` (zero cross-schema SQL)
//   and works 100% with AI off.
// - Confirming paid updates sales order payment state and timeline only; it never posts to Finance ledger (#61).
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  MILESTONE_PAYMENT_CODE_PATTERN,
  ORDER_LINK_DEFAULT_DAYS,
  ORDER_LINK_MAX_DAYS,
  ORDER_LINKS_MAX,
  ORDER_PAGE_PATH,
  ORDER_PAYMENT_CODE_PATTERN,
  ORDER_PAYMENT_CODE_PREFIX,
  QUOTE_PAYMENT_CODE_PATTERN,
  vietnamDayOf,
  zId,
  zOrderConfirmPayment,
  zOrderDismissPaymentProposal,
  zOrderLinkCreate,
  zOrderLinkRevoke,
  zOrderSyncPaymentMatches,
  zPublicMilestoneVietQr,
  zPublicOrderVietQr,
  zSalesOrderRef,
  type FinanceMilestonePaymentMatchCandidate,
  type FinanceMilestonePaymentMatchResult,
  type FinanceOrderPaymentMatchCandidate,
  type FinanceOrderPaymentMatchResult,
  type FinanceOrderVietQrInfoResult,
  type LocalizationPack,
  type OrderLinkCreated,
  type OrderLinkRevoked,
  type OrderLinkSummary,
  type OrderPaymentInfo,
  type OrderSyncPaymentMatchesResult,
  type PublicMilestoneVietQr,
  type PublicOrderVietQr,
  type PublicPaymentCollectionView,
  type SalesOrder,
  type SalesOrderPaymentMilestone,
  type SalesOrderPaymentPaidSource,
  type SalesOrderPaymentProposedSource,
  type SalesOrderPaymentStatus,
  type SalesOrderStatus,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money, vietQrForBank } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { accrueAffiliateCommissionInTrx } from './affiliates.ts';
import { computeMilestoneSummary, loadOrderMilestones } from './payment-milestones.ts';
import { maskGiftCardCode } from './gift-cards.ts';
import { loadOrder, orderNotFound } from './sales-orders.ts';
import { evaluateAndIssueReferralRewardInTrx } from './referrals.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;
// 32 unambiguous uppercase alphanumeric characters (excludes I, O, 0, 1).
const PAYMENT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAYMENT_CODE_BODY_LENGTH = 8;
const PAYMENT_CODE_MAX_ATTEMPTS = 8;
const SYNC_ORDERS_MAX = 200;
const SYNC_PAGES_MAX = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (value: Date | string): string => new Date(value).toISOString();
const day = (value: Date | string): string => (typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));

export const newOrderToken = (): string => randomBytes(32).toString('base64url');
export const orderTokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export function randomOrderPaymentCode(): string {
  const bytes = randomBytes(PAYMENT_CODE_BODY_LENGTH);
  let body = '';
  for (let i = 0; i < PAYMENT_CODE_BODY_LENGTH; i += 1) {
    body += PAYMENT_CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return `${ORDER_PAYMENT_CODE_PREFIX}${body}`;
}

// Allocates a unique `LDYDH[A-Z0-9]{8}` transfer code within the org for a VND sales order (#12303).
export async function allocateOrderPaymentCode(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<string> {
  for (let attempt = 0; attempt < PAYMENT_CODE_MAX_ATTEMPTS; attempt += 1) {
    const candidate = randomOrderPaymentCode();
    const taken = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('payment_code', '=', candidate)
      .executeTakeFirst();
    if (!taken) return candidate;
  }
  throw new DomainError('ORDER_PAYMENT_CODE_EXHAUSTED', 503, 'Không thể cấp mã chuyển khoản duy nhất cho đơn hàng; hãy thử lại');
}

function netOrderAmountDue(total: string, giftCardAppliedAmount: string | null | undefined): string {
  const raw = money(total).minus(money(giftCardAppliedAmount ?? '0'));
  return raw.lessThan(0) ? '0' : raw.toFixed();
}

function assertDirectHuman(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp !== undefined) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trực tiếp mới được xác nhận hoặc thay đổi trạng thái thanh toán đơn hàng');
  }
  return actor.userId;
}

function assertUserEditor(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được thao tác liên kết đơn hàng');
  }
  return actor.userId;
}

// Whether a payment collection of the order or its quote already received money, with Finance on or off (Finance's own query
// answers `not_installed` while the app is off, #12423). `null` is "cannot tell": the order's legal entity is outside the
// caller's scope, so its collections are hidden from them. Call it after the instructions are read, so money that arrives
// in between is still seen.
async function orderHasCollection(ctx: Pick<QueryContext, 'trx' | 'orgId'>, orderId: string): Promise<boolean | null> {
  const { rows } = await sql<{ collected: boolean | null }>`
    SELECT ludy_crm.sales_order_has_collection(${ctx.orgId}::uuid, ${orderId}::uuid) AS collected`.execute(ctx.trx);
  return rows[0]?.collected ?? null;
}

// Refuses to ask the customer for money when some was already collected, or when the caller may not check.
export async function assertNothingCollected(ctx: Pick<QueryContext, 'trx' | 'orgId'>, orderId: string): Promise<void> {
  const collected = await orderHasCollection(ctx, orderId);
  if (collected === null) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Bạn không có quyền xem khoản thu của pháp nhân bán đơn hàng này nên không thể gửi nhắc thanh toán',
    );
  }
  if (collected) {
    throw new DomainError(
      'ORDER_PAYMENT_PROPOSED',
      409,
      'Đơn hàng này đã ghi nhận khoản thu từ ngân hàng hoặc cổng thanh toán, hãy kiểm tra trước khi gửi nhắc thanh toán',
    );
  }
}

function buildLocalOrderVietQr(params: {
  currency: string;
  total: string;
  paymentCode: string | null;
  paymentStatus: SalesOrderPaymentStatus;
  paymentPaidAt: Date | string | null;
  status: SalesOrderStatus;
  financeInfo: FinanceOrderVietQrInfoResult | null;
}): PublicOrderVietQr | null {
  if (params.currency !== 'VND' || !params.paymentCode || !ORDER_PAYMENT_CODE_PATTERN.test(params.paymentCode)) {
    return null;
  }
  const normalizedAmount = money(params.total).toFixed();
  if (money(normalizedAmount).lessThanOrEqualTo(0)) return null;
  if (params.paymentStatus === 'paid') {
    const parsed = zPublicOrderVietQr.safeParse({
      status: 'paid',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt: params.paymentPaidAt ? iso(params.paymentPaidAt) : null,
    });
    return parsed.success ? parsed.data : null;
  }
  if (params.status !== 'confirmed' && params.status !== 'pending_confirmation') return null;
  if (!params.financeInfo || params.financeInfo.hasPartialCollection) return null;
  for (const candidate of params.financeInfo.bankCandidates) {
    const bankCode = candidate.bankCode.trim().toUpperCase();
    const accountNumber = candidate.accountNumber.replace(/\s+/g, '');
    if (!bankCode || !accountNumber) continue;
    const qrData = vietQrForBank(bankCode, {
      accountNumber,
      amount: normalizedAmount,
      memo: params.paymentCode,
    });
    if (!qrData) continue;
    const parsed = zPublicOrderVietQr.safeParse({
      status: 'pending',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode,
      accountNumber,
      qrData,
      paidAt: null,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}

function buildLocalMilestoneVietQr(params: {
  currency: string;
  amount: string;
  paymentCode: string | null;
  milestoneStatus: 'pending' | 'paid' | 'waived';
  paidAt: string | null;
  orderStatus: SalesOrderStatus;
  isNextUnpaid: boolean;
  mayAskToPay: boolean;
  financeInfo: FinanceOrderVietQrInfoResult | null;
}): PublicMilestoneVietQr | null {
  if (params.currency !== 'VND' || !params.paymentCode || !MILESTONE_PAYMENT_CODE_PATTERN.test(params.paymentCode)) {
    return null;
  }
  const normalizedAmount = money(params.amount).toFixed();
  if (money(normalizedAmount).lessThanOrEqualTo(0)) return null;
  if (params.milestoneStatus === 'paid') {
    const parsed = zPublicMilestoneVietQr.safeParse({
      status: 'paid',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: null,
      accountNumber: null,
      qrData: null,
      paidAt: params.paidAt,
    });
    return parsed.success ? parsed.data : null;
  }
  if (params.milestoneStatus !== 'pending' || !params.isNextUnpaid || !params.mayAskToPay) return null;
  if (params.orderStatus !== 'confirmed' && params.orderStatus !== 'pending_confirmation') return null;
  if (!params.financeInfo || params.financeInfo.hasPartialCollection) return null;
  for (const candidate of params.financeInfo.bankCandidates) {
    const bankCode = candidate.bankCode.trim().toUpperCase();
    const accountNumber = candidate.accountNumber.replace(/\s+/g, '');
    if (!bankCode || !accountNumber) continue;
    const qrData = vietQrForBank(bankCode, {
      accountNumber,
      amount: normalizedAmount,
      memo: params.paymentCode,
    });
    if (!qrData) continue;
    const parsed = zPublicMilestoneVietQr.safeParse({
      status: 'pending',
      transferCode: params.paymentCode,
      amount: normalizedAmount,
      currency: 'VND',
      bankCode,
      accountNumber,
      qrData,
      paidAt: null,
    });
    if (parsed.success) return parsed.data;
  }
  return null;
}

// Create (or rotate) a public tracking & payment link (`/-/order#<token>`) for a confirmed sales order (#12303).
// `noIdempotency: true` because raw tokens are never stored and must never be replayed out of idempotency_key.response.
export async function createSalesOrderLinkInTx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor' | 'now' | 'audit'>,
  input: { orderId: string; expiresInDays?: number | undefined; rotate?: boolean | undefined },
): Promise<OrderLinkCreated> {
  const userId = assertUserEditor(ctx.actor);
  const order = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select(['id', 'deal_id', 'party_id', 'status', 'currency', 'total', 'payment_code', 'version'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.orderId)
    .forUpdate()
    .executeTakeFirst();
  if (!order) throw orderNotFound();
  if (order.status !== 'confirmed' && order.status !== 'pending_confirmation') {
    throw new DomainError('ORDER_CANCELLED', 409, 'Chỉ tạo được liên kết thanh toán và theo dõi cho đơn hàng đang hoạt động');
  }

  // Lazily allocate a unique LDYDH transfer code for legacy VND confirmed payable orders created before #12303.
  // Skip pending_confirmation drafts (sales_order_guard blocks updating payment_code before confirm) and 0-total replacement orders.
  let paymentCode = order.payment_code;
  if (order.status === 'confirmed' && order.currency === 'VND' && paymentCode === null && money(order.total).greaterThan(0)) {
    paymentCode = await allocateOrderPaymentCode(ctx);
    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({
        payment_code: paymentCode,
        version: order.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();
  }

  let rotatedCount = 0;
  if (input.rotate) {
    const revoked = await ctx.trx
      .updateTable('ludy_crm.sales_order_link')
      .set({ revoked_at: ctx.now, revoked_by: userId })
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', ctx.now)
      .returning('id')
      .execute();
    rotatedCount = revoked.length;
  }

  const liveLinks = await ctx.trx
    .selectFrom('ludy_crm.sales_order_link')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', order.id)
    .where('revoked_at', 'is', null)
    .where('expires_at', '>', ctx.now)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  if (liveLinks.length >= ORDER_LINKS_MAX) {
    // At the active cap, revoke only the oldest live link(s) so existing newer customer links stay valid.
    const toEvict = liveLinks.slice(0, liveLinks.length - ORDER_LINKS_MAX + 1).map((l) => l.id);
    await ctx.trx
      .updateTable('ludy_crm.sales_order_link')
      .set({ revoked_at: ctx.now, revoked_by: userId })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', toEvict)
      .where('revoked_at', 'is', null)
      .execute();
  }

  const days = input.expiresInDays ?? ORDER_LINK_DEFAULT_DAYS;
  // Stay safely inside the DB CHECK `expires_at <= created_at + interval '180 days'`.
  const durationMs = days >= ORDER_LINK_MAX_DAYS ? days * DAY_MS - 60_000 : days * DAY_MS;
  const expiresAt = new Date(ctx.now.getTime() + durationMs);
  const token = newOrderToken();
  const row = await ctx.trx
    .insertInto('ludy_crm.sales_order_link')
    .values({
      org_id: ctx.orgId,
      order_id: order.id,
      token_sha256: orderTokenHash(token),
      expires_at: expiresAt,
      created_by: userId,
      created_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    orderId: order.id,
    dealId: order.deal_id,
    partyId: order.party_id,
    linkId: row.id,
    rotated: Boolean(input.rotate),
    rotatedCount,
  });
  return {
    linkId: row.id,
    orderId: order.id,
    token,
    expiresAt: expiresAt.toISOString(),
    path: `${ORDER_PAGE_PATH}#${token}`,
    paymentCode,
  };
}

export const salesOrderLinkCreate = defineCommand({
  name: 'crm.sales_order.link_create',
  input: zOrderLinkCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  noIdempotency: true,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<OrderLinkCreated> => createSalesOrderLinkInTx(ctx, input),
});

export const salesOrderLinkRevoke = defineCommand({
  name: 'crm.sales_order.link_revoke',
  input: zOrderLinkRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<OrderLinkRevoked> => {
    const userId = assertUserEditor(ctx.actor);
    const link = await ctx.trx
      .selectFrom('ludy_crm.sales_order_link')
      .select(['id', 'order_id', 'revoked_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .executeTakeFirst();
    if (!link) throw new DomainError('ORDER_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết đơn hàng này');
    if (link.revoked_at === null) {
      await ctx.trx
        .updateTable('ludy_crm.sales_order_link')
        .set({ revoked_at: ctx.now, revoked_by: userId })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', link.id)
        .where('revoked_at', 'is', null)
        .execute();
      ctx.audit({ orderId: link.order_id, linkId: link.id });
    }
    return { linkId: link.id, revoked: true };
  },
});

// Read payment status, deterministic VietQR / Tingee collection info, bank fallback note, and active/recent links for a sales order.
export const salesOrderPaymentInfo = defineQuery({
  name: 'crm.sales_order.payment_info',
  input: zSalesOrderRef,
  access: ALL,
  handler: async (ctx, input): Promise<OrderPaymentInfo> => {
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select([
        'id',
        'number',
        'status',
        'version',
        'currency',
        'total',
        'gift_card_code',
        'gift_card_applied_amount',
        'issuer_entity_id',
        'quote_id',
        'payment_code',
        'payment_status',
        'payment_proposed_at',
        'payment_proposed_source',
        'payment_proposed_ref_id',
        'payment_proposed_amount',
        'payment_paid_at',
        'payment_paid_source',
        'payment_paid_amount',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!order) throw orderNotFound();

    const [setting, linkRows, linkedQuote, rawMilestones] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.quote_setting')
        .select(['bank_note'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.sales_order_link')
        .select(['id', 'expires_at', 'created_at', 'revoked_at', 'first_viewed_at', 'views'])
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', order.id)
        .orderBy(sql`(revoked_at IS NULL AND expires_at > pg_catalog.now()) DESC`)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(ORDER_LINKS_MAX)
        .execute(),
      order.quote_id
        ? ctx.trx
            .selectFrom('ludy_crm.quote')
            .select(['payment_status', 'payment_code'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', order.quote_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      loadOrderMilestones(ctx, order.id),
    ]);
    const milestoneSummary = computeMilestoneSummary(rawMilestones);
    const hasMilestones = rawMilestones.length > 0;

    const paymentStatus = order.payment_status as SalesOrderPaymentStatus;
    const linkedQuotePaymentStatus = (linkedQuote?.payment_status as SalesOrderPaymentStatus | undefined) ?? null;
    const quoteAlreadySettled = linkedQuotePaymentStatus === 'proposed' || linkedQuotePaymentStatus === 'paid';
    const effectiveStatusForQr: SalesOrderPaymentStatus =
      paymentStatus === 'unpaid' && quoteAlreadySettled ? 'proposed' : paymentStatus;

    const amountDue = netOrderAmountDue(order.total, order.gift_card_applied_amount);
    let financeInfo: FinanceOrderVietQrInfoResult | null = null;
    const financeEnabled = ctx.installed('finance') && (!ctx.appEnabled || (await ctx.appEnabled('finance')));
    if (financeEnabled && order.currency === 'VND' && money(amountDue).greaterThan(0)) {
      const lookup = await ctx.query<FinanceOrderVietQrInfoResult>('finance.bank.order_vietqr_info', {
        orderId: order.id,
        issuerEntityId: order.issuer_entity_id,
        quoteId: order.quote_id,
        quotePaymentCode: linkedQuote?.payment_code ?? null,
        paymentCode: order.payment_code,
        hasMilestones,
        total: hasMilestones ? money(order.total).toFixed() : amountDue,
        currency: order.currency,
        paymentStatus: effectiveStatusForQr,
      });
      if (lookup.status === 'ok') {
        financeInfo = lookup.value;
      }
    }

    const collected = await orderHasCollection(ctx, order.id);
    const hasPartialCollection = collected === true || (financeInfo?.hasPartialCollection ?? false);
    // Anything but a clear "nothing collected" withholds every way to pay; zero net amount due also omits transfer instructions.
    const mayAskToPay = collected === false && !hasPartialCollection && money(amountDue).greaterThan(0);

    const rawPc = financeInfo?.paymentCollection ?? null;
    const paymentCollection: PublicPaymentCollectionView | null =
      hasMilestones
        ? rawPc?.status === 'paid'
          ? rawPc
          : null
        : (effectiveStatusForQr !== 'unpaid' || !mayAskToPay) && rawPc?.status === 'pending'
          ? null
          : rawPc;
    const localVietQr = hasMilestones
      ? null
      : buildLocalOrderVietQr({
          currency: order.currency,
          total: amountDue,
          paymentCode: order.payment_code,
          paymentStatus: effectiveStatusForQr,
          paymentPaidAt: order.payment_paid_at,
          status: order.status as SalesOrderStatus,
          financeInfo,
        });
    const vietQr = localVietQr?.status === 'pending' && !mayAskToPay ? null : localVietQr;

    const hasProposedMilestone = rawMilestones.some((m) => m.status === 'pending' && m.proposedRefId !== null);
    const milestones: SalesOrderPaymentMilestone[] = rawMilestones.map((m) => ({
      ...m,
      vietQr: buildLocalMilestoneVietQr({
        currency: order.currency,
        amount: m.amount,
        paymentCode: m.paymentCode,
        milestoneStatus: m.status,
        paidAt: m.paidAt,
        orderStatus: order.status as SalesOrderStatus,
        isNextUnpaid: milestoneSummary?.nextUnpaidPosition === m.position && m.proposedRefId === null && !hasProposedMilestone,
        mayAskToPay: mayAskToPay && effectiveStatusForQr === 'unpaid',
        financeInfo,
      }),
    }));

    const hasOutstandingSchedule = !hasMilestones || (milestoneSummary?.nextUnpaidPosition !== null && !hasProposedMilestone);
    const nowMs = Date.now();
    const links: OrderLinkSummary[] = linkRows.map((row) => ({
      id: row.id,
      expiresAt: iso(row.expires_at),
      createdAt: iso(row.created_at),
      revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
      firstViewedAt: row.first_viewed_at ? iso(row.first_viewed_at) : null,
      views: row.views,
      active: row.revoked_at === null && new Date(row.expires_at).getTime() > nowMs,
    }));

    return {
      orderId: order.id,
      orderNumber: order.number,
      status: order.status as SalesOrderStatus,
      version: order.version,
      currency: order.currency,
      total: money(order.total).toFixed(),
      giftCardCode: order.gift_card_code ? (ctx.role === 'viewer' ? maskGiftCardCode(order.gift_card_code) : order.gift_card_code) : null,
      giftCardAppliedAmount: money(order.gift_card_applied_amount ?? '0').toFixed(),
      amountDue,
      paymentCode: order.payment_code,
      paymentStatus,
      linkedQuotePaymentStatus,
      paymentProposedAt: order.payment_proposed_at ? iso(order.payment_proposed_at) : null,
      paymentProposedSource: (order.payment_proposed_source as SalesOrderPaymentProposedSource | null) ?? null,
      paymentProposedRefId: order.payment_proposed_ref_id,
      paymentProposedAmount: order.payment_proposed_amount !== null ? money(order.payment_proposed_amount).toFixed() : null,
      paymentPaidAt: order.payment_paid_at ? iso(order.payment_paid_at) : null,
      paymentPaidSource: (order.payment_paid_source as SalesOrderPaymentPaidSource | null) ?? null,
      paymentPaidAmount: order.payment_paid_amount !== null ? money(order.payment_paid_amount).toFixed() : null,
      bankNote:
        (order.status === 'confirmed' || order.status === 'pending_confirmation') &&
        effectiveStatusForQr === 'unpaid' &&
        mayAskToPay &&
        hasOutstandingSchedule
          ? (setting?.bank_note ?? null)
          : null,
      vietQr,
      paymentCollection,
      hasPartialCollection,
      milestones,
      milestoneSummary,
      links,
    };
  },
});

// Deterministic bank-feed / payment-collection matcher for unpaid confirmed VND sales orders (#12303).
// Callable by human editors or system worker after bank-feed sync / payment-collection webhook; refuses AI agents and MCP grants.
// Always stages `proposed` ONLY, never `paid`.
export const salesOrderSyncPaymentMatches = defineCommand({
  name: 'crm.sales_order.sync_payment_matches',
  input: zOrderSyncPaymentMatches,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<OrderSyncPaymentMatchesResult> => {
    if (ctx.actor.type === 'agent' || (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined)) {
      throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không được chạy khớp thanh toán đơn hàng');
    }
    if (!ctx.installed('finance')) return { checked: 0, proposed: 0, proposedOrderIds: [] };
    if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return { checked: 0, proposed: 0, proposedOrderIds: [] };

    let checked = 0;
    let wholeOrderProposedCount = 0;
    const proposedOrderIds: string[] = [];
    const maxPages = input.orderId || input.referenceId ? 1 : SYNC_PAGES_MAX;
    let cursor: { confirmedAt: Date; id: string } | null = null;

    for (let page = 0; page < maxPages; page += 1) {
      let query = ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'issuer_entity_id', 'quote_id', 'payment_code', 'total', 'gift_card_applied_amount', 'currency', 'confirmed_at', 'created_at', 'source_channel'])
        .where('org_id', '=', ctx.orgId)
        .where('status', 'in', ['pending_confirmation', 'confirmed'])
        .where('currency', '=', 'VND')
        .where('payment_code', 'is not', null)
        .where('payment_status', '=', 'unpaid')
        .where(
          sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_crm.sales_order_payment_milestone m WHERE m.org_id = ludy_crm.sales_order.org_id AND m.order_id = ludy_crm.sales_order.id)`,
        );
      if (input.orderId) query = query.where('id', '=', input.orderId);
      if (input.referenceId) {
        const ref = input.referenceId.trim();
        const upperRef = ref.toUpperCase();
        if (UUID_RE.test(ref)) {
          query = query.where((eb) => eb.or([eb('id', '=', ref), eb('quote_id', '=', ref)]));
        } else if (ORDER_PAYMENT_CODE_PATTERN.test(upperRef)) {
          query = query.where('payment_code', '=', upperRef);
        } else if (QUOTE_PAYMENT_CODE_PATTERN.test(upperRef)) {
          query = query.where(
            sql<boolean>`quote_id IN (SELECT id FROM ludy_crm.quote WHERE org_id = ${ctx.orgId}::uuid AND payment_code = ${upperRef})`,
          );
        } else {
          break;
        }
      }
      if (cursor) {
        query = query.where(sql<boolean>`(confirmed_at, id) < (${cursor.confirmedAt}::timestamptz, ${cursor.id}::uuid)`);
      }

      const rows = await query.orderBy('confirmed_at', 'desc').orderBy('id', 'desc').limit(SYNC_ORDERS_MAX).execute();
      if (rows.length === 0) break;

      const quoteIds = [...new Set(rows.map((r) => r.quote_id).filter((id): id is string => id !== null))];
      const quoteCodeById = new Map<string, string>();
      if (quoteIds.length > 0) {
        const quoteRows = await ctx.trx
          .selectFrom('ludy_crm.quote')
          .select(['id', 'payment_code'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', quoteIds)
          .where('payment_code', 'is not', null)
          .execute();
        for (const qr of quoteRows) {
          if (qr.payment_code) quoteCodeById.set(qr.id, qr.payment_code);
        }
      }

      const candidates: FinanceOrderPaymentMatchCandidate[] = rows.flatMap((row) => {
        if (!row.payment_code) return [];
        const amountDue = netOrderAmountDue(row.total, row.gift_card_applied_amount);
        if (money(amountDue).lessThanOrEqualTo(0)) return [];
        const quotePaymentCode = row.quote_id ? (quoteCodeById.get(row.quote_id) ?? null) : null;
        return [
          {
            orderId: row.id,
            issuerEntityId: row.issuer_entity_id,
            paymentCode: row.payment_code,
            quoteId: row.quote_id,
            ...(quotePaymentCode ? { quotePaymentCode } : {}),
            total: amountDue,
            currency: 'VND' as const,
            confirmedOn: vietnamDayOf(row.source_channel === 'landing_page' ? row.created_at : row.confirmed_at),
          },
        ];
      });
      checked += candidates.length;

      if (candidates.length > 0) {
        const lookup = await ctx.query<FinanceOrderPaymentMatchResult>('finance.bank.order_payment_matches', { orders: candidates });
        if (lookup.status !== 'ok') break;

        for (const match of lookup.value.matches) {
          const locked = await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select([
              'id',
              'deal_id',
              'party_id',
              'status',
              'currency',
              'payment_code',
              'payment_status',
              'payment_dismissed_source',
              'payment_dismissed_ref_id',
              'total',
              'gift_card_applied_amount',
              'version',
              'updated_by',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', match.orderId)
            .forUpdate()
            .executeTakeFirst();
          if (!locked) continue;
          if ((locked.status !== 'confirmed' && locked.status !== 'pending_confirmation') || locked.payment_status !== 'unpaid') continue;
          if (locked.currency !== 'VND' || locked.payment_code === null) continue;
          const lockedHasMilestones = await ctx.trx
            .selectFrom('ludy_crm.sales_order_payment_milestone')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('order_id', '=', locked.id)
            .limit(1)
            .executeTakeFirst();
          if (lockedHasMilestones) continue;
          const lockedAmountDue = netOrderAmountDue(locked.total, locked.gift_card_applied_amount);
          if (money(lockedAmountDue).lessThanOrEqualTo(0) || !money(match.amount).equals(money(lockedAmountDue))) continue;
          if (
            ctx.actor.type === 'system' &&
            locked.payment_dismissed_source === match.source &&
            locked.payment_dismissed_ref_id === match.refId
          ) {
            continue;
          }

          const claimedByOther = await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '<>', locked.id)
            .where((eb) =>
              eb.or([
                eb.and([
                  eb('payment_status', '=', 'proposed'),
                  eb('payment_proposed_source', '=', match.source),
                  eb('payment_proposed_ref_id', '=', match.refId),
                ]),
                eb.and([
                  eb('payment_status', '=', 'paid'),
                  eb('payment_paid_source', '=', match.source),
                  eb('payment_paid_ref_id', '=', match.refId),
                ]),
              ]),
            )
            .limit(1)
            .executeTakeFirst();
          if (claimedByOther) continue;

          await ctx.trx
            .updateTable('ludy_crm.sales_order')
            .set({
              payment_status: 'proposed',
              payment_proposed_at: ctx.now,
              payment_proposed_source: match.source,
              payment_proposed_ref_id: match.refId,
              payment_proposed_amount: money(match.amount).toFixed(),
              payment_dismissed_source: null,
              payment_dismissed_ref_id: null,
              version: locked.version + 1,
              updated_by: ctx.actor.type === 'user' ? ctx.actor.userId : locked.updated_by,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .execute();

          await ctx.activity('kernel.party', locked.party_id, 'order.payment_proposed', 'Đề xuất đánh dấu đơn hàng đã thanh toán từ sao kê khớp mã');
          wholeOrderProposedCount += 1;
          proposedOrderIds.push(locked.id);
        }
      }

      if (rows.length < SYNC_ORDERS_MAX) break;
      const last = rows[rows.length - 1];
      if (!last?.confirmed_at) break;
      cursor = { confirmedAt: last.confirmed_at, id: last.id };
    }

    // Second pass: deterministic LDYM[A-Z0-9]{8} bank-feed match staging for pending VND payment milestones (#12627).
    let milestoneProposedCount = 0;
    let msCursor: { confirmedAt: Date; orderId: string; position: number } | null = null;
    for (let msPage = 0; msPage < maxPages; msPage += 1) {
      let msQuery = ctx.trx
        .selectFrom('ludy_crm.sales_order_payment_milestone as m')
        .innerJoin('ludy_crm.sales_order as o', (j) => j.onRef('o.org_id', '=', 'm.org_id').onRef('o.id', '=', 'm.order_id'))
        .leftJoin('ludy_crm.quote as q', (j) => j.onRef('q.org_id', '=', 'o.org_id').onRef('q.id', '=', 'o.quote_id'))
        .select([
          'm.id as milestone_id',
          'm.order_id',
          'm.position',
          'm.payment_code',
          'm.amount',
          'o.issuer_entity_id',
          'o.confirmed_at',
          'o.created_at',
          'o.source_channel',
          'q.sent_at as quote_sent_at',
        ])
        .where('m.org_id', '=', ctx.orgId)
        .where('m.status', '=', 'pending')
        .where('m.proposed_ref_id', 'is', null)
        .where('m.payment_code', 'is not', null)
        .where('o.status', 'in', ['pending_confirmation', 'confirmed'])
        .where('o.currency', '=', 'VND')
        .where('o.payment_status', '=', 'unpaid');
      if (input.orderId) msQuery = msQuery.where('m.order_id', '=', input.orderId);
      if (input.referenceId) {
        const ref = input.referenceId.trim();
        const upperRef = ref.toUpperCase();
        if (UUID_RE.test(ref)) {
          msQuery = msQuery.where((eb) => eb.or([eb('m.order_id', '=', ref), eb('m.id', '=', ref)]));
        } else if (MILESTONE_PAYMENT_CODE_PATTERN.test(upperRef)) {
          msQuery = msQuery.where('m.payment_code', '=', upperRef);
        } else {
          break;
        }
      }
      if (msCursor) {
        msQuery = msQuery.where(
          sql<boolean>`(o.confirmed_at, m.order_id, -m.position) < (${msCursor.confirmedAt}::timestamptz, ${msCursor.orderId}::uuid, ${-msCursor.position}::integer)`,
        );
      }
      const msRows = await msQuery
        .orderBy('o.confirmed_at', 'desc')
        .orderBy('m.order_id', 'desc')
        .orderBy('m.position', 'asc')
        .limit(SYNC_ORDERS_MAX)
        .execute();
      if (msRows.length === 0) break;

      const msCandidates: FinanceMilestonePaymentMatchCandidate[] = msRows.flatMap((row) => {
        if (!row.payment_code) return [];
        const amount = money(row.amount).toFixed();
        if (money(amount).lessThanOrEqualTo(0)) return [];
        const orderDay = vietnamDayOf(row.source_channel === 'landing_page' ? row.created_at : row.confirmed_at);
        const quoteDay = row.quote_sent_at ? vietnamDayOf(row.quote_sent_at) : null;
        const confirmedOn = quoteDay && quoteDay < orderDay ? quoteDay : orderDay;
        return [
          {
            milestoneId: row.milestone_id,
            orderId: row.order_id,
            issuerEntityId: row.issuer_entity_id,
            paymentCode: row.payment_code,
            amount,
            currency: 'VND' as const,
            confirmedOn,
          },
        ];
      });
      checked += msCandidates.length;

      if (msCandidates.length > 0) {
        const msLookup = await ctx.query<FinanceMilestonePaymentMatchResult>('finance.bank.milestone_payment_matches', {
          milestones: msCandidates,
        });
        if (msLookup.status !== 'ok') break;
        for (const match of msLookup.value.matches) {
          const lockedOrder = await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select(['id', 'party_id', 'status', 'currency', 'payment_status', 'version', 'updated_by'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', match.orderId)
            .forUpdate()
            .executeTakeFirst();
          if (!lockedOrder) continue;
          if ((lockedOrder.status !== 'confirmed' && lockedOrder.status !== 'pending_confirmation') || lockedOrder.payment_status !== 'unpaid' || lockedOrder.currency !== 'VND') {
            continue;
          }
          const lockedMs = await ctx.trx
            .selectFrom('ludy_crm.sales_order_payment_milestone')
            .select(['id', 'position', 'amount', 'payment_code', 'status', 'proposed_ref_id', 'dismissed_source', 'dismissed_ref_id'])
            .where('org_id', '=', ctx.orgId)
            .where('order_id', '=', lockedOrder.id)
            .where('id', '=', match.milestoneId)
            .forUpdate()
            .executeTakeFirst();
          if (!lockedMs || lockedMs.status !== 'pending' || lockedMs.proposed_ref_id !== null || lockedMs.payment_code === null) continue;
          if (!money(match.amount).equals(money(lockedMs.amount))) continue;
          if (
            lockedMs.dismissed_source === match.source &&
            lockedMs.dismissed_ref_id === match.refId
          ) {
            continue;
          }
          const [claimedByOtherMs, claimedByOrder, claimedByQuote] = await Promise.all([
            ctx.trx
              .selectFrom('ludy_crm.sales_order_payment_milestone')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('id', '<>', lockedMs.id)
              .where('proposed_source', '=', match.source)
              .where('proposed_ref_id', '=', match.refId)
              .limit(1)
              .executeTakeFirst(),
            ctx.trx
              .selectFrom('ludy_crm.sales_order')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where((eb) =>
                eb.or([
                  eb.and([
                    eb('payment_status', '=', 'proposed'),
                    eb('payment_proposed_source', '=', match.source),
                    eb('payment_proposed_ref_id', '=', match.refId),
                  ]),
                  eb.and([
                    eb('payment_status', '=', 'paid'),
                    eb('payment_paid_source', '=', match.source),
                    eb('payment_paid_ref_id', '=', match.refId),
                  ]),
                ]),
              )
              .limit(1)
              .executeTakeFirst(),
            ctx.trx
              .selectFrom('ludy_crm.quote')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where((eb) =>
                eb.or([
                  eb.and([
                    eb('payment_status', '=', 'proposed'),
                    eb('payment_proposed_source', '=', match.source),
                    eb('payment_proposed_ref_id', '=', match.refId),
                  ]),
                  eb.and([
                    eb('payment_status', '=', 'paid'),
                    eb('payment_paid_source', '=', match.source),
                    eb('payment_paid_ref_id', '=', match.refId),
                  ]),
                ]),
              )
              .limit(1)
              .executeTakeFirst(),
          ]);
          if (claimedByOtherMs || claimedByOrder || claimedByQuote) continue;

          await ctx.trx
            .updateTable('ludy_crm.sales_order_payment_milestone')
            .set({
              proposed_source: match.source,
              proposed_ref_id: match.refId,
              proposed_amount: money(match.amount).toFixed(),
              proposed_at: ctx.now,
              dismissed_source: null,
              dismissed_ref_id: null,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', lockedMs.id)
            .execute();

          await ctx.activity(
            'kernel.party',
            lockedOrder.party_id,
            'order.milestone_payment_proposed',
            `Đề xuất đánh dấu đã thanh toán đợt ${lockedMs.position} từ sao kê khớp mã`,
          );
          milestoneProposedCount += 1;
          if (!proposedOrderIds.includes(lockedOrder.id)) {
            proposedOrderIds.push(lockedOrder.id);
          }
        }
      }

      if (msRows.length < SYNC_ORDERS_MAX) break;
      const lastMs = msRows[msRows.length - 1];
      if (!lastMs?.confirmed_at) break;
      msCursor = { confirmedAt: lastMs.confirmed_at, orderId: lastMs.order_id, position: lastMs.position };
    }

    const totalProposed = wholeOrderProposedCount + milestoneProposedCount;
    ctx.audit({ checked, proposed: totalProposed, orderIds: proposedOrderIds });
    return { checked, proposed: totalProposed, proposedOrderIds };
  },
});

// Strictly human-only R2 confirmation of sales order payment (#12303).
// Accepts either a matched bank-feed/collection proposal (`mode: 'confirm_proposal'`) or an explicit
// human manual mark (`mode: 'manual'`). Never posts to the Finance ledger (#61).
export const salesOrderConfirmPayment = defineCommand({
  name: 'crm.sales_order.confirm_payment',
  input: zOrderConfirmPayment,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = assertDirectHuman(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select([
        'id',
        'deal_id',
        'party_id',
        'status',
        'currency',
        'subtotal',
        'total',
        'gift_card_applied_amount',
        'quote_id',
        'version',
        'payment_status',
        'payment_proposed_source',
        'payment_proposed_ref_id',
        'payment_proposed_amount',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Chỉ xác nhận thanh toán cho đơn hàng đang xác nhận');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }
    if (order.payment_status === 'paid') {
      throw new DomainError('ORDER_ALREADY_PAID', 409, 'Đơn hàng này đã được xác nhận thanh toán');
    }
    const existingMilestones = await loadOrderMilestones(ctx, order.id);
    if (existingMilestones.length > 0) {
      throw new DomainError('ORDER_HAS_MILESTONES', 409, 'Đơn hàng này có lịch thanh toán theo đợt; hãy xác nhận từng đợt thanh toán');
    }
    if (money(order.total).lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Đơn hàng 0 đồng không cần xác nhận thanh toán');
    }

    const amountDue = netOrderAmountDue(order.total, order.gift_card_applied_amount);
    let paidSource: SalesOrderPaymentPaidSource;
    let paidRefId: string | null;
    if (input.mode === 'confirm_proposal') {
      if (
        order.payment_status !== 'proposed' ||
        order.payment_proposed_source === null ||
        order.payment_proposed_amount === null ||
        money(amountDue).lessThanOrEqualTo(0) ||
        !money(order.payment_proposed_amount).equals(money(amountDue))
      ) {
        throw new DomainError('ORDER_PAYMENT_PROPOSAL_MISSING', 409, 'Đơn hàng này chưa có đề xuất khớp thanh toán hợp lệ');
      }
      paidSource = order.payment_proposed_source as SalesOrderPaymentPaidSource;
      paidRefId = order.payment_proposed_ref_id;
    } else {
      paidSource = 'manual';
      paidRefId = null;
    }

    const paidAmount = amountDue;
    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({
        payment_status: 'paid',
        payment_paid_at: ctx.now,
        payment_paid_by: userId,
        payment_paid_source: paidSource,
        payment_paid_ref_id: paidRefId,
        payment_paid_amount: paidAmount,
        version: order.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      mode: input.mode,
      source: paidSource,
      refId: paidRefId,
    });
    await ctx.activity(
      'kernel.party',
      order.party_id,
      'order.payment_confirmed',
      paidSource === 'manual' ? 'Xác nhận thủ công đã thanh toán đơn hàng' : 'Xác nhận đề xuất đã thanh toán đơn hàng',
    );
    await evaluateAndIssueReferralRewardInTrx(ctx, {
      sourceKind: 'sales_order',
      salesOrderId: order.id,
      quoteId: order.quote_id,
      dealId: order.deal_id,
      partyId: order.party_id,
      amount: money(order.subtotal).toFixed(),
      currency: order.currency,
      userId,
    });
    await accrueAffiliateCommissionInTrx(ctx, { salesOrderId: order.id, userId });
    await ctx.emit('crm.sales_order.paid', {
      order_id: order.id,
      party_id: order.party_id,
      value_amount: money(paidAmount).toFixed(),
      currency: order.currency,
      paid_at: ctx.now.toISOString(),
    });
    return loadOrder(ctx, order.id);
  },
});

// Strictly human-only dismissal of a staged payment proposal (`proposed -> unpaid`, #12303).
export const salesOrderDismissPaymentProposal = defineCommand({
  name: 'crm.sales_order.dismiss_payment_proposal',
  input: zOrderDismissPaymentProposal,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = assertDirectHuman(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'deal_id', 'party_id', 'status', 'version', 'payment_status', 'payment_proposed_source', 'payment_proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed' && order.status !== 'pending_confirmation') {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Chỉ xử lý đề xuất thanh toán trên đơn hàng đang hoạt động');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }
    if (order.payment_status !== 'proposed') {
      throw new DomainError('ORDER_PAYMENT_PROPOSAL_MISSING', 409, 'Đơn hàng này không có đề xuất thanh toán đang chờ xác nhận');
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({
        payment_status: 'unpaid',
        payment_proposed_at: null,
        payment_proposed_source: null,
        payment_proposed_ref_id: null,
        payment_proposed_amount: null,
        payment_dismissed_source: order.payment_proposed_source,
        payment_dismissed_ref_id: order.payment_proposed_ref_id,
        version: order.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      dismissedRefId: order.payment_proposed_ref_id,
    });
    return loadOrder(ctx, order.id);
  },
});

export interface OrderPaymentReminderSource {
  orderId: string;
  orderNumber: string;
  status: SalesOrderStatus;
  orderDate: string;
  currency: string;
  total: string;
  paymentCode: string | null;
  paymentStatus: SalesOrderPaymentStatus;
  hasVietQr: boolean;
  sellerName: string;
  bankNote: string | null;
  itemCount: number;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
  milestoneId?: string | null | undefined;
  milestonePosition?: number | null | undefined;
  milestoneCount?: number | null | undefined;
  milestoneLabel?: string | null | undefined;
  milestoneDueDate?: string | null | undefined;
}

// Read-only minimal non-PII facts for Dy's payment reminder drafting (zero buyer phone/email/address/taxCode).
export const salesOrderPaymentReminderSource = defineQuery({
  name: 'crm.sales_order.payment_reminder_source',
  input: zSalesOrderRef.extend({ milestoneId: zId.optional() }),
  access: EDITORS,
  handler: async (ctx, input): Promise<OrderPaymentReminderSource> => {
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select([
        'id',
        'quote_id',
        'number',
        'status',
        'order_date',
        'currency',
        'total',
        'gift_card_applied_amount',
        'payment_code',
        'payment_status',
        'issuer_entity_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status === 'pending_confirmation') {
      throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Đơn hàng đang chờ xác nhận; hãy xác nhận đơn hàng trước khi soạn nhắc thanh toán');
    }
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_CANCELLED', 409, 'Không soạn nhắc thanh toán cho đơn hàng đã hủy');
    }
    if (order.payment_status === 'paid') {
      throw new DomainError('ORDER_ALREADY_PAID', 409, 'Đơn hàng này đã được xác nhận thanh toán');
    }
    if (order.payment_status === 'proposed') {
      throw new DomainError('ORDER_PAYMENT_PROPOSED', 409, 'Đơn hàng này đã có khoản khớp thanh toán đang chờ xác nhận');
    }
    if (money(order.total).lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Đơn hàng 0 đồng không cần nhắc thanh toán');
    }

    const milestones = await loadOrderMilestones(ctx, order.id);
    let targetMilestone: SalesOrderPaymentMilestone | null = null;
    if (milestones.length > 0) {
      const nextPending = milestones.find((m) => m.status === 'pending') ?? null;
      if (input.milestoneId) {
        targetMilestone = milestones.find((m) => m.id === input.milestoneId) ?? null;
        if (!targetMilestone) {
          throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy đợt thanh toán này trên đơn hàng');
        }
        if (targetMilestone.status !== 'pending') {
          throw new DomainError('MILESTONE_ALREADY_SETTLED', 409, 'Đợt thanh toán này đã được xử lý trước đó');
        }
        if (nextPending && targetMilestone.id !== nextPending.id) {
          throw new DomainError(
            'ORDER_MILESTONE_INVALID',
            409,
            'Chỉ có thể soạn lời nhắc cho đợt thanh toán tiếp theo đang chờ thu tiền',
          );
        }
      } else {
        targetMilestone = nextPending;
        if (!targetMilestone) {
          throw new DomainError('ORDER_ALREADY_PAID', 409, 'Tất cả các đợt thanh toán của đơn hàng này đã được xử lý');
        }
      }
      if (targetMilestone.proposedRefId !== null) {
        throw new DomainError('MILESTONE_PROPOSAL_PENDING', 409, 'Đợt thanh toán này đã có khoản khớp sao kê đang chờ xác nhận');
      }
    } else if (input.milestoneId) {
      throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Đơn hàng này không có lịch thanh toán theo đợt');
    }

    const [tenant, entity, setting, lineCountRow, linkedQuote, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', order.issuer_entity_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.quote_setting')
        .select(['bank_note'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.sales_order_line')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', order.id)
        .where('kind', '=', 'item')
        .executeTakeFirst(),
      order.quote_id
        ? ctx.trx
            .selectFrom('ludy_crm.quote')
            .select(['payment_status', 'payment_code'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', order.quote_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked`.execute(ctx.trx),
    ]);
    const aiBlocked = gateResult.rows[0]?.blocked === true;
    if (linkedQuote && linkedQuote.payment_status !== 'unpaid') {
      throw new DomainError('ORDER_PAYMENT_PROPOSED', 409, 'Báo giá gốc của đơn hàng này đã ghi nhận thanh toán');
    }

    const amountDue = netOrderAmountDue(order.total, order.gift_card_applied_amount);
    if (money(amountDue).lessThanOrEqualTo(0)) {
      throw new DomainError('ORDER_NOTHING_DUE', 409, 'Đơn hàng này đã được khấu trừ toàn bộ bằng thẻ quà tặng nên không còn số tiền cần nhắc thanh toán');
    }
    let hasVietQr = false;
    const financeEnabled = ctx.installed('finance') && (!ctx.appEnabled || (await ctx.appEnabled('finance')));
    if (
      financeEnabled &&
      order.currency === 'VND' &&
      (targetMilestone ? targetMilestone.paymentCode !== null : order.payment_code !== null && money(amountDue).greaterThan(0))
    ) {
      const lookup = await ctx.query<FinanceOrderVietQrInfoResult>('finance.bank.order_vietqr_info', {
        orderId: order.id,
        issuerEntityId: order.issuer_entity_id,
        quoteId: order.quote_id,
        quotePaymentCode: linkedQuote?.payment_code ?? null,
        paymentCode: order.payment_code,
        hasMilestones: targetMilestone !== null,
        total: targetMilestone !== null ? money(order.total).toFixed() : amountDue,
        currency: order.currency,
        paymentStatus: 'unpaid',
      });
      if (lookup.status === 'ok') {
        const info = lookup.value;
        if (targetMilestone) {
          const nextUnpaidPosition = milestones.find((m) => m.status === 'pending')?.position ?? null;
          const hasProposedMilestone = milestones.some((m) => m.proposedRefId !== null);
          hasVietQr =
            buildLocalMilestoneVietQr({
              currency: order.currency,
              amount: targetMilestone.amount,
              paymentCode: targetMilestone.paymentCode,
              milestoneStatus: 'pending',
              paidAt: null,
              orderStatus: 'confirmed',
              isNextUnpaid: targetMilestone.position === nextUnpaidPosition,
              mayAskToPay: !info.hasPartialCollection && !hasProposedMilestone,
              financeInfo: info,
            }) !== null;
        } else {
          const pcPending = info.paymentCollection?.status === 'pending' && Boolean(info.paymentCollection.qrData);
          const localQr =
            buildLocalOrderVietQr({
              currency: order.currency,
              total: amountDue,
              paymentCode: order.payment_code,
              paymentStatus: 'unpaid',
              paymentPaidAt: null,
              status: 'confirmed',
              financeInfo: info,
            }) !== null;
          hasVietQr = pcPending || localQr;
        }
      }
    }
    await assertNothingCollected(ctx, order.id);

    return {
      orderId: order.id,
      orderNumber: order.number,
      status: order.status as SalesOrderStatus,
      orderDate: day(order.order_date),
      currency: order.currency,
      total: targetMilestone ? targetMilestone.amount : amountDue,
      paymentCode: targetMilestone ? targetMilestone.paymentCode : order.payment_code,
      paymentStatus: order.payment_status as SalesOrderPaymentStatus,
      hasVietQr,
      sellerName: (entity?.name ?? tenant?.name ?? '').trim() || 'Shop',
      bankNote: setting?.bank_note ?? null,
      itemCount: Number(lineCountRow?.n ?? 0),
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked,
      ...(targetMilestone
        ? {
            milestoneId: targetMilestone.id,
            milestonePosition: targetMilestone.position,
            milestoneCount: milestones.length,
            milestoneLabel: targetMilestone.label,
            milestoneDueDate: targetMilestone.dueDate,
          }
        : {}),
    };
  },
});

export const orderPaymentCommands = [
  salesOrderLinkCreate,
  salesOrderLinkRevoke,
  salesOrderSyncPaymentMatches,
  salesOrderConfirmPayment,
  salesOrderDismissPaymentProposal,
];

export const orderPaymentQueries = [
  salesOrderPaymentInfo,
  salesOrderPaymentReminderSource,
];
