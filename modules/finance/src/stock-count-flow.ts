// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 54-1 (#14483):
// finance.flow.stock_count_draft_overdue_eval reuses ludy_finance.stock_count and the existing
// index stock_count_date_idx (org_id, legal_entity_id, count_date DESC) to detect overdue
// status = 'draft' stock counts that should be confirmed before the month's stock is closed
// (afterwards stock_count_guard raises STOCK_COUNT_CLOSED and the draft can only be cancelled).
// A draft count is overdue on asOfDate (Vietnam calendar date, capped at databaseToday) when
// count_date <= GREATEST(asOfDate - 7 days, first_of_month(asOfDate) - 1 day):
//   - overdue_30d: days_old >= 30
//   - overdue_14d: 14 <= days_old < 30
//   - overdue_7d: 7 <= days_old < 14
//   - prior_month_draft: days_old < 7 and count_date is in a prior calendar month
// Also reports informational priorMonthTotalCount (all overdue drafts from prior months) and
// closedMonthDraftCount (overdue drafts whose month already has a closed stock_period row,
// matching stock_count_guard in 20261124040000_crove_finance_stock_count.sql).
// Strictly emits non-PII aggregate counts by age bucket only:
// zero notes, loss_norm_percent, line quantities, unit costs, item names, warehouse UUIDs,
// voucher UUIDs, user UUIDs, or row UUIDs returned (id is fed only into an irreversible 12-hex
// SQL md5 fingerprint scoped by org_id + bucket).
// Zero auto-confirm, zero auto-cancel, zero JE writes, and zero nested R0 audit_event rows (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

export const STOCK_COUNT_DRAFT_OVERDUE_MIN_DAYS = 7;

export const STOCK_COUNT_DRAFT_OVERDUE_BUCKET_KEYS = [
  'overdue_30d',
  'overdue_14d',
  'overdue_7d',
  'prior_month_draft',
] as const;
export type StockCountDraftOverdueBucketKey =
  (typeof STOCK_COUNT_DRAFT_OVERDUE_BUCKET_KEYS)[number];

export interface FlowStockCountDraftOverdueEntry {
  readonly period: string;
  readonly bucket: StockCountDraftOverdueBucketKey;
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly overdue30dCount: number;
  readonly overdue14dCount: number;
  readonly overdue7dCount: number;
  readonly priorMonthDraftCount: number;
  readonly priorMonthTotalCount: number;
  readonly closedMonthDraftCount: number;
  readonly maxDaysOld: number;
  readonly oldestCountDate: string;
  readonly runKey: string;
}

export interface FlowStockCountDraftOverdueCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: StockCountDraftOverdueBucketKey;
  readonly matchingBuckets: readonly StockCountDraftOverdueBucketKey[];
  readonly matchingEntries: readonly FlowStockCountDraftOverdueEntry[];
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly overdue30dCount: number;
  readonly overdue14dCount: number;
  readonly overdue7dCount: number;
  readonly priorMonthDraftCount: number;
  readonly priorMonthTotalCount: number;
  readonly closedMonthDraftCount: number;
  readonly maxDaysOld: number;
  readonly oldestCountDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface StockCountDraftOverdueAggregateRow {
  attention_total_count: string;
  overdue_30d_count: string;
  overdue_14d_count: string;
  overdue_7d_count: string;
  prior_month_draft_count: string;
  prior_month_total_count: string;
  closed_month_draft_count: string;
  max_days_old: number;
  oldest_count_date: string | null;
  overdue_30d_fp: string;
  overdue_14d_fp: string;
  overdue_7d_fp: string;
  prior_month_draft_fp: string;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function parseSqlCount(raw: string | null | undefined): number {
  const n = Number.parseInt(String(raw ?? '0'), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

// Compact entity UUID + age bucket + YYYY-MM period + 12-hex bucket-entry fingerprint run key
// (<= 71 chars, fitting sched:<flowId>:stockcnt:<runKey> <= 123 <= 160 chars) with zero notes,
// amounts, item names, warehouse UUIDs, or raw stock_count UUIDs embedded.
// Per-bucket SQL fingerprint hashes (org_id, bucket, max(bucket_entry_at|created_at|id)) in O(1) memory:
//   - Age buckets define bucket_entry_at = GREATEST(created_at, count_date + <30|14|7>d at 00:00 VN).
//   - prior_month_draft defines bucket_entry_at = GREATEST(created_at, first of next month at 00:00 VN).
//   - Late-entered draft X aging before draft Y still lets Y's newer bucket_entry_at alert immediately.
//   - A newly created backdated draft has a newer created_at >= threshold -> alerts immediately.
//   - Editing a draft's note does not change created_at, count_date, or id -> zero duplicate alert.
//   - Confirming or cancelling an earlier entrant keeps max() unchanged (zero re-alert).
//   - Trade-off (zero schema migration): if multiple drafts enter in the same batch and the newest
//     entrant is later cancelled/confirmed, max() falls back to the previous entrant (deduped only if
//     that earlier entrant was already alerted individually in the 90-day window; otherwise emits one
//     updated snapshot).
export function compactStockCountDraftOverdueRunKey(
  legalEntityId: string,
  bucket: StockCountDraftOverdueBucketKey,
  periodKey: string,
  bucketFingerprint: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}:${bucketFingerprint}`;
}

// Single upper-bound date predicate aligned with stock_count_date_idx (org_id, legal_entity_id, count_date DESC):
// matches drafts aged >= 7 days OR dated in any prior calendar month (to confirm before stock close, or cancel if already closed).
function overdueCutoffDateSql(asOfDate: string): RawBuilder<unknown> {
  return sql`GREATEST(
    (${asOfDate}::date - 7),
    (pg_catalog.date_trunc('month', ${asOfDate}::timestamp)::date - 1)
  )`;
}

function stockCountDraftOverdueEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND c.legal_entity_id = ${entityExpr}` : sql``;
  const cutoffDate = overdueCutoffDateSql(asOfDate);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.stock_count c
    WHERE c.org_id = ${orgExpr}
      ${entityClause}
      AND c.count_date <= ${cutoffDate}
      AND c.status = 'draft'
  )`;
}

const flowStockCountDraftOverdueInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(STOCK_COUNT_DRAFT_OVERDUE_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityStockCountDraftOverdue(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    period: string;
    preferredBucket: StockCountDraftOverdueBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowStockCountDraftOverdueCandidate | null> {
  const { asOfDate, period, preferredBucket, excludedRunKeys } = params;
  const cutoffDate = overdueCutoffDateSql(asOfDate);

  // Aggregates strictly over overdue draft stock counts.
  // Never returns id, note, loss_norm_percent, created_by, confirmed_by, confirmed_at,
  // voucher_id, warehouse_id, or any stock_count_line columns (item_id, counted_quantity, unit_cost).
  // Filters on (org_id, legal_entity_id, count_date <= cutoffDate) matching stock_count_date_idx.
  const { rows } = await sql<StockCountDraftOverdueAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS attention_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_old >= 30)::text AS overdue_30d_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_old >= 14 AND sub.days_old < 30)::text AS overdue_14d_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_old >= 7 AND sub.days_old < 14)::text AS overdue_7d_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_old < 7 AND sub.is_prior_month)::text AS prior_month_draft_count,
      pg_catalog.count(*) FILTER (WHERE sub.is_prior_month)::text AS prior_month_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.is_closed_month)::text AS closed_month_draft_count,
      COALESCE(pg_catalog.max(sub.days_old), 0)::int AS max_days_old,
      pg_catalog.min(sub.count_date)::text AS oldest_count_date,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':overdue_30d:' ||
          COALESCE(
            pg_catalog.max(sub.entry_30d_key) FILTER (WHERE sub.days_old >= 30),
            ''
          )
        ),
        1,
        12
      ) AS overdue_30d_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':overdue_14d:' ||
          COALESCE(
            pg_catalog.max(sub.entry_14d_key) FILTER (WHERE sub.days_old >= 14 AND sub.days_old < 30),
            ''
          )
        ),
        1,
        12
      ) AS overdue_14d_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':overdue_7d:' ||
          COALESCE(
            pg_catalog.max(sub.entry_7d_key) FILTER (WHERE sub.days_old >= 7 AND sub.days_old < 14),
            ''
          )
        ),
        1,
        12
      ) AS overdue_7d_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':prior_month_draft:' ||
          COALESCE(
            pg_catalog.max(sub.entry_pm_key) FILTER (WHERE sub.days_old < 7 AND sub.is_prior_month),
            ''
          )
        ),
        1,
        12
      ) AS prior_month_draft_fp
    FROM (
      SELECT
        (
          pg_catalog.to_char(
            GREATEST(c.created_at, ((c.count_date + 30)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))
              AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) || '|' ||
          pg_catalog.to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ||
          '|' || c.id::text
        ) AS entry_30d_key,
        (
          pg_catalog.to_char(
            GREATEST(c.created_at, ((c.count_date + 14)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))
              AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) || '|' ||
          pg_catalog.to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ||
          '|' || c.id::text
        ) AS entry_14d_key,
        (
          pg_catalog.to_char(
            GREATEST(c.created_at, ((c.count_date + 7)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))
              AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) || '|' ||
          pg_catalog.to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ||
          '|' || c.id::text
        ) AS entry_7d_key,
        (
          pg_catalog.to_char(
            GREATEST(
              c.created_at,
              ((pg_catalog.date_trunc('month', c.count_date::timestamp) + interval '1 month') AT TIME ZONE 'Asia/Ho_Chi_Minh')
            ) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) || '|' ||
          pg_catalog.to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ||
          '|' || c.id::text
        ) AS entry_pm_key,
        c.count_date,
        GREATEST(0, (${asOfDate}::date - c.count_date)::int) AS days_old,
        (c.count_date < pg_catalog.date_trunc('month', ${asOfDate}::timestamp)::date) AS is_prior_month,
        EXISTS (
          SELECT 1
          FROM ludy_finance.stock_period p
          WHERE p.org_id = c.org_id
            AND p.legal_entity_id = c.legal_entity_id
            AND p.period_month >= pg_catalog.date_trunc('month', c.count_date::timestamp)::date
        ) AS is_closed_month
      FROM ludy_finance.stock_count c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entity}::uuid
        AND c.count_date <= ${cutoffDate}
        AND c.status = 'draft'
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const attentionTotalCount = parseSqlCount(agg.attention_total_count);
  if (attentionTotalCount === 0 || !agg.oldest_count_date) return null;

  const overdue30dCount = parseSqlCount(agg.overdue_30d_count);
  const overdue14dCount = parseSqlCount(agg.overdue_14d_count);
  const overdue7dCount = parseSqlCount(agg.overdue_7d_count);
  const priorMonthDraftCount = parseSqlCount(agg.prior_month_draft_count);
  const priorMonthTotalCount = parseSqlCount(agg.prior_month_total_count);
  const closedMonthDraftCount = parseSqlCount(agg.closed_month_draft_count);
  const maxDaysOld = Number.isFinite(agg.max_days_old)
    ? Math.max(0, Math.trunc(agg.max_days_old))
    : 0;
  const oldestCountDate = agg.oldest_count_date;

  const bucketCounts = new Map<StockCountDraftOverdueBucketKey, number>([
    ['overdue_30d', overdue30dCount],
    ['overdue_14d', overdue14dCount],
    ['overdue_7d', overdue7dCount],
    ['prior_month_draft', priorMonthDraftCount],
  ]);
  const bucketFingerprints = new Map<StockCountDraftOverdueBucketKey, string>([
    ['overdue_30d', agg.overdue_30d_fp],
    ['overdue_14d', agg.overdue_14d_fp],
    ['overdue_7d', agg.overdue_7d_fp],
    ['prior_month_draft', agg.prior_month_draft_fp],
  ]);

  const allActiveBuckets = STOCK_COUNT_DRAFT_OVERDUE_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const runKeyFor = (bucket: StockCountDraftOverdueBucketKey): string =>
    compactStockCountDraftOverdueRunKey(
      entity,
      bucket,
      period,
      bucketFingerprints.get(bucket) ?? '000000000000',
    );

  const buildEntry = (
    bucket: StockCountDraftOverdueBucketKey,
  ): FlowStockCountDraftOverdueEntry => ({
    period,
    bucket,
    bucketDraftCount: bucketCounts.get(bucket) ?? 0,
    attentionTotalCount,
    overdue30dCount,
    overdue14dCount,
    overdue7dCount,
    priorMonthDraftCount,
    priorMonthTotalCount,
    closedMonthDraftCount,
    maxDaysOld,
    oldestCountDate,
    runKey: runKeyFor(bucket),
  });

  // Strict bucket pinning on dispatch: require the exact preferred bucket to still be active.
  if (preferredBucket !== null) {
    if (!allActiveBuckets.includes(preferredBucket)) {
      return null;
    }
    const preferredEntry = buildEntry(preferredBucket);
    if (excludedRunKeys.has(preferredEntry.runKey.toLowerCase())) {
      return null;
    }
    return {
      legalEntityId: entity,
      hasData: true,
      status: 'active',
      asOfDate,
      period,
      bucket: preferredEntry.bucket,
      matchingBuckets: [preferredEntry.bucket],
      matchingEntries: [preferredEntry],
      bucketDraftCount: preferredEntry.bucketDraftCount,
      attentionTotalCount: preferredEntry.attentionTotalCount,
      overdue30dCount: preferredEntry.overdue30dCount,
      overdue14dCount: preferredEntry.overdue14dCount,
      overdue7dCount: preferredEntry.overdue7dCount,
      priorMonthDraftCount: preferredEntry.priorMonthDraftCount,
      priorMonthTotalCount: preferredEntry.priorMonthTotalCount,
      closedMonthDraftCount: preferredEntry.closedMonthDraftCount,
      maxDaysOld: preferredEntry.maxDaysOld,
      oldestCountDate: preferredEntry.oldestCountDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) => !excludedRunKeys.has(runKeyFor(b).toLowerCase()),
  );
  if (nonExcludedBuckets.length === 0) {
    return null;
  }

  const matchingEntries = nonExcludedBuckets.map((b) => buildEntry(b));
  const primary = matchingEntries[0]!;

  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate,
    period,
    bucket: primary.bucket,
    matchingBuckets: nonExcludedBuckets,
    matchingEntries,
    bucketDraftCount: primary.bucketDraftCount,
    attentionTotalCount: primary.attentionTotalCount,
    overdue30dCount: primary.overdue30dCount,
    overdue14dCount: primary.overdue14dCount,
    overdue7dCount: primary.overdue7dCount,
    priorMonthDraftCount: primary.priorMonthDraftCount,
    priorMonthTotalCount: primary.priorMonthTotalCount,
    closedMonthDraftCount: primary.closedMonthDraftCount,
    maxDaysOld: primary.maxDaysOld,
    oldestCountDate: primary.oldestCountDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowStockCountDraftOverdueCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowStockCountDraftOverdueInput>,
): Promise<FlowStockCountDraftOverdueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const dbToday = await databaseToday(ctx.trx);
  const requestedAsOfDate = input.asOfDate ?? dbToday;
  // Cap explicit future dates and periods to databaseToday so a spoofed payload cannot flag fresh drafts early.
  const asOfDate = requestedAsOfDate > dbToday ? dbToday : requestedAsOfDate;
  const maxPeriod = asOfDate.slice(0, 7);
  const period = input.period && input.period <= maxPeriod ? input.period : maxPeriod;
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_attention: boolean }>`
      SELECT ${stockCountDraftOverdueEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
      )} AS has_attention`.execute(ctx.trx);
    if (hasRows[0]?.has_attention !== true) {
      return [];
    }
    const item = await evaluateEntityStockCountDraftOverdue(ctx, entity, {
      asOfDate,
      period,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero overdue draft stock counts immediately.
  const { rows: orgRows } = await sql<{ has_attention: boolean }>`
    SELECT ${stockCountDraftOverdueEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
    )} AS has_attention`.execute(ctx.trx);
  if (orgRows[0]?.has_attention !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with overdue drafts in SQL BEFORE batch limit,
  // and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowStockCountDraftOverdueCandidate[] = [];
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
        AND ${stockCountDraftOverdueEntityExistsSql(
          sql`le.org_id`,
          sql`le.id`,
          asOfDate,
        )}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityStockCountDraftOverdue(ctx, row.id, {
        asOfDate,
        period,
        preferredBucket: input.preferredBucket ?? null,
        excludedRunKeys,
      });
      if (item) results.push(item);
    }

    if (entityRows.length < ENTITY_BATCH_SIZE) break;
    const last = entityRows[entityRows.length - 1]!;
    cursor = { isDefault: last.is_default, id: last.id };
  }

  return results;
}

// Read-only system query so scheduled sweeps and dispatch hydration never write nested
// R0 audit_event rows (#14104).
export const financeFlowStockCountDraftOverdueQuery = defineQuery({
  name: 'finance.flow.stock_count_draft_overdue_eval',
  input: flowStockCountDraftOverdueInput,
  access: 'system',
  handler: findFlowStockCountDraftOverdueCandidates,
});

export const stockCountDraftOverdueFlowQueries = [
  financeFlowStockCountDraftOverdueQuery,
];
