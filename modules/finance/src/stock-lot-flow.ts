// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 47-2 (#14272):
// finance.flow.stock_lot_expiring_candidates reuses stockLotExpiring (modules/finance/src/stock-lot.ts)
// and addDaysIsoDate (modules/finance/src/stock-lot-fefo.ts) to alert retail, F&B, clinic, and
// cosmetics SMEs to expired and expiring inventory lots under FEFO.
// Emits compact non-PII aggregate counts, warnDays, and one-way SHA-256 lot-set run keys only
// (zero supplier names, lot codes, item names, internal lot/item UUIDs, or monetary totals).
// Zero auto-writeoff, zero stock mutations, and zero nested R0 audit_event writes (#14104).
import { createHash } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { STOCK_EXPIRING_MAX, zId, zStockExpiryWarnDays } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { addDaysIsoDate } from './stock-lot-fefo.ts';
import { stockLotExpiring } from './stock-lot.ts';
import { readStockExpiryWarnDays } from './stock-settings.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const VN_OFFSET_MS = 7 * 3_600_000;

export const STOCK_LOT_EXPIRING_BUCKET_KEYS = ['expired', 'expiring'] as const;
export type StockLotExpiringBucketKey = (typeof STOCK_LOT_EXPIRING_BUCKET_KEYS)[number];

export interface FlowStockLotExpiringCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly warnDays: number;
  readonly bucket: StockLotExpiringBucketKey;
  readonly matchingBuckets: readonly StockLotExpiringBucketKey[];
  readonly bucketRunKeys: Readonly<Partial<Record<StockLotExpiringBucketKey, string>>>;
  readonly expiredCount: number;
  readonly expiringCount: number;
  readonly totalFlaggedCount: number;
  readonly needsReview: boolean;
  readonly runKey: string;
}

// One-way 16-hex SHA-256 digest of a bucket's flagged lot set (counts + sorted lot IDs).
// Ensures newly expiring/expired lots trigger fresh alerts without exposing lot IDs or lot codes.
function lotSetFingerprint(
  bucket: StockLotExpiringBucketKey,
  count: number,
  lotIds: readonly string[],
): string {
  const sorted = [...lotIds].sort();
  return createHash('sha256')
    .update(`${bucket}|${count}|${sorted.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}

// Compact UUID + urgency bucket + YYYY-MM (+ optional 16-hex SHA-256 lot-set fingerprint) run key
// (<= 66 chars, fitting sched:<flowId>:lot:<runKey> <= 113 <= 160 chars) with zero supplier names,
// lot codes, item codes, item UUIDs, lot UUIDs, or monetary totals embedded.
export function compactStockLotExpiringRunKey(
  legalEntityId: string,
  bucket: StockLotExpiringBucketKey,
  periodYm: string,
  fingerprint?: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return fingerprint
    ? `${compactEntity}:${bucket}:${periodYm}:${fingerprint}`
    : `${compactEntity}:${bucket}:${periodYm}`;
}

function vnDateFromIsoTimestamp(isoTimestamp: string): string | null {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return null;
  // Asia/Ho_Chi_Minh is fixed UTC+07:00 with no DST.
  return new Date(ms + VN_OFFSET_MS).toISOString().slice(0, 10);
}

function classifyStockLotExpiringBuckets(counts: {
  expiredCount: number;
  expiringCount: number;
}): StockLotExpiringBucketKey[] {
  const buckets: StockLotExpiringBucketKey[] = [];
  if (counts.expiredCount > 0) buckets.push('expired');
  if (counts.expiringCount > 0) buckets.push('expiring');
  return buckets;
}

const lastRunEntrySchema = z.strictObject({
  legalEntityId: zId,
  bucket: z.enum(STOCK_LOT_EXPIRING_BUCKET_KEYS),
  startedAt: z.string().min(10).max(40),
});

const flowStockLotExpiringCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  warnDays: zStockExpiryWarnDays.optional(),
  preferredBucket: z.enum(STOCK_LOT_EXPIRING_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  lastRunByEntityBucket: z.array(lastRunEntrySchema).max(500).optional(),
  afterLegalEntityId: zId.nullable().optional(),
});

// Returns true when at least one currently positive-balance lot in `bucket` is new relative to
// the previous run for (entity, bucket): new month reminder, newly created lot, edited expiry
// metadata, positive stock receipt after lastRunAt, or calendar roll-in into the bucket window.
// A pure removal (selling out a previously flagged lot) returns false so it never re-triggers.
async function hasNewFlaggedLotSince(
  ctx: QueryContext,
  entity: string,
  bucket: StockLotExpiringBucketKey,
  params: {
    asOfDate: string;
    cutoffDate: string;
    period: string;
    warnDays: number;
    lastRunStartedAt: string;
  },
): Promise<boolean> {
  const lastRunDate = vnDateFromIsoTimestamp(params.lastRunStartedAt);
  if (!lastRunDate) return true;
  if (lastRunDate.slice(0, 7) !== params.period) return true;

  const bucketDateFilter: RawBuilder<unknown> =
    bucket === 'expired'
      ? sql`l.expiry_date < ${params.asOfDate}::date`
      : sql`l.expiry_date >= ${params.asOfDate}::date AND l.expiry_date <= ${params.cutoffDate}::date`;

  const lastCutoffDate = addDaysIsoDate(lastRunDate, params.warnDays);
  const windowRollInFilter: RawBuilder<unknown> =
    bucket === 'expired'
      ? sql`l.expiry_date >= ${lastRunDate}::date`
      : sql`l.expiry_date > ${lastCutoffDate}::date`;

  const { rows } = await sql<{ has_new: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.stock_lot l
      JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND l.active = true
        AND i.active = true
        AND i.track_lots = true
        AND l.expiry_date IS NOT NULL
        AND ${bucketDateFilter}
        AND (
          l.created_at > ${params.lastRunStartedAt}::timestamptz
          OR l.updated_at > ${params.lastRunStartedAt}::timestamptz
          OR ${windowRollInFilter}
          OR EXISTS (
            SELECT 1
            FROM ludy_finance.stock_move m_in
            WHERE m_in.org_id = l.org_id
              AND m_in.legal_entity_id = l.legal_entity_id
              AND m_in.item_id = l.item_id
              AND m_in.lot_id = l.id
              AND m_in.quantity > 0
              AND m_in.created_at > ${params.lastRunStartedAt}::timestamptz
          )
        )
        AND COALESCE((
          SELECT pg_catalog.sum(m.quantity)
          FROM ludy_finance.stock_move m
          WHERE m.org_id = l.org_id
            AND m.legal_entity_id = l.legal_entity_id
            AND m.lot_id = l.id
        ), 0) > 0
    ) AS has_new`.execute(ctx.trx);

  return rows[0]?.has_new === true;
}

async function evaluateEntityStockLotExpiring(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    warnDays: number;
    preferredBucket: StockLotExpiringBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
    lastRunMap: ReadonlyMap<string, string>;
  },
): Promise<FlowStockLotExpiringCandidate | null> {
  const { asOfDate, warnDays, preferredBucket, excludedRunKeys, lastRunMap } = params;
  const period = asOfDate.slice(0, 7);
  const cutoffDate = addDaysIsoDate(asOfDate, warnDays);

  // Reuse stockLotExpiring with STOCK_EXPIRING_MAX so we get exact full expiredCount/expiringCount
  // and positive-balance lot IDs (up to 200) for one-way SHA-256 lot-set deduplication.
  const summary = await stockLotExpiring.handler(ctx, {
    legalEntityId: entity,
    asOfDate,
    warnDays,
    limit: STOCK_EXPIRING_MAX,
  });

  const buckets = classifyStockLotExpiringBuckets(summary);
  if (buckets.length === 0) {
    return null;
  }

  const lotIdsByBucket: Record<StockLotExpiringBucketKey, string[]> = {
    expired: [],
    expiring: [],
  };
  for (const lot of summary.lots) {
    lotIdsByBucket[lot.status].push(lot.lotId);
  }
  const countByBucket: Record<StockLotExpiringBucketKey, number> = {
    expired: summary.expiredCount,
    expiring: summary.expiringCount,
  };

  const makeBucketKey = (b: StockLotExpiringBucketKey): string =>
    compactStockLotExpiringRunKey(
      entity,
      b,
      period,
      lotSetFingerprint(b, countByBucket[b], lotIdsByBucket[b]),
    );

  // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
  // bucket to still be active in the authoritative DB summary so a stale trigger never runs
  // under one bucket's dedup key with another bucket's content.
  if (preferredBucket !== null) {
    if (!buckets.includes(preferredBucket)) {
      return null;
    }
    const preferredKey = makeBucketKey(preferredBucket);
    if (excludedRunKeys.has(preferredKey.toLowerCase())) {
      return null;
    }
    return {
      legalEntityId: entity,
      hasData: true,
      status: 'active',
      asOfDate: summary.asOfDate,
      period,
      warnDays: summary.warnDays,
      bucket: preferredBucket,
      matchingBuckets: [preferredBucket],
      bucketRunKeys: { [preferredBucket]: preferredKey },
      expiredCount: summary.expiredCount,
      expiringCount: summary.expiringCount,
      totalFlaggedCount: summary.expiredCount + summary.expiringCount,
      needsReview: true,
      runKey: preferredKey,
    };
  }

  const matchingBuckets: StockLotExpiringBucketKey[] = [];
  const bucketRunKeys: Partial<Record<StockLotExpiringBucketKey, string>> = {};
  for (const b of buckets) {
    const bucketKey = makeBucketKey(b);
    const legacyKey = compactStockLotExpiringRunKey(entity, b, period);
    if (
      excludedRunKeys.has(bucketKey.toLowerCase()) ||
      excludedRunKeys.has(legacyKey.toLowerCase())
    ) {
      continue;
    }
    const lastRunStartedAt = lastRunMap.get(`${entity.toLowerCase()}:${b}`);
    if (lastRunStartedAt) {
      const hasNew = await hasNewFlaggedLotSince(ctx, entity, b, {
        asOfDate,
        cutoffDate,
        period,
        warnDays,
        lastRunStartedAt,
      });
      if (!hasNew) continue;
    }
    matchingBuckets.push(b);
    bucketRunKeys[b] = bucketKey;
  }

  if (matchingBuckets.length === 0) {
    return null;
  }
  const bucket = matchingBuckets[0]!;
  const runKey = bucketRunKeys[bucket]!;

  // Strictly emit compact non-PII aggregate counts, warnDays, and one-way hashed run keys only.
  // Zero supplier names, lot codes, item names, internal lot/item UUIDs, or monetary totals.
  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate: summary.asOfDate,
    period,
    warnDays: summary.warnDays,
    bucket,
    matchingBuckets,
    bucketRunKeys,
    expiredCount: summary.expiredCount,
    expiringCount: summary.expiringCount,
    totalFlaggedCount: summary.expiredCount + summary.expiringCount,
    needsReview: true,
    runKey,
  };
}

async function findFlowStockLotExpiringCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowStockLotExpiringCandidatesInput>,
): Promise<FlowStockLotExpiringCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const asOfDate = await databaseToday(ctx.trx);
  const warnDays = input.warnDays ?? (await readStockExpiryWarnDays(ctx));
  const cutoffDate = addDaysIsoDate(asOfDate, warnDays);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  const lastRunMap = new Map<string, string>();
  for (const entry of input.lastRunByEntityBucket ?? []) {
    const k = `${entry.legalEntityId.toLowerCase()}:${entry.bucket}`;
    const prev = lastRunMap.get(k);
    if (!prev || Date.parse(entry.startedAt) > Date.parse(prev)) {
      lastRunMap.set(k, entry.startedAt);
    }
  }

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasLotRows } = await sql<{ has_lots: boolean }>`
      SELECT EXISTS (
        SELECT 1
        FROM ludy_finance.stock_lot l
        JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.legal_entity_id = ${entity}::uuid
          AND l.active = true
          AND i.active = true
          AND i.track_lots = true
          AND l.expiry_date IS NOT NULL
          AND l.expiry_date <= ${cutoffDate}::date
      ) AS has_lots`.execute(ctx.trx);
    if (hasLotRows[0]?.has_lots !== true) {
      return [];
    }
    const item = await evaluateEntityStockLotExpiring(ctx, entity, {
      asOfDate,
      warnDays,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
      lastRunMap,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero active expiring/expired lots immediately in a single index probe.
  const { rows: orgLotRows } = await sql<{ has_lots: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.stock_lot l
      JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.active = true
        AND i.active = true
        AND i.track_lots = true
        AND l.expiry_date IS NOT NULL
        AND l.expiry_date <= ${cutoffDate}::date
    ) AS has_lots`.execute(ctx.trx);
  if (orgLotRows[0]?.has_lots !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with active expiring/expired lots in SQL BEFORE
  // batch limit (using stock_lot_expiry_idx), and keyset-paginate past 50 legal entities until
  // input.limit is filled.
  const results: FlowStockLotExpiringCandidate[] = [];
  let cursor: { isDefault: boolean; id: string } | null = null;
  if (input.afterLegalEntityId) {
    const anchor = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.afterLegalEntityId)
      .executeTakeFirst();
    if (!anchor) return [];
    cursor = { isDefault: anchor.is_default, id: anchor.id };
  }
  const idListFilter = input.legalEntityIds
    ? sql`AND le.id = ANY(${sql.val([...input.legalEntityIds])}::uuid[])`
    : sql``;

  for (let batch = 0; batch < MAX_ENTITY_BATCHES && results.length < input.limit; batch += 1) {
    const cursorFilter: RawBuilder<unknown> =
      cursor === null
        ? sql``
        : cursor.isDefault
          ? sql`AND ((le.is_default AND le.id > ${cursor.id}::uuid) OR NOT le.is_default)`
          : sql`AND NOT le.is_default AND le.id > ${cursor.id}::uuid`;

    const queryResult: { rows: Array<{ id: string; is_default: boolean }> } =
      await sql<{ id: string; is_default: boolean }>`
      SELECT le.id, le.is_default
      FROM ludy_kernel.legal_entity le
      WHERE le.org_id = ${ctx.orgId}::uuid
        ${idListFilter}
        ${cursorFilter}
        AND EXISTS (
          SELECT 1
          FROM ludy_finance.stock_lot l
          JOIN ludy_finance.stock_item i ON i.org_id = l.org_id AND i.id = l.item_id
          WHERE l.org_id = le.org_id
            AND l.legal_entity_id = le.id
            AND l.active = true
            AND i.active = true
            AND i.track_lots = true
            AND l.expiry_date IS NOT NULL
            AND l.expiry_date <= ${cutoffDate}::date
        )
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityStockLotExpiring(ctx, row.id, {
        asOfDate,
        warnDays,
        preferredBucket: input.preferredBucket ?? null,
        excludedRunKeys,
        lastRunMap,
      });
      if (item) results.push(item);
    }

    if (entityRows.length < ENTITY_BATCH_SIZE) break;
    const last = entityRows[entityRows.length - 1]!;
    cursor = { isDefault: last.is_default, id: last.id };
  }

  return results;
}

export const financeFlowStockLotExpiringCandidatesCommand = defineCommand({
  name: 'finance.flow.stock_lot_expiring_candidates',
  input: flowStockLotExpiringCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowStockLotExpiringCandidates,
});

// Read-only system query counterpart to finance.flow.stock_lot_expiring_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14104).
export const financeFlowStockLotExpiringCandidatesQuery = defineQuery({
  name: 'finance.flow.stock_lot_expiring_candidates_eval',
  input: flowStockLotExpiringCandidatesInput,
  access: 'system',
  handler: findFlowStockLotExpiringCandidates,
});

export const stockLotFlowCommands = [financeFlowStockLotExpiringCandidatesCommand];
export const stockLotFlowQueries = [financeFlowStockLotExpiringCandidatesQuery];
