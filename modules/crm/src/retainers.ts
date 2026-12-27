// SPDX-License-Identifier: AGPL-3.0-only
// CRM recurring retainers and auto-renewal pipeline (#12304, Wave E2):
// - Zero-setup recurring schedule on any Won Deal or Confirmed Sales Order (monthly / quarterly / annual,
//   default 14-day lead time, pause / resume / cancel, optional target pipeline & open stage).
// - Deterministic daily worker sweep opens at most one renewal Deal per cycle once
//   `next_renewal_date - lead_days <= today_vn`, advances `next_renewal_date` (month-end clamped),
//   and prepares a human-approved renewal Quote + polite check-in proposal in Inbox (`crm.retainer.renewal_approve`).
// - Approving the proposal runs as the human owner/admin, saves the draft quote via `crm.quote.save`
//   and logs the approved check-in draft as a CRM deal note via `crm.activity.create` (zero auto-send).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CRM_RETAINER_RENEWAL_KIND,
  CURRENCY_MINOR_UNITS,
  QUOTE_DEFAULT_VAT,
  QUOTE_LINES_MAX,
  QUOTE_VALID_DAYS_DEFAULT,
  RETAINER_CHECKIN_DRAFT_MAX,
  RETAINER_DEFAULT_LEAD_DAYS,
  RETAINER_LIST_LIMIT_MAX,
  STOCK_ITEM_LIST_IDS_MAX,
  advanceRetainerDate,
  keyBetween,
  subtractRetainerDays,
  vietnamDate,
  vietnamToday,
  zCrmRetainerRenewalApproveInput,
  zCrmRetainerRenewalPayload,
  zId,
  zRetainerBySourceQuery,
  zRetainerCancel,
  zRetainerCreate,
  zRetainerCycleAiOrigin,
  zRetainerListQuery,
  zRetainerOpenCycleInput,
  zRetainerPause,
  zRetainerRef,
  zRetainerResume,
  zRetainerUpdate,
  type CrmRetainerRenewalPayload,
  type DealStageKind,
  type QuoteLineInput,
  type RetainerCadence,
  type RetainerCycleAiOrigin,
  type RetainerCycleStatus,
  type RetainerCycleView,
  type RetainerDetail,
  type RetainerListResult,
  type RetainerSourceKind,
  type RetainerStatus,
  type RetainerView,
  type StockItem,
} from '@ludy/kernel-contract';
import { requireApprover } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { snapshotDealAttribution } from './attribution.ts';
import { computeLineTotals, money, normalizeVatRate, sumLineTotals } from '@ludy/l10n-vn';
import { ensureStages, lockPipeline } from './deals.ts';
import { loadLastSoldPrices, type ItemPriceRef } from './item-prices.ts';
import { assertSupportedCurrency } from './org-currency.ts';
import { assertActivePipeline, ensureDefaultPipeline } from './pipelines.ts';
import { isFinanceActive, resolveQuoteIssuerEntityId } from './quote-stock-catalog.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const SWEEP_PER_ORG_LIMIT = 50;

type Reader = Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function requireSystem(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới thực hiện được việc này');
}

const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();
const oneLineOrNull = (value: string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const cleaned = oneLine(value);
  return cleaned === '' ? null : cleaned;
};

const day = (value: Date | string | null): string | null => {
  if (value === null) return null;
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
};

const iso = (value: Date | string): string => new Date(value).toISOString();

function addDaysIso(dateIso: string, days: number): string {
  const [yStr, mStr, dStr] = dateIso.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + days));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function dayOfIso(dateIso: string): number {
  const parts = dateIso.split('-');
  const d = Number(parts[2]);
  return Number.isInteger(d) && d >= 1 && d <= 31 ? d : 1;
}

function defaultNextRenewalDate(baseDate: string, cadence: RetainerCadence, todayVn: string): string {
  const anchorDay = dayOfIso(baseDate);
  let next = advanceRetainerDate(baseDate, cadence, anchorDay);
  // If enabling a retainer on a historical won deal/order, keep the billing anniversary day while landing >= todayVn.
  for (let guard = 0; guard < 120 && next < todayVn; guard += 1) {
    next = advanceRetainerDate(next, cadence, anchorDay);
  }
  return next;
}

function normalizeMoneyStr(raw: string): string {
  return money(raw).toFixed();
}

function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505';
}

function notFound(): DomainError {
  return new DomainError('RETAINER_NOT_FOUND', 404, 'Không tìm thấy lịch gia hạn định kỳ này');
}

function stale(): DomainError {
  return new DomainError('RETAINER_STALE', 409, 'Lịch gia hạn định kỳ vừa được cập nhật; hãy tải lại trước khi lưu');
}

async function assertOwner(ctx: Pick<CommandContext, 'trx' | 'orgId'>, ownerUserId: string | null): Promise<void> {
  if (ownerUserId === null) return;
  const member = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select(['user_id'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ownerUserId)
    .executeTakeFirst();
  if (!member) throw new DomainError('OWNER_NOT_FOUND', 422, 'Người phụ trách không thuộc tổ chức này');
}

async function resolveTargetPipelineAndStage(
  ctx: CommandContext,
  targetPipelineId: string | null,
  targetStageId: string | null,
): Promise<{ targetPipelineId: string | null; targetStageId: string | null }> {
  if (targetStageId !== null) {
    const stage = await ctx.trx
      .selectFrom('ludy_crm.pipeline_stage as s')
      .innerJoin('ludy_crm.pipeline as p', (j) => j.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.pipeline_id'))
      .select(['s.id', 's.pipeline_id', 's.kind', 'p.archived_at'])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', targetStageId)
      .executeTakeFirst();
    if (!stage) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn đích');
    if (stage.archived_at !== null) throw new DomainError('PIPELINE_ARCHIVED', 422, 'Không thể chọn quy trình bán hàng đã lưu trữ');
    if (stage.kind !== 'open') throw new DomainError('DEAL_STAGE_CLOSED', 422, 'Giai đoạn đích cho cơ hội gia hạn phải là giai đoạn đang mở');
    if (targetPipelineId !== null && targetPipelineId !== stage.pipeline_id) {
      throw new DomainError('STAGE_PIPELINE_MISMATCH', 422, 'Giai đoạn không thuộc quy trình bán hàng đã chọn');
    }
    return { targetPipelineId: stage.pipeline_id, targetStageId: stage.id };
  }
  if (targetPipelineId !== null) {
    const active = await assertActivePipeline(ctx, targetPipelineId);
    return { targetPipelineId: active.id, targetStageId: null };
  }
  return { targetPipelineId: null, targetStageId: null };
}

// ---------------------------------------------------------------------------------------------------------------
// View loaders (batched, zero N+1)
// ---------------------------------------------------------------------------------------------------------------

interface RawCycleRow {
  id: string;
  retainer_id: string;
  cycle_no: number;
  renewal_date: Date | string;
  renewal_deal_id: string;
  renewal_deal_title: string | null;
  renewal_deal_stage_name: string | null;
  renewal_deal_stage_kind: string | null;
  proposal_id: string | null;
  proposal_status: string | null;
  quote_id: string | null;
  quote_number: string | null;
  quote_status: string | null;
  status: string;
  ai_origin: string;
  checkin_draft: string | null;
  opened_at: Date | string;
  updated_at: Date | string;
}

function mapCycleRow(r: RawCycleRow): RetainerCycleView {
  let effectiveStatus = r.status as RetainerCycleStatus;
  if (r.renewal_deal_stage_kind === 'won') effectiveStatus = 'won';
  else if (r.renewal_deal_stage_kind === 'lost') effectiveStatus = 'lost';
  return {
    id: r.id,
    retainerId: r.retainer_id,
    cycleNo: r.cycle_no,
    renewalDate: day(r.renewal_date) ?? '',
    renewalDealId: r.renewal_deal_id,
    renewalDealTitle: r.renewal_deal_title,
    renewalDealStageName: r.renewal_deal_stage_name,
    renewalDealStageKind: (r.renewal_deal_stage_kind as DealStageKind | null) ?? null,
    proposalId: r.proposal_id,
    proposalStatus: r.proposal_status,
    quoteId: r.quote_id,
    quoteNumber: r.quote_number,
    quoteStatus: r.quote_status,
    status: effectiveStatus,
    aiOrigin: r.ai_origin as RetainerCycleAiOrigin,
    checkinDraft: r.checkin_draft,
    openedAt: iso(r.opened_at),
    updatedAt: iso(r.updated_at),
  };
}

async function loadLatestCyclesByRetainerIds(ctx: Reader, retainerIds: readonly string[]): Promise<Map<string, RetainerCycleView>> {
  const out = new Map<string, RetainerCycleView>();
  if (retainerIds.length === 0) return out;
  const { rows } = await sql<RawCycleRow>`
    SELECT DISTINCT ON (c.retainer_id)
      c.id,
      c.retainer_id,
      c.cycle_no,
      c.renewal_date,
      c.renewal_deal_id,
      d.title AS renewal_deal_title,
      s.name AS renewal_deal_stage_name,
      s.kind AS renewal_deal_stage_kind,
      c.proposal_id,
      pr.status AS proposal_status,
      c.quote_id,
      q.number AS quote_number,
      q.status AS quote_status,
      c.status,
      c.ai_origin,
      c.checkin_draft,
      c.opened_at,
      c.updated_at
    FROM ludy_crm.retainer_cycle c
    LEFT JOIN ludy_crm.deal d ON d.org_id = c.org_id AND d.id = c.renewal_deal_id
    LEFT JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
    LEFT JOIN ludy_kernel.proposal pr ON pr.org_id = c.org_id AND pr.id = c.proposal_id
    LEFT JOIN ludy_crm.quote q ON q.org_id = c.org_id AND q.id = c.quote_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.retainer_id = ANY(${[...retainerIds]}::uuid[])
    ORDER BY c.retainer_id, c.cycle_no DESC, c.id DESC
  `.execute(ctx.trx);
  for (const row of rows) {
    out.set(row.retainer_id, mapCycleRow(row));
  }
  return out;
}

async function loadCyclesByRetainerIds(ctx: Reader, retainerIds: readonly string[]): Promise<Map<string, RetainerCycleView[]>> {
  const out = new Map<string, RetainerCycleView[]>();
  if (retainerIds.length === 0) return out;
  const rows = await ctx.trx
    .selectFrom('ludy_crm.retainer_cycle as c')
    .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.renewal_deal_id'))
    .leftJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
    .leftJoin('ludy_kernel.proposal as pr', (j) => j.onRef('pr.org_id', '=', 'c.org_id').onRef('pr.id', '=', 'c.proposal_id'))
    .leftJoin('ludy_crm.quote as q', (j) => j.onRef('q.org_id', '=', 'c.org_id').onRef('q.id', '=', 'c.quote_id'))
    .select([
      'c.id',
      'c.retainer_id',
      'c.cycle_no',
      'c.renewal_date',
      'c.renewal_deal_id',
      'd.title as renewal_deal_title',
      's.name as renewal_deal_stage_name',
      's.kind as renewal_deal_stage_kind',
      'c.proposal_id',
      'pr.status as proposal_status',
      'c.quote_id',
      'q.number as quote_number',
      'q.status as quote_status',
      'c.status',
      'c.ai_origin',
      'c.checkin_draft',
      'c.opened_at',
      'c.updated_at',
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.retainer_id', 'in', [...retainerIds])
    .orderBy('c.cycle_no', 'desc')
    .orderBy('c.id', 'desc')
    .execute();
  for (const row of rows) {
    const list = out.get(row.retainer_id) ?? [];
    list.push(mapCycleRow(row));
    out.set(row.retainer_id, list);
  }
  return out;
}

interface RawRetainerRow {
  id: string;
  source_kind: string;
  source_deal_id: string | null;
  source_order_id: string | null;
  source_order_number: string | null;
  party_id: string;
  party_name: string;
  title: string;
  cadence: string;
  status: string;
  amount: string;
  currency: string;
  next_renewal_date: Date | string;
  lead_days: number;
  target_pipeline_id: string | null;
  target_pipeline_name: string | null;
  target_stage_id: string | null;
  target_stage_name: string | null;
  owner_user_id: string | null;
  notes: string | null;
  cycle_count: number;
  paused_at: Date | string | null;
  cancelled_at: Date | string | null;
  cancel_reason: string | null;
  version: number;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapRetainerRow(r: RawRetainerRow, latestCycle: RetainerCycleView | null): RetainerView {
  return {
    id: r.id,
    sourceKind: r.source_kind as RetainerSourceKind,
    sourceDealId: r.source_deal_id,
    sourceOrderId: r.source_order_id,
    sourceOrderNumber: r.source_order_number,
    partyId: r.party_id,
    partyName: r.party_name,
    title: r.title,
    cadence: r.cadence as RetainerCadence,
    status: r.status as RetainerStatus,
    amount: normalizeMoneyStr(r.amount),
    currency: r.currency,
    nextRenewalDate: day(r.next_renewal_date) ?? '',
    leadDays: r.lead_days,
    targetPipelineId: r.target_pipeline_id,
    targetPipelineName: r.target_pipeline_name,
    targetStageId: r.target_stage_id,
    targetStageName: r.target_stage_name,
    ownerUserId: r.owner_user_id,
    notes: r.notes,
    cycleCount: r.cycle_count,
    pausedAt: r.paused_at ? iso(r.paused_at) : null,
    cancelledAt: r.cancelled_at ? iso(r.cancelled_at) : null,
    cancelReason: r.cancel_reason,
    version: r.version,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    latestCycle,
  };
}

function retainerBaseQuery(ctx: Reader) {
  return ctx.trx
    .selectFrom('ludy_crm.retainer as r')
    .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
    .leftJoin('ludy_crm.sales_order as so', (j) => j.onRef('so.org_id', '=', 'r.org_id').onRef('so.id', '=', 'r.source_order_id'))
    .leftJoin('ludy_crm.pipeline as pl', (j) => j.onRef('pl.org_id', '=', 'r.org_id').onRef('pl.id', '=', 'r.target_pipeline_id'))
    .leftJoin('ludy_crm.pipeline_stage as st', (j) => j.onRef('st.org_id', '=', 'r.org_id').onRef('st.id', '=', 'r.target_stage_id'))
    .select([
      'r.id',
      'r.source_kind',
      'r.source_deal_id',
      'r.source_order_id',
      'so.number as source_order_number',
      'r.party_id',
      'p.name as party_name',
      'r.title',
      'r.cadence',
      'r.status',
      'r.amount',
      'r.currency',
      'r.next_renewal_date',
      'r.lead_days',
      'r.target_pipeline_id',
      'pl.name as target_pipeline_name',
      'r.target_stage_id',
      'st.name as target_stage_name',
      'r.owner_user_id',
      'r.notes',
      'r.cycle_count',
      'r.paused_at',
      'r.cancelled_at',
      'r.cancel_reason',
      'r.version',
      'r.created_at',
      'r.updated_at',
    ])
    .where('r.org_id', '=', ctx.orgId);
}

async function loadRetainerDetail(ctx: Reader, retainerId: string): Promise<RetainerDetail> {
  const row = await retainerBaseQuery(ctx).where('r.id', '=', retainerId).executeTakeFirst();
  if (!row) throw notFound();
  const cyclesByRetainer = await loadCyclesByRetainerIds(ctx, [row.id]);
  const cycles = cyclesByRetainer.get(row.id) ?? [];
  return { ...mapRetainerRow(row, cycles[0] ?? null), cycles };
}

// ---------------------------------------------------------------------------------------------------------------
// User queries
// ---------------------------------------------------------------------------------------------------------------

export const retainerList = defineQuery({
  name: 'crm.retainer.list',
  input: zRetainerListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<RetainerListResult> => {
    const todayVn = vietnamToday();
    const limit = input.limit ?? 100;
    let q = retainerBaseQuery(ctx);
    if (input.status) q = q.where('r.status', '=', input.status);
    if (input.partyId) q = q.where('r.party_id', '=', input.partyId);
    if (input.sourceOrderIds && input.sourceOrderIds.length > 0) {
      q = q.where('r.source_order_id', 'in', input.sourceOrderIds);
    }
    if (input.upcomingWithinDays !== undefined) {
      const horizon = addDaysIso(todayVn, input.upcomingWithinDays);
      q = q.where('r.next_renewal_date', '<=', horizon);
    }
    const rows = await q
      .orderBy(sql`CASE r.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END`, 'asc')
      .orderBy('r.next_renewal_date', 'asc')
      .orderBy('r.id', 'asc')
      .limit(Math.min(limit, RETAINER_LIST_LIMIT_MAX))
      .execute();

    const latestByRetainer = await loadLatestCyclesByRetainerIds(
      ctx,
      rows.map((r) => r.id),
    );
    const retainers = rows.map((row) => mapRetainerRow(row, latestByRetainer.get(row.id) ?? null));

    const horizon30 = addDaysIso(todayVn, 30);
    const { rows: summaryRows } = await sql<{
      active_count: number;
      paused_count: number;
      upcoming_30d_count: number;
      pending_proposal_count: number;
    }>`
      SELECT
        COUNT(*) FILTER (WHERE r.status = 'active')::int AS active_count,
        COUNT(*) FILTER (WHERE r.status = 'paused')::int AS paused_count,
        COUNT(*) FILTER (WHERE r.status = 'active' AND r.next_renewal_date <= ${horizon30}::date)::int AS upcoming_30d_count,
        (
          SELECT COUNT(*)::int
          FROM ludy_crm.retainer_cycle rc
          JOIN ludy_kernel.proposal pr ON pr.org_id = rc.org_id AND pr.id = rc.proposal_id
          WHERE rc.org_id = ${ctx.orgId}::uuid
            AND pr.status = 'pending'
        ) AS pending_proposal_count
      FROM ludy_crm.retainer r
      WHERE r.org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const summary = summaryRows[0] ?? {
      active_count: 0,
      paused_count: 0,
      upcoming_30d_count: 0,
      pending_proposal_count: 0,
    };

    return {
      retainers,
      summary: {
        activeCount: summary.active_count,
        pausedCount: summary.paused_count,
        upcoming30dCount: summary.upcoming_30d_count,
        pendingProposalCount: summary.pending_proposal_count,
      },
    };
  },
});

export const retainerGet = defineQuery({
  name: 'crm.retainer.get',
  input: zRetainerRef,
  access: ALL,
  handler: async (ctx, input): Promise<RetainerDetail> => loadRetainerDetail(ctx, input.retainerId),
});

export const retainerBySource = defineQuery({
  name: 'crm.retainer.by_source',
  input: zRetainerBySourceQuery,
  access: ALL,
  handler: async (ctx, input): Promise<RetainerDetail | null> => {
    let q = retainerBaseQuery(ctx).where('r.source_kind', '=', input.sourceKind);
    if (input.sourceKind === 'deal') {
      q = q.where('r.source_deal_id', '=', input.sourceDealId as string);
    } else {
      q = q.where('r.source_order_id', '=', input.sourceOrderId as string);
    }
    const row = await q
      .orderBy(sql`CASE r.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END`, 'asc')
      .orderBy('r.created_at', 'desc')
      .executeTakeFirst();
    if (!row) return null;
    const cyclesByRetainer = await loadCyclesByRetainerIds(ctx, [row.id]);
    const cycles = cyclesByRetainer.get(row.id) ?? [];
    return { ...mapRetainerRow(row, cycles[0] ?? null), cycles };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// User commands (zero-setup create, update, pause, resume, cancel)
// ---------------------------------------------------------------------------------------------------------------

export const retainerCreate = defineCommand({
  name: 'crm.retainer.create',
  input: zRetainerCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<RetainerDetail> => {
    const userId = userOf(ctx.actor);
    const todayVn = vietnamToday(ctx.now);

    let partyId: string;
    let sourceDealId: string | null = null;
    let sourceOrderId: string | null = null;
    let defaultTitle: string;
    let defaultAmount: string;
    let defaultCurrency: string;
    let defaultOwnerUserId: string | null = userId;
    let defaultBaseDate = todayVn;

    if (input.sourceKind === 'deal') {
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal as d')
        .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
        .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
        .select(['d.id', 'd.party_id', 'd.title', 'd.amount', 'd.currency', 'd.owner_user_id', 'd.closed_at', 's.kind as stage_kind', 'p.erased_at'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.id', '=', input.sourceDealId as string)
        .executeTakeFirst();
      if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội bán hàng này');
      if (deal.stage_kind !== 'won') {
        throw new DomainError('RETAINER_SOURCE_NOT_WON', 422, 'Chỉ có thể bật gia hạn định kỳ cho cơ hội đã chốt thành công');
      }
      if (deal.erased_at !== null) {
        throw new DomainError('PARTY_ERASED', 422, 'Khách hàng của cơ hội này đã bị xóa dữ liệu cá nhân');
      }
      partyId = deal.party_id;
      sourceDealId = deal.id;
      defaultTitle = deal.title;
      defaultAmount = normalizeMoneyStr(deal.amount);
      defaultCurrency = deal.currency;
      defaultOwnerUserId = deal.owner_user_id ?? userId;
      defaultBaseDate = deal.closed_at ? vietnamDate(deal.closed_at) : todayVn;
    } else {
      const order = await ctx.trx
        .selectFrom('ludy_crm.sales_order as o')
        .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'o.org_id').onRef('p.id', '=', 'o.party_id'))
        .leftJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'o.org_id').onRef('d.id', '=', 'o.deal_id'))
        .select(['o.id', 'o.deal_id', 'o.party_id', 'o.number', 'o.status', 'o.subtotal', 'o.currency', 'o.order_date', 'd.title as deal_title', 'd.owner_user_id as deal_owner_user_id', 'p.erased_at'])
        .where('o.org_id', '=', ctx.orgId)
        .where('o.id', '=', input.sourceOrderId as string)
        .executeTakeFirst();
      if (!order) throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn bán hàng này');
      if (order.status !== 'confirmed') {
        throw new DomainError('RETAINER_SOURCE_NOT_CONFIRMED', 422, 'Chỉ có thể bật gia hạn định kỳ cho đơn hàng đã xác nhận');
      }
      if (order.erased_at !== null) {
        throw new DomainError('PARTY_ERASED', 422, 'Khách hàng của đơn hàng này đã bị xóa dữ liệu cá nhân');
      }
      partyId = order.party_id;
      sourceDealId = order.deal_id;
      sourceOrderId = order.id;
      defaultTitle = order.deal_title ? order.deal_title : `Gia hạn ${order.number}`;
      defaultAmount = normalizeMoneyStr(order.subtotal);
      defaultCurrency = order.currency;
      defaultOwnerUserId = order.deal_owner_user_id ?? userId;
      defaultBaseDate = day(order.order_date) ?? todayVn;
    }

    const title = oneLine(input.title ?? defaultTitle).slice(0, 200);
    if (!title) throw new DomainError('INVALID_RETAINER_TITLE', 422, 'Tên lịch gia hạn không được để trống');

    const amount = input.amount !== undefined ? normalizeMoneyStr(input.amount) : defaultAmount;
    if (money(amount).isNegative()) {
      throw new DomainError('INVALID_AMOUNT', 422, 'Giá trị gia hạn không được âm');
    }

    const currency = input.currency !== undefined ? await assertSupportedCurrency(ctx, input.currency) : defaultCurrency;
    const ownerUserId = input.ownerUserId !== undefined ? input.ownerUserId : defaultOwnerUserId;
    await assertOwner(ctx, ownerUserId);

    const target = await resolveTargetPipelineAndStage(ctx, input.targetPipelineId ?? null, input.targetStageId ?? null);
    const leadDays = input.leadDays ?? RETAINER_DEFAULT_LEAD_DAYS;
    const nextRenewalDate = input.nextRenewalDate ?? defaultNextRenewalDate(defaultBaseDate, input.cadence, todayVn);
    const anchorDay = input.nextRenewalDate ? dayOfIso(input.nextRenewalDate) : dayOfIso(defaultBaseDate);
    const notes = oneLineOrNull(input.notes);

    // Explicit pre-check before insert (partial unique index backs it atomically under concurrency).
    let dupQuery = ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('source_kind', '=', input.sourceKind)
      .where('status', '<>', 'cancelled');
    if (input.sourceKind === 'deal') {
      dupQuery = dupQuery.where('source_deal_id', '=', sourceDealId as string);
    } else {
      dupQuery = dupQuery.where('source_order_id', '=', sourceOrderId as string);
    }
    const existing = await dupQuery.executeTakeFirst();
    if (existing) {
      throw new DomainError('RETAINER_ALREADY_EXISTS', 409, 'Mục này đã có lịch gia hạn định kỳ đang hoạt động hoặc tạm dừng');
    }

    let insertedId: string;
    try {
      const row = await ctx.trx
        .insertInto('ludy_crm.retainer')
        .values({
          org_id: ctx.orgId,
          source_kind: input.sourceKind,
          source_deal_id: sourceDealId,
          source_order_id: sourceOrderId,
          party_id: partyId,
          title,
          cadence: input.cadence,
          status: 'active',
          amount,
          currency,
          next_renewal_date: nextRenewalDate,
          anchor_day: anchorDay,
          lead_days: leadDays,
          target_pipeline_id: target.targetPipelineId,
          target_stage_id: target.targetStageId,
          owner_user_id: ownerUserId,
          notes,
          created_by: userId,
          created_at: ctx.now,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      insertedId = row.id;
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new DomainError('RETAINER_ALREADY_EXISTS', 409, 'Mục này đã có lịch gia hạn định kỳ đang hoạt động hoặc tạm dừng');
      }
      throw error;
    }

    ctx.audit({
      retainerId: insertedId,
      sourceKind: input.sourceKind,
      sourceDealId,
      sourceOrderId,
      partyId,
      cadence: input.cadence,
      leadDays,
      nextRenewalDate,
      currency,
    });
    await ctx.activity('kernel.party', partyId, 'retainer.created', 'Bật lịch gia hạn định kỳ');
    return loadRetainerDetail(ctx, insertedId);
  },
});

export const retainerUpdate = defineCommand({
  name: 'crm.retainer.update',
  input: zRetainerUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input): Promise<RetainerDetail> => {
    const userId = userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id', 'party_id', 'title', 'cadence', 'status', 'amount', 'next_renewal_date', 'anchor_day', 'lead_days', 'target_pipeline_id', 'target_stage_id', 'owner_user_id', 'notes', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.retainerId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    if (before.status === 'cancelled') {
      throw new DomainError('RETAINER_CANCELLED', 409, 'Lịch gia hạn đã hủy nên không thể chỉnh sửa');
    }

    const nextTitle = input.title !== undefined ? oneLine(input.title) : before.title;
    if (!nextTitle) throw new DomainError('INVALID_RETAINER_TITLE', 422, 'Tên lịch gia hạn không được để trống');

    const nextAmount = input.amount !== undefined ? normalizeMoneyStr(input.amount) : normalizeMoneyStr(before.amount);
    if (money(nextAmount).isNegative()) {
      throw new DomainError('INVALID_AMOUNT', 422, 'Giá trị gia hạn không được âm');
    }

    const nextOwner = input.ownerUserId !== undefined ? input.ownerUserId : before.owner_user_id;
    if (nextOwner !== before.owner_user_id) await assertOwner(ctx, nextOwner);

    const requestedPipelineId = input.targetPipelineId !== undefined ? input.targetPipelineId : before.target_pipeline_id;
    const requestedStageId =
      input.targetStageId !== undefined
        ? input.targetStageId
        : input.targetPipelineId !== undefined && input.targetPipelineId !== before.target_pipeline_id
          ? null
          : before.target_stage_id;
    const target =
      requestedPipelineId !== before.target_pipeline_id || requestedStageId !== before.target_stage_id
        ? await resolveTargetPipelineAndStage(ctx, requestedPipelineId, requestedStageId)
        : { targetPipelineId: before.target_pipeline_id, targetStageId: before.target_stage_id };

    const nextCadence = input.cadence ?? (before.cadence as RetainerCadence);
    const prevRenewalDate = day(before.next_renewal_date) ?? '';
    const nextRenewalDate = input.nextRenewalDate ?? prevRenewalDate;
    const nextAnchorDay = input.nextRenewalDate !== undefined && input.nextRenewalDate !== prevRenewalDate ? dayOfIso(input.nextRenewalDate) : before.anchor_day;
    if (input.nextRenewalDate !== undefined && input.nextRenewalDate !== prevRenewalDate) {
      const existingCycle = await ctx.trx
        .selectFrom('ludy_crm.retainer_cycle')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('retainer_id', '=', before.id)
        .where('renewal_date', '=', nextRenewalDate)
        .executeTakeFirst();
      if (existingCycle) {
        throw new DomainError('RETAINER_CYCLE_EXISTS', 409, 'Chu kỳ gia hạn cho ngày này đã tồn tại');
      }
    }
    const nextLeadDays = input.leadDays ?? before.lead_days;
    const nextNotes = input.notes !== undefined ? oneLineOrNull(input.notes) : before.notes;

    await ctx.trx
      .updateTable('ludy_crm.retainer')
      .set({
        title: nextTitle,
        cadence: nextCadence,
        amount: nextAmount,
        next_renewal_date: nextRenewalDate,
        anchor_day: nextAnchorDay,
        lead_days: nextLeadDays,
        target_pipeline_id: target.targetPipelineId,
        target_stage_id: target.targetStageId,
        owner_user_id: nextOwner,
        notes: nextNotes,
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .execute();

    ctx.audit({
      retainerId: before.id,
      partyId: before.party_id,
      cadence: nextCadence,
      leadDays: nextLeadDays,
      nextRenewalDate,
    });
    return loadRetainerDetail(ctx, before.id);
  },
});

export const retainerPause = defineCommand({
  name: 'crm.retainer.pause',
  input: zRetainerPause,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input): Promise<RetainerDetail> => {
    const userId = userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id', 'party_id', 'status', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.retainerId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    if (before.status !== 'active') {
      throw new DomainError('RETAINER_NOT_ACTIVE', 409, 'Chỉ có thể tạm dừng lịch gia hạn đang hoạt động');
    }
    await ctx.trx
      .updateTable('ludy_crm.retainer')
      .set({
        status: 'paused',
        paused_at: ctx.now,
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .execute();
    ctx.audit({ retainerId: before.id, partyId: before.party_id, status: 'paused' });
    await ctx.activity('kernel.party', before.party_id, 'retainer.paused', 'Tạm dừng lịch gia hạn định kỳ');
    return loadRetainerDetail(ctx, before.id);
  },
});

export const retainerResume = defineCommand({
  name: 'crm.retainer.resume',
  input: zRetainerResume,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input): Promise<RetainerDetail> => {
    const userId = userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id', 'party_id', 'cadence', 'status', 'next_renewal_date', 'anchor_day', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.retainerId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    if (before.status !== 'paused') {
      throw new DomainError('RETAINER_NOT_PAUSED', 409, 'Chỉ có thể tiếp tục lịch gia hạn đang tạm dừng');
    }
    const todayVn = vietnamToday(ctx.now);
    const cadence = before.cadence as RetainerCadence;
    const prevRenewalDate = day(before.next_renewal_date) ?? '';
    let nextRenewalDate = input.nextRenewalDate ?? prevRenewalDate;
    const nextAnchorDay = input.nextRenewalDate !== undefined && input.nextRenewalDate !== prevRenewalDate ? dayOfIso(input.nextRenewalDate) : before.anchor_day;
    if (input.nextRenewalDate !== undefined && input.nextRenewalDate !== prevRenewalDate) {
      const existingCycle = await ctx.trx
        .selectFrom('ludy_crm.retainer_cycle')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('retainer_id', '=', before.id)
        .where('renewal_date', '=', nextRenewalDate)
        .executeTakeFirst();
      if (existingCycle) {
        throw new DomainError('RETAINER_CYCLE_EXISTS', 409, 'Chu kỳ gia hạn cho ngày này đã tồn tại');
      }
    } else if (input.nextRenewalDate === undefined && prevRenewalDate < todayVn) {
      // Roll past-dated next_renewal_date forward by cadence and anchor_day to the first date on or after today,
      // skipping any date that already has a cycle so resuming a long-paused retainer never replays a stale backlog.
      let candidate = prevRenewalDate;
      for (let step = 0; step < 240 && candidate < todayVn; step += 1) {
        candidate = advanceRetainerDate(candidate, cadence, nextAnchorDay);
      }
      if (candidate < todayVn) {
        candidate = advanceRetainerDate(todayVn, cadence, nextAnchorDay);
      }
      for (let guard = 0; guard < 120; guard += 1) {
        const dup = await ctx.trx
          .selectFrom('ludy_crm.retainer_cycle')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('retainer_id', '=', before.id)
          .where('renewal_date', '=', candidate)
          .executeTakeFirst();
        if (!dup) break;
        candidate = advanceRetainerDate(candidate, cadence, nextAnchorDay);
      }
      nextRenewalDate = candidate;
    }
    await ctx.trx
      .updateTable('ludy_crm.retainer')
      .set({
        status: 'active',
        paused_at: null,
        next_renewal_date: nextRenewalDate,
        anchor_day: nextAnchorDay,
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .execute();
    ctx.audit({ retainerId: before.id, partyId: before.party_id, status: 'active', nextRenewalDate });
    await ctx.activity('kernel.party', before.party_id, 'retainer.resumed', 'Tiếp tục lịch gia hạn định kỳ');
    return loadRetainerDetail(ctx, before.id);
  },
});

export const retainerCancel = defineCommand({
  name: 'crm.retainer.cancel',
  input: zRetainerCancel,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input): Promise<RetainerDetail> => {
    const userId = userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_crm.retainer')
      .select(['id', 'party_id', 'status', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.retainerId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw notFound();
    if (before.version !== input.version) throw stale();
    if (before.status === 'cancelled') {
      throw new DomainError('RETAINER_ALREADY_CANCELLED', 409, 'Lịch gia hạn này đã được hủy trước đó');
    }
    const reason = oneLineOrNull(input.reason);
    await ctx.trx
      .updateTable('ludy_crm.retainer')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        cancel_reason: reason,
        version: before.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .execute();
    ctx.audit({ retainerId: before.id, partyId: before.party_id, status: 'cancelled' });
    await ctx.activity('kernel.party', before.party_id, 'retainer.cancelled', 'Hủy lịch gia hạn định kỳ');
    return loadRetainerDetail(ctx, before.id);
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Renewal quote line resolution (live catalog / last-sold / quote presets / prior source lines)
// ---------------------------------------------------------------------------------------------------------------

const normalizeMatchKey = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

interface SourceLineCandidate {
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  vatRate: string;
  stockItemId: string | null;
}

async function resolveRenewalQuoteLines(
  ctx: QueryContext,
  retainer: {
    source_kind: string;
    source_deal_id: string | null;
    source_order_id: string | null;
    title: string;
    amount: string;
    currency: string;
  },
  defaultVat: string,
  orgBaseCurrency: string,
): Promise<{ lines: QuoteLineInput[]; total: string }> {
  const candidates: SourceLineCandidate[] = [];
  const retainerCurrency = retainer.currency.toUpperCase();
  const minorUnits = CURRENCY_MINOR_UNITS[retainerCurrency] ?? 0;

  // 1. Prefer confirmed sales order lines in matching currency when retainer originates from a sales order or its won deal has a confirmed order.
  let orderId: string | null = null;
  if (retainer.source_order_id) {
    const srcOrder = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', retainer.source_order_id)
      .where('status', '=', 'confirmed')
      .executeTakeFirst();
    if (srcOrder && srcOrder.currency.toUpperCase() === retainerCurrency) {
      orderId = srcOrder.id;
    }
  } else if (retainer.source_deal_id) {
    const confirmedOrder = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('deal_id', '=', retainer.source_deal_id)
      .where('status', '=', 'confirmed')
      .where('total', '>', '0')
      .where('currency', '=', retainerCurrency)
      .orderBy('confirmed_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    orderId = confirmedOrder?.id ?? null;
  }

  if (orderId) {
    const orderLines = await ctx.trx
      .selectFrom('ludy_crm.sales_order_line')
      .select(['description', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'stock_item_id'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', orderId)
      .where('kind', '=', 'item')
      .orderBy('line_no', 'asc')
      .limit(QUOTE_LINES_MAX)
      .execute();
    for (const l of orderLines) {
      if (l.quantity === null || l.unit_price === null) continue;
      if (money(l.quantity).lte(0) || money(l.unit_price).lte(0)) continue;
      const vat = normalizeVatRate(l.vat_rate ?? defaultVat) ?? defaultVat;
      candidates.push({
        description: oneLine(l.description),
        unit: oneLineOrNull(l.unit),
        quantity: money(l.quantity).toFixed(),
        unitPrice: money(l.unit_price).toFixed(),
        discountPercent: money(l.discount_percent ?? '0').toFixed(),
        vatRate: vat,
        stockItemId: l.stock_item_id,
      });
    }
  }

  // 2. Otherwise read the latest accepted -> sent -> draft quote lines in matching currency on source_deal_id.
  if (candidates.length === 0 && retainer.source_deal_id) {
    const sourceQuote = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select(['id', 'status', 'accepted_line_nos'])
      .where('org_id', '=', ctx.orgId)
      .where('deal_id', '=', retainer.source_deal_id)
      .where('status', 'in', ['accepted', 'sent', 'draft'])
      .where('currency', '=', retainerCurrency)
      .orderBy(sql`CASE status WHEN 'accepted' THEN 0 WHEN 'sent' THEN 1 ELSE 2 END`, 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (sourceQuote) {
      let lineQuery = ctx.trx
        .selectFrom('ludy_crm.quote_line')
        .select(['description', 'unit', 'quantity', 'unit_price', 'discount_percent', 'vat_rate', 'stock_item_id'])
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', sourceQuote.id)
        .where('kind', '=', 'item');
      if (sourceQuote.status === 'accepted' && sourceQuote.accepted_line_nos !== null) {
        lineQuery = lineQuery.where('line_no', 'in', sourceQuote.accepted_line_nos.length > 0 ? sourceQuote.accepted_line_nos : [-1]);
      } else {
        lineQuery = lineQuery.where('selected', '=', true);
      }
      const quoteLines = await lineQuery.orderBy('line_no', 'asc').limit(QUOTE_LINES_MAX).execute();
      for (const l of quoteLines) {
        if (l.quantity === null || l.unit_price === null) continue;
        if (money(l.quantity).lte(0) || money(l.unit_price).lte(0)) continue;
        const vat = normalizeVatRate(l.vat_rate ?? defaultVat) ?? defaultVat;
        candidates.push({
          description: oneLine(l.description),
          unit: oneLineOrNull(l.unit),
          quantity: money(l.quantity).toFixed(),
          unitPrice: money(l.unit_price).toFixed(),
          discountPercent: money(l.discount_percent ?? '0').toFixed(),
          vatRate: vat,
          stockItemId: l.stock_item_id,
        });
      }
    }
  }

  // 3. Refresh live Finance stock catalog & CRM last-sold prices for exact stock-linked lines.
  const stockIds = [...new Set(candidates.map((c) => c.stockItemId).filter((id): id is string => id !== null))];
  const activeStockIds = new Set<string>();
  const lastSoldPrices = new Map<string, { unitPrice: string; currency: string }>();
  let stockLookupOk = false;

  if (stockIds.length > 0 && (await isFinanceActive(ctx))) {
    const legalEntityId = await resolveQuoteIssuerEntityId(ctx);
    const activeItems: ItemPriceRef[] = [];
    let allBatchesOk = true;
    for (let i = 0; i < stockIds.length; i += STOCK_ITEM_LIST_IDS_MAX) {
      const batch = stockIds.slice(i, i + STOCK_ITEM_LIST_IDS_MAX);
      const lookup = await ctx.query<StockItem[]>('finance.stock_item.list', {
        includeInactive: false,
        ids: batch,
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: batch.length,
        offset: 0,
      });
      if (lookup.status !== 'ok') {
        allBatchesOk = false;
        break;
      }
      const batchSet = new Set(batch);
      for (const item of lookup.value) {
        if (batchSet.has(item.id)) {
          activeStockIds.add(item.id);
          activeItems.push({ id: item.id, name: item.name, unit: item.unit.trim() || undefined });
        }
      }
    }
    if (allBatchesOk) {
      stockLookupOk = true;
      if (activeItems.length > 0) {
        const prices = await loadLastSoldPrices(ctx, activeItems);
        for (const [id, price] of prices) lastSoldPrices.set(id, price);
      }
    } else {
      activeStockIds.clear();
    }
  }

  // 4. Refresh active CRM quote presets for non-stock lines only when retainer currency matches the org's base currency.
  const presetByKey = new Map<string, { unitPrice: string; vatRate: string; unit: string | null }>();
  if (retainerCurrency === orgBaseCurrency.toUpperCase()) {
    const presets = await ctx.trx
      .selectFrom('ludy_crm.quote_preset')
      .select(['name', 'description', 'unit', 'unit_price', 'vat_rate'])
      .where('org_id', '=', ctx.orgId)
      .where('active', '=', true)
      .limit(200)
      .execute();
    for (const preset of presets) {
      if (money(preset.unit_price).lte(0)) continue;
      const unitKey = preset.unit ? normalizeMatchKey(preset.unit) : '';
      const descKey = normalizeMatchKey(preset.description);
      const nameKey = normalizeMatchKey(preset.name);
      const entry = {
        unitPrice: money(preset.unit_price).toFixed(),
        vatRate: normalizeVatRate(preset.vat_rate) ?? defaultVat,
        unit: oneLineOrNull(preset.unit),
      };
      if (descKey) presetByKey.set(`${descKey}|${unitKey}`, entry);
      if (nameKey) presetByKey.set(`${nameKey}|${unitKey}`, entry);
    }
  }

  const rawSourceLines: QuoteLineInput[] = [];
  const refreshedLines: QuoteLineInput[] = [];
  for (const c of candidates) {
    if (!c.description) continue;
    const activeStockId = c.stockItemId !== null && (!stockLookupOk || activeStockIds.has(c.stockItemId)) ? c.stockItemId : null;
    if (money(c.unitPrice).gt(0)) {
      rawSourceLines.push({
        kind: 'item',
        description: c.description.slice(0, 500),
        ...(c.unit ? { unit: c.unit.slice(0, 30) } : {}),
        quantity: c.quantity,
        unitPrice: c.unitPrice,
        ...(money(c.discountPercent).gt(0) ? { discountPercent: c.discountPercent } : {}),
        vatRate: c.vatRate,
        ...(activeStockId ? { stockItemId: activeStockId } : {}),
      });
    }
    let unitPrice = c.unitPrice;
    let vatRate = c.vatRate;
    if (activeStockId !== null) {
      const live = lastSoldPrices.get(activeStockId);
      if (live && live.currency.toUpperCase() === retainerCurrency && money(live.unitPrice).gt(0)) {
        unitPrice = live.unitPrice;
      }
    } else if (c.stockItemId === null && retainerCurrency === orgBaseCurrency.toUpperCase()) {
      const key = `${normalizeMatchKey(c.description)}|${c.unit ? normalizeMatchKey(c.unit) : ''}`;
      const preset = presetByKey.get(key) ?? presetByKey.get(`${normalizeMatchKey(c.description)}|`);
      if (preset) {
        unitPrice = preset.unitPrice;
        vatRate = preset.vatRate;
      }
    }
    if (money(unitPrice).lte(0)) continue;
    refreshedLines.push({
      kind: 'item',
      description: c.description.slice(0, 500),
      ...(c.unit ? { unit: c.unit.slice(0, 30) } : {}),
      quantity: c.quantity,
      unitPrice,
      ...(money(c.discountPercent).gt(0) ? { discountPercent: c.discountPercent } : {}),
      vatRate,
      ...(activeStockId ? { stockItemId: activeStockId } : {}),
    });
  }

  // Reconcile copied lines against explicitly configured pre-VAT retainer.amount:
  // - retainer.amount is always pre-VAT (deals default to deal.amount; sales orders default to order.subtotal).
  // - Compare strictly against pre-VAT subtotals (never VAT-inclusive totals, so a 10% price increase at 10% VAT is never ignored).
  // - Prefer refreshed live stock/preset lines ONLY when their pre-VAT subtotal matches retainer.amount; when retainer.amount
  //   matches the customer's original source subtotal, keep rawSourceLines verbatim so another customer's sale or a later preset
  //   change never silently reprices this customer's retainer.
  // - When retainer.amount matches neither subtotal, collapse to a single recurring retainer line using retainer.amount as
  //   pre-VAT unitPrice and preserve the source lines' uniform VAT rate (or defaultVat when source lines had mixed rates).
  const configuredAmount = money(retainer.amount);
  if (configuredAmount.lte(0)) {
    return { lines: [], total: '0' };
  }
  const totalsOfLines = (targetLines: readonly QuoteLineInput[]): { subtotal: string; total: string } => {
    const computed = targetLines
      .filter((l): l is Extract<QuoteLineInput, { kind: 'item' }> => l.kind === 'item')
      .map((l) =>
        computeLineTotals({
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          discountPercent: l.discountPercent ?? '0',
          vatRate: normalizeVatRate(l.vatRate) ?? defaultVat,
          minorUnits,
        }),
      );
    const summed = sumLineTotals(computed);
    return {
      subtotal: money(summed.subtotal).toFixed(minorUnits),
      total: money(summed.total).toFixed(minorUnits),
    };
  };

  let finalLines: QuoteLineInput[] = rawSourceLines;
  if (rawSourceLines.length > 0 && configuredAmount.gt(0)) {
    const rawTotals = totalsOfLines(rawSourceLines);
    const liveTotals = totalsOfLines(refreshedLines);
    const configuredRounded = configuredAmount.toDecimalPlaces(minorUnits);
    if (refreshedLines.length > 0 && configuredRounded.eq(money(liveTotals.subtotal))) {
      finalLines = refreshedLines;
    } else if (configuredRounded.eq(money(rawTotals.subtotal))) {
      finalLines = rawSourceLines;
    } else {
      const sourceVatRates = new Set(
        rawSourceLines
          .filter((l): l is Extract<QuoteLineInput, { kind: 'item' }> => l.kind === 'item')
          .map((l) => normalizeVatRate(l.vatRate) ?? defaultVat),
      );
      const preservedVat = sourceVatRates.size === 1 ? [...sourceVatRates][0]! : defaultVat;
      finalLines = [
        {
          kind: 'item',
          description: oneLine(retainer.title).slice(0, 500) || 'Dịch vụ định kỳ',
          quantity: '1',
          unitPrice: normalizeMoneyStr(retainer.amount),
          vatRate: preservedVat,
        },
      ];
    }
  }

  // 5. Zero-setup fallback when the source won deal has no prior quote or sales order lines.
  if (finalLines.length === 0) {
    if (configuredAmount.lte(0)) {
      return { lines: [], total: '0' };
    }
    finalLines = [
      {
        kind: 'item',
        description: oneLine(retainer.title).slice(0, 500) || 'Dịch vụ định kỳ',
        quantity: '1',
        unitPrice: normalizeMoneyStr(retainer.amount),
        vatRate: defaultVat,
      },
    ];
  }

  return { lines: finalLines, total: money(totalsOfLines(finalLines).total).toFixed() };
}

// ---------------------------------------------------------------------------------------------------------------
// System sweep queries & commands (worker-only)
// ---------------------------------------------------------------------------------------------------------------

export interface RetainerDueSweepItem {
  retainerId: string;
  retainerVersion: number;
  existingCycleId: string | null;
  existingRenewalDealId: string | null;
  renewalDate: string;
  partyId: string;
  partyName: string;
  orgName: string;
  title: string;
  cadence: RetainerCadence;
  currency: string;
  validUntil: string;
  lines: QuoteLineInput[];
  total: string;
  aiWordsAllowed: boolean;
}

export const retainerDueForSweep = defineQuery({
  name: 'crm.retainer.due_for_sweep',
  input: z.strictObject({ limit: z.number().int().min(1).max(SWEEP_PER_ORG_LIMIT).optional() }),
  access: 'system',
  handler: async (ctx, input): Promise<RetainerDueSweepItem[]> => {
    requireSystem(ctx);
    const todayVn = vietnamToday();
    const limit = input.limit ?? SWEEP_PER_ORG_LIMIT;

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgName = tenant?.name ?? '';
    const orgBaseCurrency = tenant?.base_currency ?? 'VND';

    // Enforce global/org/CRM AI kill switches, org auto_draft toggle, and CRM AI budget before metering wording calls.
    const { rows: aiGateRows } = await sql<{ blocked: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
        )
        OR NOT COALESCE(
          (SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid),
          true
        )
        OR ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid)
      ) AS blocked
    `.execute(ctx.trx);
    const aiWordsAllowed = !(aiGateRows[0]?.blocked ?? false);

    const quoteSetting = await ctx.trx
      .selectFrom('ludy_crm.quote_setting')
      .select(['valid_days', 'default_vat'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const validDays = quoteSetting?.valid_days ?? QUOTE_VALID_DAYS_DEFAULT;
    const defaultVat = quoteSetting?.default_vat ?? (tenant?.localization_pack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
    const validUntil = addDaysIso(todayVn, validDays);

    const out: RetainerDueSweepItem[] = [];
    const seenRetainers = new Set<string>();

    // First, self-heal any already-opened cycle whose proposal has not been filed yet and whose renewal deal is still open (erased parties and merged-into-erased keepers filtered in SQL before LIMIT).
    const openCycles = await ctx.trx
      .selectFrom('ludy_crm.retainer_cycle as rc')
      .innerJoin('ludy_crm.retainer as r', (j) => j.onRef('r.org_id', '=', 'rc.org_id').onRef('r.id', '=', 'rc.retainer_id'))
      .innerJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'rc.org_id').onRef('d.id', '=', 'rc.renewal_deal_id'))
      .innerJoin('ludy_crm.pipeline_stage as ps', (j) => j.onRef('ps.org_id', '=', 'd.org_id').onRef('ps.id', '=', 'd.stage_id'))
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .leftJoin('ludy_kernel.party as kp', (j) => j.onRef('kp.org_id', '=', 'p.org_id').onRef('kp.id', '=', 'p.duplicate_of'))
      .select([
        'rc.id as cycle_id',
        'rc.renewal_deal_id',
        'rc.renewal_date',
        'r.id as retainer_id',
        'r.version as retainer_version',
        'r.source_kind',
        'r.source_deal_id',
        'r.source_order_id',
        'r.party_id',
        'p.name as party_name',
        'r.title',
        'r.cadence',
        'r.amount',
        'r.currency',
        'r.status as retainer_status',
      ])
      .where('rc.org_id', '=', ctx.orgId)
      .where('rc.status', '=', 'open')
      .where('rc.proposal_id', 'is', null)
      .where('rc.proposal_skipped', '=', false)
      .where('ps.kind', '=', 'open')
      .where('r.status', '<>', 'cancelled')
      .where('p.erased_at', 'is', null)
      .where('kp.erased_at', 'is', null)
      .orderBy('rc.opened_at', 'asc')
      .limit(limit)
      .execute();

    for (const row of openCycles) {
      const { lines, total } = await resolveRenewalQuoteLines(ctx, row, defaultVat, orgBaseCurrency);
      if (lines.length === 0) continue;
      seenRetainers.add(row.retainer_id);
      const itemRenewalDate = day(row.renewal_date) ?? todayVn;
      const itemValidUntil = itemRenewalDate > validUntil ? itemRenewalDate : validUntil;
      out.push({
        retainerId: row.retainer_id,
        retainerVersion: row.retainer_version,
        existingCycleId: row.cycle_id,
        existingRenewalDealId: row.renewal_deal_id,
        renewalDate: itemRenewalDate,
        partyId: row.party_id,
        partyName: row.party_name,
        orgName,
        title: row.title,
        cadence: row.cadence as RetainerCadence,
        currency: row.currency,
        validUntil: itemValidUntil,
        lines,
        total,
        aiWordsAllowed,
      });
    }

    if (out.length >= limit) return out;

    // Second, active retainers whose lead-time window has arrived and whose source order/deal is still confirmed/won
    // (erased parties, merged-into-erased keepers, and cancelled/reopened sources filtered in SQL before LIMIT).
    const dueRetainers = await ctx.trx
      .selectFrom('ludy_crm.retainer as r')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .leftJoin('ludy_kernel.party as kp', (j) => j.onRef('kp.org_id', '=', 'p.org_id').onRef('kp.id', '=', 'p.duplicate_of'))
      .select([
        'r.id as retainer_id',
        'r.version as retainer_version',
        'r.source_kind',
        'r.source_deal_id',
        'r.source_order_id',
        'r.party_id',
        'p.name as party_name',
        'r.title',
        'r.cadence',
        'r.amount',
        'r.currency',
        'r.next_renewal_date',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.status', '=', 'active')
      .where('p.erased_at', 'is', null)
      .where('kp.erased_at', 'is', null)
      .where(sql<boolean>`(r.next_renewal_date - r.lead_days) <= ${todayVn}::date`)
      .where(
        sql<boolean>`(
          (r.source_kind = 'sales_order' AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order so
            WHERE so.org_id = r.org_id AND so.id = r.source_order_id AND so.status = 'confirmed'
          ))
          OR (r.source_kind = 'deal' AND EXISTS (
            SELECT 1 FROM ludy_crm.deal sd
            JOIN ludy_crm.pipeline_stage sps ON sps.org_id = sd.org_id AND sps.id = sd.stage_id
            WHERE sd.org_id = r.org_id AND sd.id = r.source_deal_id AND sps.kind = 'won'
          ))
        )`,
      )
      .orderBy('r.next_renewal_date', 'asc')
      .orderBy('r.id', 'asc')
      .limit(limit - out.length)
      .execute();

    for (const row of dueRetainers) {
      if (seenRetainers.has(row.retainer_id)) continue;
      const { lines, total } = await resolveRenewalQuoteLines(ctx, row, defaultVat, orgBaseCurrency);
      const itemRenewalDate = day(row.next_renewal_date) ?? todayVn;
      const itemValidUntil = itemRenewalDate > validUntil ? itemRenewalDate : validUntil;
      out.push({
        retainerId: row.retainer_id,
        retainerVersion: row.retainer_version,
        existingCycleId: null,
        existingRenewalDealId: null,
        renewalDate: itemRenewalDate,
        partyId: row.party_id,
        partyName: row.party_name,
        orgName,
        title: row.title,
        cadence: row.cadence as RetainerCadence,
        currency: row.currency,
        validUntil: itemValidUntil,
        lines,
        total,
        aiWordsAllowed,
      });
    }
    return out;
  },
});

export interface RetainerOpenCycleResult {
  opened: boolean;
  cycleId: string;
  renewalDealId: string;
  renewalDate: string;
  cycleNo: number;
}

export const retainerOpenCycle = defineCommand({
  name: 'crm.retainer.open_cycle',
  input: zRetainerOpenCycleInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input): Promise<RetainerOpenCycleResult> => {
    requireSystem(ctx);
    const todayVn = vietnamToday(ctx.now);

    // Serialize per retainer so concurrent sweeps never create two deals or advance next_renewal_date twice.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.retainer.cycle:${ctx.orgId}:${input.retainerId}`}, 0))`.execute(ctx.trx);

    const retainer = await ctx.trx
      .selectFrom('ludy_crm.retainer as r')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .leftJoin('ludy_kernel.party as kp', (j) => j.onRef('kp.org_id', '=', 'p.org_id').onRef('kp.id', '=', 'p.duplicate_of'))
      .select([
        'r.id',
        'r.source_kind',
        'r.source_deal_id',
        'r.source_order_id',
        'r.party_id',
        'r.title',
        'r.cadence',
        'r.status',
        'r.amount',
        'r.currency',
        'r.next_renewal_date',
        'r.anchor_day',
        'r.lead_days',
        'r.target_pipeline_id',
        'r.target_stage_id',
        'r.owner_user_id',
        'r.cycle_count',
        'r.version',
        'r.created_by',
        'p.erased_at as party_erased_at',
        'kp.erased_at as keeper_erased_at',
      ])
      .where('r.org_id', '=', ctx.orgId)
      .where('r.id', '=', input.retainerId)
      .forUpdate('r')
      .executeTakeFirst();
    if (!retainer) throw notFound();
    if (retainer.status !== 'active') {
      throw new DomainError('RETAINER_NOT_ACTIVE', 409, 'Lịch gia hạn không ở trạng thái hoạt động');
    }
    if (retainer.party_erased_at !== null || retainer.keeper_erased_at !== null) {
      throw new DomainError('PARTY_ERASED', 422, 'Khách hàng đã bị xóa dữ liệu cá nhân');
    }
    if (retainer.source_kind === 'sales_order') {
      const srcOrder = retainer.source_order_id
        ? await ctx.trx
            .selectFrom('ludy_crm.sales_order')
            .select(['status'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', retainer.source_order_id)
            .executeTakeFirst()
        : null;
      if (!srcOrder || srcOrder.status !== 'confirmed') {
        throw new DomainError('RETAINER_SOURCE_INACTIVE', 409, 'Đơn bán hàng gốc đã bị hủy nên không mở chu kỳ gia hạn mới');
      }
    } else if (retainer.source_kind === 'deal') {
      const srcDeal = retainer.source_deal_id
        ? await ctx.trx
            .selectFrom('ludy_crm.deal as d')
            .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
            .select(['s.kind as stage_kind'])
            .where('d.org_id', '=', ctx.orgId)
            .where('d.id', '=', retainer.source_deal_id)
            .executeTakeFirst()
        : null;
      if (!srcDeal || srcDeal.stage_kind !== 'won') {
        throw new DomainError('RETAINER_SOURCE_INACTIVE', 409, 'Cơ hội gốc không còn ở trạng thái thắng nên không mở chu kỳ gia hạn mới');
      }
    }

    const currentNextDate = day(retainer.next_renewal_date) ?? '';
    const renewalDate = input.dueDate ?? currentNextDate;

    // Idempotent check: if a cycle for (retainer_id, renewal_date) already exists, return it and ensure next_renewal_date advances past it.
    const existing = await ctx.trx
      .selectFrom('ludy_crm.retainer_cycle')
      .select(['id', 'renewal_deal_id', 'cycle_no'])
      .where('org_id', '=', ctx.orgId)
      .where('retainer_id', '=', retainer.id)
      .where('renewal_date', '=', renewalDate)
      .executeTakeFirst();
    if (existing) {
      if (currentNextDate <= renewalDate) {
        let advanced = advanceRetainerDate(renewalDate, retainer.cadence as RetainerCadence, retainer.anchor_day);
        for (let guard = 0; guard < 120; guard += 1) {
          if (advanced >= todayVn) {
            const dup = await ctx.trx
              .selectFrom('ludy_crm.retainer_cycle')
              .select(['id'])
              .where('org_id', '=', ctx.orgId)
              .where('retainer_id', '=', retainer.id)
              .where('renewal_date', '=', advanced)
              .executeTakeFirst();
            if (!dup) break;
          }
          advanced = advanceRetainerDate(advanced, retainer.cadence as RetainerCadence, retainer.anchor_day);
        }
        await ctx.trx
          .updateTable('ludy_crm.retainer')
          .set({
            next_renewal_date: advanced,
            version: retainer.version + 1,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', retainer.id)
          .execute();
      }
      return {
        opened: false,
        cycleId: existing.id,
        renewalDealId: existing.renewal_deal_id,
        renewalDate,
        cycleNo: existing.cycle_no,
      };
    }

    // Refuse stale sweep snapshots if a user edited next_renewal_date, amount, title, or cadence
    // between due_for_sweep and open_cycle; the next sweep tick picks up the updated schedule cleanly.
    if (
      (input.dueDate !== undefined && input.dueDate !== currentNextDate) ||
      (input.expectedVersion !== undefined && retainer.version !== input.expectedVersion)
    ) {
      throw new DomainError('RETAINER_SCHEDULE_CHANGED', 409, 'Lịch gia hạn đã thay đổi trước khi mở chu kỳ');
    }

    if (subtractRetainerDays(renewalDate, retainer.lead_days) > todayVn) {
      throw new DomainError('RETAINER_NOT_DUE', 409, 'Chưa đến thời điểm mở cơ hội gia hạn');
    }

    // Resolve target open stage (fall back safely to active org default pipeline if target was archived or removed).
    await lockPipeline(ctx);
    let stageId: string | null = null;
    if (retainer.target_stage_id) {
      const targetStage = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage as s')
        .innerJoin('ludy_crm.pipeline as p', (j) => j.onRef('p.org_id', '=', 's.org_id').onRef('p.id', '=', 's.pipeline_id'))
        .select(['s.id', 's.kind', 'p.archived_at'])
        .where('s.org_id', '=', ctx.orgId)
        .where('s.id', '=', retainer.target_stage_id)
        .executeTakeFirst();
      if (targetStage && targetStage.kind === 'open' && targetStage.archived_at === null) {
        stageId = targetStage.id;
      }
    }
    if (!stageId) {
      let pipelineId = retainer.target_pipeline_id;
      if (pipelineId) {
        const pl = await ctx.trx
          .selectFrom('ludy_crm.pipeline')
          .select(['id', 'archived_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', pipelineId)
          .executeTakeFirst();
        if (!pl || pl.archived_at !== null) pipelineId = null;
      }
      const stages = await ensureStages(ctx, pipelineId ?? (await ensureDefaultPipeline(ctx)));
      const firstOpen = stages.find((s) => s.kind === 'open');
      if (!firstOpen) throw new DomainError('STAGE_NOT_FOUND', 404, 'Không tìm thấy giai đoạn đang mở để tạo cơ hội gia hạn');
      stageId = firstOpen.id;
    }

    const lastDeal = await ctx.trx
      .selectFrom('ludy_crm.deal')
      .select(['sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('stage_id', '=', stageId)
      .orderBy('sort_key', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    const sortKey = keyBetween(lastDeal?.sort_key ?? null, null);

    // Ensure owner is still a member of the org (otherwise fall back to null).
    let ownerUserId = retainer.owner_user_id;
    if (ownerUserId) {
      const m = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', ownerUserId)
        .executeTakeFirst();
      if (!m) ownerUserId = null;
    }

    const suffix = ` (Gia hạn ${renewalDate})`;
    const dealTitle = `${retainer.title.slice(0, Math.max(1, 200 - suffix.length))}${suffix}`;

    const dealRow = await ctx.trx
      .insertInto('ludy_crm.deal')
      .values({
        org_id: ctx.orgId,
        party_id: retainer.party_id,
        title: dealTitle,
        amount: normalizeMoneyStr(retainer.amount),
        currency: retainer.currency,
        stage_id: stageId,
        sort_key: sortKey,
        expected_close: renewalDate,
        owner_user_id: ownerUserId,
        created_by: retainer.created_by,
        created_at: ctx.now,
        updated_by: retainer.created_by,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_crm.deal_stage_history')
      .values({
        org_id: ctx.orgId,
        deal_id: dealRow.id,
        from_stage_id: null,
        to_stage_id: stageId,
        changed_by: retainer.created_by,
        changed_at: ctx.now,
      })
      .execute();

    await snapshotDealAttribution(ctx, { dealId: dealRow.id, partyId: retainer.party_id });

    const cycleNo = retainer.cycle_count + 1;
    const cycleRow = await ctx.trx
      .insertInto('ludy_crm.retainer_cycle')
      .values({
        org_id: ctx.orgId,
        retainer_id: retainer.id,
        cycle_no: cycleNo,
        renewal_date: renewalDate,
        renewal_deal_id: dealRow.id,
        status: 'open',
        proposal_skipped: input.skipProposal === true,
        ai_origin: 'deterministic',
        opened_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    let nextDate = advanceRetainerDate(renewalDate, retainer.cadence as RetainerCadence, retainer.anchor_day);
    for (let guard = 0; guard < 120; guard += 1) {
      if (nextDate >= todayVn) {
        const dup = await ctx.trx
          .selectFrom('ludy_crm.retainer_cycle')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('retainer_id', '=', retainer.id)
          .where('renewal_date', '=', nextDate)
          .executeTakeFirst();
        if (!dup) break;
      }
      nextDate = advanceRetainerDate(nextDate, retainer.cadence as RetainerCadence, retainer.anchor_day);
    }
    await ctx.trx
      .updateTable('ludy_crm.retainer')
      .set({
        next_renewal_date: nextDate,
        cycle_count: cycleNo,
        version: retainer.version + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', retainer.id)
      .execute();

    ctx.audit({
      retainerId: retainer.id,
      cycleId: cycleRow.id,
      cycleNo,
      renewalDealId: dealRow.id,
      renewalDate,
      nextRenewalDate: nextDate,
      cadence: retainer.cadence,
    });
    await ctx.activity('kernel.party', retainer.party_id, 'retainer.cycle_opened', 'Tự động mở cơ hội gia hạn định kỳ');
    await ctx.emit('crm.retainer.cycle_opened', {
      retainerId: retainer.id,
      cycleId: cycleRow.id,
      renewalDealId: dealRow.id,
      renewalDate,
      cycleNo,
    });

    return {
      opened: true,
      cycleId: cycleRow.id,
      renewalDealId: dealRow.id,
      renewalDate,
      cycleNo,
    };
  },
});

export const retainerPrepareRenewalProposal = defineCommand({
  name: 'crm.retainer.prepare_renewal_proposal',
  input: zCrmRetainerRenewalPayload,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.retainer', id: input.retainerId }),
  handler: async (ctx, input) => {
    requireSystem(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.retainer.proposal:${ctx.orgId}:${input.cycleId}`}, 0))`.execute(ctx.trx);

    const cycle = await ctx.trx
      .selectFrom('ludy_crm.retainer_cycle as rc')
      .innerJoin('ludy_crm.retainer as r', (j) => j.onRef('r.org_id', '=', 'rc.org_id').onRef('r.id', '=', 'rc.retainer_id'))
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .leftJoin('ludy_kernel.party as kp', (j) => j.onRef('kp.org_id', '=', 'p.org_id').onRef('kp.id', '=', 'p.duplicate_of'))
      .select([
        'rc.id',
        'rc.retainer_id',
        'rc.renewal_deal_id',
        'rc.renewal_date',
        'rc.proposal_id',
        'rc.quote_id',
        'rc.status',
        'r.party_id',
        'r.cadence',
        'r.status as retainer_status',
        'p.erased_at as party_erased_at',
        'kp.erased_at as keeper_erased_at',
      ])
      .where('rc.org_id', '=', ctx.orgId)
      .where('rc.id', '=', input.cycleId)
      .forUpdate('rc')
      .executeTakeFirst();

    if (!cycle || cycle.retainer_id !== input.retainerId) {
      throw new DomainError('RETAINER_CYCLE_NOT_FOUND', 404, 'Không tìm thấy chu kỳ gia hạn này');
    }
    if (cycle.retainer_status === 'cancelled') {
      throw new DomainError('RETAINER_CANCELLED', 409, 'Lịch gia hạn đã hủy');
    }
    if (cycle.party_erased_at !== null || cycle.keeper_erased_at !== null || cycle.party_id !== input.partyId) {
      throw new DomainError('PARTY_INVALID', 422, 'Thông tin khách hàng của chu kỳ gia hạn không hợp lệ');
    }
    if (cycle.renewal_deal_id !== input.renewalDealId || day(cycle.renewal_date) !== input.renewalDate) {
      throw new DomainError('RETAINER_CYCLE_MISMATCH', 422, 'Chu kỳ gia hạn không khớp cơ hội hoặc ngày gia hạn');
    }
    if (cycle.proposal_id !== null || cycle.quote_id !== null) {
      throw new DomainError('PROPOSAL_ALREADY_EXISTS', 409, 'Chu kỳ gia hạn này đã có đề xuất hoặc báo giá');
    }
    const { rows: existingProposal } = await sql<{ id: string }>`
      SELECT id
      FROM ludy_kernel.proposal
      WHERE org_id = ${ctx.orgId}::uuid
        AND command = 'crm.retainer.renewal_approve'
        AND status IN ('pending', 'approved', 'executed')
        AND payload ->> 'cycleId' = ${cycle.id}
      LIMIT 1
    `.execute(ctx.trx);
    if (existingProposal.length > 0) {
      throw new DomainError('PROPOSAL_ALREADY_EXISTS', 409, 'Chu kỳ gia hạn này đã có đề xuất hoặc báo giá');
    }

    // Validate every item line's positive quantity/price, arithmetic, and VAT rate before filing the proposal.
    const minorUnits = CURRENCY_MINOR_UNITS[input.currency.toUpperCase()] ?? 0;
    let itemCount = 0;
    for (const line of input.lines) {
      if (line.kind !== 'item') continue;
      itemCount += 1;
      if (money(line.quantity).lte(0)) {
        throw new DomainError('QUOTE_QUANTITY_INVALID', 422, 'Số lượng trên dòng báo giá gia hạn phải lớn hơn 0');
      }
      if (money(line.unitPrice).lte(0)) {
        throw new DomainError('QUOTE_PRICE_INVALID', 422, 'Đơn giá trên dòng báo giá gia hạn phải lớn hơn 0');
      }
      const vat = normalizeVatRate(line.vatRate);
      if (!vat) throw new DomainError('QUOTE_VAT_INVALID', 422, 'Thuế suất VAT trên dòng báo giá gia hạn không hợp lệ');
      computeLineTotals({
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        discountPercent: line.discountPercent ?? '0',
        vatRate: vat,
        minorUnits,
      });
    }
    if (itemCount === 0) {
      throw new DomainError('QUOTE_LINES_EMPTY', 422, 'Báo giá gia hạn cần ít nhất một hạng mục có đơn giá dương');
    }

    ctx.audit({
      retainerId: input.retainerId,
      cycleId: input.cycleId,
      renewalDealId: input.renewalDealId,
      lineCount: input.lines.length,
      aiOrigin: input.aiOrigin,
    });

    return {
      kind: CRM_RETAINER_RENEWAL_KIND,
      command: 'crm.retainer.renewal_approve',
      title: 'Duyệt báo giá và tin nhắn gia hạn định kỳ',
      payload: input satisfies CrmRetainerRenewalPayload,
      tainted: input.aiOrigin === 'ai',
    };
  },
});

const zRetainerLinkProposal = z.strictObject({
  cycleId: zId,
  proposalId: zId,
  checkinDraft: z.string().trim().min(1).max(RETAINER_CHECKIN_DRAFT_MAX),
  aiOrigin: zRetainerCycleAiOrigin,
});

export const retainerLinkProposal = defineCommand({
  name: 'crm.retainer.link_proposal',
  input: zRetainerLinkProposal,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'crm.retainer', id: input.cycleId }),
  handler: async (ctx, input): Promise<{ linked: boolean }> => {
    requireSystem(ctx);
    const prop = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'command'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .executeTakeFirst();
    if (!prop || prop.command !== 'crm.retainer.renewal_approve') {
      throw new DomainError('PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất gia hạn hợp lệ');
    }
    const updated = await ctx.trx
      .updateTable('ludy_crm.retainer_cycle')
      .set({
        proposal_id: input.proposalId,
        checkin_draft: input.checkinDraft,
        ai_origin: input.aiOrigin,
        status: 'proposal_pending',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.cycleId)
      .where('status', '=', 'open')
      .where('proposal_id', 'is', null)
      .returning('id')
      .executeTakeFirst();

    ctx.audit({ cycleId: input.cycleId, proposalId: input.proposalId, aiOrigin: input.aiOrigin, linked: Boolean(updated) });
    return { linked: Boolean(updated) };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Human-approved proposal command (runs as approving owner/admin -> crm.quote.save + crm.activity.create)
// ---------------------------------------------------------------------------------------------------------------

export const retainerRenewalApprove = defineCommand({
  name: 'crm.retainer.renewal_approve',
  input: zCrmRetainerRenewalApproveInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: CRM_RETAINER_RENEWAL_KIND,
  target: (input) => ({ type: 'crm.retainer', id: input.payload.retainerId }),
  handler: async (ctx, input): Promise<{ quoteId: string; cycleId: string; renewalDealId: string }> => {
    requireApprover(ctx);
    const payload = input.payload;

    const cycle = await ctx.trx
      .selectFrom('ludy_crm.retainer_cycle as rc')
      .innerJoin('ludy_crm.retainer as r', (j) => j.onRef('r.org_id', '=', 'rc.org_id').onRef('r.id', '=', 'rc.retainer_id'))
      .innerJoin('ludy_crm.deal as d', (j) => j.onRef('d.org_id', '=', 'rc.org_id').onRef('d.id', '=', 'rc.renewal_deal_id'))
      .innerJoin('ludy_crm.pipeline_stage as ps', (j) => j.onRef('ps.org_id', '=', 'd.org_id').onRef('ps.id', '=', 'd.stage_id'))
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'r.org_id').onRef('p.id', '=', 'r.party_id'))
      .leftJoin('ludy_kernel.party as kp', (j) => j.onRef('kp.org_id', '=', 'p.org_id').onRef('kp.id', '=', 'p.duplicate_of'))
      .select([
        'rc.id',
        'rc.retainer_id',
        'rc.renewal_deal_id',
        'rc.quote_id',
        'r.party_id',
        'r.status as retainer_status',
        'ps.kind as deal_stage_kind',
        'p.erased_at as party_erased_at',
        'kp.erased_at as keeper_erased_at',
      ])
      .where('rc.org_id', '=', ctx.orgId)
      .where('rc.id', '=', payload.cycleId)
      .forUpdate('rc')
      .executeTakeFirst();

    if (!cycle || cycle.retainer_id !== payload.retainerId || cycle.renewal_deal_id !== payload.renewalDealId) {
      throw new DomainError('RETAINER_CYCLE_NOT_FOUND', 404, 'Không tìm thấy chu kỳ gia hạn cần duyệt');
    }
    if (cycle.retainer_status === 'cancelled') {
      throw new DomainError('RETAINER_CANCELLED', 409, 'Lịch gia hạn này đã bị hủy');
    }
    if (cycle.deal_stage_kind !== 'open') {
      throw new DomainError('RETAINER_DEAL_CLOSED', 409, 'Cơ hội gia hạn đã đóng nên không thể tạo báo giá mới');
    }
    if (cycle.party_erased_at !== null || cycle.keeper_erased_at !== null || cycle.party_id !== payload.partyId) {
      throw new DomainError('PARTY_ERASED', 422, 'Khách hàng đã bị xóa dữ liệu cá nhân nên không thể tạo báo giá gia hạn');
    }
    if (cycle.quote_id !== null) {
      throw new DomainError('RETAINER_CYCLE_ALREADY_QUOTED', 409, 'Chu kỳ gia hạn này đã được tạo báo giá trước đó');
    }

    // Runs as the approving human owner/admin, honoring the quote-line-no-system-writer invariant.
    // Do not copy checkinDraft into quote.remarks (commercial quote PDF); it lives only in the CRM activity log below.
    // If the proposal was approved after its original validUntil date, refresh validity from today so the draft quote is not born expired.
    const todayVn = vietnamToday(ctx.now);
    const effectiveValidUntil = payload.validUntil >= todayVn ? payload.validUntil : addDaysIso(todayVn, QUOTE_VALID_DAYS_DEFAULT);
    const savedQuote = await ctx.run<{ id: string }>('crm.quote.save', {
      dealId: payload.renewalDealId,
      validUntil: effectiveValidUntil,
      currency: payload.currency,
      lines: payload.lines,
    });

    // Save the approved check-in draft as a CRM deal note ready for human copy/send (zero auto-send).
    await ctx.run('crm.activity.create', {
      partyId: payload.partyId,
      dealId: payload.renewalDealId,
      kind: 'note',
      title: 'Dự thảo tin nhắn gia hạn định kỳ',
      summary: payload.checkinDraft,
    });

    await ctx.trx
      .updateTable('ludy_crm.retainer_cycle')
      .set({
        quote_id: savedQuote.id,
        status: 'quoted',
        checkin_draft: payload.checkinDraft,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', cycle.id)
      .execute();

    ctx.audit({
      retainerId: payload.retainerId,
      cycleId: cycle.id,
      renewalDealId: payload.renewalDealId,
      quoteId: savedQuote.id,
      aiOrigin: payload.aiOrigin,
      approved_command: 'crm.quote.save',
    });
    await ctx.emit('crm.retainer.renewal_approved', {
      retainerId: payload.retainerId,
      cycleId: cycle.id,
      renewalDealId: payload.renewalDealId,
      quoteId: savedQuote.id,
    });

    return {
      quoteId: savedQuote.id,
      cycleId: cycle.id,
      renewalDealId: payload.renewalDealId,
    };
  },
});

export const retainerCommands = [
  retainerCreate,
  retainerUpdate,
  retainerPause,
  retainerResume,
  retainerCancel,
  retainerOpenCycle,
  retainerPrepareRenewalProposal,
  retainerLinkProposal,
  retainerRenewalApprove,
];

export const retainerQueries = [retainerList, retainerGet, retainerBySource, retainerDueForSweep];
