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

const STOCK_LOW_SCAN_CAP = 200;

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

// Compact UUID-based run key (<= 89 chars, fitting sched:<flowId>:sl:<runKey> <= 135 <= 160 chars)
// with zero SKU codes, item names, quantities, or supplier details embedded.
export function compactStockLowRunKey(
  legalEntityId: string,
  itemId: string,
  asOfDate: string,
  bucket: StockLowBucketKey,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  const compactItem = itemId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${compactItem}:${asOfDate}:${bucket}`;
}

const flowStockLowCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  leadDays: zStockLeadDays.optional(),
  limit: z.number().int().min(1).max(50).default(25),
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
  const scanLimit = hasExactFilter
    ? STOCK_LOW_SCAN_CAP
    : Math.min(
        STOCK_LOW_SCAN_CAP,
        Math.max(input.limit, input.limit + Math.min(excludedRunKeys.size, STOCK_LOW_SCAN_CAP)),
      );
  const results: FlowStockLowCandidate[] = [];

  for (const entity of entityIds) {
    if (results.length >= input.limit) break;

    const { rows: entityMoves } = await sql<{ has_moves: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${entity}::uuid
      ) AS has_moves`.execute(ctx.trx);
    if (entityMoves[0]?.has_moves !== true) {
      continue;
    }

    // Reuse lowStockItems (suppliers: false avoids querying party/purchase_document/stock_warehouse).
    const items = await lowStockItems(ctx, {
      legalEntityId: entity,
      leadDays,
      limit: scanLimit,
      suppliers: false,
    });

    const ranked = items
      .map((item) => ({ item, bucket: stockLowBucket(item.coverDays, item.onHand) }))
      .sort((a, b) => {
        const bucketCmp = STOCK_LOW_BUCKET_PRIORITY[a.bucket] - STOCK_LOW_BUCKET_PRIORITY[b.bucket];
        if (bucketCmp !== 0) return bucketCmp;
        if (a.item.coverDays !== b.item.coverDays) return a.item.coverDays - b.item.coverDays;
        return a.item.code.localeCompare(b.item.code);
      });

    for (const { item, bucket } of ranked) {
      if (results.length >= input.limit) break;
      if (input.filterItemId && item.itemId !== input.filterItemId) continue;
      if (input.filterBucket && bucket !== input.filterBucket) continue;

      const runKey = compactStockLowRunKey(entity, item.itemId, today, bucket);
      // Apply excludeRunKeys strictly BEFORE filling input.limit so already-dispatched items
      // never starve freshly low items on the same or subsequent entities.
      if (!hasExactFilter && excludedRunKeys.has(runKey)) continue;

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
