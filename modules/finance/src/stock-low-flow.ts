// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 44-5 (#14168):
// finance.flow.low_stock_candidates reuses lowStockItems (modules/finance/src/stock-low.ts)
// to detect stock items whose 8-week sales velocity will exhaust on-hand stock before supplier lead days.
// Bounded scan (limit); skips orgs and legal entities with zero stock_move rows.
// Zero auto-PO, zero outbound supplier email/Zalo sends, zero stock mutations.
import { sql } from 'kysely';
import { z } from 'zod';
import { zId, zStockLeadDays } from '@ludy/kernel-contract';
import {
  STOCK_LOW_BUCKET_KEYS,
  stockLowBucket,
  type StockLowBucketKey,
} from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';
import { oneLine } from './missing-invoices.ts';
import { databaseToday } from './period-lock.ts';
import { lowStockItems } from './stock-low.ts';
import { readStockLeadDays } from './stock-settings.ts';

// Emit most urgent stock cover buckets first so slot-limited orgs prioritize stockouts.
const STOCK_LOW_BUCKET_PRIORITY: Readonly<Record<StockLowBucketKey, number>> = {
  out_of_stock: 0,
  critical: 1,
  low: 2,
  warning: 3,
};

export interface FlowStockLowCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly itemId: string;
  readonly itemCode: string;
  readonly itemName: string;
  readonly unit: string;
  readonly bucket: StockLowBucketKey;
  readonly leadDays: number;
  readonly onHand: string;
  readonly dailyOut: string;
  readonly coverDays: number;
  readonly suggestedQuantity: string;
  readonly runKey: string;
}

// Compact UUID-based monthly run key (<= 86 chars, fitting sched:<flowId>:sl:<runKey> <= 132 <= 160 chars)
// so an item remaining low in the same bucket creates at most one review task per month instead of daily repeats,
// with zero SKU codes, item names, quantities, or supplier details embedded.
export function compactStockLowRunKey(
  legalEntityId: string,
  itemId: string,
  asOfDateOrPeriodYm: string,
  bucket: StockLowBucketKey,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  const compactItem = itemId.replace(/-/g, '').toLowerCase();
  const periodYm = asOfDateOrPeriodYm.slice(0, 7);
  return `${compactEntity}:${compactItem}:${bucket}:${periodYm}`;
}

const flowStockLowCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  leadDays: zStockLeadDays.optional(),
  limit: z.number().int().min(1).max(50).default(25),
  offset: z.number().int().min(0).max(5000).default(0),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterItemId: zId.optional(),
  filterBucket: z.enum(STOCK_LOW_BUCKET_KEYS).nullable().optional(),
});

async function findFlowStockLowCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowStockLowCandidatesInput>,
): Promise<FlowStockLowCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const entityIds: string[] = [];
  if (input.legalEntityId) {
    entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
  } else if (input.legalEntityIds) {
    if (input.legalEntityIds.length === 0) return [];
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', [...input.legalEntityIds])
      .orderBy('is_default', 'desc')
      .orderBy('id', 'asc')
      .limit(50)
      .execute();
    for (const row of rows) entityIds.push(row.id);
  } else {
    const rows = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('is_default', 'desc')
      .orderBy('id', 'asc')
      .limit(50)
      .execute();
    for (const row of rows) entityIds.push(row.id);
  }
  if (entityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero stock moves immediately before reading settings or running the velocity query.
  if (entityIds.length > 1) {
    const { rows: orgMoves } = await sql<{ has_moves: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
      ) AS has_moves`.execute(ctx.trx);
    if (orgMoves[0]?.has_moves !== true) {
      return [];
    }
  }

  const today = await databaseToday(ctx.trx);
  const leadDays = input.leadDays ?? (await readStockLeadDays(ctx));
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  const hasExactFilter = Boolean(input.filterItemId || input.filterBucket);
  const results: FlowStockLowCandidate[] = [];
  let remainingSkip = input.offset;

  for (const entity of entityIds) {
    const remaining = input.limit - results.length;
    if (remaining <= 0) break;

    const { rows: entityMoves } = await sql<{ has_moves: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${entity}::uuid
      ) AS has_moves`.execute(ctx.trx);
    if (entityMoves[0]?.has_moves !== true) {
      continue;
    }

    // Reuse lowStockItems with pre-slice filtering and bucket-priority sorting so orgs with >200
    // low-stock items still surface eligible items and exact filterItemId matches past index 200.
    // suppliers: false avoids querying party/purchase_document/stock_warehouse.
    const items = await lowStockItems(ctx, {
      legalEntityId: entity,
      leadDays,
      today,
      limit: remainingSkip + remaining,
      suppliers: false,
      filter: (candidate) => {
        if (input.filterItemId && candidate.itemId !== input.filterItemId) return false;
        const bucket = stockLowBucket(candidate.coverDays, candidate.onHand);
        if (input.filterBucket && bucket !== input.filterBucket) return false;
        if (!hasExactFilter) {
          const runKey = compactStockLowRunKey(entity, candidate.itemId, today, bucket);
          if (excludedRunKeys.has(runKey)) return false;
        }
        return true;
      },
      sort: (a, b) => {
        const bucketA = stockLowBucket(a.coverDays, a.onHand);
        const bucketB = stockLowBucket(b.coverDays, b.onHand);
        const bucketCmp = STOCK_LOW_BUCKET_PRIORITY[bucketA] - STOCK_LOW_BUCKET_PRIORITY[bucketB];
        if (bucketCmp !== 0) return bucketCmp;
        if (a.coverDays !== b.coverDays) return a.coverDays - b.coverDays;
        const codeCmp = a.code.localeCompare(b.code);
        if (codeCmp !== 0) return codeCmp;
        return a.itemId.localeCompare(b.itemId);
      },
    });

    const pageItems = remainingSkip > 0 ? items.slice(remainingSkip) : items;
    if (remainingSkip > 0) {
      remainingSkip = Math.max(0, remainingSkip - items.length);
    }

    for (const item of pageItems) {
      if (results.length >= input.limit) break;
      const bucket = stockLowBucket(item.coverDays, item.onHand);
      const runKey = compactStockLowRunKey(entity, item.itemId, today, bucket);

      results.push({
        legalEntityId: entity,
        hasData: true,
        status: 'active',
        asOfDate: today,
        itemId: item.itemId,
        itemCode: oneLine(item.code, 40),
        itemName: oneLine(item.name, 300),
        unit: oneLine(item.unit, 40),
        bucket,
        leadDays,
        onHand: item.onHand,
        dailyOut: item.dailyOut,
        coverDays: item.coverDays,
        suggestedQuantity: item.suggestedQuantity,
        runKey,
      });
    }
  }

  return results;
}

export const financeFlowLowStockCandidatesCommand = defineCommand({
  name: 'finance.flow.low_stock_candidates',
  input: flowStockLowCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowStockLowCandidates,
});

// Read-only system query counterpart to finance.flow.low_stock_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowLowStockCandidatesQuery = defineQuery({
  name: 'finance.flow.low_stock_candidates_eval',
  input: flowStockLowCandidatesInput,
  access: 'system',
  handler: findFlowStockLowCandidates,
});

export const stockLowFlowCommands = [financeFlowLowStockCandidatesCommand];
export const stockLowFlowQueries = [financeFlowLowStockCandidatesQuery];
