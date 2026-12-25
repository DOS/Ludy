// SPDX-License-Identifier: AGPL-3.0-only
// Promo and voucher codes for Quotes, Sales Orders, and Campaign Landing Pages (#12387, Wave F1).
// All discount arithmetic uses decimal.js (@ludy/l10n-vn) and SQL NUMERIC(20,4); redemption limits
// are enforced atomically inside Runtime.execute() via row locks and conditional UPDATEs so
// concurrent checkouts can never exceed max_total_uses or max_uses_per_party.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  CRM_PROMO_CODE_RE,
  CRM_PROMO_PAGE_SIZE,
  CURRENCY_MINOR_UNITS,
  vietnamToday,
  zId,
  zPromoCodeCreate,
  zPromoCodeListQuery,
  zPromoCodePreviewInput,
  zPromoCodeRef,
  zPromoCodeSetStatus,
  zPromoCodeUpdate,
  type CrmPromoDiscountKind,
  type CrmPromoRedemptionStatus,
  type CrmPromoRedemptionTargetKind,
  type CrmPromoStatus,
  type PromoCodeDetail,
  type PromoCodePage,
  type PromoCodePreviewResult,
  type PromoCodeSummary,
  type PromoRedemptionItem,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  previewReferralCodeDiscount,
  resolveCanonicalParty,
  resolveRefereePromoForReferralCode,
} from './referrals.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];

type Reader = Pick<QueryContext, 'trx' | 'orgId'>;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());
const decOrNull = (value: string | null): string | null => (value === null ? null : money(value).toFixed());

export function normalizePromoCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export interface PromoCodeRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  discount_kind: string;
  discount_value: string;
  currency: string | null;
  min_order_amount: string | null;
  max_discount_amount: string | null;
  starts_at: Date | string | null;
  expires_at: Date | string | null;
  max_total_uses: number | null;
  max_uses_per_party: number | null;
  redemption_count: number;
  status: string;
  version: number;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toSummary(row: PromoCodeRow): PromoCodeSummary {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description,
    discountKind: row.discount_kind as CrmPromoDiscountKind,
    discountValue: money(row.discount_value).toFixed(),
    currency: row.currency,
    minOrderAmount: decOrNull(row.min_order_amount),
    maxDiscountAmount: decOrNull(row.max_discount_amount),
    startsAt: isoOrNull(row.starts_at),
    expiresAt: isoOrNull(row.expires_at),
    maxTotalUses: row.max_total_uses,
    maxUsesPerParty: row.max_uses_per_party,
    redemptionCount: row.redemption_count,
    status: row.status as CrmPromoStatus,
    version: row.version,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export interface ComputedPromoDiscount {
  discountAmount: string;
  netSubtotal: string;
  total: string;
}

export function computePromoDiscount(params: {
  discountKind: CrmPromoDiscountKind;
  discountValue: string;
  subtotal: string;
  vatAmount: string;
  maxDiscountAmount: string | null;
  currency: string;
}): ComputedPromoDiscount {
  const minorUnits = CURRENCY_MINOR_UNITS[params.currency] ?? 0;
  const sub = money(params.subtotal);
  const vat = money(params.vatAmount);
  if (sub.lessThanOrEqualTo(0)) {
    throw new DomainError('PROMO_SUBTOTAL_REQUIRED', 422, 'Cần có dòng hàng với giá trị lớn hơn 0 trước khi áp dụng mã ưu đãi');
  }
  const value = money(params.discountValue);
  let discount =
    params.discountKind === 'percent'
      ? sub.times(value).dividedBy(100).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP)
      : value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  if (params.maxDiscountAmount !== null) {
    const cap = money(params.maxDiscountAmount).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    discount = Decimal.min(discount, cap);
  }
  discount = Decimal.min(discount, sub);
  if (discount.lessThanOrEqualTo(0)) {
    throw new DomainError('PROMO_DISCOUNT_ZERO', 422, 'Giá trị giảm của mã ưu đãi bằng 0 cho đơn hàng này');
  }
  const netSubtotal = sub.minus(discount);
  const total = sub.plus(vat).minus(discount);
  if (total.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROMO_DISCOUNT_EXCEEDS_TOTAL',
      422,
      'Giá trị giảm vượt quá tổng thanh toán; tổng đơn hàng sau giảm phải lớn hơn 0',
    );
  }
  return {
    discountAmount: discount.toFixed(),
    netSubtotal: netSubtotal.toFixed(),
    total: total.toFixed(),
  };
}

type PromoValidationResult =
  | { ok: true; computed: ComputedPromoDiscount }
  | { ok: false; code: string; status: DomainError['status']; message: string };

function throwPromoValidationError(
  verdict: Extract<PromoValidationResult, { ok: false }>,
  suffix = '',
): never {
  const message = `${verdict.message}${suffix}`;
  switch (verdict.code) {
    case 'PROMO_INACTIVE':
      throw new DomainError('PROMO_INACTIVE', verdict.status, message);
    case 'PROMO_NOT_STARTED':
      throw new DomainError('PROMO_NOT_STARTED', verdict.status, message);
    case 'PROMO_EXPIRED':
      throw new DomainError('PROMO_EXPIRED', verdict.status, message);
    case 'PROMO_CURRENCY_MISMATCH':
      throw new DomainError('PROMO_CURRENCY_MISMATCH', verdict.status, message);
    case 'PROMO_MIN_ORDER_NOT_MET':
      throw new DomainError('PROMO_MIN_ORDER_NOT_MET', verdict.status, message);
    case 'PROMO_USAGE_LIMIT_REACHED':
      throw new DomainError('PROMO_USAGE_LIMIT_REACHED', verdict.status, message);
    case 'PROMO_PARTY_LIMIT_REACHED':
      throw new DomainError('PROMO_PARTY_LIMIT_REACHED', verdict.status, message);
    default:
      throw new DomainError(verdict.code, verdict.status, message);
  }
}

export function validatePromoRow(
  promo: Pick<
    PromoCodeRow,
    | 'status'
    | 'starts_at'
    | 'expires_at'
    | 'currency'
    | 'min_order_amount'
    | 'max_discount_amount'
    | 'max_total_uses'
    | 'max_uses_per_party'
    | 'redemption_count'
    | 'discount_kind'
    | 'discount_value'
  >,
  params: {
    subtotal: string;
    vatAmount: string;
    currency: string;
    partyActiveUses: number;
    now: Date;
    skipUsageCapCheck?: boolean;
  },
): PromoValidationResult {
  if (promo.status !== 'active') {
    return { ok: false, code: 'PROMO_INACTIVE', status: 409, message: 'Mã ưu đãi này đang tạm dừng hoặc đã lưu trữ' };
  }
  if (promo.starts_at !== null && new Date(promo.starts_at).getTime() > params.now.getTime()) {
    return { ok: false, code: 'PROMO_NOT_STARTED', status: 422, message: 'Mã ưu đãi này chưa đến thời gian áp dụng' };
  }
  if (promo.expires_at !== null && new Date(promo.expires_at).getTime() <= params.now.getTime()) {
    return { ok: false, code: 'PROMO_EXPIRED', status: 422, message: 'Mã ưu đãi này đã hết hạn sử dụng' };
  }
  if (promo.currency !== null && promo.currency !== params.currency) {
    return {
      ok: false,
      code: 'PROMO_CURRENCY_MISMATCH',
      status: 422,
      message: `Mã ưu đãi này chỉ áp dụng cho đơn vị tiền tệ ${promo.currency}`,
    };
  }
  if (promo.min_order_amount !== null && money(params.subtotal).lessThan(money(promo.min_order_amount))) {
    return {
      ok: false,
      code: 'PROMO_MIN_ORDER_NOT_MET',
      status: 422,
      message: 'Giá trị đơn hàng chưa đạt mức tối thiểu của mã ưu đãi',
    };
  }
  if (!params.skipUsageCapCheck) {
    if (promo.max_total_uses !== null && promo.redemption_count >= promo.max_total_uses) {
      return { ok: false, code: 'PROMO_USAGE_LIMIT_REACHED', status: 409, message: 'Mã ưu đãi này đã hết lượt sử dụng' };
    }
    if (promo.max_uses_per_party !== null && params.partyActiveUses >= promo.max_uses_per_party) {
      return {
        ok: false,
        code: 'PROMO_PARTY_LIMIT_REACHED',
        status: 409,
        message: 'Khách hàng này đã dùng hết số lượt cho phép của mã ưu đãi',
      };
    }
  }
  try {
    const computed = computePromoDiscount({
      discountKind: promo.discount_kind as CrmPromoDiscountKind,
      discountValue: promo.discount_value,
      subtotal: params.subtotal,
      vatAmount: params.vatAmount,
      maxDiscountAmount: promo.max_discount_amount,
      currency: params.currency,
    });
    return { ok: true, computed };
  } catch (error) {
    if (error instanceof DomainError) {
      return { ok: false, code: error.code, status: error.status, message: error.message };
    }
    throw error;
  }
}

async function countPartyActiveUses(
  ctx: Reader,
  promoCodeId: string,
  partyId: string,
  now: Date,
  excludeQuoteIds?: readonly (string | null | undefined)[],
): Promise<number> {
  const today = vietnamToday(now);
  const excluded = (excludeQuoteIds ?? []).filter((id): id is string => Boolean(id));
  const res = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
      FROM ludy_crm.promo_redemption r
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = r.org_id AND q.id = r.quote_id
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.promo_code_id = ${promoCodeId}::uuid
       AND r.party_id = ${partyId}::uuid
       AND r.status = 'applied'
       AND NOT (r.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < ${today}::date)
       AND (${excluded.length === 0} OR r.quote_id IS NULL OR NOT (r.quote_id = ANY(${excluded}::uuid[])))
  `.execute(ctx.trx);
  return Number(res.rows[0]?.n ?? 0);
}

async function countExpiredQuoteHolds(
  ctx: Reader,
  promoCodeId: string,
  now: Date,
): Promise<number> {
  const today = vietnamToday(now);
  const res = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
      FROM ludy_crm.promo_redemption r
      JOIN ludy_crm.quote q
        ON q.org_id = r.org_id AND q.id = r.quote_id
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.promo_code_id = ${promoCodeId}::uuid
       AND r.target_kind = 'quote'
       AND r.status = 'applied'
       AND q.status = 'sent'
       AND q.valid_until < ${today}::date
  `.execute(ctx.trx);
  return Number(res.rows[0]?.n ?? 0);
}

// Releases applied redemptions held by sent quotes whose validity date has already passed in Vietnam time.
// Call only while holding FOR NO KEY UPDATE on ludy_crm.promo_code so redemption_count stays consistent.
async function releaseExpiredQuoteRedemptions(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  promoCodeId: string,
): Promise<number> {
  const today = vietnamToday(ctx.now);
  const released = await sql<{ id: string }>`
    UPDATE ludy_crm.promo_redemption r
       SET status = 'released',
           released_at = ${ctx.now},
           release_reason = 'quote_expired'
      FROM ludy_crm.quote q
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.promo_code_id = ${promoCodeId}::uuid
       AND r.target_kind = 'quote'
       AND r.status = 'applied'
       AND q.org_id = r.org_id
       AND q.id = r.quote_id
       AND q.status = 'sent'
       AND q.valid_until < ${today}::date
     RETURNING r.id
  `.execute(ctx.trx);
  const count = released.rows.length;
  if (count > 0) {
    await ctx.trx
      .updateTable('ludy_crm.promo_code')
      .set({
        redemption_count: sql`GREATEST(0, redemption_count - ${count})`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', promoCodeId)
      .execute();
  }
  return count;
}

// Step 1 of atomic redemption claim: locks promo_code FOR NO KEY UPDATE (compatible with sales_order FK KEY SHARE),
// releases any lapsed quote holds, validates limits/dates/currency/min_order, computes discount via decimal.js,
// and atomically increments redemption_count via conditional UPDATE.
// Callers insert the target row (e.g. sales_order) if needed, then call insertPromoRedemptionRow in the same transaction.
export async function reservePromoCode(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    code: string;
    partyId: string;
    currency: string;
    subtotal: string;
    vatAmount: string;
    excludeQuoteId?: string | null | undefined;
    userId?: string | null | undefined;
  },
): Promise<{ promoCodeId: string; code: string; discountAmount: string; total: string }> {
  const normalized = normalizePromoCode(params.code);
  if (!CRM_PROMO_CODE_RE.test(normalized)) {
    throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');
  }
  let promo = await ctx.trx
    .selectFrom('ludy_crm.promo_code')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('code', '=', normalized)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!promo) {
    const refereePromo = await resolveRefereePromoForReferralCode(ctx, {
      code: normalized,
      partyId: params.partyId,
      currency: params.currency,
      subtotal: params.subtotal,
      userId: params.userId,
    });
    if (refereePromo) {
      promo = await ctx.trx
        .selectFrom('ludy_crm.promo_code')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('code', '=', refereePromo.promoCode)
        .forNoKeyUpdate()
        .executeTakeFirst();
    }
  }
  if (!promo) {
    throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');
  }
  if (promo.restricted_party_id !== null) {
    const [allowedParty, callerParty] = await Promise.all([
      resolveCanonicalParty(ctx, promo.restricted_party_id),
      resolveCanonicalParty(ctx, params.partyId),
    ]);
    if (!allowedParty.exists || !callerParty.exists || allowedParty.canonicalId !== callerParty.canonicalId) {
      throw new DomainError('PROMO_PARTY_RESTRICTED', 403, 'Mã thưởng này chỉ áp dụng riêng cho khách hàng được tặng');
    }
  }
  const expiredReleased = await releaseExpiredQuoteRedemptions(ctx, promo.id);
  const currentRedemptionCount = Math.max(0, promo.redemption_count - expiredReleased);
  let revisesHold = 0;
  if (params.excludeQuoteId) {
    const heldBySuperseded = await ctx.trx
      .selectFrom('ludy_crm.promo_redemption')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('promo_code_id', '=', promo.id)
      .where('quote_id', '=', params.excludeQuoteId)
      .where('status', '=', 'applied')
      .executeTakeFirst();
    if (heldBySuperseded) revisesHold = 1;
  }
  const partyActiveUses = await countPartyActiveUses(
    ctx,
    promo.id,
    params.partyId,
    ctx.now,
    revisesHold > 0 ? [params.excludeQuoteId] : [],
  );
  const verdict = validatePromoRow(
    { ...promo, redemption_count: Math.max(0, currentRedemptionCount - revisesHold) },
    {
      subtotal: params.subtotal,
      vatAmount: params.vatAmount,
      currency: params.currency,
      partyActiveUses,
      now: ctx.now,
    },
  );
  if (!verdict.ok) {
    throwPromoValidationError(verdict);
  }

  // Conditional atomic UPDATE defends against any over-redemption even if constraints are bypassed or raced.
  const updated = await ctx.trx
    .updateTable('ludy_crm.promo_code')
    .set({
      redemption_count: sql`redemption_count + 1`,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', promo.id)
    .where((eb) =>
      eb.or([
        eb('max_total_uses', 'is', null),
        revisesHold > 0
          ? sql<boolean>`redemption_count - ${revisesHold} < max_total_uses`
          : eb('redemption_count', '<', eb.ref('max_total_uses')),
      ]),
    )
    .returning('redemption_count')
    .executeTakeFirst();
  if (!updated) {
    throw new DomainError('PROMO_USAGE_LIMIT_REACHED', 409, 'Mã ưu đãi này đã hết lượt sử dụng');
  }

  return {
    promoCodeId: promo.id,
    code: promo.code,
    discountAmount: verdict.computed.discountAmount,
    total: verdict.computed.total,
  };
}

export async function insertPromoRedemptionRow(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    promoCodeId: string;
    targetKind: CrmPromoRedemptionTargetKind;
    quoteId: string | null;
    salesOrderId: string | null;
    partyId: string;
    currency: string;
    subtotal: string;
    discountAmount: string;
    appliedBy: string;
  },
): Promise<void> {
  await ctx.trx
    .insertInto('ludy_crm.promo_redemption')
    .values({
      org_id: ctx.orgId,
      promo_code_id: params.promoCodeId,
      target_kind: params.targetKind,
      quote_id: params.quoteId,
      sales_order_id: params.salesOrderId,
      party_id: params.partyId,
      currency: params.currency,
      order_subtotal: params.subtotal,
      discount_amount: params.discountAmount,
      status: 'applied',
      applied_by: params.appliedBy,
      applied_at: ctx.now,
    })
    .execute();
}

// Atomically locks promo_code FOR UPDATE, validates limits, increments redemption_count via a conditional UPDATE,
// and records the applied promo_redemption row in the caller's Runtime.execute() transaction.
export async function claimPromoRedemption(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    code: string;
    targetKind: CrmPromoRedemptionTargetKind;
    quoteId: string | null;
    salesOrderId: string | null;
    partyId: string;
    currency: string;
    subtotal: string;
    vatAmount: string;
    appliedBy: string;
    excludeQuoteId?: string | null | undefined;
  },
): Promise<{ promoCodeId: string; code: string; discountAmount: string; total: string }> {
  const reserved = await reservePromoCode(ctx, {
    code: params.code,
    partyId: params.partyId,
    currency: params.currency,
    subtotal: params.subtotal,
    vatAmount: params.vatAmount,
    excludeQuoteId: params.excludeQuoteId,
    userId: params.appliedBy,
  });
  await insertPromoRedemptionRow(ctx, {
    promoCodeId: reserved.promoCodeId,
    targetKind: params.targetKind,
    quoteId: params.quoteId,
    salesOrderId: params.salesOrderId,
    partyId: params.partyId,
    currency: params.currency,
    subtotal: params.subtotal,
    discountAmount: reserved.discountAmount,
    appliedBy: params.appliedBy,
  });
  return reserved;
}

// Releases an active redemption for a quote or sales order (on remove, delete, decline, supersede, or order cancel)
// and atomically decrements promo_code.redemption_count under the same quote/order -> promo_code -> promo_redemption lock order.
export async function releasePromoRedemption(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    targetKind: CrmPromoRedemptionTargetKind;
    targetId: string;
    releasedBy: string | null;
    reason: string;
  },
): Promise<boolean> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.promo_redemption')
    .select(['id', 'promo_code_id'])
    .where('org_id', '=', ctx.orgId)
    .where(params.targetKind === 'quote' ? 'quote_id' : 'sales_order_id', '=', params.targetId)
    .where('status', '=', 'applied')
    .executeTakeFirst();
  if (!existing) return false;

  // Lock promo_code FOR NO KEY UPDATE before mutating promo_redemption (matches claimPromoRedemption lock order).
  await ctx.trx
    .selectFrom('ludy_crm.promo_code')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', existing.promo_code_id)
    .forNoKeyUpdate()
    .executeTakeFirst();

  const released = await ctx.trx
    .updateTable('ludy_crm.promo_redemption')
    .set({
      status: 'released',
      released_by: params.releasedBy,
      released_at: ctx.now,
      release_reason: params.reason.slice(0, 200),
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', existing.id)
    .where('status', '=', 'applied')
    .returning('id')
    .executeTakeFirst();
  if (!released) return false;

  await ctx.trx
    .updateTable('ludy_crm.promo_code')
    .set({
      redemption_count: sql`GREATEST(0, redemption_count - 1)`,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', existing.promo_code_id)
    .execute();

  return true;
}

// Re-validates and recomputes an already-claimed promo code when a draft quote's lines or currency are saved.
export async function recomputeQuotePromoAfterSave(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    quoteId: string;
    partyId: string;
    currency: string;
    subtotal: string;
    vatAmount: string;
    promoCodeId: string;
    excludeQuoteId?: string | null | undefined;
  },
): Promise<{ promoCodeId: string; code: string; discountAmount: string; total: string }> {
  const promo = await ctx.trx
    .selectFrom('ludy_crm.promo_code')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.promoCodeId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!promo) {
    throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi đang áp dụng trên báo giá');
  }
  const partyOtherUses = await countPartyActiveUses(ctx, promo.id, params.partyId, ctx.now, [
    params.quoteId,
    params.excludeQuoteId,
  ]);
  const verdict = validatePromoRow(promo, {
    subtotal: params.subtotal,
    vatAmount: params.vatAmount,
    currency: params.currency,
    partyActiveUses: partyOtherUses,
    now: ctx.now,
    skipUsageCapCheck: true,
  });
  if (!verdict.ok) {
    throwPromoValidationError(verdict, '. Hãy gỡ mã ưu đãi trước khi lưu thay đổi này');
  }
  await ctx.trx
    .updateTable('ludy_crm.promo_redemption')
    .set({
      currency: params.currency,
      order_subtotal: params.subtotal,
      discount_amount: verdict.computed.discountAmount,
    })
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', params.quoteId)
    .where('status', '=', 'applied')
    .execute();

  return {
    promoCodeId: promo.id,
    code: promo.code,
    discountAmount: verdict.computed.discountAmount,
    total: verdict.computed.total,
  };
}

// Re-checks that a draft quote's applied promo code is still active, in-window, and meets terms before send.
export async function assertQuotePromoStillValid(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    quoteId: string;
    partyId: string;
    currency: string;
    subtotal: string;
    vatAmount: string;
    promoCodeId: string;
    excludeQuoteId?: string | null | undefined;
  },
): Promise<void> {
  const promo = await ctx.trx
    .selectFrom('ludy_crm.promo_code')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.promoCodeId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!promo) {
    throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi đang áp dụng trên báo giá');
  }
  const partyOtherUses = await countPartyActiveUses(ctx, promo.id, params.partyId, ctx.now, [
    params.quoteId,
    params.excludeQuoteId,
  ]);
  const verdict = validatePromoRow(promo, {
    subtotal: params.subtotal,
    vatAmount: params.vatAmount,
    currency: params.currency,
    partyActiveUses: partyOtherUses,
    now: ctx.now,
    skipUsageCapCheck: true,
  });
  if (!verdict.ok) {
    throwPromoValidationError(verdict, '. Hãy gỡ mã ưu đãi trước khi gửi báo giá');
  }
}

// Transfers a quote's active redemption to its accepted sales order without double-counting redemption_count.
export async function transferQuotePromoToOrder(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  params: {
    quoteId: string;
    salesOrderId: string;
    discountAmount?: string;
    orderSubtotal?: string;
  },
): Promise<void> {
  const patch: Record<string, unknown> = {
    target_kind: 'sales_order',
    sales_order_id: params.salesOrderId,
  };
  if (params.discountAmount !== undefined && money(params.discountAmount).greaterThan(0)) {
    patch.discount_amount = params.discountAmount;
  }
  if (params.orderSubtotal !== undefined) {
    patch.order_subtotal = params.orderSubtotal;
  }
  await ctx.trx
    .updateTable('ludy_crm.promo_redemption')
    .set(patch)
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', params.quoteId)
    .where('status', '=', 'applied')
    .execute();
}

// ---------------------------------------------------------------------------------------------------------------
// Commands and queries
// ---------------------------------------------------------------------------------------------------------------

async function readPromoAiGate(ctx: Reader): Promise<{ aiStopped: boolean; aiBudgetSpent: boolean }> {
  const res = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
    SELECT
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('social', 'crm')))
        )
      ) AS ai_stopped,
      ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'social', NULL::uuid) AS budget_spent
  `.execute(ctx.trx);
  return {
    aiStopped: res.rows[0]?.ai_stopped === true,
    aiBudgetSpent: res.rows[0]?.budget_spent === true,
  };
}

export const promoCodeCreate = defineCommand({
  name: 'crm.promo_code.create',
  input: zPromoCodeCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PromoCodeSummary> => {
    const userId = userOf(ctx.actor);
    const currency = input.currency ?? null;
    if (currency !== null) {
      const exists = await ctx.trx
        .selectFrom('ludy_kernel.currency')
        .select('code')
        .where('code', '=', currency)
        .executeTakeFirst();
      if (!exists) throw new DomainError('CURRENCY_INVALID', 422, 'Đơn vị tiền tệ không hợp lệ');
    }
    const referralCollision = await ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', input.code)
      .executeTakeFirst();
    if (referralCollision) {
      throw new DomainError('PROMO_CODE_DUPLICATE', 409, 'Mã ưu đãi này trùng với một mã giới thiệu khách hàng trong doanh nghiệp');
    }
    const row = await ctx.trx
      .insertInto('ludy_crm.promo_code')
      .values({
        org_id: ctx.orgId,
        code: input.code,
        name: input.name,
        description: input.description ? input.description : null,
        discount_kind: input.discountKind,
        discount_value: money(input.discountValue).toFixed(),
        currency,
        min_order_amount: input.minOrderAmount != null ? money(input.minOrderAmount).toFixed() : null,
        max_discount_amount: input.maxDiscountAmount != null ? money(input.maxDiscountAmount).toFixed() : null,
        starts_at: input.startsAt ? new Date(input.startsAt) : null,
        expires_at: input.expiresAt ? new Date(input.expiresAt) : null,
        max_total_uses: input.maxTotalUses ?? null,
        max_uses_per_party: input.maxUsesPerParty ?? null,
        status: 'active',
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        const { code, constraint } = error as { code?: string; constraint?: string };
        if (code === '23505' && constraint === 'promo_code_org_code_uq') {
          throw new DomainError('PROMO_CODE_DUPLICATE', 409, 'Mã ưu đãi này đã tồn tại trong doanh nghiệp');
        }
        throw error;
      });
    ctx.audit({ promoCodeId: row.id, discountKind: row.discount_kind });
    return toSummary(row);
  },
});

export const promoCodeUpdate = defineCommand({
  name: 'crm.promo_code.update',
  input: zPromoCodeUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.promo_code', id: input.promoCodeId }),
  handler: async (ctx, input): Promise<PromoCodeSummary> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.promoCodeId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');
    if (existing.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Mã ưu đãi này vừa được người khác cập nhật; hãy tải lại');
    }
    if (existing.status === 'archived') {
      throw new DomainError('PROMO_ARCHIVED', 409, 'Mã ưu đãi đã lưu trữ không thể chỉnh sửa');
    }
    const isRestrictedReferralVoucher = existing.restricted_party_id !== null;
    if (
      isRestrictedReferralVoucher &&
      (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || (ctx.role !== 'owner' && ctx.role !== 'admin'))
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới chỉnh sửa được voucher thưởng giới thiệu');
    }

    const nextKind = (input.discountKind ?? existing.discount_kind) as CrmPromoDiscountKind;
    const nextValue = input.discountValue !== undefined ? money(input.discountValue).toFixed() : money(existing.discount_value).toFixed();
    const nextCurrency = input.currency !== undefined ? input.currency : existing.currency;
    const nextMinOrder =
      input.minOrderAmount !== undefined
        ? input.minOrderAmount
          ? money(input.minOrderAmount).toFixed()
          : null
        : existing.min_order_amount !== null
          ? money(existing.min_order_amount).toFixed()
          : null;
    const nextMaxDiscount =
      input.maxDiscountAmount !== undefined
        ? input.maxDiscountAmount
          ? money(input.maxDiscountAmount).toFixed()
          : null
        : existing.max_discount_amount !== null
          ? money(existing.max_discount_amount).toFixed()
          : null;
    const existingMinOrder = existing.min_order_amount !== null ? money(existing.min_order_amount).toFixed() : null;
    const existingMaxDiscount = existing.max_discount_amount !== null ? money(existing.max_discount_amount).toFixed() : null;
    const changingTerms =
      nextKind !== existing.discount_kind ||
      !money(nextValue).equals(money(existing.discount_value)) ||
      nextCurrency !== existing.currency ||
      nextMinOrder !== existingMinOrder ||
      nextMaxDiscount !== existingMaxDiscount;
    if (
      isRestrictedReferralVoucher &&
      (changingTerms ||
        (input.maxTotalUses !== undefined && input.maxTotalUses !== existing.max_total_uses) ||
        (input.maxUsesPerParty !== undefined && input.maxUsesPerParty !== existing.max_uses_per_party))
    ) {
      throw new DomainError(
        'REFERRAL_VOUCHER_IMMUTABLE',
        409,
        'Voucher thưởng giới thiệu không thể thay đổi mức giảm hoặc giới hạn lượt sử dụng',
      );
    }
    if (changingTerms && existing.redemption_count > 0) {
      throw new DomainError(
        'PROMO_IN_USE',
        409,
        'Mã ưu đãi đã có lượt sử dụng nên không thể đổi loại giảm, mức giảm, mức tối thiểu, mức giảm tối đa hoặc tiền tệ; hãy tạo mã mới',
      );
    }
    if (nextKind === 'percent' && money(nextValue).greaterThan(100)) {
      throw new DomainError('VALIDATION', 422, 'Phần trăm giảm không được vượt quá 100%');
    }
    if (nextKind === 'fixed' && !nextCurrency) {
      throw new DomainError('VALIDATION', 422, 'Giảm theo số tiền cố định cần chọn đơn vị tiền tệ');
    }
    if ((nextMinOrder !== null || nextMaxDiscount !== null) && !nextCurrency) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn đơn vị tiền tệ khi đặt giá trị đơn tối thiểu hoặc mức giảm tối đa');
    }
    if (nextCurrency !== null && nextCurrency !== existing.currency) {
      const exists = await ctx.trx
        .selectFrom('ludy_kernel.currency')
        .select('code')
        .where('code', '=', nextCurrency)
        .executeTakeFirst();
      if (!exists) throw new DomainError('CURRENCY_INVALID', 422, 'Đơn vị tiền tệ không hợp lệ');
    }

    const nextStartsAt = input.startsAt !== undefined ? (input.startsAt ? new Date(input.startsAt) : null) : existing.starts_at;
    const nextExpiresAt = input.expiresAt !== undefined ? (input.expiresAt ? new Date(input.expiresAt) : null) : existing.expires_at;
    if (nextStartsAt && nextExpiresAt && new Date(nextExpiresAt).getTime() <= new Date(nextStartsAt).getTime()) {
      throw new DomainError('VALIDATION', 422, 'Thời gian hết hạn phải sau thời gian bắt đầu');
    }

    const nextMaxTotal = input.maxTotalUses !== undefined ? input.maxTotalUses : existing.max_total_uses;
    if (nextMaxTotal !== existing.max_total_uses && nextMaxTotal !== null && nextMaxTotal < existing.redemption_count) {
      throw new DomainError(
        'PROMO_CAP_BELOW_USED',
        422,
        `Giới hạn tổng lượt (${nextMaxTotal}) không thể nhỏ hơn số lượt đã dùng (${existing.redemption_count})`,
      );
    }

    const updated = await ctx.trx
      .updateTable('ludy_crm.promo_code')
      .set({
        name: input.name ?? existing.name,
        description: input.description !== undefined ? (input.description ? input.description : null) : existing.description,
        discount_kind: nextKind,
        discount_value: nextValue,
        currency: nextCurrency,
        min_order_amount:
          input.minOrderAmount !== undefined
            ? input.minOrderAmount === null
              ? null
              : money(input.minOrderAmount).toFixed()
            : existing.min_order_amount,
        max_discount_amount:
          input.maxDiscountAmount !== undefined
            ? input.maxDiscountAmount === null
              ? null
              : money(input.maxDiscountAmount).toFixed()
            : existing.max_discount_amount,
        starts_at: nextStartsAt,
        expires_at: nextExpiresAt,
        max_total_uses: nextMaxTotal,
        max_uses_per_party: input.maxUsesPerParty !== undefined ? input.maxUsesPerParty : existing.max_uses_per_party,
        version: existing.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ promoCodeId: updated.id, version: updated.version });
    return toSummary(updated);
  },
});

export const promoCodeSetStatus = defineCommand({
  name: 'crm.promo_code.set_status',
  input: zPromoCodeSetStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.promo_code', id: input.promoCodeId }),
  handler: async (ctx, input): Promise<PromoCodeSummary> => {
    const userId = userOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.promoCodeId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');
    if (existing.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Mã ưu đãi này vừa được người khác cập nhật; hãy tải lại');
    }
    if (existing.status === 'archived' && input.status !== 'archived') {
      throw new DomainError('PROMO_ARCHIVED', 409, 'Mã ưu đãi đã lưu trữ không thể kích hoạt lại; hãy tạo mã mới');
    }
    if (
      existing.restricted_party_id !== null &&
      (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined || (ctx.role !== 'owner' && ctx.role !== 'admin'))
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thay đổi được trạng thái voucher thưởng giới thiệu');
    }
    if (existing.status === input.status) {
      return toSummary(existing);
    }
    const updated = await ctx.trx
      .updateTable('ludy_crm.promo_code')
      .set({
        status: input.status,
        version: existing.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({ promoCodeId: updated.id, status: updated.status });
    return toSummary(updated);
  },
});

export const promoCodeList = defineQuery({
  name: 'crm.promo_code.list',
  input: zPromoCodeListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<PromoCodePage> => {
    const limit = input.limit ?? CRM_PROMO_PAGE_SIZE;
    let q = ctx.trx.selectFrom('ludy_crm.promo_code').selectAll().where('org_id', '=', ctx.orgId);
    if (input.status) {
      q = q.where('status', '=', input.status);
    }
    const term = input.search?.trim();
    if (term) {
      const escaped = term.replace(/[\\%_]/g, (c) => `\\${c}`);
      const pattern = `%${escaped}%`;
      q = q.where(sql<boolean>`(code ILIKE ${pattern} ESCAPE '\\' OR name ILIKE ${pattern} ESCAPE '\\')`);
    }
    if (input.cursor) {
      q = q.where(
        sql<boolean>`(created_at, id) < (${new Date(input.cursor.createdAt)}::timestamptz, ${input.cursor.id}::uuid)`,
      );
    }
    const [rows, gate] = await Promise.all([
      q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit + 1).execute(),
      readPromoAiGate(ctx),
    ]);
    const items = rows.slice(0, limit).map(toSummary);
    const last = items.at(-1);
    return {
      items,
      next: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null,
      aiStopped: gate.aiStopped,
      aiBudgetSpent: gate.aiBudgetSpent,
    };
  },
});

export const promoCodeGet = defineQuery({
  name: 'crm.promo_code.get',
  input: zPromoCodeRef,
  access: ALL,
  handler: async (ctx, input): Promise<PromoCodeDetail> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.promoCodeId)
      .executeTakeFirst();
    if (!row) throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');

    const redRows = await ctx.trx
      .selectFrom('ludy_crm.promo_redemption as r')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .select([
        'r.id',
        'r.promo_code_id',
        'r.target_kind',
        'r.quote_id',
        'r.sales_order_id',
        'r.party_id',
        'p.name as party_name',
        'r.currency',
        'r.order_subtotal',
        'r.discount_amount',
        'r.status',
        'r.applied_at',
        'r.released_at',
        'r.release_reason',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.promo_code_id', '=', row.id)
      .orderBy('r.applied_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(50)
      .execute();

    const recentRedemptions: PromoRedemptionItem[] = redRows.map((r) => ({
      id: r.id,
      promoCodeId: r.promo_code_id,
      targetKind: r.target_kind as CrmPromoRedemptionTargetKind,
      quoteId: r.quote_id,
      salesOrderId: r.sales_order_id,
      partyId: r.party_id,
      partyName: r.party_name ?? null,
      currency: r.currency,
      orderSubtotal: money(r.order_subtotal).toFixed(),
      discountAmount: money(r.discount_amount).toFixed(),
      status: r.status as CrmPromoRedemptionStatus,
      appliedAt: iso(r.applied_at),
      releasedAt: isoOrNull(r.released_at),
      releaseReason: r.release_reason,
    }));

    return {
      ...toSummary(row),
      recentRedemptions,
    };
  },
});

export const promoCodePreview = defineQuery({
  name: 'crm.promo_code.preview',
  input: zPromoCodePreviewInput,
  access: ALL,
  handler: async (ctx, input): Promise<PromoCodePreviewResult> => {
    const sub = money(input.subtotal).toFixed();
    const promo = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', input.code)
      .executeTakeFirst();
    if (!promo) {
      const refPreview = await previewReferralCodeDiscount(ctx, {
        code: input.code,
        partyId: input.partyId,
        currency: input.currency,
        subtotal: sub,
        vatAmount: input.vatAmount ? money(input.vatAmount).toFixed() : '0',
      });
      if (refPreview) {
        return {
          valid: refPreview.valid,
          reason: refPreview.reason,
          promoCodeId: null,
          code: refPreview.code,
          name: refPreview.name,
          discountKind: refPreview.discountKind,
          discountValue: refPreview.discountValue,
          discountAmount: refPreview.discountAmount,
          netSubtotal: refPreview.netSubtotal,
        };
      }
      return {
        valid: false,
        reason: 'Không tìm thấy mã ưu đãi này',
        promoCodeId: null,
        code: null,
        name: null,
        discountKind: null,
        discountValue: null,
        discountAmount: '0',
        netSubtotal: sub,
      };
    }
    if (promo.restricted_party_id !== null) {
      let allowed = false;
      if (input.partyId) {
        const [allowedParty, callerParty] = await Promise.all([
          resolveCanonicalParty(ctx, promo.restricted_party_id),
          resolveCanonicalParty(ctx, input.partyId),
        ]);
        allowed = allowedParty.exists && callerParty.exists && allowedParty.canonicalId === callerParty.canonicalId;
      }
      if (!allowed) {
        return {
          valid: false,
          reason: 'Mã thưởng này chỉ áp dụng riêng cho khách hàng được tặng',
          promoCodeId: promo.id,
          code: promo.code,
          name: promo.name,
          discountKind: promo.discount_kind as CrmPromoDiscountKind,
          discountValue: money(promo.discount_value).toFixed(),
          discountAmount: '0',
          netSubtotal: sub,
        };
      }
    }
    const now = new Date();
    const [partyActiveUses, expiredQuoteHolds] = await Promise.all([
      input.partyId ? countPartyActiveUses(ctx, promo.id, input.partyId, now) : Promise.resolve(0),
      countExpiredQuoteHolds(ctx, promo.id, now),
    ]);
    const verdict = validatePromoRow(
      { ...promo, redemption_count: Math.max(0, promo.redemption_count - expiredQuoteHolds) },
      {
        subtotal: sub,
        vatAmount: input.vatAmount ? money(input.vatAmount).toFixed() : '0',
        currency: input.currency,
        partyActiveUses,
        now,
      },
    );
    if (!verdict.ok) {
      return {
        valid: false,
        reason: verdict.message,
        promoCodeId: promo.id,
        code: promo.code,
        name: promo.name,
        discountKind: promo.discount_kind as CrmPromoDiscountKind,
        discountValue: money(promo.discount_value).toFixed(),
        discountAmount: '0',
        netSubtotal: sub,
      };
    }
    return {
      valid: true,
      reason: null,
      promoCodeId: promo.id,
      code: promo.code,
      name: promo.name,
      discountKind: promo.discount_kind as CrmPromoDiscountKind,
      discountValue: money(promo.discount_value).toFixed(),
      discountAmount: verdict.computed.discountAmount,
      netSubtotal: verdict.computed.netSubtotal,
    };
  },
});

export interface PromoAiStatusResult {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  promo: PromoCodeSummary | null;
}

export const promoCodeAiStatus = defineQuery({
  name: 'crm.promo_code.ai_status',
  input: z.strictObject({ promoCodeId: zId.optional() }),
  access: EDITORS,
  handler: async (ctx, input): Promise<PromoAiStatusResult> => {
    const [gate, promoRow] = await Promise.all([
      readPromoAiGate(ctx),
      input.promoCodeId
        ? ctx.trx
            .selectFrom('ludy_crm.promo_code')
            .selectAll()
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.promoCodeId)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);
    if (input.promoCodeId && !promoRow) {
      throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi này');
    }
    return {
      aiStopped: gate.aiStopped,
      aiBudgetSpent: gate.aiBudgetSpent,
      promo: promoRow ? toSummary(promoRow) : null,
    };
  },
});

export const promoCodeCommands = [promoCodeCreate, promoCodeUpdate, promoCodeSetStatus];
export const promoCodeQueries = [promoCodeList, promoCodeGet, promoCodePreview, promoCodeAiStatus];
