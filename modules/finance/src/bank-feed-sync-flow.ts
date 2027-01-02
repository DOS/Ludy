// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 53-2 (#14459):
// finance.flow.bank_feed_sync_attention_eval reuses ludy_finance.bank_feed_account
// and the existing indexes bank_feed_account_entity_idx (legal_entity_id, org_id) and
// bank_feed_account_org_entity_acct_idx (org_id, legal_entity_id, bank_account) to detect
// mapped bank feeds that need human attention before month-end reconciliation.
// Mirrors the exact outcome classes and 2-day staleness threshold in
// modules/finance/src/domain/bank-feed-stop.ts and modules/finance/src/notifications.ts:
//   - action_required: inactive connection (expired/error) or credentials, clock, config, bad_page, too_many_lines
//   - transient_failure: rate_limited or upstream with COALESCE(last_synced_at, created_at) > 2 days old
//   - stale_or_never_synced: null/ok last_pull_outcome with COALESCE(last_synced_at, created_at) > 2 days old
// Excludes revoked connections, single fresh transient blips (<= 2 days), and freshly mapped/synced accounts.
// Strictly emits closed outcome-bucket aggregate counts only:
// never selects or emits bank_account, external_account_id, account_number, cursor,
// display_name, status_reason, connection UUIDs, user UUIDs, or row UUIDs,
// and writes zero nested R0 audit_event rows (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  BANK_FEED_STOP_AFTER_A_WHILE,
  BANK_FEED_STOP_AT_ONCE,
  STOP_AFTER_DAYS,
} from './domain/bank-feed-stop.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

// Keep SQL thresholds and closed outcome groups coupled to bank-feed-stop.ts.
if (STOP_AFTER_DAYS !== 2) {
  throw new Error('Expected STOP_AFTER_DAYS to equal 2 days (matching bank-feed-stop.ts)');
}
if (
  [...BANK_FEED_STOP_AT_ONCE].sort().join(',') !==
  'bad_page,clock,config,credentials,too_many_lines'
) {
  throw new Error('Expected BANK_FEED_STOP_AT_ONCE to match bank-feed-sync-flow SQL buckets');
}
if ([...BANK_FEED_STOP_AFTER_A_WHILE].sort().join(',') !== 'rate_limited,upstream') {
  throw new Error(
    'Expected BANK_FEED_STOP_AFTER_A_WHILE to match bank-feed-sync-flow SQL buckets',
  );
}

export const BANK_FEED_SYNC_ATTENTION_BUCKET_KEYS = [
  'action_required',
  'transient_failure',
  'stale_or_never_synced',
] as const;
export type BankFeedSyncAttentionBucketKey =
  (typeof BANK_FEED_SYNC_ATTENTION_BUCKET_KEYS)[number];

export interface FlowBankFeedSyncAttentionEntry {
  readonly period: string;
  readonly bucket: BankFeedSyncAttentionBucketKey;
  readonly bucketAccountCount: number;
  readonly attentionTotalCount: number;
  readonly actionRequiredCount: number;
  readonly connectionInactiveCount: number;
  readonly credentialsCount: number;
  readonly clockCount: number;
  readonly configCount: number;
  readonly badPageCount: number;
  readonly tooManyLinesCount: number;
  readonly transientFailureCount: number;
  readonly rateLimitedCount: number;
  readonly upstreamCount: number;
  readonly staleOrNeverSyncedCount: number;
  readonly staleSyncedCount: number;
  readonly neverSyncedCount: number;
  readonly maxDaysStale: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

export interface FlowBankFeedSyncAttentionCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: BankFeedSyncAttentionBucketKey;
  readonly matchingBuckets: readonly BankFeedSyncAttentionBucketKey[];
  readonly matchingEntries: readonly FlowBankFeedSyncAttentionEntry[];
  readonly bucketAccountCount: number;
  readonly attentionTotalCount: number;
  readonly actionRequiredCount: number;
  readonly connectionInactiveCount: number;
  readonly credentialsCount: number;
  readonly clockCount: number;
  readonly configCount: number;
  readonly badPageCount: number;
  readonly tooManyLinesCount: number;
  readonly transientFailureCount: number;
  readonly rateLimitedCount: number;
  readonly upstreamCount: number;
  readonly staleOrNeverSyncedCount: number;
  readonly staleSyncedCount: number;
  readonly neverSyncedCount: number;
  readonly maxDaysStale: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface BankFeedSyncAggregateRow {
  attention_total_count: string;
  connection_inactive_count: string;
  credentials_count: string;
  clock_count: string;
  config_count: string;
  bad_page_count: string;
  too_many_lines_count: string;
  rate_limited_count: string;
  upstream_count: string;
  stale_synced_count: string;
  never_synced_count: string;
  max_days_stale: number;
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

// Compact entity UUID + escalation bucket + YYYY-MM period run key (<= 62 chars,
// fitting sched:<flowId>:bankfeed:<runKey> <= 114 <= 160 chars) with zero bank_account,
// external_account_id, account_number, connection IDs, or row UUIDs embedded.
// Same-bucket alerts dedup within a calendar month while escalations
// (stale_or_never_synced -> transient_failure -> action_required) emit immediately.
export function compactBankFeedSyncAttentionRunKey(
  legalEntityId: string,
  bucket: BankFeedSyncAttentionBucketKey,
  periodKey: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}`;
}

// When asOfDate is no longer today (e.g. a sweep ran at 23:59 VN time and dispatch/preflight
// runs at 00:01 the next morning), evaluate against the end of asOfDate capped at now() so
// feeds that became stale during asOfDate remain visible instead of being dropped and blocked.
function cutoffBaseSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  if (useLiveCutoff) {
    return sql`pg_catalog.now()`;
  }
  return sql`LEAST(pg_catalog.now(), ((${asOfDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))`;
}

function staleBasisSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`COALESCE(a.last_synced_at, a.created_at) < (${base} - interval '2 days')`;
}

function bankFeedSyncAttentionWhereSql(
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const staleCond = staleBasisSql(asOfDate, useLiveCutoff);
  return sql`(
    c.status IN ('expired', 'error')
    OR a.last_pull_outcome IN ('credentials', 'clock', 'config', 'bad_page', 'too_many_lines')
    OR (
      (a.last_pull_outcome IS NULL OR a.last_pull_outcome IN ('ok', 'rate_limited', 'upstream'))
      AND ${staleCond}
    )
  )`;
}

function bankFeedSyncAttentionEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND a.legal_entity_id = ${entityExpr}` : sql``;
  const attentionWhere = bankFeedSyncAttentionWhereSql(asOfDate, useLiveCutoff);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.bank_feed_account a
    INNER JOIN ludy_kernel.channel_connection c
      ON c.org_id = a.org_id
      AND c.id = a.channel_connection_id
      AND c.status <> 'revoked'
      AND c.provider ~ '^bank_[a-z0-9_]{1,27}$'
    WHERE a.org_id = ${orgExpr}
      ${entityClause}
      AND ${attentionWhere}
  )`;
}

const flowBankFeedSyncAttentionInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(BANK_FEED_SYNC_ATTENTION_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityBankFeedSyncAttention(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    useLiveCutoff: boolean;
    period: string;
    preferredBucket: BankFeedSyncAttentionBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowBankFeedSyncAttentionCandidate | null> {
  const { asOfDate, useLiveCutoff, period, preferredBucket, excludedRunKeys } = params;
  const attentionWhere = bankFeedSyncAttentionWhereSql(asOfDate, useLiveCutoff);
  const staleCond = staleBasisSql(asOfDate, useLiveCutoff);

  // Aggregates strictly over mapped bank feed accounts needing human attention.
  // Never selects id, channel_connection_id, bank_account, external_account_id,
  // account_number, cursor, created_by, last_pull_item, removed_line_ids,
  // display_name, or status_reason.
  // Filters on (org_id, legal_entity_id) matching bank_feed_account_org_entity_acct_idx
  // and bank_feed_account_entity_idx.
  const { rows } = await sql<BankFeedSyncAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS attention_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status IN ('expired', 'error'))::text AS connection_inactive_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'credentials')::text AS credentials_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'clock')::text AS clock_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'config')::text AS config_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'bad_page')::text AS bad_page_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'too_many_lines')::text AS too_many_lines_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'rate_limited' AND sub.is_stale)::text AS rate_limited_count,
      pg_catalog.count(*) FILTER (WHERE sub.conn_status = 'active' AND sub.last_pull_outcome = 'upstream' AND sub.is_stale)::text AS upstream_count,
      pg_catalog.count(*) FILTER (
        WHERE sub.conn_status = 'active'
          AND (sub.last_pull_outcome IS NULL OR sub.last_pull_outcome = 'ok')
          AND sub.has_synced
          AND sub.is_stale
      )::text AS stale_synced_count,
      pg_catalog.count(*) FILTER (
        WHERE sub.conn_status = 'active'
          AND (sub.last_pull_outcome IS NULL OR sub.last_pull_outcome = 'ok')
          AND NOT sub.has_synced
          AND sub.is_stale
      )::text AS never_synced_count,
      COALESCE(pg_catalog.max(sub.days_stale), 0)::int AS max_days_stale,
      pg_catalog.min(sub.pending_date)::text AS oldest_pending_date
    FROM (
      SELECT
        c.status AS conn_status,
        a.last_pull_outcome,
        (a.last_synced_at IS NOT NULL) AS has_synced,
        ${staleCond} AS is_stale,
        (COALESCE(a.last_synced_at, a.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS pending_date,
        GREATEST(
          0,
          (${asOfDate}::date - (COALESCE(a.last_synced_at, a.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int
        ) AS days_stale
      FROM ludy_finance.bank_feed_account a
      INNER JOIN ludy_kernel.channel_connection c
        ON c.org_id = a.org_id
        AND c.id = a.channel_connection_id
        AND c.status <> 'revoked'
        AND c.provider ~ '^bank_[a-z0-9_]{1,27}$'
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND a.legal_entity_id = ${entity}::uuid
        AND ${attentionWhere}
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const attentionTotalCount = parseSqlCount(agg.attention_total_count);
  if (attentionTotalCount === 0 || !agg.oldest_pending_date) return null;

  const connectionInactiveCount = parseSqlCount(agg.connection_inactive_count);
  const credentialsCount = parseSqlCount(agg.credentials_count);
  const clockCount = parseSqlCount(agg.clock_count);
  const configCount = parseSqlCount(agg.config_count);
  const badPageCount = parseSqlCount(agg.bad_page_count);
  const tooManyLinesCount = parseSqlCount(agg.too_many_lines_count);
  const actionRequiredCount =
    connectionInactiveCount +
    credentialsCount +
    clockCount +
    configCount +
    badPageCount +
    tooManyLinesCount;
  const rateLimitedCount = parseSqlCount(agg.rate_limited_count);
  const upstreamCount = parseSqlCount(agg.upstream_count);
  const transientFailureCount = rateLimitedCount + upstreamCount;
  const staleSyncedCount = parseSqlCount(agg.stale_synced_count);
  const neverSyncedCount = parseSqlCount(agg.never_synced_count);
  const staleOrNeverSyncedCount = staleSyncedCount + neverSyncedCount;
  const maxDaysStale = Number.isFinite(agg.max_days_stale)
    ? Math.max(0, Math.trunc(agg.max_days_stale))
    : 0;
  const oldestPendingDate = agg.oldest_pending_date;

  const bucketCounts = new Map<BankFeedSyncAttentionBucketKey, number>([
    ['action_required', actionRequiredCount],
    ['transient_failure', transientFailureCount],
    ['stale_or_never_synced', staleOrNeverSyncedCount],
  ]);

  // Highest urgency first so non-self-healing failures (credentials, clock, config,
  // bad_page, too_many_lines) surface ahead of transient failures and stale/never-synced feeds.
  const allActiveBuckets = BANK_FEED_SYNC_ATTENTION_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const buildEntry = (
    bucket: BankFeedSyncAttentionBucketKey,
  ): FlowBankFeedSyncAttentionEntry => ({
    period,
    bucket,
    bucketAccountCount: bucketCounts.get(bucket) ?? 0,
    attentionTotalCount,
    actionRequiredCount,
    connectionInactiveCount,
    credentialsCount,
    clockCount,
    configCount,
    badPageCount,
    tooManyLinesCount,
    transientFailureCount,
    rateLimitedCount,
    upstreamCount,
    staleOrNeverSyncedCount,
    staleSyncedCount,
    neverSyncedCount,
    maxDaysStale,
    oldestPendingDate,
    runKey: compactBankFeedSyncAttentionRunKey(entity, bucket, period),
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
      bucketAccountCount: preferredEntry.bucketAccountCount,
      attentionTotalCount: preferredEntry.attentionTotalCount,
      actionRequiredCount: preferredEntry.actionRequiredCount,
      connectionInactiveCount: preferredEntry.connectionInactiveCount,
      credentialsCount: preferredEntry.credentialsCount,
      clockCount: preferredEntry.clockCount,
      configCount: preferredEntry.configCount,
      badPageCount: preferredEntry.badPageCount,
      tooManyLinesCount: preferredEntry.tooManyLinesCount,
      transientFailureCount: preferredEntry.transientFailureCount,
      rateLimitedCount: preferredEntry.rateLimitedCount,
      upstreamCount: preferredEntry.upstreamCount,
      staleOrNeverSyncedCount: preferredEntry.staleOrNeverSyncedCount,
      staleSyncedCount: preferredEntry.staleSyncedCount,
      neverSyncedCount: preferredEntry.neverSyncedCount,
      maxDaysStale: preferredEntry.maxDaysStale,
      oldestPendingDate: preferredEntry.oldestPendingDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) =>
      !excludedRunKeys.has(
        compactBankFeedSyncAttentionRunKey(entity, b, period).toLowerCase(),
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
    bucketAccountCount: primary.bucketAccountCount,
    attentionTotalCount: primary.attentionTotalCount,
    actionRequiredCount: primary.actionRequiredCount,
    connectionInactiveCount: primary.connectionInactiveCount,
    credentialsCount: primary.credentialsCount,
    clockCount: primary.clockCount,
    configCount: primary.configCount,
    badPageCount: primary.badPageCount,
    tooManyLinesCount: primary.tooManyLinesCount,
    transientFailureCount: primary.transientFailureCount,
    rateLimitedCount: primary.rateLimitedCount,
    upstreamCount: primary.upstreamCount,
    staleOrNeverSyncedCount: primary.staleOrNeverSyncedCount,
    staleSyncedCount: primary.staleSyncedCount,
    neverSyncedCount: primary.neverSyncedCount,
    maxDaysStale: primary.maxDaysStale,
    oldestPendingDate: primary.oldestPendingDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowBankFeedSyncAttentionCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowBankFeedSyncAttentionInput>,
): Promise<FlowBankFeedSyncAttentionCandidate[]> {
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
      SELECT ${bankFeedSyncAttentionEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
        useLiveCutoff,
      )} AS has_attention`.execute(ctx.trx);
    if (hasRows[0]?.has_attention !== true) {
      return [];
    }
    const item = await evaluateEntityBankFeedSyncAttention(ctx, entity, {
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

  // Skip orgs with zero mapped bank feeds needing attention immediately.
  const { rows: orgRows } = await sql<{ has_attention: boolean }>`
    SELECT ${bankFeedSyncAttentionEntityExistsSql(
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
  const results: FlowBankFeedSyncAttentionCandidate[] = [];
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
        AND ${bankFeedSyncAttentionEntityExistsSql(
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
      const item = await evaluateEntityBankFeedSyncAttention(ctx, row.id, {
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
export const financeFlowBankFeedSyncAttentionQuery = defineQuery({
  name: 'finance.flow.bank_feed_sync_attention_eval',
  input: flowBankFeedSyncAttentionInput,
  access: 'system',
  handler: findFlowBankFeedSyncAttentionCandidates,
});

export const bankFeedSyncAttentionFlowQueries = [
  financeFlowBankFeedSyncAttentionQuery,
];
