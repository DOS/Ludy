// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 52-2 (#14433):
// finance.flow.misa_amis_push_attention_eval reuses ludy_finance.misa_amis_push
// and the existing indexes misa_amis_push_entity_idx (org_id, legal_entity_id),
// misa_amis_push_connection_idx (org_id, connection_id, state, requested_at), and
// misa_amis_push_list_idx (org_id, connection_id, requested_at DESC, id DESC) to detect
// MISA AMIS voucher pushes requiring human attention before re-pushing duplicates.
// Mirrors the exact 3-day guard threshold in misa_amis_push_guard() and PUSH_AMBIGUOUS_REVIEW_DAYS
// (OLD.state = 'ambiguous' AND OLD.updated_at < pg_catalog.now() - interval '3 days'),
// sent rows older than PUSH_RESULT_WINDOW_HOURS (24h) without MISA answer (especially unpolled
// ASP connections), plus failed/refused rows and stuck queued (>30 minutes) or sending (>5 minutes,
// matching PUSH_IN_FLIGHT_SECONDS = 300) rows.
// Strictly emits non-PII aggregate counts by escalation bucket and source_type only:
// zero reason text, zero org_refid, zero org_refno, zero party names, zero amounts,
// zero payload digests/params, zero row/source/connection/user UUIDs in outbound LLM context,
// zero auto-retry, zero auto-push, and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';
import {
  PUSH_AMBIGUOUS_REVIEW_DAYS,
  PUSH_IN_FLIGHT_SECONDS,
  PUSH_RESULT_WINDOW_HOURS,
} from './misa-amis-push.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

// Keep SQL thresholds coupled to misa-amis-push.ts constants (3 days, 300 seconds = 5 minutes)
// and match the 30-minute stale queued window used across Ludy workers (above 15-minute prober limit).
export const PUSH_STUCK_QUEUED_MINUTES = 30;
if (PUSH_AMBIGUOUS_REVIEW_DAYS !== 3) {
  throw new Error('Expected PUSH_AMBIGUOUS_REVIEW_DAYS to equal 3 days (matching misa_amis_push_guard)');
}
if (PUSH_RESULT_WINDOW_HOURS !== 24) {
  throw new Error('Expected PUSH_RESULT_WINDOW_HOURS to equal 24 hours (matching misa_amis_push_guard)');
}
if (PUSH_IN_FLIGHT_SECONDS !== 300) {
  throw new Error('Expected PUSH_IN_FLIGHT_SECONDS to equal 300 seconds (5 minutes)');
}
if (PUSH_STUCK_QUEUED_MINUTES !== 30) {
  throw new Error('Expected PUSH_STUCK_QUEUED_MINUTES to equal 30 minutes');
}

export const MISA_AMIS_PUSH_ATTENTION_BUCKET_KEYS = [
  'ambiguous_over_3d',
  'sent_over_24h',
  'failed_or_refused',
  'stuck_queued_or_sending',
] as const;
export type MisaAmisPushAttentionBucketKey =
  (typeof MISA_AMIS_PUSH_ATTENTION_BUCKET_KEYS)[number];

export interface FlowMisaAmisPushAttentionEntry {
  readonly period: string;
  readonly bucket: MisaAmisPushAttentionBucketKey;
  readonly bucketPushCount: number;
  readonly attentionTotalCount: number;
  readonly ambiguousOver3dCount: number;
  readonly sentOver24hCount: number;
  readonly failedOrRefusedCount: number;
  readonly failedCount: number;
  readonly refusedCount: number;
  readonly stuckQueuedOrSendingCount: number;
  readonly stuckQueuedCount: number;
  readonly stuckSendingCount: number;
  readonly cashVoucherCount: number;
  readonly purchaseDocumentCount: number;
  readonly salesDocumentCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

export interface FlowMisaAmisPushAttentionCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: MisaAmisPushAttentionBucketKey;
  readonly matchingBuckets: readonly MisaAmisPushAttentionBucketKey[];
  readonly matchingEntries: readonly FlowMisaAmisPushAttentionEntry[];
  readonly bucketPushCount: number;
  readonly attentionTotalCount: number;
  readonly ambiguousOver3dCount: number;
  readonly sentOver24hCount: number;
  readonly failedOrRefusedCount: number;
  readonly failedCount: number;
  readonly refusedCount: number;
  readonly stuckQueuedOrSendingCount: number;
  readonly stuckQueuedCount: number;
  readonly stuckSendingCount: number;
  readonly cashVoucherCount: number;
  readonly purchaseDocumentCount: number;
  readonly salesDocumentCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface MisaAmisPushAggregateRow {
  attention_total_count: string;
  ambiguous_over_3d_count: string;
  sent_over_24h_count: string;
  failed_count: string;
  refused_count: string;
  stuck_queued_count: string;
  stuck_sending_count: string;
  cash_voucher_count: string;
  purchase_document_count: string;
  sales_document_count: string;
  max_days_pending: number;
  oldest_pending_date: string | null;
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

// Compact entity UUID + escalation bucket + YYYY-MM period run key (<= 64 chars,
// fitting sched:<flowId>:misapush:<runKey> <= 116 <= 160 chars) with zero reason text,
// org_refid, org_refno, party names, amounts, or row/source UUIDs embedded.
// Same-bucket alerts dedup within a calendar month while escalations
// (stuck_queued_or_sending -> failed_or_refused -> sent_over_24h -> ambiguous_over_3d) emit immediately.
export function compactMisaAmisPushAttentionRunKey(
  legalEntityId: string,
  bucket: MisaAmisPushAttentionBucketKey,
  periodKey: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}`;
}

// When asOfDate is no longer today (e.g. a sweep ran at 23:59 VN time and dispatch/preflight
// runs at 00:01 the next morning), evaluate against the end of asOfDate capped at now() so
// rows that became stuck during asOfDate remain visible instead of being dropped and blocked.
function cutoffBaseSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  if (useLiveCutoff) {
    return sql`pg_catalog.now()`;
  }
  return sql`LEAST(pg_catalog.now(), ((${asOfDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))`;
}

function ambiguousOver3dSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`p.updated_at < (${base} - interval '3 days')`;
}

function sentOver24hSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`p.updated_at < (${base} - interval '24 hours')`;
}

function stuckSendingSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`p.updated_at < (${base} - interval '5 minutes')`;
}

function stuckQueuedSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`p.requested_at < (${base} - interval '30 minutes')`;
}

function misaAmisPushAttentionWhereSql(
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const ambigCond = ambiguousOver3dSql(asOfDate, useLiveCutoff);
  const sentCond = sentOver24hSql(asOfDate, useLiveCutoff);
  const sendCond = stuckSendingSql(asOfDate, useLiveCutoff);
  const queueCond = stuckQueuedSql(asOfDate, useLiveCutoff);
  return sql`(
    (p.state = 'ambiguous' AND ${ambigCond})
    OR (p.state = 'sent' AND ${sentCond})
    OR p.state IN ('failed', 'refused')
    OR (p.state = 'sending' AND ${sendCond})
    OR (p.state = 'queued' AND ${queueCond})
  )`;
}

function misaAmisPushAttentionEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND p.legal_entity_id = ${entityExpr}` : sql``;
  const attentionWhere = misaAmisPushAttentionWhereSql(asOfDate, useLiveCutoff);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.misa_amis_push p
    WHERE p.org_id = ${orgExpr}
      ${entityClause}
      AND ${attentionWhere}
  )`;
}

const flowMisaAmisPushAttentionInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(MISA_AMIS_PUSH_ATTENTION_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityMisaAmisPushAttention(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    useLiveCutoff: boolean;
    period: string;
    preferredBucket: MisaAmisPushAttentionBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowMisaAmisPushAttentionCandidate | null> {
  const { asOfDate, useLiveCutoff, period, preferredBucket, excludedRunKeys } = params;
  const attentionWhere = misaAmisPushAttentionWhereSql(asOfDate, useLiveCutoff);

  // Aggregates strictly over MISA AMIS push rows needing human attention.
  // Never selects id, source_id, connection_id, org_refid, org_refno, payload_digest,
  // params, reason (PII-classified free text), or requested_by.
  // Filters on (org_id, legal_entity_id) matching misa_amis_push_entity_idx.
  const { rows } = await sql<MisaAmisPushAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS attention_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'ambiguous')::text AS ambiguous_over_3d_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'sent')::text AS sent_over_24h_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'failed')::text AS failed_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'refused')::text AS refused_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'queued')::text AS stuck_queued_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'sending')::text AS stuck_sending_count,
      pg_catalog.count(*) FILTER (WHERE sub.source_type = 'cash_voucher')::text AS cash_voucher_count,
      pg_catalog.count(*) FILTER (WHERE sub.source_type = 'purchase_document')::text AS purchase_document_count,
      pg_catalog.count(*) FILTER (WHERE sub.source_type = 'sales_document')::text AS sales_document_count,
      COALESCE(pg_catalog.max(sub.days_pending), 0)::int AS max_days_pending,
      pg_catalog.min(sub.pending_date)::text AS oldest_pending_date
    FROM (
      SELECT
        p.state,
        p.source_type,
        ((CASE WHEN p.state = 'queued' THEN p.requested_at ELSE p.updated_at END) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS pending_date,
        GREATEST(
          0,
          (${asOfDate}::date - ((CASE WHEN p.state = 'queued' THEN p.requested_at ELSE p.updated_at END) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int
        ) AS days_pending
      FROM ludy_finance.misa_amis_push p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${entity}::uuid
        AND ${attentionWhere}
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const attentionTotalCount = parseSqlCount(agg.attention_total_count);
  if (attentionTotalCount === 0 || !agg.oldest_pending_date) return null;

  const ambiguousOver3dCount = parseSqlCount(agg.ambiguous_over_3d_count);
  const sentOver24hCount = parseSqlCount(agg.sent_over_24h_count);
  const failedCount = parseSqlCount(agg.failed_count);
  const refusedCount = parseSqlCount(agg.refused_count);
  const failedOrRefusedCount = failedCount + refusedCount;
  const stuckQueuedCount = parseSqlCount(agg.stuck_queued_count);
  const stuckSendingCount = parseSqlCount(agg.stuck_sending_count);
  const stuckQueuedOrSendingCount = stuckQueuedCount + stuckSendingCount;
  const cashVoucherCount = parseSqlCount(agg.cash_voucher_count);
  const purchaseDocumentCount = parseSqlCount(agg.purchase_document_count);
  const salesDocumentCount = parseSqlCount(agg.sales_document_count);
  const maxDaysPending = Number.isFinite(agg.max_days_pending)
    ? Math.max(0, Math.trunc(agg.max_days_pending))
    : 0;
  const oldestPendingDate = agg.oldest_pending_date;

  const bucketCounts = new Map<MisaAmisPushAttentionBucketKey, number>([
    ['ambiguous_over_3d', ambiguousOver3dCount],
    ['sent_over_24h', sentOver24hCount],
    ['failed_or_refused', failedOrRefusedCount],
    ['stuck_queued_or_sending', stuckQueuedOrSendingCount],
  ]);

  // Highest urgency first so ambiguous >3d and sent >24h rows (requiring manual check in AMIS
  // before any re-push) surface ahead of failed/refused and stuck queued/sending rows.
  const allActiveBuckets = MISA_AMIS_PUSH_ATTENTION_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const buildEntry = (
    bucket: MisaAmisPushAttentionBucketKey,
  ): FlowMisaAmisPushAttentionEntry => ({
    period,
    bucket,
    bucketPushCount: bucketCounts.get(bucket) ?? 0,
    attentionTotalCount,
    ambiguousOver3dCount,
    sentOver24hCount,
    failedOrRefusedCount,
    failedCount,
    refusedCount,
    stuckQueuedOrSendingCount,
    stuckQueuedCount,
    stuckSendingCount,
    cashVoucherCount,
    purchaseDocumentCount,
    salesDocumentCount,
    maxDaysPending,
    oldestPendingDate,
    runKey: compactMisaAmisPushAttentionRunKey(entity, bucket, period),
  });

  // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
  // bucket to still be active in the authoritative DB query so a stale trigger never runs
  // under one bucket's dedup key with another bucket's content.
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
      bucketPushCount: preferredEntry.bucketPushCount,
      attentionTotalCount: preferredEntry.attentionTotalCount,
      ambiguousOver3dCount: preferredEntry.ambiguousOver3dCount,
      sentOver24hCount: preferredEntry.sentOver24hCount,
      failedOrRefusedCount: preferredEntry.failedOrRefusedCount,
      failedCount: preferredEntry.failedCount,
      refusedCount: preferredEntry.refusedCount,
      stuckQueuedOrSendingCount: preferredEntry.stuckQueuedOrSendingCount,
      stuckQueuedCount: preferredEntry.stuckQueuedCount,
      stuckSendingCount: preferredEntry.stuckSendingCount,
      cashVoucherCount: preferredEntry.cashVoucherCount,
      purchaseDocumentCount: preferredEntry.purchaseDocumentCount,
      salesDocumentCount: preferredEntry.salesDocumentCount,
      maxDaysPending: preferredEntry.maxDaysPending,
      oldestPendingDate: preferredEntry.oldestPendingDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) =>
      !excludedRunKeys.has(
        compactMisaAmisPushAttentionRunKey(entity, b, period).toLowerCase(),
      ),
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
    bucketPushCount: primary.bucketPushCount,
    attentionTotalCount: primary.attentionTotalCount,
    ambiguousOver3dCount: primary.ambiguousOver3dCount,
    sentOver24hCount: primary.sentOver24hCount,
    failedOrRefusedCount: primary.failedOrRefusedCount,
    failedCount: primary.failedCount,
    refusedCount: primary.refusedCount,
    stuckQueuedOrSendingCount: primary.stuckQueuedOrSendingCount,
    stuckQueuedCount: primary.stuckQueuedCount,
    stuckSendingCount: primary.stuckSendingCount,
    cashVoucherCount: primary.cashVoucherCount,
    purchaseDocumentCount: primary.purchaseDocumentCount,
    salesDocumentCount: primary.salesDocumentCount,
    maxDaysPending: primary.maxDaysPending,
    oldestPendingDate: primary.oldestPendingDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowMisaAmisPushAttentionCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowMisaAmisPushAttentionInput>,
): Promise<FlowMisaAmisPushAttentionCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const dbToday = await databaseToday(ctx.trx);
  const asOfDate = input.asOfDate ?? dbToday;
  const useLiveCutoff = asOfDate === dbToday;
  const period = input.period ?? asOfDate.slice(0, 7);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_attention: boolean }>`
      SELECT ${misaAmisPushAttentionEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
        useLiveCutoff,
      )} AS has_attention`.execute(ctx.trx);
    if (hasRows[0]?.has_attention !== true) {
      return [];
    }
    const item = await evaluateEntityMisaAmisPushAttention(ctx, entity, {
      asOfDate,
      useLiveCutoff,
      period,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero MISA AMIS push rows needing attention immediately.
  const { rows: orgRows } = await sql<{ has_attention: boolean }>`
    SELECT ${misaAmisPushAttentionEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
      useLiveCutoff,
    )} AS has_attention`.execute(ctx.trx);
  if (orgRows[0]?.has_attention !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with active attention buckets in SQL
  // BEFORE batch limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowMisaAmisPushAttentionCandidate[] = [];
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
        AND ${misaAmisPushAttentionEntityExistsSql(
          sql`le.org_id`,
          sql`le.id`,
          asOfDate,
          useLiveCutoff,
        )}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityMisaAmisPushAttention(ctx, row.id, {
        asOfDate,
        useLiveCutoff,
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
export const financeFlowMisaAmisPushAttentionQuery = defineQuery({
  name: 'finance.flow.misa_amis_push_attention_eval',
  input: flowMisaAmisPushAttentionInput,
  access: 'system',
  handler: findFlowMisaAmisPushAttentionCandidates,
});

export const misaAmisPushAttentionFlowQueries = [
  financeFlowMisaAmisPushAttentionQuery,
];
