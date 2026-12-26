// SPDX-License-Identifier: AGPL-3.0-only
// Split-milestone and deposit VietQR payment schedules for Quotes and Sales Orders (#12627, Wave H1).
// - Optional 2..4 payment tranches on draft quotes and confirmed/pending sales orders (default off: 0 rows).
// - Every amount is validated with decimal.js (@ludy/l10n-vn) and stored as NUMERIC(20,4); a DEFERRABLE
//   INITIALLY DEFERRED DB constraint trigger enforces count in 2..4, contiguous positions 1..N, and sum === total.
// - Marking a milestone paid or waived and dismissing a bank-feed proposal are strictly human-only
//   (refused for AI agents, MCP grants, and system workers both here and in DB row triggers).
// - Marking milestones paid never auto-posts to the Finance ledger (#61).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  CURRENCY_MINOR_UNITS,
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  MILESTONE_MAX_COUNT,
  MILESTONE_MIN_COUNT,
  MILESTONE_PAYMENT_CODE_PATTERN,
  vietnamToday,
  zEngageWakeOffsetInput,
  zEngageWakeOrderMilestones,
  zMcpOrderMilestonesQuery,
  zMcpOrderMilestonesResult,
  zQuoteSetMilestones,
  zSalesOrderDismissMilestoneProposal,
  zSalesOrderMarkMilestonePaid,
  zSalesOrderSetMilestones,
  zSalesOrderWaiveMilestone,
  type EngageWakeOrderMilestones,
  type McpOrderMilestonesResult,
  type MilestoneDueKind,
  type MilestoneProposedSource,
  type MilestoneStatus,
  type MilestoneSummary,
  type Quote,
  type QuotePaymentMilestone,
  type QuotePaymentMilestoneInput,
  type SalesOrder,
  type SalesOrderPaymentMilestone,
  type SalesOrderPaymentMilestoneInput,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, requireMcpGrant, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { accrueAffiliateCommissionInTrx } from './affiliates.ts';
import { loadQuote } from './quotes.ts';
import { evaluateAndIssueReferralRewardInTrx } from './referrals.ts';
import { loadOrder, orderNotFound } from './sales-orders.ts';

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const DUE_SOON_WINDOW_DAYS = 2;
const MILESTONE_PAYMENT_CODE_PREFIX = 'LDYM' as const;
// 32 unambiguous uppercase alphanumeric characters (excludes I, O, 0, 1).
const PAYMENT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAYMENT_CODE_BODY_LENGTH = 8;
const PAYMENT_CODE_MAX_ATTEMPTS = 10;

type Reader = Pick<QueryContext, 'trx' | 'orgId'>;
type Writer = Pick<CommandContext, 'trx' | 'orgId'>;

const iso = (value: Date | string): string => new Date(value).toISOString();
const day = (value: Date | string): string => (typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10));

export function addIsoDays(isoDate: string, days: number): string {
  const baseMs = Date.parse(`${isoDate}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return isoDate;
  return new Date(baseMs + days * DAY_MS).toISOString().slice(0, 10);
}

export function resolveQuoteMilestoneDueDate(
  dueKind: MilestoneDueKind,
  dueDays: number | null,
  fixedDueDate: string | null,
  orderDate: string,
): string | null {
  if (dueKind === 'on_acceptance') return orderDate;
  if (dueKind === 'days_after_order') return addIsoDays(orderDate, dueDays ?? 0);
  return fixedDueDate;
}

export function randomMilestonePaymentCode(): string {
  const bytes = randomBytes(PAYMENT_CODE_BODY_LENGTH);
  let body = '';
  for (let i = 0; i < PAYMENT_CODE_BODY_LENGTH; i += 1) {
    body += PAYMENT_CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return `${MILESTONE_PAYMENT_CODE_PREFIX}${body}`;
}

// Allocates a unique LDYM[A-Z0-9]{8} code unused across both quote and order milestones in this org.
export async function allocateMilestonePaymentCode(ctx: Writer): Promise<string> {
  for (let attempt = 0; attempt < PAYMENT_CODE_MAX_ATTEMPTS; attempt += 1) {
    const candidate = randomMilestonePaymentCode();
    const [inQuote, inOrder] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.quote_payment_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('payment_code', '=', candidate)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.sales_order_payment_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('payment_code', '=', candidate)
        .executeTakeFirst(),
    ]);
    if (!inQuote && !inOrder) return candidate;
  }
  throw new DomainError(
    'MILESTONE_PAYMENT_CODE_EXHAUSTED',
    503,
    'Không thể cấp mã chuyển khoản duy nhất cho đợt thanh toán; hãy thử lại',
  );
}

function assertDirectHuman(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp !== undefined) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ người dùng trực tiếp mới được xác nhận hoặc thay đổi trạng thái đợt thanh toán',
    );
  }
  return actor.userId;
}

function userEditorOf(actor: CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới được chỉnh sửa lịch thanh toán theo đợt');
  }
  return actor.userId;
}

function minorUnitsOf(currency: string): number {
  return CURRENCY_MINOR_UNITS[currency] ?? 0;
}

function normalizeAndValidateMilestoneAmounts(
  items: readonly { amount: string; percent?: string | null | undefined }[],
  expectedTotal: string,
  currency: string,
): { amounts: string[]; percents: (string | null)[] } {
  if (items.length < MILESTONE_MIN_COUNT || items.length > MILESTONE_MAX_COUNT) {
    throw new DomainError(
      'MILESTONE_COUNT_INVALID',
      422,
      `Lịch thanh toán chia đợt cần từ ${MILESTONE_MIN_COUNT} đến ${MILESTONE_MAX_COUNT} đợt`,
    );
  }
  const totalDec = money(expectedTotal);
  if (totalDec.lessThanOrEqualTo(0)) {
    throw new DomainError('MILESTONE_TOTAL_ZERO', 422, 'Cần có tổng tiền lớn hơn 0 trước khi chia đợt thanh toán');
  }
  const scale = minorUnitsOf(currency);
  let sum = money('0');
  const amounts: string[] = [];
  const percents: (string | null)[] = [];

  for (const item of items) {
    const amt = money(item.amount);
    if (amt.lessThanOrEqualTo(0)) {
      throw new DomainError('MILESTONE_AMOUNT_INVALID', 422, 'Số tiền mỗi đợt thanh toán phải lớn hơn 0');
    }
    if (!amt.equals(amt.toDecimalPlaces(scale))) {
      throw new DomainError(
        'MILESTONE_AMOUNT_SCALE',
        422,
        scale === 0 ? 'Số tiền VND phải là số nguyên, không có phần thập phân' : `Số tiền vượt quá ${scale} chữ số thập phân`,
      );
    }
    sum = sum.plus(amt);
    amounts.push(amt.toFixed());

    if (item.percent !== undefined && item.percent !== null) {
      const pct = money(item.percent);
      if (pct.lessThanOrEqualTo(0) || pct.greaterThan(100)) {
        throw new DomainError('MILESTONE_PERCENT_INVALID', 422, 'Tỷ lệ phần trăm mỗi đợt phải lớn hơn 0 và không quá 100');
      }
      percents.push(pct.toFixed());
    } else {
      percents.push(null);
    }
  }

  if (!sum.equals(totalDec)) {
    throw new DomainError(
      'MILESTONE_SUM_MISMATCH',
      422,
      'Tổng số tiền các đợt thanh toán phải khớp chính xác 100% với tổng giá trị',
    );
  }
  return { amounts, percents };
}

// Proportionally rescales existing milestone amounts to a new total using decimal.js, assigning any rounding
// remainder to the final tranche so the sum strictly equals newTotal. Returns null if newTotal <= 0 or if
// any tranche would become <= 0 after rounding.
export function rescaleMilestoneAmounts(
  existing: readonly { amount: string; percent: string | null }[],
  newTotal: string,
  currency: string,
): string[] | null {
  if (existing.length < MILESTONE_MIN_COUNT || existing.length > MILESTONE_MAX_COUNT) return null;
  const target = money(newTotal);
  if (target.lessThanOrEqualTo(0)) return null;

  const scale = minorUnitsOf(currency);
  let oldSum = money('0');
  for (const m of existing) {
    oldSum = oldSum.plus(money(m.amount));
  }
  if (oldSum.equals(target) && existing.every((m) => money(m.amount).decimalPlaces() <= scale)) {
    return existing.map((m) => money(m.amount).toFixed());
  }
  if (oldSum.lessThanOrEqualTo(0)) return null;

  // Prefer explicit percents when they sum to 100; otherwise scale by existing amount ratios.
  const allHavePercents = existing.every((m) => m.percent !== null);
  let percentSum = money('0');
  if (allHavePercents) {
    for (const m of existing) {
      percentSum = percentSum.plus(money(m.percent!));
    }
  }
  const usePercents = allHavePercents && percentSum.equals(money('100'));

  const result: string[] = [];
  let running = money('0');
  for (let i = 0; i < existing.length - 1; i += 1) {
    const item = existing[i]!;
    const raw = usePercents
      ? target.times(money(item.percent!)).dividedBy(100)
      : target.times(money(item.amount)).dividedBy(oldSum);
    const rounded = raw.toDecimalPlaces(scale);
    if (rounded.lessThanOrEqualTo(0)) return null;
    running = running.plus(rounded);
    result.push(rounded.toFixed());
  }
  const remainder = target.minus(running).toDecimalPlaces(scale);
  if (remainder.lessThanOrEqualTo(0)) return null;
  result.push(remainder.toFixed());
  return result;
}

export function computeMilestoneSummary(
  rows: readonly {
    position: number;
    amount: string;
    dueDate: string | null;
    status: MilestoneStatus;
  }[],
  todayVn: string = vietnamToday(new Date()),
): MilestoneSummary | null {
  if (rows.length === 0) return null;
  let paidCount = 0;
  let waivedCount = 0;
  let pendingCount = 0;
  let overdueCount = 0;
  let paidAmount = money('0');
  let waivedAmount = money('0');
  let remainingAmount = money('0');
  let nextUnpaidPosition: number | null = null;

  for (const row of rows) {
    const amt = money(row.amount);
    if (row.status === 'paid') {
      paidCount += 1;
      paidAmount = paidAmount.plus(amt);
    } else if (row.status === 'waived') {
      waivedCount += 1;
      waivedAmount = waivedAmount.plus(amt);
    } else {
      pendingCount += 1;
      remainingAmount = remainingAmount.plus(amt);
      if (nextUnpaidPosition === null) nextUnpaidPosition = row.position;
      if (row.dueDate !== null && row.dueDate < todayVn) {
        overdueCount += 1;
      }
    }
  }

  return {
    count: rows.length,
    paidCount,
    waivedCount,
    pendingCount,
    paidAmount: paidAmount.toFixed(),
    waivedAmount: waivedAmount.toFixed(),
    remainingAmount: remainingAmount.toFixed(),
    nextUnpaidPosition,
    overdueCount,
    depositPending: rows[0]?.status === 'pending',
  };
}

export async function loadQuoteMilestones(ctx: Reader, quoteId: string): Promise<QuotePaymentMilestone[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.quote_payment_milestone')
    .select(['id', 'position', 'label', 'percent', 'amount', 'due_kind', 'due_days', 'due_date', 'payment_code'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quoteId)
    .orderBy('position', 'asc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    position: r.position,
    label: r.label,
    percent: r.percent === null ? null : money(r.percent).toFixed(),
    amount: money(r.amount).toFixed(),
    dueKind: r.due_kind as MilestoneDueKind,
    dueDays: r.due_days,
    dueDate: r.due_date === null ? null : day(r.due_date),
    paymentCode: r.payment_code,
  }));
}

export async function loadOrderMilestones(ctx: Reader, orderId: string): Promise<SalesOrderPaymentMilestone[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.sales_order_payment_milestone')
    .select([
      'id',
      'position',
      'label',
      'percent',
      'amount',
      'due_date',
      'payment_code',
      'status',
      'proposed_source',
      'proposed_ref_id',
      'proposed_amount',
      'proposed_at',
      'paid_at',
      'paid_by',
      'paid_note',
      'waived_at',
      'waived_by',
      'waived_note',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', '=', orderId)
    .orderBy('position', 'asc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    position: r.position,
    label: r.label,
    percent: r.percent === null ? null : money(r.percent).toFixed(),
    amount: money(r.amount).toFixed(),
    dueDate: r.due_date === null ? null : day(r.due_date),
    paymentCode: r.payment_code,
    status: r.status as MilestoneStatus,
    proposedSource: (r.proposed_source as MilestoneProposedSource | null) ?? null,
    proposedRefId: r.proposed_ref_id,
    proposedAmount: r.proposed_amount === null ? null : money(r.proposed_amount).toFixed(),
    proposedAt: r.proposed_at === null ? null : iso(r.proposed_at),
    paidAt: r.paid_at === null ? null : iso(r.paid_at),
    paidBy: r.paid_by,
    paidNote: r.paid_note,
    waivedAt: r.waived_at === null ? null : iso(r.waived_at),
    waivedBy: r.waived_by,
    waivedNote: r.waived_note,
  }));
}

export async function loadOrderMilestoneSummariesMap(
  ctx: Reader,
  orderIds: readonly string[],
  todayVn: string = vietnamToday(new Date()),
): Promise<Map<string, MilestoneSummary>> {
  const out = new Map<string, MilestoneSummary>();
  if (orderIds.length === 0) return out;
  const rows = await ctx.trx
    .selectFrom('ludy_crm.sales_order_payment_milestone')
    .select(['order_id', 'position', 'amount', 'due_date', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('order_id', 'in', [...orderIds])
    .orderBy('order_id', 'asc')
    .orderBy('position', 'asc')
    .execute();
  const byOrder = new Map<
    string,
    { position: number; amount: string; dueDate: string | null; status: MilestoneStatus }[]
  >();
  for (const r of rows) {
    const item = {
      position: r.position,
      amount: money(r.amount).toFixed(),
      dueDate: r.due_date === null ? null : day(r.due_date),
      status: r.status as MilestoneStatus,
    };
    const list = byOrder.get(r.order_id);
    if (list) list.push(item);
    else byOrder.set(r.order_id, [item]);
  }
  for (const [oid, list] of byOrder.entries()) {
    const summary = computeMilestoneSummary(list, todayVn);
    if (summary) out.set(oid, summary);
  }
  return out;
}

// Rescales or clears milestones on a draft quote whenever its total or currency changes (save / apply_promo / remove_promo).
export async function syncDraftQuoteMilestonesInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  quoteId: string,
  newTotal: string,
  currency: string,
): Promise<void> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.quote_payment_milestone')
    .select(['id', 'position', 'percent', 'amount', 'payment_code'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quoteId)
    .orderBy('position', 'asc')
    .execute();
  if (existing.length === 0) return;

  const rescaled = rescaleMilestoneAmounts(
    existing.map((m) => ({
      amount: money(m.amount).toFixed(),
      percent: m.percent === null ? null : money(m.percent).toFixed(),
    })),
    newTotal,
    currency,
  );
  if (!rescaled) {
    await ctx.trx
      .deleteFrom('ludy_crm.quote_payment_milestone')
      .where('org_id', '=', ctx.orgId)
      .where('quote_id', '=', quoteId)
      .execute();
    return;
  }

  for (let i = 0; i < existing.length; i += 1) {
    const row = existing[i]!;
    const nextAmount = rescaled[i]!;
    const nextCode =
      currency === 'VND' ? (row.payment_code ?? (await allocateMilestonePaymentCode(ctx))) : null;
    if (money(row.amount).equals(money(nextAmount)) && row.payment_code === nextCode) continue;
    await ctx.trx
      .updateTable('ludy_crm.quote_payment_milestone')
      .set({
        amount: nextAmount,
        payment_code: nextCode,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
  }
}

// Ensures every milestone on a quote has an LDYM payment_code when sending a VND quote (and null for non-VND).
export async function ensureQuoteMilestonePaymentCodesInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  quoteId: string,
  currency: string,
): Promise<void> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.quote_payment_milestone')
    .select(['id', 'payment_code'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', quoteId)
    .orderBy('position', 'asc')
    .execute();
  if (existing.length === 0) return;
  for (const row of existing) {
    const nextCode =
      currency === 'VND' ? (row.payment_code ?? (await allocateMilestonePaymentCode(ctx))) : null;
    if (row.payment_code === nextCode) continue;
    await ctx.trx
      .updateTable('ludy_crm.quote_payment_milestone')
      .set({ payment_code: nextCode, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
  }
}

// Clones milestones from a revised quote into the new revision draft with fresh LDYM codes.
export async function cloneQuoteMilestonesToQuoteInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  sourceQuoteId: string,
  targetQuoteId: string,
  targetTotal: string,
  currency: string,
): Promise<void> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.quote_payment_milestone')
    .select(['position', 'label', 'percent', 'amount', 'due_kind', 'due_days', 'due_date'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', sourceQuoteId)
    .orderBy('position', 'asc')
    .execute();
  if (existing.length === 0) return;

  const rescaled = rescaleMilestoneAmounts(
    existing.map((m) => ({
      amount: money(m.amount).toFixed(),
      percent: m.percent === null ? null : money(m.percent).toFixed(),
    })),
    targetTotal,
    currency,
  );
  if (!rescaled) return;

  const values = [];
  for (let i = 0; i < existing.length; i += 1) {
    const m = existing[i]!;
    const paymentCode = currency === 'VND' ? await allocateMilestonePaymentCode(ctx) : null;
    values.push({
      org_id: ctx.orgId,
      quote_id: targetQuoteId,
      position: m.position,
      label: m.label,
      percent: m.percent,
      amount: rescaled[i]!,
      due_kind: m.due_kind,
      due_days: m.due_days,
      due_date: m.due_date,
      payment_code: paymentCode,
      created_at: ctx.now,
      updated_at: ctx.now,
    });
  }
  await ctx.trx.insertInto('ludy_crm.quote_payment_milestone').values(values).execute();
}

// Copies quote payment milestones onto a newly created Sales Order (on both manual accept and public self-accept).
// Reuses quote LDYM codes when VND and unoccupied on orders so early customer deposit transfers match automatically.
export async function copyQuoteMilestonesToOrderInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    quoteId: string;
    orderId: string;
    orderTotal: string;
    orderDate: string;
    currency: string;
  },
): Promise<number> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.quote_payment_milestone')
    .select(['position', 'label', 'percent', 'amount', 'due_kind', 'due_days', 'due_date', 'payment_code'])
    .where('org_id', '=', ctx.orgId)
    .where('quote_id', '=', params.quoteId)
    .orderBy('position', 'asc')
    .execute();
  if (existing.length === 0) return 0;

  const rescaled = rescaleMilestoneAmounts(
    existing.map((m) => ({
      amount: money(m.amount).toFixed(),
      percent: m.percent === null ? null : money(m.percent).toFixed(),
    })),
    params.orderTotal,
    params.currency,
  );
  if (!rescaled) return 0;

  const values = [];
  for (let i = 0; i < existing.length; i += 1) {
    const m = existing[i]!;
    let paymentCode: string | null = null;
    if (params.currency === 'VND') {
      if (m.payment_code && MILESTONE_PAYMENT_CODE_PATTERN.test(m.payment_code)) {
        const alreadyOnOrder = await ctx.trx
          .selectFrom('ludy_crm.sales_order_payment_milestone')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('payment_code', '=', m.payment_code)
          .executeTakeFirst();
        paymentCode = alreadyOnOrder ? await allocateMilestonePaymentCode(ctx) : m.payment_code;
      } else {
        paymentCode = await allocateMilestonePaymentCode(ctx);
      }
    }
    const dueDate = resolveQuoteMilestoneDueDate(
      m.due_kind as MilestoneDueKind,
      m.due_days,
      m.due_date === null ? null : day(m.due_date),
      params.orderDate,
    );
    values.push({
      org_id: ctx.orgId,
      order_id: params.orderId,
      position: m.position,
      label: m.label,
      percent: m.percent,
      amount: rescaled[i]!,
      due_date: dueDate,
      payment_code: paymentCode,
      status: 'pending' as const,
      created_at: ctx.now,
      updated_at: ctx.now,
    });
  }
  await ctx.trx.insertInto('ludy_crm.sales_order_payment_milestone').values(values).execute();
  return values.length;
}

// Inserts validated payment milestones on a direct Sales Order (`crm.sales_order.create_direct`).
export async function insertDirectOrderMilestonesInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    orderId: string;
    orderTotal: string;
    currency: string;
    milestones: readonly SalesOrderPaymentMilestoneInput[];
  },
): Promise<number> {
  if (params.milestones.length === 0) return 0;
  const { amounts, percents } = normalizeAndValidateMilestoneAmounts(
    params.milestones,
    params.orderTotal,
    params.currency,
  );
  const values = [];
  for (let i = 0; i < params.milestones.length; i += 1) {
    const m = params.milestones[i]!;
    const paymentCode = params.currency === 'VND' ? await allocateMilestonePaymentCode(ctx) : null;
    values.push({
      org_id: ctx.orgId,
      order_id: params.orderId,
      position: i + 1,
      label: m.label.trim(),
      percent: percents[i]!,
      amount: amounts[i]!,
      due_date: m.dueDate ?? null,
      payment_code: paymentCode,
      status: 'pending' as const,
      created_at: ctx.now,
      updated_at: ctx.now,
    });
  }
  await ctx.trx.insertInto('ludy_crm.sales_order_payment_milestone').values(values).execute();
  return values.length;
}

// ---------------------------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------------------------

export const quoteSetMilestones = defineCommand({
  name: 'crm.quote.set_milestones',
  input: zQuoteSetMilestones,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<Quote> => {
    const userId = userEditorOf(ctx.actor);
    const quote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['id', 'deal_id', 'party_id', 'status', 'currency', 'total', 'version', 'gift_card_id', 'gift_card_applied_amount'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.quoteId)
      .forUpdate()
      .executeTakeFirst();
    if (!quote) throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá này');
    if (quote.status !== 'draft') {
      throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Chỉ chỉnh sửa lịch thanh toán theo đợt trên báo giá nháp');
    }
    if (quote.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
    }
    if (input.milestones.length > 0 && (quote.gift_card_id !== null || money(quote.gift_card_applied_amount).gt(0))) {
      throw new DomainError(
        'MILESTONE_GIFT_CARD_CONFLICT',
        409,
        'Báo giá đã áp dụng thẻ quà tặng nên chưa hỗ trợ tạo lịch thanh toán theo đợt',
      );
    }

    if (input.milestones.length === 0) {
      await ctx.trx
        .deleteFrom('ludy_crm.quote_payment_milestone')
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', quote.id)
        .execute();
    } else {
      const { amounts, percents } = normalizeAndValidateMilestoneAmounts(
        input.milestones,
        money(quote.total).toFixed(),
        quote.currency,
      );
      await ctx.trx
        .deleteFrom('ludy_crm.quote_payment_milestone')
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', quote.id)
        .execute();
      const values = [];
      for (let i = 0; i < input.milestones.length; i += 1) {
        const m: QuotePaymentMilestoneInput = input.milestones[i]!;
        const paymentCode = quote.currency === 'VND' ? await allocateMilestonePaymentCode(ctx) : null;
        values.push({
          org_id: ctx.orgId,
          quote_id: quote.id,
          position: i + 1,
          label: m.label.trim(),
          percent: percents[i]!,
          amount: amounts[i]!,
          due_kind: m.dueKind,
          due_days: m.dueKind === 'days_after_order' ? (m.dueDays ?? 0) : null,
          due_date: m.dueKind === 'fixed_date' ? (m.dueDate ?? null) : null,
          payment_code: paymentCode,
          created_at: ctx.now,
          updated_at: ctx.now,
        });
      }
      await ctx.trx.insertInto('ludy_crm.quote_payment_milestone').values(values).execute();
    }

    await ctx.trx
      .updateTable('ludy_crm.quote')
      .set({ version: quote.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.id)
      .execute();

    ctx.audit({
      quoteId: quote.id,
      dealId: quote.deal_id,
      partyId: quote.party_id,
      milestoneCount: input.milestones.length,
    });
    return loadQuote(ctx, quote.id, ctx.now);
  },
});

export const salesOrderSetMilestones = defineCommand({
  name: 'crm.sales_order.set_milestones',
  input: zSalesOrderSetMilestones,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = userEditorOf(ctx.actor);
    const orderRef = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'quote_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!orderRef) throw orderNotFound();

    // Lock linked quote before sales_order to match quoteConfirmPayment / quoteSyncPaymentMatches lock order
    // and prevent AB-BA deadlocks while serializing milestone edits against quote payment transitions.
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
      .select(['id', 'deal_id', 'party_id', 'quote_id', 'status', 'currency', 'total', 'payment_status', 'version', 'gift_card_id', 'gift_card_applied_amount'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed' && order.status !== 'pending_confirmation') {
      throw new DomainError('ORDER_CANCELLED', 409, 'Không thể chỉnh sửa lịch thanh toán cho đơn hàng đã hủy');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác sửa; hãy tải lại để xem bản mới');
    }
    if (order.payment_status !== 'unpaid') {
      throw new DomainError(
        'MILESTONE_SCHEDULE_LOCKED',
        409,
        'Đơn hàng đã có thanh toán hoặc đề xuất thanh toán nên không thể thay đổi lịch chia đợt',
      );
    }
    if (order.quote_id !== null && (!linkedQuote || linkedQuote.id !== order.quote_id || linkedQuote.payment_status !== 'unpaid')) {
      throw new DomainError(
        'MILESTONE_SCHEDULE_LOCKED',
        409,
        'Báo giá liên kết đã có thanh toán hoặc đề xuất thanh toán nên không thể thay đổi lịch chia đợt',
      );
    }
    if (input.milestones.length > 0 && (order.gift_card_id !== null || money(order.gift_card_applied_amount).gt(0))) {
      throw new DomainError(
        'MILESTONE_GIFT_CARD_CONFLICT',
        409,
        'Đơn hàng đã áp dụng thẻ quà tặng nên chưa hỗ trợ tạo lịch thanh toán theo đợt',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_crm.sales_order_payment_milestone')
      .select(['id', 'status', 'proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .forUpdate()
      .execute();
    if (existing.some((m) => m.status !== 'pending' || m.proposed_ref_id !== null)) {
      throw new DomainError(
        'MILESTONE_SCHEDULE_LOCKED',
        409,
        'Đã có đợt thanh toán được xác nhận, miễn trừ hoặc có đề xuất khớp sao kê nên không thể sửa lịch chia đợt',
      );
    }

    const { rows: collRows } = await sql<{ collected: boolean | null }>`
      SELECT ludy_crm.sales_order_has_collection(${ctx.orgId}::uuid, ${order.id}::uuid) AS collected`.execute(ctx.trx);
    const collected = collRows[0]?.collected ?? null;
    if (collected === null) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Bạn không có quyền xem khoản thu của pháp nhân bán đơn hàng này nên không thể sửa lịch chia đợt',
      );
    }
    if (collected !== false) {
      throw new DomainError(
        'ORDER_PAYMENT_PROPOSED',
        409,
        'Đơn hàng đã ghi nhận khoản thu một phần từ cổng thanh toán nên không thể sửa lịch chia đợt',
      );
    }

    if (input.milestones.length === 0) {
      await ctx.trx
        .deleteFrom('ludy_crm.sales_order_payment_milestone')
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', order.id)
        .execute();
    } else {
      const { amounts, percents } = normalizeAndValidateMilestoneAmounts(
        input.milestones,
        money(order.total).toFixed(),
        order.currency,
      );
      await ctx.trx
        .deleteFrom('ludy_crm.sales_order_payment_milestone')
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', order.id)
        .execute();
      const values = [];
      for (let i = 0; i < input.milestones.length; i += 1) {
        const m = input.milestones[i]!;
        const paymentCode = order.currency === 'VND' ? await allocateMilestonePaymentCode(ctx) : null;
        values.push({
          org_id: ctx.orgId,
          order_id: order.id,
          position: i + 1,
          label: m.label.trim(),
          percent: percents[i]!,
          amount: amounts[i]!,
          due_date: m.dueDate ?? null,
          payment_code: paymentCode,
          status: 'pending' as const,
          created_at: ctx.now,
          updated_at: ctx.now,
        });
      }
      await ctx.trx.insertInto('ludy_crm.sales_order_payment_milestone').values(values).execute();
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({ version: order.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      milestoneCount: input.milestones.length,
    });
    return loadOrder(ctx, order.id);
  },
});

// Strictly human-only R2 confirmation of a single payment milestone (#12627).
// Never auto-posts to Finance ledger. Auto-marks sales_order.payment_status = 'paid' only when ALL milestones are 'paid'.
export const salesOrderMarkMilestonePaid = defineCommand({
  name: 'crm.sales_order.mark_milestone_paid',
  input: zSalesOrderMarkMilestonePaid,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = assertDirectHuman(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'deal_id', 'party_id', 'quote_id', 'status', 'currency', 'subtotal', 'total', 'payment_status', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Chỉ xác nhận đợt thanh toán cho đơn hàng đang xác nhận');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }

    const milestones = await ctx.trx
      .selectFrom('ludy_crm.sales_order_payment_milestone')
      .select(['id', 'position', 'status', 'proposed_source', 'proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .orderBy('position', 'asc')
      .forUpdate()
      .execute();

    const target = milestones.find((m) => m.id === input.milestoneId);
    if (!target) {
      throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy đợt thanh toán này trên đơn hàng');
    }
    if (target.status !== 'pending') {
      throw new DomainError('MILESTONE_ALREADY_SETTLED', 409, 'Đợt thanh toán này đã được xử lý trước đó');
    }

    const paidNote = input.note?.trim() || null;
    await ctx.trx
      .updateTable('ludy_crm.sales_order_payment_milestone')
      .set({
        status: 'paid',
        paid_at: ctx.now,
        paid_by: userId,
        paid_note: paidNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', target.id)
      .execute();

    const allPaid = milestones.every((m) => m.id === target.id || m.status === 'paid');
    if (allPaid && order.payment_status !== 'paid') {
      await ctx.trx
        .updateTable('ludy_crm.sales_order')
        .set({
          payment_status: 'paid',
          payment_paid_at: ctx.now,
          payment_paid_by: userId,
          payment_paid_source: 'manual',
          payment_paid_ref_id: null,
          payment_paid_amount: money(order.total).toFixed(),
          version: order.version + 1,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', order.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_crm.sales_order')
        .set({ version: order.version + 1, updated_by: userId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', order.id)
        .execute();
    }

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      milestoneId: target.id,
      position: target.position,
      hadProposal: target.proposed_ref_id !== null,
      allPaid,
    });
    await ctx.activity(
      'kernel.party',
      order.party_id,
      'order.milestone_paid',
      allPaid ? 'Xác nhận đã thu đủ tất cả các đợt thanh toán của đơn hàng' : `Xác nhận đã thu đợt thanh toán ${target.position}`,
    );

    if (allPaid && order.payment_status !== 'paid') {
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
        value_amount: money(order.total).toFixed(),
        currency: order.currency,
        paid_at: ctx.now.toISOString(),
      });
    }

    return loadOrder(ctx, order.id);
  },
});

// Strictly human-only R2 waiving of a pending payment milestone (#12627).
export const salesOrderWaiveMilestone = defineCommand({
  name: 'crm.sales_order.waive_milestone',
  input: zSalesOrderWaiveMilestone,
  risk: 'R2',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = assertDirectHuman(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'deal_id', 'party_id', 'status', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw orderNotFound();
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_PAYMENT_NOT_ALLOWED', 409, 'Chỉ miễn trừ đợt thanh toán cho đơn hàng đang xác nhận');
    }
    if (order.version !== input.version) {
      throw new DomainError('STALE_VERSION', 409, 'Đơn hàng này vừa được người khác cập nhật; hãy tải lại để xem bản mới');
    }

    const target = await ctx.trx
      .selectFrom('ludy_crm.sales_order_payment_milestone')
      .select(['id', 'position', 'status', 'proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst();
    if (!target) {
      throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy đợt thanh toán này trên đơn hàng');
    }
    if (target.status !== 'pending') {
      throw new DomainError('MILESTONE_ALREADY_SETTLED', 409, 'Đợt thanh toán này đã được xử lý trước đó');
    }
    if (target.proposed_ref_id !== null) {
      throw new DomainError(
        'MILESTONE_PROPOSAL_PENDING',
        409,
        'Đợt thanh toán này đang có đề xuất khớp sao kê ngân hàng; hãy xác nhận hoặc bỏ qua đề xuất trước khi miễn trừ',
      );
    }

    const waivedNote = input.note?.trim() || null;
    await ctx.trx
      .updateTable('ludy_crm.sales_order_payment_milestone')
      .set({
        status: 'waived',
        waived_at: ctx.now,
        waived_by: userId,
        waived_note: waivedNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', target.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({ version: order.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      milestoneId: target.id,
      position: target.position,
    });
    await ctx.activity('kernel.party', order.party_id, 'order.milestone_waived', `Miễn trừ đợt thanh toán ${target.position}`);
    return loadOrder(ctx, order.id);
  },
});

// Strictly human-only dismissal of a bank-feed match proposal on a payment milestone (#12627).
export const salesOrderDismissMilestoneProposal = defineCommand({
  name: 'crm.sales_order.dismiss_milestone_proposal',
  input: zSalesOrderDismissMilestoneProposal,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.orderId }),
  handler: async (ctx, input): Promise<SalesOrder> => {
    const userId = assertDirectHuman(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'deal_id', 'party_id', 'status', 'version'])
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

    const target = await ctx.trx
      .selectFrom('ludy_crm.sales_order_payment_milestone')
      .select(['id', 'position', 'status', 'proposed_source', 'proposed_ref_id'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst();
    if (!target) {
      throw new DomainError('ORDER_MILESTONE_NOT_FOUND', 404, 'Không tìm thấy đợt thanh toán này trên đơn hàng');
    }
    if (target.status !== 'pending' || target.proposed_ref_id === null) {
      throw new DomainError('MILESTONE_PROPOSAL_MISSING', 409, 'Đợt thanh toán này không có đề xuất khớp sao kê đang chờ');
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order_payment_milestone')
      .set({
        proposed_source: null,
        proposed_ref_id: null,
        proposed_amount: null,
        proposed_at: null,
        dismissed_source: target.proposed_source,
        dismissed_ref_id: target.proposed_ref_id,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', target.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({ version: order.version + 1, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    ctx.audit({
      orderId: order.id,
      dealId: order.deal_id,
      partyId: order.party_id,
      milestoneId: target.id,
      dismissedRefId: target.proposed_ref_id,
    });
    return loadOrder(ctx, order.id);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// MCP & Wake Queries (owner/admin company grants only, strictly zero-PII)
// ---------------------------------------------------------------------------------------------------------------

export const crmMcpOrderMilestones = defineQuery({
  name: 'crm.mcp.order_milestones',
  input: zMcpOrderMilestonesQuery,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpOrderMilestonesResult> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.read' });
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'number', 'currency', 'total'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.orderId)
      .executeTakeFirst();
    if (!order) throw orderNotFound();

    const rows = await loadOrderMilestones(ctx, order.id);
    const summary = computeMilestoneSummary(rows);
    return zMcpOrderMilestonesResult.parse({
      orderId: order.id,
      orderNumber: order.number,
      currency: order.currency,
      total: money(order.total).toFixed(),
      milestones: rows.map((m) => ({
        id: m.id,
        position: m.position,
        label: m.label,
        percent: m.percent,
        amount: m.amount,
        dueDate: m.dueDate,
        paymentCode: m.paymentCode,
        status: m.status,
        hasProposal: m.proposedRefId !== null,
        paidAt: m.paidAt,
        waivedAt: m.waivedAt,
      })),
      summary,
      tainted: true,
    });
  },
});

export const crmWakeOrderMilestones = defineQuery({
  name: 'crm.wake.order_milestones',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeOrderMilestones> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.read' });
    const now = new Date();
    const todayVn = vietnamToday(now);
    const dueSoonLimit = addIsoDays(todayVn, DUE_SOON_WINDOW_DAYS);
    const overdueFloor = addIsoDays(todayVn, -ENGAGE_WAKE_LOOKBACK_DAYS);

    const res = await sql<{
      order_id: string;
      milestone_id: string;
      party_id: string;
      due_on: string;
      amount: string;
      currency: string;
    }>`
      SELECT
        m.order_id,
        m.id AS milestone_id,
        o.party_id,
        m.due_date::text AS due_on,
        pg_catalog.trim_scale(m.amount)::text AS amount,
        o.currency
      FROM ludy_crm.sales_order_payment_milestone m
      JOIN ludy_crm.sales_order o
        ON o.org_id = m.org_id
       AND o.id = m.order_id
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = o.org_id
       AND q.id = o.quote_id
      JOIN ludy_kernel.party p
        ON p.org_id = o.org_id
       AND p.id = o.party_id
       AND p.erased_at IS NULL
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.status = 'pending'
        AND m.proposed_ref_id IS NULL
        AND m.due_date IS NOT NULL
        AND m.due_date <= ${dueSoonLimit}::date
        AND m.due_date >= ${overdueFloor}::date
        AND o.status = 'confirmed'
        AND o.payment_status = 'unpaid'
        AND (q.id IS NULL OR q.payment_status = 'unpaid')
      ORDER BY m.due_date ASC, m.position ASC, m.id ASC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}
    `.execute(ctx.trx);

    return zEngageWakeOrderMilestones.parse({
      milestones: res.rows.map((r) => ({
        orderId: r.order_id,
        milestoneId: r.milestone_id,
        partyId: r.party_id,
        dueOn: r.due_on,
        amount: r.amount,
        currency: r.currency,
        urgency: r.due_on < todayVn ? ('overdue' as const) : ('due_soon' as const),
      })),
    });
  },
});

export const paymentMilestoneCommands = [
  quoteSetMilestones,
  salesOrderSetMilestones,
  salesOrderMarkMilestonePaid,
  salesOrderWaiveMilestone,
  salesOrderDismissMilestoneProposal,
];

export const paymentMilestoneQueries = [
  crmMcpOrderMilestones,
  crmWakeOrderMilestones,
];
