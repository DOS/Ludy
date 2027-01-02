// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 51-1 (#14410):
// finance.flow.balance_confirmation_disputed_eval reuses ludy_finance.balance_confirmation_request
// and the existing indexes balance_confirmation_request_status_idx (org_id, legal_entity_id, status,
// created_at DESC) and balance_confirmation_request_party_idx (org_id, legal_entity_id, party_id,
// created_at DESC, id DESC) to detect disputed or failed/stale-triage party balance confirmation
// requests that have not been superseded by a newer confirmed request for the same party and direction.
// Strictly emits non-PII aggregate counts by escalation bucket and direction (131/331) only:
// zero entity/party names, zero tax codes, zero responder names, zero dispute notes,
// zero claimed amounts, zero link token hashes, zero request/party UUIDs in outbound LLM context,
// zero auto-send or auto-posting, and zero nested R0 audit_event writes (#14104).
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

export const BALANCE_CONFIRMATION_DISPUTED_BUCKET_KEYS = [
  'triage_failed',
  'disputed_unhandled_d8_plus',
  'triage_pending_stale',
  'disputed_unhandled_d4_7',
] as const;
export type BalanceConfirmationDisputedBucketKey =
  (typeof BALANCE_CONFIRMATION_DISPUTED_BUCKET_KEYS)[number];

export interface FlowBalanceConfirmationDisputedEntry {
  readonly period: string;
  readonly bucket: BalanceConfirmationDisputedBucketKey;
  readonly bucketRequestCount: number;
  readonly disputedTotalCount: number;
  readonly triageFailedCount: number;
  readonly triagePendingStaleCount: number;
  readonly disputedD4to7Count: number;
  readonly disputedD8PlusCount: number;
  readonly triageCompletedCount: number;
  readonly direction131Count: number;
  readonly direction331Count: number;
  readonly maxDaysDisputed: number;
  readonly oldestRespondedDate: string;
  readonly runKey: string;
}

export interface FlowBalanceConfirmationDisputedCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: BalanceConfirmationDisputedBucketKey;
  readonly matchingBuckets: readonly BalanceConfirmationDisputedBucketKey[];
  readonly matchingEntries: readonly FlowBalanceConfirmationDisputedEntry[];
  readonly bucketRequestCount: number;
  readonly disputedTotalCount: number;
  readonly triageFailedCount: number;
  readonly triagePendingStaleCount: number;
  readonly disputedD4to7Count: number;
  readonly disputedD8PlusCount: number;
  readonly triageCompletedCount: number;
  readonly direction131Count: number;
  readonly direction331Count: number;
  readonly maxDaysDisputed: number;
  readonly oldestRespondedDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface BalanceConfirmationAggregateRow {
  disputed_total_count: string;
  triage_failed_count: string;
  triage_pending_stale_count: string;
  disputed_d4_7_count: string;
  disputed_d8_plus_count: string;
  triage_completed_count: string;
  direction_131_count: string;
  direction_331_count: string;
  max_days_disputed: number;
  oldest_responded_date: string | null;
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

// Compact entity UUID + escalation bucket + YYYY-MM period run key (<= 67 chars,
// fitting sched:<flowId>:balconf:<runKey> <= 118 <= 160 chars) with zero party names,
// tax codes, responder names, dispute notes, request IDs, or token hashes embedded.
// Same-bucket alerts dedup within a calendar month while escalations
// (disputed_unhandled_d4_7 -> triage_pending_stale -> disputed_unhandled_d8_plus -> triage_failed)
// emit immediately.
export function compactBalanceConfirmationDisputedRunKey(
  legalEntityId: string,
  bucket: BalanceConfirmationDisputedBucketKey,
  periodKey: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}`;
}

function staleTriageCutoffSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  if (useLiveCutoff) {
    return sql`COALESCE(r.responded_at, r.updated_at, r.created_at) <= pg_catalog.now() - interval '24 hours'`;
  }
  return sql`COALESCE(r.responded_at, r.updated_at, r.created_at) <= (${asOfDate}::date::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')`;
}

// Exclude disputed requests superseded by a newer confirmed confirmation for the same
// org, legal entity, party, and direction (covering the same or later as_of_date) whose
// confirmation response did not precede the dispute itself (so a stale link disputed
// after a replacement was confirmed is still flagged).
// Uses balance_confirmation_request_party_idx.
function notSupersededByConfirmedSql(): RawBuilder<unknown> {
  return sql`NOT EXISTS (
    SELECT 1
    FROM ludy_finance.balance_confirmation_request n
    WHERE n.org_id = r.org_id
      AND n.legal_entity_id = r.legal_entity_id
      AND n.party_id = r.party_id
      AND n.direction = r.direction
      AND n.status = 'confirmed'
      AND n.as_of_date >= r.as_of_date
      AND n.created_at > r.created_at
      AND COALESCE(n.responded_at, n.created_at) >= COALESCE(r.responded_at, r.created_at)
  )`;
}

function balanceConfirmationDisputedEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND r.legal_entity_id = ${entityExpr}` : sql``;
  const staleCond = staleTriageCutoffSql(asOfDate, useLiveCutoff);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.balance_confirmation_request r
    WHERE r.org_id = ${orgExpr}
      ${entityClause}
      AND r.status = 'disputed'
      AND ${notSupersededByConfirmedSql()}
      AND (
        r.triage_status = 'failed'
        OR (
          r.triage_status IN ('none', 'pending')
          AND ${staleCond}
        )
        OR (${asOfDate}::date - ((COALESCE(r.responded_at, r.updated_at, r.created_at)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) >= 4
      )
  )`;
}

const flowBalanceConfirmationDisputedInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(BALANCE_CONFIRMATION_DISPUTED_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityBalanceConfirmationDisputed(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    useLiveCutoff: boolean;
    period: string;
    preferredBucket: BalanceConfirmationDisputedBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowBalanceConfirmationDisputedCandidate | null> {
  const { asOfDate, useLiveCutoff, period, preferredBucket, excludedRunKeys } = params;
  const staleCond = staleTriageCutoffSql(asOfDate, useLiveCutoff);

  // Aggregates strictly over disputed balance confirmation requests.
  // Never selects entity_name, entity_tax_code, party_name, party_tax_code, party_id,
  // responder_name, dispute_note, dispute_claimed_amount, open_invoices, note,
  // triage_result, or link_token_hash.
  // Filters on (org_id, legal_entity_id, status) matching balance_confirmation_request_status_idx.
  const { rows } = await sql<BalanceConfirmationAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS disputed_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.triage_status = 'failed')::text AS triage_failed_count,
      pg_catalog.count(*) FILTER (
        WHERE sub.triage_status IN ('none', 'pending') AND sub.is_triage_stale
      )::text AS triage_pending_stale_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_disputed BETWEEN 4 AND 7)::text AS disputed_d4_7_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_disputed >= 8)::text AS disputed_d8_plus_count,
      pg_catalog.count(*) FILTER (WHERE sub.triage_status = 'completed')::text AS triage_completed_count,
      pg_catalog.count(*) FILTER (WHERE sub.direction = '131')::text AS direction_131_count,
      pg_catalog.count(*) FILTER (WHERE sub.direction = '331')::text AS direction_331_count,
      COALESCE(pg_catalog.max(sub.days_disputed), 0)::int AS max_days_disputed,
      pg_catalog.min(sub.responded_date)::text AS oldest_responded_date
    FROM (
      SELECT
        r.direction,
        r.triage_status,
        ((COALESCE(r.responded_at, r.updated_at, r.created_at)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS responded_date,
        GREATEST(
          0,
          (${asOfDate}::date - ((COALESCE(r.responded_at, r.updated_at, r.created_at)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int
        ) AS days_disputed,
        (${staleCond}) AS is_triage_stale
      FROM ludy_finance.balance_confirmation_request r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${entity}::uuid
        AND r.status = 'disputed'
        AND ${notSupersededByConfirmedSql()}
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const disputedTotalCount = parseSqlCount(agg.disputed_total_count);
  if (disputedTotalCount === 0 || !agg.oldest_responded_date) return null;

  const triageFailedCount = parseSqlCount(agg.triage_failed_count);
  const triagePendingStaleCount = parseSqlCount(agg.triage_pending_stale_count);
  const disputedD4to7Count = parseSqlCount(agg.disputed_d4_7_count);
  const disputedD8PlusCount = parseSqlCount(agg.disputed_d8_plus_count);
  const triageCompletedCount = parseSqlCount(agg.triage_completed_count);
  const direction131Count = parseSqlCount(agg.direction_131_count);
  const direction331Count = parseSqlCount(agg.direction_331_count);
  const maxDaysDisputed = Number.isFinite(agg.max_days_disputed)
    ? Math.max(0, Math.trunc(agg.max_days_disputed))
    : 0;
  const oldestRespondedDate = agg.oldest_responded_date;

  const bucketCounts = new Map<BalanceConfirmationDisputedBucketKey, number>([
    ['triage_failed', triageFailedCount],
    ['disputed_unhandled_d8_plus', disputedD8PlusCount],
    ['triage_pending_stale', triagePendingStaleCount],
    ['disputed_unhandled_d4_7', disputedD4to7Count],
  ]);

  // Highest urgency first so failed triage and 8+ day disputes surface before lower buckets.
  const allActiveBuckets = BALANCE_CONFIRMATION_DISPUTED_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const buildEntry = (
    bucket: BalanceConfirmationDisputedBucketKey,
  ): FlowBalanceConfirmationDisputedEntry => ({
    period,
    bucket,
    bucketRequestCount: bucketCounts.get(bucket) ?? 0,
    disputedTotalCount,
    triageFailedCount,
    triagePendingStaleCount,
    disputedD4to7Count,
    disputedD8PlusCount,
    triageCompletedCount,
    direction131Count,
    direction331Count,
    maxDaysDisputed,
    oldestRespondedDate,
    runKey: compactBalanceConfirmationDisputedRunKey(entity, bucket, period),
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
      bucketRequestCount: preferredEntry.bucketRequestCount,
      disputedTotalCount: preferredEntry.disputedTotalCount,
      triageFailedCount: preferredEntry.triageFailedCount,
      triagePendingStaleCount: preferredEntry.triagePendingStaleCount,
      disputedD4to7Count: preferredEntry.disputedD4to7Count,
      disputedD8PlusCount: preferredEntry.disputedD8PlusCount,
      triageCompletedCount: preferredEntry.triageCompletedCount,
      direction131Count: preferredEntry.direction131Count,
      direction331Count: preferredEntry.direction331Count,
      maxDaysDisputed: preferredEntry.maxDaysDisputed,
      oldestRespondedDate: preferredEntry.oldestRespondedDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) =>
      !excludedRunKeys.has(
        compactBalanceConfirmationDisputedRunKey(entity, b, period).toLowerCase(),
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
    bucketRequestCount: primary.bucketRequestCount,
    disputedTotalCount: primary.disputedTotalCount,
    triageFailedCount: primary.triageFailedCount,
    triagePendingStaleCount: primary.triagePendingStaleCount,
    disputedD4to7Count: primary.disputedD4to7Count,
    disputedD8PlusCount: primary.disputedD8PlusCount,
    triageCompletedCount: primary.triageCompletedCount,
    direction131Count: primary.direction131Count,
    direction331Count: primary.direction331Count,
    maxDaysDisputed: primary.maxDaysDisputed,
    oldestRespondedDate: primary.oldestRespondedDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowBalanceConfirmationDisputedCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowBalanceConfirmationDisputedInput>,
): Promise<FlowBalanceConfirmationDisputedCandidate[]> {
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
    const { rows: hasRows } = await sql<{ has_disputed: boolean }>`
      SELECT ${balanceConfirmationDisputedEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
        useLiveCutoff,
      )} AS has_disputed`.execute(ctx.trx);
    if (hasRows[0]?.has_disputed !== true) {
      return [];
    }
    const item = await evaluateEntityBalanceConfirmationDisputed(ctx, entity, {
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

  // Skip orgs with zero escalated disputed balance confirmation requests immediately.
  const { rows: orgRows } = await sql<{ has_disputed: boolean }>`
    SELECT ${balanceConfirmationDisputedEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
      useLiveCutoff,
    )} AS has_disputed`.execute(ctx.trx);
  if (orgRows[0]?.has_disputed !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with active disputed escalation buckets in SQL
  // BEFORE batch limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowBalanceConfirmationDisputedCandidate[] = [];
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
        AND ${balanceConfirmationDisputedEntityExistsSql(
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
      const item = await evaluateEntityBalanceConfirmationDisputed(ctx, row.id, {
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
export const financeFlowBalanceConfirmationDisputedQuery = defineQuery({
  name: 'finance.flow.balance_confirmation_disputed_eval',
  input: flowBalanceConfirmationDisputedInput,
  access: 'system',
  handler: findFlowBalanceConfirmationDisputedCandidates,
});

export const balanceConfirmationDisputedFlowQueries = [
  financeFlowBalanceConfirmationDisputedQuery,
];
