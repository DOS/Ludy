// SPDX-License-Identifier: AGPL-3.0-only
// CRM quote VietQR payment transfer codes, deterministic bank-feed match proposals,
// and strictly human-only paid confirmation (Issue #6822).
// - AI/MCP/system actors NEVER mark a quote paid (enforced here AND by ludy_crm.quote_guard trigger).
// - Deterministic matching runs via Finance port `finance.bank.quote_payment_matches` (zero cross-schema SQL)
//   and works 100% with AI off.
// - Confirming paid updates quote payment state and timeline only; it never posts to Finance ledger (#61).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  QUOTE_PAYMENT_CODE_PATTERN,
  QUOTE_PAYMENT_CODE_PREFIX,
  vietnamDayOf,
  zQuoteConfirmPayment,
  zQuoteDismissPaymentProposal,
  zQuoteSyncPaymentMatches,
  type FinanceQuotePaymentMatchCandidate,
  type FinanceQuotePaymentMatchResult,
  type Quote,
  type QuotePaymentPaidSource,
  type QuoteSyncPaymentMatchesResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { accrueAffiliateCommissionInTrx } from './affiliates.ts';
import { loadQuote } from './quotes.ts';
import { evaluateAndIssueReferralRewardInTrx } from './referrals.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// 32 unambiguous uppercase alphanumeric characters (excludes I, O, 0, 1).
const PAYMENT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAYMENT_CODE_BODY_LENGTH = 8;
const PAYMENT_CODE_MAX_ATTEMPTS = 8;
const SYNC_QUOTES_MAX = 200;
const SYNC_PAGES_MAX = 5;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function randomQuotePaymentCode(): string {
  const bytes = randomBytes(PAYMENT_CODE_BODY_LENGTH);
  let body = '';
  for (let i = 0; i < PAYMENT_CODE_BODY_LENGTH; i += 1) {
    body += PAYMENT_CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return `${QUOTE_PAYMENT_CODE_PREFIX}${body}`;
}

// Allocates a unique `LDYQ[A-Z0-9]{8}` transfer code within the org for a VND quote being sent (#6822).
export async function allocateQuotePaymentCode(ctx: Pick<CommandContext, 'trx' | 'orgId'>): Promise<string> {
  for (let attempt = 0; attempt < PAYMENT_CODE_MAX_ATTEMPTS; attempt += 1) {
    const candidate = randomQuotePaymentCode();
    const taken = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('payment_code', '=', candidate)
      .executeTakeFirst();
    if (!taken) return candidate;
  }
  throw new DomainError('QUOTE_PAYMENT_CODE_EXHAUSTED', 503, 'Không thể cấp mã chuyển khoản duy nhất cho báo giá; hãy thử lại');
}

function netQuoteAmountDue(total: string, giftCardAppliedAmount: string | null | undefined): string {
  const raw = money(total).minus(money(giftCardAppliedAmount ?? '0'));
  return raw.lessThan(0) ? '0' : raw.toFixed();
}

function assertDirectHuman(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp !== undefined) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trực tiếp mới được xác nhận hoặc thay đổi trạng thái thanh toán báo giá');
  }
  return actor.userId;
}

// Deterministic bank-feed / payment-collection matcher for unpaid VND quotes (#6822).
// Callable by human editors (manual "Kiểm tra khớp sao kê" click) or system worker after bank-feed sync /
// payment-collection webhook; refuses AI agents and MCP grants. Always stages `proposed` ONLY, never `paid`.
export const quoteSyncPaymentMatches = defineCommand({
  name: 'crm.quote.sync_payment_matches',
  input: zQuoteSyncPaymentMatches,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<QuoteSyncPaymentMatchesResult> => {
    if (ctx.actor.type === 'agent' || (ctx.actor.type === 'user' && ctx.actor.mcp !== undefined)) {
      throw new DomainError('FORBIDDEN', 403, 'Tác tử AI không được chạy khớp thanh toán báo giá');
    }
    if (!ctx.installed('finance')) return { checked: 0, proposed: 0, proposedQuoteIds: [] };
    if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return { checked: 0, proposed: 0, proposedQuoteIds: [] };

    let checked = 0;
    const proposedQuoteIds: string[] = [];
    const maxPages = input.quoteId || input.referenceId ? 1 : SYNC_PAGES_MAX;
    let cursor: { sentAt: Date; id: string } | null = null;

    for (let page = 0; page < maxPages; page += 1) {
      let query = ctx.trx
        .selectFrom('ludy_crm.quote')
        .select(['id', 'status', 'issuer_entity_id', 'payment_code', 'total', 'gift_card_applied_amount', 'currency', 'sent_at'])
        .where('org_id', '=', ctx.orgId)
        .where('status', 'in', ['sent', 'accepted'])
        .where('currency', '=', 'VND')
        .where('payment_code', 'is not', null)
        .where('payment_status', '=', 'unpaid')
        .where('issuer_entity_id', 'is not', null)
        .where('sent_at', 'is not', null)
        .where(
          sql<boolean>`NOT (status = 'accepted' AND EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = ludy_crm.quote.org_id AND o.quote_id = ludy_crm.quote.id AND o.status = 'cancelled'))`,
        )
        .where(
          sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_crm.quote_payment_milestone qm WHERE qm.org_id = ludy_crm.quote.org_id AND qm.quote_id = ludy_crm.quote.id)`,
        );
      if (input.quoteId) query = query.where('id', '=', input.quoteId);
      if (input.referenceId) {
        const ref = input.referenceId.trim();
        const upperRef = ref.toUpperCase();
        if (UUID_RE.test(ref)) {
          query = query.where('id', '=', ref);
        } else if (QUOTE_PAYMENT_CODE_PATTERN.test(upperRef)) {
          query = query.where('payment_code', '=', upperRef);
        } else {
          break;
        }
      }
      if (cursor) {
        query = query.where(sql<boolean>`(sent_at, id) < (${cursor.sentAt}::timestamptz, ${cursor.id}::uuid)`);
      }

      const rows = await query.orderBy('sent_at', 'desc').orderBy('id', 'desc').limit(SYNC_QUOTES_MAX).execute();
      if (rows.length === 0) break;

      const acceptedQuoteIds = rows.filter((r) => r.status === 'accepted').map((r) => r.id);
      const linkedOrdersByQuote = new Map<string, { total: string; gift_card_applied_amount: string }>();
      if (acceptedQuoteIds.length > 0) {
        const orderRows = await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select(['quote_id', 'total', 'gift_card_applied_amount'])
          .where('org_id', '=', ctx.orgId)
          .where('quote_id', 'in', acceptedQuoteIds)
          .where('status', '<>', 'cancelled')
          .execute();
        for (const o of orderRows) {
          if (o.quote_id) {
            linkedOrdersByQuote.set(o.quote_id, {
              total: String(o.total),
              gift_card_applied_amount: String(o.gift_card_applied_amount),
            });
          }
        }
      }

      const candidates: FinanceQuotePaymentMatchCandidate[] = rows.flatMap((row) => {
        if (!row.issuer_entity_id || !row.payment_code || !row.sent_at) return [];
        const linkedOrder = linkedOrdersByQuote.get(row.id);
        const amountDue = linkedOrder
          ? netQuoteAmountDue(linkedOrder.total, linkedOrder.gift_card_applied_amount)
          : netQuoteAmountDue(row.total, row.gift_card_applied_amount);
        if (money(amountDue).lessThanOrEqualTo(0)) return [];
        return [
          {
            quoteId: row.id,
            issuerEntityId: row.issuer_entity_id,
            paymentCode: row.payment_code,
            total: amountDue,
            currency: 'VND' as const,
            sentOn: vietnamDayOf(row.sent_at),
          },
        ];
      });
      checked += candidates.length;

      if (candidates.length > 0) {
        const lookup = await ctx.query<FinanceQuotePaymentMatchResult>('finance.bank.quote_payment_matches', { quotes: candidates });
        if (lookup.status !== 'ok') break;

        for (const match of lookup.value.matches) {
          const locked = await ctx.trx
            .selectFrom('ludy_crm.quote')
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
            .where('id', '=', match.quoteId)
            .forUpdate()
            .executeTakeFirst();
          if (!locked) continue;
          if ((locked.status !== 'sent' && locked.status !== 'accepted') || locked.payment_status !== 'unpaid') continue;
          if (locked.currency !== 'VND' || locked.payment_code === null) continue;
          const lockedLinkedOrder =
            locked.status === 'accepted'
              ? await ctx.trx
                  .selectFrom('ludy_crm.sales_order')
                  .select(['total', 'gift_card_applied_amount'])
                  .where('org_id', '=', ctx.orgId)
                  .where('quote_id', '=', locked.id)
                  .where('status', '<>', 'cancelled')
                  .forUpdate()
                  .executeTakeFirst()
              : undefined;
          const lockedAmountDue = lockedLinkedOrder
            ? netQuoteAmountDue(lockedLinkedOrder.total, lockedLinkedOrder.gift_card_applied_amount)
            : netQuoteAmountDue(locked.total, locked.gift_card_applied_amount);
          if (money(lockedAmountDue).lessThanOrEqualTo(0) || !money(match.amount).equals(money(lockedAmountDue))) continue;
          // Automatic system syncs respect a person's dismissal of this exact credit reference;
          // an explicit human "Kiểm tra khớp sao kê" click can still re-propose it.
          if (
            ctx.actor.type === 'system' &&
            locked.payment_dismissed_source === match.source &&
            locked.payment_dismissed_ref_id === match.refId
          ) {
            continue;
          }

          // Ensure no other quote in the org already proposed or confirmed the exact same credit reference.
          const claimedByOther = await ctx.trx
            .selectFrom('ludy_crm.quote')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('id', '<>', locked.id)
            .where((eb) =>
              eb.or([
                eb.and([eb('payment_proposed_source', '=', match.source), eb('payment_proposed_ref_id', '=', match.refId)]),
                eb.and([eb('payment_paid_source', '=', match.source), eb('payment_paid_ref_id', '=', match.refId)]),
              ]),
            )
            .limit(1)
            .executeTakeFirst();
          if (claimedByOther) continue;

          await ctx.trx
            .updateTable('ludy_crm.quote')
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

          await ctx.activity('kernel.party', locked.party_id, 'quote.payment_proposed', 'Đề xuất đánh dấu báo giá đã thanh toán từ sao kê khớp mã');
          proposedQuoteIds.push(locked.id);
        }
      }

      if (rows.length < SYNC_QUOTES_MAX) break;
      const last = rows[rows.length - 1];
      if (!last?.sent_at) break;
      cursor = { sentAt: last.sent_at, id: last.id };
    }

    ctx.audit({ checked, proposed: proposedQuoteIds.length, quoteIds: proposedQuoteIds });
    return { checked, proposed: proposedQuoteIds.length, proposedQuoteIds };
  },
});

// Strictly human-only R2 confirmation of quote payment (#6822).
// Accepts either a matched bank-feed/collection proposal (`mode: 'confirm_proposal'`) or an explicit
// human manual mark (`mode: 'manual'`). Never posts to the Finance ledger (#61).
export const quoteConfirmPayment = defineCommand({
  name: 'crm.quote.confirm_payment',
  input: zQuoteConfirmPayment,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<Quote> => {
    const userId = assertDirectHuman(ctx.actor);
    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select([
        'id',
        'deal_id',
        'party_id',
        'status',
        'currency',
        'subtotal',
        'total',
        'gift_card_applied_amount',
        'version',
        'payment_status',
        'payment_proposed_source',
        'payment_proposed_ref_id',
        'payment_proposed_amount',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.quoteId)
      .forUpdate()
      .executeTakeFirst();
    if (!quote) throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá này');
    if (quote.status !== 'sent' && quote.status !== 'accepted') {
      throw new DomainError('QUOTE_PAYMENT_NOT_ALLOWED', 409, 'Chỉ xác nhận thanh toán cho báo giá đã gửi hoặc đã chấp nhận');
    }
    if (quote.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }
    if (quote.payment_status === 'paid') {
      throw new DomainError('QUOTE_ALREADY_PAID', 409, 'Báo giá này đã được xác nhận thanh toán');
    }
    const [hasQuoteMilestones, hasOrderMilestones] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.quote_payment_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', quote.id)
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.sales_order_payment_milestone as m')
        .innerJoin('ludy_crm.sales_order as o', (j) => j.onRef('o.org_id', '=', 'm.org_id').onRef('o.id', '=', 'm.order_id'))
        .select('m.id')
        .where('m.org_id', '=', ctx.orgId)
        .where('o.quote_id', '=', quote.id)
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (hasQuoteMilestones || hasOrderMilestones) {
      throw new DomainError(
        'ORDER_HAS_MILESTONES',
        409,
        'Báo giá này có lịch thanh toán theo đợt; hãy xác nhận thanh toán từng đợt trên đơn hàng',
      );
    }

    const linkedOrder =
      quote.status === 'accepted'
        ? await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select(['total', 'gift_card_applied_amount'])
            .where('org_id', '=', ctx.orgId)
            .where('quote_id', '=', quote.id)
            .where('status', '<>', 'cancelled')
            .forUpdate()
            .executeTakeFirst()
        : undefined;
    const amountDue = linkedOrder
      ? netQuoteAmountDue(linkedOrder.total, linkedOrder.gift_card_applied_amount)
      : netQuoteAmountDue(quote.total, quote.gift_card_applied_amount);
    let paidSource: QuotePaymentPaidSource;
    let paidRefId: string | null;
    if (input.mode === 'confirm_proposal') {
      if (
        quote.payment_status !== 'proposed' ||
        quote.payment_proposed_source === null ||
        quote.payment_proposed_amount === null ||
        money(amountDue).lessThanOrEqualTo(0) ||
        !money(quote.payment_proposed_amount).equals(money(amountDue))
      ) {
        throw new DomainError('QUOTE_PAYMENT_PROPOSAL_MISSING', 409, 'Báo giá này chưa có đề xuất khớp thanh toán hợp lệ');
      }
      paidSource = quote.payment_proposed_source;
      paidRefId = quote.payment_proposed_ref_id;
    } else {
      paidSource = 'manual';
      paidRefId = null;
    }

    const paidAmount = amountDue;
    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({
        payment_status: 'paid',
        payment_paid_at: ctx.now,
        payment_paid_by: userId,
        payment_paid_source: paidSource,
        payment_paid_ref_id: paidRefId,
        payment_paid_amount: paidAmount,
        version: quote.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();

    ctx.audit({
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      mode: input.mode,
      source: paidSource,
      refId: paidRefId,
    });
    await ctx.activity(
      'kernel.party',
      quote.party_id,
      'quote.payment_confirmed',
      paidSource === 'manual' ? 'Xác nhận thủ công đã thanh toán báo giá' : 'Xác nhận đề xuất đã thanh toán báo giá',
    );
    if (quote.status === 'accepted') {
      const linkedOrder = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['id', 'status', 'subtotal', 'currency'])
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', quote.id)
        .executeTakeFirst();
      if (linkedOrder?.status === 'confirmed') {
        await evaluateAndIssueReferralRewardInTrx(ctx, {
          sourceKind: 'sales_order',
          salesOrderId: linkedOrder.id,
          quoteId: quote.id,
          dealId: quote.deal_id,
          partyId: quote.party_id,
          amount: money(linkedOrder.subtotal).toFixed(),
          currency: linkedOrder.currency,
          userId,
        });
        await accrueAffiliateCommissionInTrx(ctx, { salesOrderId: linkedOrder.id, userId });
        await ctx.emit('crm.sales_order.paid', {
          order_id: linkedOrder.id,
          party_id: quote.party_id,
          value_amount: money(paidAmount).toFixed(),
          currency: linkedOrder.currency,
          paid_at: ctx.now.toISOString(),
        });
      }
    }
    return loadQuote(ctx, quote.id, ctx.now);
  },
});

// Strictly human-only dismissal of a staged payment proposal (`proposed -> unpaid`, #6822).
export const quoteDismissPaymentProposal = defineCommand({
  name: 'crm.quote.dismiss_payment_proposal',
  input: zQuoteDismissPaymentProposal,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<Quote> => {
    const userId = assertDirectHuman(ctx.actor);
    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['id', 'deal_id', 'party_id', 'status', 'version', 'payment_status', 'payment_proposed_source', 'payment_proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.quoteId)
      .forUpdate()
      .executeTakeFirst();
    if (!quote) throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá này');
    if (quote.status !== 'sent' && quote.status !== 'accepted') {
      throw new DomainError('QUOTE_PAYMENT_NOT_ALLOWED', 409, 'Chỉ xử lý đề xuất thanh toán trên báo giá đã gửi hoặc đã chấp nhận');
    }
    if (quote.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }
    if (quote.payment_status !== 'proposed') {
      throw new DomainError('QUOTE_PAYMENT_PROPOSAL_MISSING', 409, 'Báo giá này không có đề xuất thanh toán đang chờ xác nhận');
    }

    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({
        payment_status: 'unpaid',
        payment_proposed_at: null,
        payment_proposed_source: null,
        payment_proposed_ref_id: null,
        payment_proposed_amount: null,
        payment_dismissed_source: quote.payment_proposed_source,
        payment_dismissed_ref_id: quote.payment_proposed_ref_id,
        version: quote.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();

    ctx.audit({
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      dismissedRefId: quote.payment_proposed_ref_id,
    });
    return loadQuote(ctx, quote.id, ctx.now);
  },
});

export const quotePaymentCommands = [quoteSyncPaymentMatches, quoteConfirmPayment, quoteDismissPaymentProposal];
