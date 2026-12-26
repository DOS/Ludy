// SPDX-License-Identifier: AGPL-3.0-only
// Sales Order Returns, Exchanges, and Warranty Claims (#12631, Wave H5).
// - Strictly order-line-bound (composite FK to delivered sales_order_line; never a generic helpdesk queue).
// - Human approves every decision and 1-click replacement Sales Order draft; NEVER auto-posts refunds to Finance ledger.
// - Deterministic warranty expiration check and rolling 30-day SKU defect/return spike detection work 100% with AI off.
// - Zero cross-module SQL: queries ONLY ludy_crm and ludy_kernel tables.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  ORDER_RETURN_SPIKE_THRESHOLD,
  ORDER_RETURN_SPIKE_WINDOW_DAYS,
  vietnamToday,
  zId,
  zMcpOrderReturnClaimsInput,
  zMcpOrderReturnClaimsResult,
  zOrderReturnClaimCloseInput,
  zOrderReturnClaimCreateInput,
  zOrderReturnClaimCreateReplacementInput,
  zOrderReturnClaimDecideInput,
  zOrderReturnClaimGetInput,
  zOrderReturnClaimListInput,
  type LocalizationPack,
  type McpOrderReturnClaimsResult,
  type OrderReturnClaimItem,
  type OrderReturnClaimListResult,
  type OrderReturnClaimReplacementCreated,
  type OrderReturnClaimSourceChannel,
  type OrderReturnClaimStatus,
  type OrderReturnClaimSummary,
  type OrderReturnClaimType,
  type OrderReturnSkuSpike,
  type OrderWarrantyWakeState,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { clawbackAffiliateCommissionForReturnInTrx, reverseAffiliateClawbackForReturnInTrx } from './affiliates.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const REPLACEMENT_DESC_MAX = 500;

const iso = (value: Date | string): string => new Date(value).toISOString();
const isoOrNull = (value: Date | string | null): string | null => (value === null ? null : new Date(value).toISOString());
const dayStr = (value: Date | string): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const dayStrOrNull = (value: Date | string | null): string | null => (value === null ? null : dayStr(value));

function requireHumanUser(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp ||
    ctx.actor.extension ||
    ctx.actor.bot ||
    ctx.agent ||
    ctx.memberVy ||
    ctx.memberBriefing
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên ứng dụng mới thực hiện được thao tác này');
  }
  return ctx.actor.userId;
}

export function warrantyStateOf(
  warrantyMonths: number | null,
  warrantyValidAtClaim: boolean | null,
): OrderWarrantyWakeState {
  if (warrantyMonths === null || warrantyValidAtClaim === null) return 'none';
  return warrantyValidAtClaim ? 'valid' : 'expired';
}

interface RawClaimRow {
  id: string;
  sales_order_id: string;
  order_number: string;
  order_date: Date | string;
  order_currency: string;
  line_no: number;
  line_description: string;
  line_unit: string | null;
  line_unit_price: string | null;
  party_id: string;
  party_name: string | null;
  stock_item_id: string | null;
  claim_type: string;
  status: string;
  quantity: string;
  reason: string;
  evidence_note: string | null;
  source_channel: string;
  warranty_months_snapshot: number | null;
  delivered_on: Date | string | null;
  warranty_expires_on: Date | string | null;
  warranty_valid_at_claim: boolean | null;
  resolution_note: string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  closed_by: string | null;
  closed_at: Date | string | null;
  replacement_order_id: string | null;
  replacement_order_number: string | null;
  replacement_order_status: string | null;
  tainted: boolean;
  erased_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  sku_claim_count_30d: string;
}

function mapClaimRow(r: RawClaimRow): OrderReturnClaimItem {
  const skuCount = Number(r.sku_claim_count_30d ?? 0);
  return {
    id: r.id,
    salesOrderId: r.sales_order_id,
    orderNumber: r.order_number,
    orderDate: dayStr(r.order_date),
    orderCurrency: r.order_currency,
    lineNo: Number(r.line_no),
    lineDescription: r.line_description,
    lineUnit: r.line_unit,
    lineUnitPrice: r.line_unit_price === null ? null : money(r.line_unit_price).toFixed(),
    partyId: r.party_id,
    partyName: r.party_name,
    stockItemId: r.stock_item_id,
    claimType: r.claim_type as OrderReturnClaimType,
    status: r.status as OrderReturnClaimStatus,
    quantity: money(r.quantity).toFixed(),
    reason: r.reason,
    evidenceNote: r.evidence_note,
    sourceChannel: r.source_channel as OrderReturnClaimSourceChannel,
    warrantyMonths: r.warranty_months_snapshot === null ? null : Number(r.warranty_months_snapshot),
    deliveredOn: dayStrOrNull(r.delivered_on),
    warrantyExpiresOn: dayStrOrNull(r.warranty_expires_on),
    warrantyValidAtClaim: r.warranty_valid_at_claim,
    resolutionNote: r.resolution_note,
    decidedBy: r.decided_by,
    decidedAt: isoOrNull(r.decided_at),
    closedBy: r.closed_by,
    closedAt: isoOrNull(r.closed_at),
    replacementOrderId: r.replacement_order_id,
    replacementOrderNumber: r.replacement_order_number,
    replacementOrderStatus: (r.replacement_order_status as 'pending_confirmation' | 'confirmed' | 'cancelled' | null) ?? null,
    tainted: r.tainted,
    erasedAt: isoOrNull(r.erased_at),
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    skuClaimCount30d: skuCount,
    skuDefectSpike: skuCount >= ORDER_RETURN_SPIKE_THRESHOLD,
  };
}

async function loadClaimItem(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  claimId: string,
  now: Date = new Date(),
): Promise<OrderReturnClaimItem | null> {
  const spikeSince = new Date(now.getTime() - ORDER_RETURN_SPIKE_WINDOW_DAYS * DAY_MS);
  const { rows } = await sql<RawClaimRow>`
    SELECT c.id,
           c.sales_order_id,
           o.number AS order_number,
           o.order_date,
           o.currency AS order_currency,
           c.line_no,
           sl.description AS line_description,
           sl.unit AS line_unit,
           sl.unit_price::text AS line_unit_price,
           c.party_id,
           CASE WHEN p.erased_at IS NULL THEN p.name ELSE NULL END AS party_name,
           c.stock_item_id,
           c.claim_type,
           c.status,
           c.quantity::text AS quantity,
           c.reason,
           c.evidence_note,
           c.source_channel,
           c.warranty_months_snapshot,
           c.delivered_on,
           c.warranty_expires_on,
           c.warranty_valid_at_claim,
           c.resolution_note,
           c.decided_by,
           c.decided_at,
           c.closed_by,
           c.closed_at,
           c.replacement_order_id,
           ro.number AS replacement_order_number,
           ro.status AS replacement_order_status,
           c.tainted,
           c.erased_at,
           c.created_by,
           c.created_at,
           c.updated_at,
           (
             SELECT pg_catalog.count(*)::text
             FROM ludy_crm.order_return_claim c2
             JOIN ludy_crm.sales_order_line sl2
               ON sl2.org_id = c2.org_id AND sl2.order_id = c2.sales_order_id AND sl2.line_no = c2.line_no
             WHERE c2.org_id = c.org_id
               AND c2.erased_at IS NULL
               AND c2.created_at >= ${spikeSince}::timestamptz
               AND (
                 (c.stock_item_id IS NOT NULL AND c2.stock_item_id = c.stock_item_id)
                 OR (c.stock_item_id IS NULL AND c2.stock_item_id IS NULL AND pg_catalog.lower(pg_catalog.btrim(sl2.description)) = pg_catalog.lower(pg_catalog.btrim(sl.description)))
               )
           ) AS sku_claim_count_30d
    FROM ludy_crm.order_return_claim c
    JOIN ludy_crm.sales_order o ON o.org_id = c.org_id AND o.id = c.sales_order_id
    JOIN ludy_crm.sales_order_line sl ON sl.org_id = c.org_id AND sl.order_id = c.sales_order_id AND sl.line_no = c.line_no
    LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
    LEFT JOIN ludy_crm.sales_order ro ON ro.org_id = c.org_id AND ro.id = c.replacement_order_id
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.id = ${claimId}::uuid
    LIMIT 1`.execute(ctx.trx);
  return rows[0] ? mapClaimRow(rows[0]) : null;
}

async function loadSkuSpikes(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date = new Date(),
): Promise<OrderReturnSkuSpike[]> {
  const spikeSince = new Date(now.getTime() - ORDER_RETURN_SPIKE_WINDOW_DAYS * DAY_MS);
  const { rows } = await sql<{
    stock_item_id: string | null;
    label: string;
    claim_count: string;
    open_count: string;
  }>`
    SELECT
      c.stock_item_id,
      pg_catalog.min(sl.description) AS label,
      pg_catalog.count(*)::text AS claim_count,
      pg_catalog.count(*) FILTER (WHERE c.status IN ('submitted', 'reviewing'))::text AS open_count
    FROM ludy_crm.order_return_claim c
    JOIN ludy_crm.sales_order_line sl
      ON sl.org_id = c.org_id AND sl.order_id = c.sales_order_id AND sl.line_no = c.line_no
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.erased_at IS NULL
      AND c.created_at >= ${spikeSince}::timestamptz
    GROUP BY c.stock_item_id, CASE WHEN c.stock_item_id IS NULL THEN pg_catalog.lower(pg_catalog.btrim(sl.description)) ELSE '' END
    HAVING pg_catalog.count(*) >= 2
    ORDER BY pg_catalog.count(*) DESC, pg_catalog.min(sl.description) ASC
    LIMIT 10`.execute(ctx.trx);

  return rows.map((r) => {
    const count = Number(r.claim_count);
    return {
      stockItemId: r.stock_item_id,
      label: r.label,
      claimCount30d: count,
      openCount: Number(r.open_count),
      isSpike: count >= ORDER_RETURN_SPIKE_THRESHOLD,
    };
  });
}

async function loadClaimSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  skuSpikes: readonly OrderReturnSkuSpike[],
): Promise<OrderReturnClaimSummary> {
  const { rows } = await sql<{
    open_count: string;
    reviewing_count: string;
    approved_exchange_count: string;
    approved_refund_pending_count: string;
    warranty_repair_count: string;
    closed_count: string;
    total_count: string;
  }>`
    SELECT
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status IN ('submitted', 'reviewing'))::text AS open_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status = 'reviewing')::text AS reviewing_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status = 'approved_exchange')::text AS approved_exchange_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status = 'approved_refund_pending')::text AS approved_refund_pending_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status = 'warranty_repair')::text AS warranty_repair_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL AND c.status = 'closed')::text AS closed_count,
      pg_catalog.count(*) FILTER (WHERE c.erased_at IS NULL)::text AS total_count
    FROM ludy_crm.order_return_claim c
    WHERE c.org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);
  const r = rows[0];
  return {
    openCount: Number(r?.open_count ?? 0),
    reviewingCount: Number(r?.reviewing_count ?? 0),
    approvedExchangeCount: Number(r?.approved_exchange_count ?? 0),
    approvedRefundPendingCount: Number(r?.approved_refund_pending_count ?? 0),
    warrantyRepairCount: Number(r?.warranty_repair_count ?? 0),
    closedCount: Number(r?.closed_count ?? 0),
    totalCount: Number(r?.total_count ?? 0),
    spikeCount: skuSpikes.filter((s) => s.isSpike).length,
  };
}

export const orderReturnClaimList = defineQuery({
  name: 'crm.order_return_claim.list',
  input: zOrderReturnClaimListInput,
  access: ALL,
  handler: async (ctx, input): Promise<OrderReturnClaimListResult> => {
    const now = new Date();
    const spikeSince = new Date(now.getTime() - ORDER_RETURN_SPIKE_WINDOW_DAYS * DAY_MS);
    const statusFilter =
      input.status === 'open'
        ? sql`c.status IN ('submitted', 'reviewing')`
        : input.status === 'decided'
          ? sql`c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending', 'warranty_repair', 'rejected')`
          : input.status === 'closed'
            ? sql`c.status = 'closed'`
            : input.status === 'all'
              ? sql`true`
              : sql`c.status = ${input.status}`;

    const typeFilter = input.claimType ? sql`c.claim_type = ${input.claimType}` : sql`true`;
    const orderFilter = input.salesOrderId ? sql`c.sales_order_id = ${input.salesOrderId}::uuid` : sql`true`;
    const partyFilter = input.partyId ? sql`c.party_id = ${input.partyId}::uuid` : sql`true`;

    const [{ rows }, skuSpikes] = await Promise.all([
      sql<RawClaimRow>`
        SELECT c.id,
               c.sales_order_id,
               o.number AS order_number,
               o.order_date,
               o.currency AS order_currency,
               c.line_no,
               sl.description AS line_description,
               sl.unit AS line_unit,
               sl.unit_price::text AS line_unit_price,
               c.party_id,
               CASE WHEN p.erased_at IS NULL THEN p.name ELSE NULL END AS party_name,
               c.stock_item_id,
               c.claim_type,
               c.status,
               c.quantity::text AS quantity,
               c.reason,
               c.evidence_note,
               c.source_channel,
               c.warranty_months_snapshot,
               c.delivered_on,
               c.warranty_expires_on,
               c.warranty_valid_at_claim,
               c.resolution_note,
               c.decided_by,
               c.decided_at,
               c.closed_by,
               c.closed_at,
               c.replacement_order_id,
               ro.number AS replacement_order_number,
               ro.status AS replacement_order_status,
               c.tainted,
               c.erased_at,
               c.created_by,
               c.created_at,
               c.updated_at,
               (
                 SELECT pg_catalog.count(*)::text
                 FROM ludy_crm.order_return_claim c2
                 JOIN ludy_crm.sales_order_line sl2
                   ON sl2.org_id = c2.org_id AND sl2.order_id = c2.sales_order_id AND sl2.line_no = c2.line_no
                 WHERE c2.org_id = c.org_id
                   AND c2.erased_at IS NULL
                   AND c2.created_at >= ${spikeSince}::timestamptz
                   AND (
                     (c.stock_item_id IS NOT NULL AND c2.stock_item_id = c.stock_item_id)
                     OR (c.stock_item_id IS NULL AND c2.stock_item_id IS NULL AND pg_catalog.lower(pg_catalog.btrim(sl2.description)) = pg_catalog.lower(pg_catalog.btrim(sl.description)))
                   )
               ) AS sku_claim_count_30d
        FROM ludy_crm.order_return_claim c
        JOIN ludy_crm.sales_order o ON o.org_id = c.org_id AND o.id = c.sales_order_id
        JOIN ludy_crm.sales_order_line sl ON sl.org_id = c.org_id AND sl.order_id = c.sales_order_id AND sl.line_no = c.line_no
        LEFT JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
        LEFT JOIN ludy_crm.sales_order ro ON ro.org_id = c.org_id AND ro.id = c.replacement_order_id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.erased_at IS NULL
          AND ${statusFilter}
          AND ${typeFilter}
          AND ${orderFilter}
          AND ${partyFilter}
        ORDER BY (c.status IN ('submitted', 'reviewing')) DESC, c.created_at DESC, c.id DESC
        LIMIT ${input.limit + 1} OFFSET ${input.offset}`.execute(ctx.trx),
      loadSkuSpikes(ctx, now),
    ]);

    const summary = await loadClaimSummary(ctx, skuSpikes);
    const hasMore = rows.length > input.limit;
    return {
      items: rows.slice(0, input.limit).map(mapClaimRow),
      hasMore,
      summary,
      skuSpikes,
    };
  },
});

export const orderReturnClaimGet = defineQuery({
  name: 'crm.order_return_claim.get',
  input: zOrderReturnClaimGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<OrderReturnClaimItem> => {
    const item = await loadClaimItem(ctx, input.claimId);
    if (!item || item.erasedAt !== null) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }
    return item;
  },
});

// Internal human creation of a return/exchange/warranty claim on a delivered sales order line (R1).
export const orderReturnClaimCreate = defineCommand({
  name: 'crm.order_return_claim.create',
  input: zOrderReturnClaimCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.sales_order', id: input.salesOrderId }),
  handler: async (ctx, input): Promise<OrderReturnClaimItem> => {
    const userId = requireHumanUser(ctx);

    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'party_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.salesOrderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) {
      throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng này');
    }
    if (order.status !== 'confirmed') {
      throw new DomainError('ORDER_NOT_CONFIRMED', 409, 'Chỉ tạo yêu cầu đổi trả / bảo hành cho đơn hàng đã xác nhận');
    }

    let canonicalPartyId = order.party_id;
    for (let hops = 0; hops < 10; hops++) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'erased_at', 'duplicate_of'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', canonicalPartyId)
        .executeTakeFirst();
      if (!party || party.erased_at !== null) {
        throw new DomainError('PARTY_ERASED', 409, 'Khách hàng đã xóa dữ liệu cá nhân nên không thể tạo yêu cầu');
      }
      if (party.duplicate_of === null) {
        break;
      }
      canonicalPartyId = party.duplicate_of;
      if (hops === 9) {
        throw new DomainError('PARTY_MERGED', 409, 'Liên hệ đã được gộp; vui lòng thao tác trên liên hệ chính');
      }
    }

    const line = await ctx.trx
      .selectFrom('ludy_crm.sales_order_line')
      .select(['line_no', 'kind', 'stock_item_id', 'warranty_months'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', order.id)
      .where('line_no', '=', input.lineNo)
      .executeTakeFirst();
    if (!line || line.kind !== 'item') {
      throw new DomainError('ORDER_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng hàng hóa này trên đơn hàng');
    }

    const { rows: dlvRows } = await sql<{ delivered_qty: string; delivered_on: string | null }>`
      SELECT
        COALESCE(pg_catalog.sum(d.quantity), 0)::text AS delivered_qty,
        pg_catalog.max(d.delivered_on)::text AS delivered_on
      FROM ludy_crm.sales_order_delivery d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.order_id = ${order.id}::uuid
        AND d.line_no = ${line.line_no}
        AND d.kind = 'delivery'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_crm.sales_order_delivery r
          WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
        )`.execute(ctx.trx);

    const deliveredQty = money(dlvRows[0]?.delivered_qty ?? '0');
    const deliveredOn = dlvRows[0]?.delivered_on ?? null;
    if (deliveredQty.lessThanOrEqualTo(0) || deliveredOn === null) {
      throw new DomainError('ORDER_LINE_NOT_DELIVERED', 409, 'Dòng hàng chưa được đánh dấu đã giao nên chưa thể tạo yêu cầu');
    }
    let availableQty = deliveredQty;
    if (input.claimType === 'return' || input.claimType === 'exchange') {
      const { rows: priorRows } = await sql<{ prior_qty: string }>`
        SELECT COALESCE(pg_catalog.sum(c.quantity), 0)::text AS prior_qty
        FROM ludy_crm.order_return_claim c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.sales_order_id = ${order.id}::uuid
          AND c.line_no = ${line.line_no}
          AND c.erased_at IS NULL
          AND (
            c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending')
            OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
            OR (
              c.replacement_order_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM ludy_crm.sales_order ro
                WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
              )
            )
          )`.execute(ctx.trx);
      availableQty = deliveredQty.minus(money(priorRows[0]?.prior_qty ?? '0'));
    }
    if (money(input.quantity).greaterThan(availableQty)) {
      throw new DomainError('CLAIM_QUANTITY_EXCEEDS_DELIVERED', 422, 'Số lượng yêu cầu vượt quá số lượng đã giao còn lại');
    }
    if (input.claimType === 'warranty' && line.warranty_months === null) {
      throw new DomainError('WARRANTY_NOT_CONFIGURED', 422, 'Dòng hàng này không áp dụng chính sách bảo hành');
    }

    let warrantyExpiresOn: string | null = null;
    let warrantyValidAtClaim: boolean | null = null;
    if (line.warranty_months !== null) {
      const { rows: wRows } = await sql<{ expires_on: string; valid: boolean }>`
        SELECT
          (${deliveredOn}::date + pg_catalog.make_interval(months => ${line.warranty_months}::int))::date::text AS expires_on,
          ((${ctx.now}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= (${deliveredOn}::date + pg_catalog.make_interval(months => ${line.warranty_months}::int))::date) AS valid`.execute(ctx.trx);
      warrantyExpiresOn = wRows[0]?.expires_on ?? null;
      warrantyValidAtClaim = wRows[0]?.valid ?? null;
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.order_return_claim:${ctx.orgId}:${order.id}:${line.line_no}`}, 0))`.execute(ctx.trx);

    const existingOpen = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('sales_order_id', '=', order.id)
      .where('line_no', '=', line.line_no)
      .where('status', 'in', ['submitted', 'reviewing'])
      .executeTakeFirst();
    if (existingOpen) {
      throw new DomainError('ORDER_RETURN_CLAIM_ALREADY_OPEN', 409, 'Dòng hàng này đang có một yêu cầu đổi trả / bảo hành chưa xử lý xong');
    }

    const evidenceNote = input.evidenceNote && input.evidenceNote.trim().length > 0 ? input.evidenceNote.trim() : null;
    const inserted = await ctx.trx
      .insertInto('ludy_crm.order_return_claim')
      .values({
        org_id: ctx.orgId,
        sales_order_id: order.id,
        line_no: line.line_no,
        party_id: canonicalPartyId,
        stock_item_id: line.stock_item_id,
        claim_type: input.claimType,
        status: 'submitted',
        quantity: input.quantity,
        reason: input.reason.trim(),
        evidence_note: evidenceNote,
        source_channel: 'internal',
        warranty_months_snapshot: line.warranty_months,
        delivered_on: deliveredOn,
        warranty_expires_on: warrantyExpiresOn,
        warranty_valid_at_claim: warrantyValidAtClaim,
        tainted: false,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') {
          throw new DomainError('ORDER_RETURN_CLAIM_ALREADY_OPEN', 409, 'Dòng hàng này đang có một yêu cầu đổi trả / bảo hành chưa xử lý xong');
        }
        throw error;
      });

    ctx.audit({
      claimId: inserted.id,
      salesOrderId: order.id,
      lineNo: line.line_no,
      claimType: input.claimType,
      sourceChannel: 'internal',
      warrantyValidAtClaim,
    });
    await ctx.activity('kernel.party', canonicalPartyId, 'order_return_claim.created', 'Ghi nhận yêu cầu đổi trả / bảo hành cho đơn hàng');
    const created = await loadClaimItem(ctx, inserted.id, ctx.now);
    if (!created) throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu vừa tạo');
    return created;
  },
});

// Human decision on a return/exchange/warranty claim (R1; NEVER auto-posts refunds to Finance ledger).
export const orderReturnClaimDecide = defineCommand({
  name: 'crm.order_return_claim.decide',
  input: zOrderReturnClaimDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.order_return_claim', id: input.claimId }),
  handler: async (ctx, input): Promise<OrderReturnClaimItem> => {
    const userId = requireHumanUser(ctx);

    // Lock sales_order before order_return_claim (matching create lock order) to prevent deadlocks
    // while enforcing cumulative delivered-quantity limits on compensating decisions.
    const claimRef = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select(['sales_order_id', 'line_no'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();
    if (!claimRef) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }
    await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimRef.sales_order_id)
      .forUpdate()
      .executeTakeFirst();
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.order_return_claim:${ctx.orgId}:${claimRef.sales_order_id}:${claimRef.line_no}`}, 0))`.execute(ctx.trx);

    const claim = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select(['id', 'sales_order_id', 'line_no', 'party_id', 'quantity', 'status', 'replacement_order_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim || claim.erased_at !== null) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }
    if (claim.status === 'closed') {
      throw new DomainError('ORDER_RETURN_CLAIM_CLOSED', 409, 'Yêu cầu đã đóng, không thể thay đổi quyết định');
    }

    if (
      input.status === 'approved_exchange' ||
      input.status === 'approved_credit' ||
      input.status === 'approved_refund_pending'
    ) {
      const { rows: qtyRows } = await sql<{ delivered_qty: string; other_approved_qty: string }>`
        SELECT
          (
            SELECT COALESCE(pg_catalog.sum(d.quantity), 0)::text
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND d.order_id = ${claim.sales_order_id}::uuid
              AND d.line_no = ${claim.line_no}
              AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1 FROM ludy_crm.sales_order_delivery r
                WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
              )
          ) AS delivered_qty,
          (
            SELECT COALESCE(pg_catalog.sum(c.quantity), 0)::text
            FROM ludy_crm.order_return_claim c
            WHERE c.org_id = ${ctx.orgId}::uuid
              AND c.sales_order_id = ${claim.sales_order_id}::uuid
              AND c.line_no = ${claim.line_no}
              AND c.id <> ${claim.id}::uuid
              AND c.erased_at IS NULL
              AND (
                c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending')
                OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
                OR (
                  c.replacement_order_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM ludy_crm.sales_order ro
                    WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
                  )
                )
              )
          ) AS other_approved_qty`.execute(ctx.trx);
      const deliveredQty = money(qtyRows[0]?.delivered_qty ?? '0');
      const otherApprovedQty = money(qtyRows[0]?.other_approved_qty ?? '0');
      if (otherApprovedQty.plus(money(claim.quantity)).greaterThan(deliveredQty)) {
        throw new DomainError(
          'CLAIM_QUANTITY_EXCEEDS_DELIVERED',
          422,
          'Tổng số lượng đã duyệt đổi trả / hoàn tiền vượt quá số lượng đã giao của dòng hàng này',
        );
      }
    }

    if (
      claim.replacement_order_id !== null &&
      input.status !== 'approved_exchange' &&
      input.status !== 'warranty_repair'
    ) {
      const linkedOrder = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claim.replacement_order_id)
        .executeTakeFirst();
      if (linkedOrder && linkedOrder.status !== 'cancelled') {
        throw new DomainError(
          'REPLACEMENT_ORDER_ALREADY_CREATED',
          409,
          'Yêu cầu đã có đơn đổi / bảo hành đang hoạt động; vui lòng hủy đơn đổi trước khi chuyển sang hướng xử lý khác',
        );
      }
    }

    const note = input.resolutionNote === undefined
      ? undefined
      : input.resolutionNote === null || input.resolutionNote.trim().length === 0
        ? null
        : input.resolutionNote.trim();

    const nextFinalDecision = input.status === 'reviewing' ? null : input.status;

    try {
      await ctx.trx
        .updateTable('ludy_crm.order_return_claim')
        .set({
          status: input.status,
          final_decision: nextFinalDecision,
          decided_by: userId,
          decided_at: ctx.now,
          ...(note !== undefined ? { resolution_note: note } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claim.id)
        .execute();
    } catch (error: unknown) {
      if ((error as { code?: string }).code === '23505') {
        throw new DomainError('ORDER_RETURN_CLAIM_ALREADY_OPEN', 409, 'Dòng hàng này đang có một yêu cầu đổi trả / bảo hành chưa xử lý xong');
      }
      throw error;
    }

    const wasRefundApproved = claim.status === 'approved_refund_pending' || claim.status === 'approved_credit';
    const isRefundApproved = input.status === 'approved_refund_pending' || input.status === 'approved_credit';
    if (isRefundApproved) {
      await clawbackAffiliateCommissionForReturnInTrx(ctx, {
        claimId: claim.id,
        salesOrderId: claim.sales_order_id,
        lineNo: claim.line_no,
        returnedQuantity: String(claim.quantity),
        userId,
      });
    } else if (wasRefundApproved) {
      await reverseAffiliateClawbackForReturnInTrx(ctx, {
        claimId: claim.id,
        salesOrderId: claim.sales_order_id,
        userId,
      });
    }

    ctx.audit({
      claimId: claim.id,
      salesOrderId: claim.sales_order_id,
      fromStatus: claim.status,
      toStatus: input.status,
    });
    await ctx.activity('kernel.party', claim.party_id, 'order_return_claim.decided', 'Cập nhật quyết định yêu cầu đổi trả / bảo hành');
    const updated = await loadClaimItem(ctx, claim.id, ctx.now);
    if (!updated) throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu');
    return updated;
  },
});

// Human close of a return/exchange/warranty claim (R1).
export const orderReturnClaimClose = defineCommand({
  name: 'crm.order_return_claim.close',
  input: zOrderReturnClaimCloseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.order_return_claim', id: input.claimId }),
  handler: async (ctx, input): Promise<OrderReturnClaimItem> => {
    const userId = requireHumanUser(ctx);

    const claim = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select(['id', 'sales_order_id', 'party_id', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim || claim.erased_at !== null) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }
    if (claim.status === 'closed') {
      throw new DomainError('ORDER_RETURN_CLAIM_CLOSED', 409, 'Yêu cầu này đã được đóng');
    }

    const note = input.resolutionNote === undefined
      ? undefined
      : input.resolutionNote === null || input.resolutionNote.trim().length === 0
        ? null
        : input.resolutionNote.trim();

    await ctx.trx
      .updateTable('ludy_crm.order_return_claim')
      .set({
        status: 'closed',
        closed_by: userId,
        closed_at: ctx.now,
        ...(note !== undefined ? { resolution_note: note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.id)
      .execute();

    ctx.audit({
      claimId: claim.id,
      salesOrderId: claim.sales_order_id,
      fromStatus: claim.status,
      toStatus: 'closed',
    });
    await ctx.activity('kernel.party', claim.party_id, 'order_return_claim.closed', 'Đóng yêu cầu đổi trả / bảo hành');
    const updated = await loadClaimItem(ctx, claim.id, ctx.now);
    if (!updated) throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu');
    return updated;
  },
});

// Human 1-click replacement Sales Order draft creation (R1, pending_confirmation only, 100% discounted 0-payable line).
// NEVER auto-posts to Finance ledger, invoice, or stock.
export const orderReturnClaimCreateReplacementDraft = defineCommand({
  name: 'crm.order_return_claim.create_replacement_draft',
  input: zOrderReturnClaimCreateReplacementInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.order_return_claim', id: input.claimId }),
  handler: async (ctx, input): Promise<OrderReturnClaimReplacementCreated> => {
    const userId = requireHumanUser(ctx);

    // Lock original sales_order before order_return_claim (matching create/decide lock order) to prevent
    // deadlocks while checking cumulative compensated quantity across exchanges, refunds, and active replacements.
    const claimRef = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select(['sales_order_id', 'line_no'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .executeTakeFirst();
    if (!claimRef) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }

    const origOrder = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select([
        'id',
        'number',
        'deal_id',
        'party_id',
        'issuer_entity_id',
        'currency',
        'buyer_name',
        'buyer_tax_code',
        'buyer_address',
        'buyer_email',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claimRef.sales_order_id)
      .forUpdate()
      .executeTakeFirst();
    if (!origOrder) {
      throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng gốc');
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.order_return_claim:${ctx.orgId}:${claimRef.sales_order_id}:${claimRef.line_no}`}, 0))`.execute(ctx.trx);

    const claim = await ctx.trx
      .selectFrom('ludy_crm.order_return_claim')
      .select([
        'id',
        'sales_order_id',
        'line_no',
        'party_id',
        'quantity',
        'status',
        'replacement_order_id',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.claimId)
      .forUpdate()
      .executeTakeFirst();
    if (!claim || claim.erased_at !== null) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }
    if (claim.status !== 'approved_exchange' && claim.status !== 'warranty_repair') {
      throw new DomainError(
        'ORDER_RETURN_CLAIM_NOT_APPROVED_FOR_REPLACEMENT',
        409,
        'Chỉ tạo đơn đổi / bảo hành nháp khi yêu cầu đã được duyệt đổi hàng hoặc sửa bảo hành',
      );
    }
    if (claim.replacement_order_id !== null) {
      const existingReplacement = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select(['status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claim.replacement_order_id)
        .executeTakeFirst();
      if (existingReplacement && existingReplacement.status !== 'cancelled') {
        throw new DomainError('REPLACEMENT_ORDER_ALREADY_CREATED', 409, 'Yêu cầu này đã có đơn đổi / bảo hành nháp');
      }
    }

    const { rows: qtyRows } = await sql<{ delivered_qty: string; other_compensated_qty: string }>`
      SELECT
        (
          SELECT COALESCE(pg_catalog.sum(d.quantity), 0)::text
          FROM ludy_crm.sales_order_delivery d
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.order_id = ${claim.sales_order_id}::uuid
            AND d.line_no = ${claim.line_no}
            AND d.kind = 'delivery'
            AND NOT EXISTS (
              SELECT 1 FROM ludy_crm.sales_order_delivery r
              WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
            )
        ) AS delivered_qty,
        (
          SELECT COALESCE(pg_catalog.sum(c.quantity), 0)::text
          FROM ludy_crm.order_return_claim c
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.sales_order_id = ${claim.sales_order_id}::uuid
            AND c.line_no = ${claim.line_no}
            AND c.id <> ${claim.id}::uuid
            AND c.erased_at IS NULL
            AND (
              c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending')
              OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
              OR (
                c.replacement_order_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM ludy_crm.sales_order ro
                  WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
                )
              )
            )
        ) AS other_compensated_qty`.execute(ctx.trx);
    const deliveredQty = money(qtyRows[0]?.delivered_qty ?? '0');
    const otherCompensatedQty = money(qtyRows[0]?.other_compensated_qty ?? '0');
    if (otherCompensatedQty.plus(money(claim.quantity)).greaterThan(deliveredQty)) {
      throw new DomainError(
        'CLAIM_QUANTITY_EXCEEDS_DELIVERED',
        422,
        'Tổng số lượng đổi trả / thay thế vượt quá số lượng đã giao của dòng hàng này',
      );
    }

    if (claim.replacement_order_id !== null) {
      // Clear the cancelled replacement link before inserting the new order so sales_order_insert
      // RLS sees replacement_order_id IS NULL without querying sales_order recursively.
      await ctx.trx
        .updateTable('ludy_crm.order_return_claim')
        .set({ replacement_order_id: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', claim.id)
        .execute();
    }

    const origLine = await ctx.trx
      .selectFrom('ludy_crm.sales_order_line')
      .select(['description', 'unit', 'unit_price', 'vat_rate', 'stock_item_id', 'warranty_months'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', origOrder.id)
      .where('line_no', '=', claim.line_no)
      .executeTakeFirst();
    if (!origLine || origLine.unit_price === null || origLine.vat_rate === null) {
      throw new DomainError('ORDER_LINE_NOT_FOUND', 404, 'Không tìm thấy dòng hàng gốc để tạo đơn thay thế');
    }

    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.party_id)
      .executeTakeFirst();
    if (!party || party.erased_at !== null) {
      throw new DomainError('PARTY_ERASED', 409, 'Khách hàng đã xóa dữ liệu cá nhân nên không thể tạo đơn thay thế');
    }

    const today = vietnamToday(ctx.now);
    const replacementOrderId = randomUUID();
    const allocated = await ctx.numbering.allocate({
      legalEntityId: origOrder.issuer_entity_id,
      docType: 'crm.sales_order',
      documentDate: today,
      targetType: 'crm.sales_order',
      targetId: replacementOrderId,
    });
    const year = /^\d{4}/.test(allocated.periodKey) ? allocated.periodKey.slice(0, 4) : today.slice(0, 4);
    const replacementOrderNumber = `DH-${year}-${String(allocated.number).padStart(4, '0')}`;

    await ctx.trx
      .insertInto('ludy_crm.sales_order')
      .values({
        org_id: ctx.orgId,
        id: replacementOrderId,
        quote_id: null,
        deal_id: origOrder.party_id === claim.party_id ? origOrder.deal_id : null,
        party_id: claim.party_id,
        issuer_entity_id: origOrder.issuer_entity_id,
        number: replacementOrderNumber,
        order_date: today,
        status: 'pending_confirmation',
        currency: origOrder.currency,
        buyer_name: origOrder.buyer_name,
        buyer_tax_code: origOrder.buyer_tax_code,
        buyer_address: origOrder.buyer_address,
        buyer_email: origOrder.buyer_email,
        subtotal: '0',
        vat_amount: '0',
        total: '0',
        promo_code_id: null,
        promo_code: null,
        promo_discount_amount: '0',
        payment_code: null,
        payment_status: 'unpaid',
        accepted_via: null,
        conversation_id: null,
        source_channel: null,
        created_by: userId,
      })
      .execute();

    const prefix = `[Đổi/BH ${origOrder.number}] `;
    const lineDesc = `${prefix}${origLine.description}`.slice(0, REPLACEMENT_DESC_MAX);
    await ctx.trx
      .insertInto('ludy_crm.sales_order_line')
      .values({
        org_id: ctx.orgId,
        order_id: replacementOrderId,
        line_no: 1,
        kind: 'item',
        description: lineDesc,
        unit: origLine.unit,
        quantity: money(claim.quantity).toFixed(),
        unit_price: origLine.unit_price,
        discount_percent: '100',
        vat_rate: origLine.vat_rate,
        amount: '0',
        vat_amount: '0',
        stock_item_id: origLine.stock_item_id,
        warranty_months: origLine.warranty_months,
        catalog_item_id: null,
      })
      .execute();

    await ctx.trx
      .updateTable('ludy_crm.order_return_claim')
      .set({
        replacement_order_id: replacementOrderId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', claim.id)
      .execute();

    ctx.audit({
      claimId: claim.id,
      salesOrderId: claim.sales_order_id,
      replacementOrderId,
      replacementOrderNumber,
    });
    await ctx.activity('kernel.party', claim.party_id, 'order_return_claim.replacement_draft_created', 'Tạo đơn nháp đổi hàng / bảo hành');
    const updatedClaim = await loadClaimItem(ctx, claim.id, ctx.now);
    if (!updatedClaim) throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu');
    return {
      claim: updatedClaim,
      replacementOrderId,
      replacementOrderNumber,
      replacementOrderStatus: 'pending_confirmation',
    };
  },
});

export interface OrderReturnClaimTriageAiSource {
  claimId: string;
  salesOrderId: string;
  orderNumber: string;
  orderDate: string;
  lineNo: number;
  lineDescription: string;
  quantity: string;
  claimType: OrderReturnClaimType;
  status: OrderReturnClaimStatus;
  reason: string;
  evidenceNote: string | null;
  customerLabel: string;
  sellerName: string;
  localizationPack: LocalizationPack;
  warrantyMonths: number | null;
  deliveredOn: string | null;
  warrantyExpiresOn: string | null;
  warrantyValidAtClaim: boolean | null;
  skuClaimCount30d: number;
  skuDefectSpike: boolean;
  conversationId: string | null;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

// Internal read feeding apps/kernel/src/crm-order-return-ai.ts (zero customer phone, email, or address).
export const orderReturnClaimTriageAiSource = defineQuery({
  name: 'crm.order_return_claim.triage_ai_source',
  input: z.strictObject({ claimId: zId }),
  access: EDITORS,
  handler: async (ctx, input): Promise<OrderReturnClaimTriageAiSource> => {
    const item = await loadClaimItem(ctx, input.claimId);
    if (!item || item.erasedAt !== null) {
      throw new DomainError('ORDER_RETURN_CLAIM_NOT_FOUND', 404, 'Không tìm thấy yêu cầu đổi trả / bảo hành này');
    }

    const [tenant, conv, aiGateRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.conversation')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', item.partyId)
        .where('kind', 'in', ['direct', 'email'])
        .orderBy('last_message_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent`.execute(ctx.trx),
    ]);

    const gate = aiGateRes.rows[0];
    return {
      claimId: item.id,
      salesOrderId: item.salesOrderId,
      orderNumber: item.orderNumber,
      orderDate: item.orderDate,
      lineNo: item.lineNo,
      lineDescription: item.lineDescription,
      quantity: item.quantity,
      claimType: item.claimType,
      status: item.status,
      reason: item.reason,
      evidenceNote: item.evidenceNote,
      customerLabel: (item.partyName ?? '').trim() || 'Quý khách',
      sellerName: (tenant?.name ?? '').trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      warrantyMonths: item.warrantyMonths,
      deliveredOn: item.deliveredOn,
      warrantyExpiresOn: item.warrantyExpiresOn,
      warrantyValidAtClaim: item.warrantyValidAtClaim,
      skuClaimCount30d: item.skuClaimCount30d,
      skuDefectSpike: item.skuDefectSpike,
      conversationId: conv?.id ?? null,
      aiStopped: gate?.ai_stopped === true,
      aiBudgetSpent: gate?.budget_spent === true,
    };
  },
});

// Zero-PII MCP read (`crm.mcp.order_return_claims`, tool `ludy_crm_order_return_claims`):
// Company grants of owner/admin ONLY. Returns ids, lineNo, stockItemId, closed enums, SKU 30d counts, and
// Vietnam submittedOn date; NEVER returns customer reason, evidence_note, resolution_note, names, phones, or emails.
export const crmMcpOrderReturnClaims = defineQuery({
  name: 'crm.mcp.order_return_claims',
  input: zMcpOrderReturnClaimsInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpOrderReturnClaimsResult> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const spikeSince = new Date(Date.now() - ORDER_RETURN_SPIKE_WINDOW_DAYS * DAY_MS);
    const bucketFilter =
      input.bucket === 'open'
        ? sql`c.status IN ('submitted', 'reviewing')`
        : input.bucket === 'decided'
          ? sql`c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending', 'warranty_repair', 'rejected')`
          : input.bucket === 'closed'
            ? sql`c.status = 'closed'`
            : sql`true`;

    const { rows } = await sql<{
      id: string;
      sales_order_id: string;
      line_no: number;
      party_id: string;
      stock_item_id: string | null;
      claim_type: string;
      status: string;
      warranty_months_snapshot: number | null;
      warranty_valid_at_claim: boolean | null;
      submitted_on: string;
      sku_claim_count_30d: string;
    }>`
      SELECT c.id,
             c.sales_order_id,
             c.line_no,
             c.party_id,
             c.stock_item_id,
             c.claim_type,
             c.status,
             c.warranty_months_snapshot,
             c.warranty_valid_at_claim,
             (c.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS submitted_on,
             (
               SELECT pg_catalog.count(*)::text
               FROM ludy_crm.order_return_claim c2
               JOIN ludy_crm.sales_order_line sl2
                 ON sl2.org_id = c2.org_id AND sl2.order_id = c2.sales_order_id AND sl2.line_no = c2.line_no
               WHERE c2.org_id = c.org_id
                 AND c2.erased_at IS NULL
                 AND c2.created_at >= ${spikeSince}::timestamptz
                 AND (
                   (c.stock_item_id IS NOT NULL AND c2.stock_item_id = c.stock_item_id)
                   OR (c.stock_item_id IS NULL AND c2.stock_item_id IS NULL AND pg_catalog.lower(pg_catalog.btrim(sl2.description)) = pg_catalog.lower(pg_catalog.btrim(sl.description)))
                 )
             ) AS sku_claim_count_30d
      FROM ludy_crm.order_return_claim c
      JOIN ludy_crm.sales_order_line sl
        ON sl.org_id = c.org_id AND sl.order_id = c.sales_order_id AND sl.line_no = c.line_no
      JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.erased_at IS NULL
        AND p.erased_at IS NULL
        AND ${bucketFilter}
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${input.limit}`.execute(ctx.trx);

    return zMcpOrderReturnClaimsResult.parse({
      items: rows.map((r) => {
        const skuCount = Number(r.sku_claim_count_30d ?? 0);
        return {
          id: r.id,
          salesOrderId: r.sales_order_id,
          lineNo: Number(r.line_no),
          partyId: r.party_id,
          stockItemId: r.stock_item_id,
          claimType: r.claim_type as OrderReturnClaimType,
          status: r.status as OrderReturnClaimStatus,
          warrantyState: warrantyStateOf(
            r.warranty_months_snapshot === null ? null : Number(r.warranty_months_snapshot),
            r.warranty_valid_at_claim,
          ),
          skuClaimCount30d: skuCount,
          skuDefectSpike: skuCount >= ORDER_RETURN_SPIKE_THRESHOLD,
          submittedOn: r.submitted_on,
        };
      }),
      tainted: true,
    });
  },
});

export const orderReturnCommands = [
  orderReturnClaimCreate,
  orderReturnClaimDecide,
  orderReturnClaimClose,
  orderReturnClaimCreateReplacementDraft,
];

export const orderReturnQueries = [
  orderReturnClaimList,
  orderReturnClaimGet,
  orderReturnClaimTriageAiSource,
  crmMcpOrderReturnClaims,
];
