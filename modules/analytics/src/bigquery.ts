// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2B: BigQuery read-only live query push-down engine & D-3 scan-byte cap guard
// (issue #9128, docs/plan/analytics-v1.md decisions D-2 & D-3).
// Network I/O runs strictly outside DB transactions via an injectable BigQueryClientPort;
// all usage & budget state mutations run through Runtime.execute() with atomic row locking and ID/byte-count-only audit logs.
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_BIGQUERY_MAX_ROWS,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
  ANALYTICS_HARD_MAX_BYTES_PER_DAY,
  ANALYTICS_HARD_MAX_BYTES_PER_QUERY,
  tableWrite,
  vietnamToday,
  zAnalyticsBigQueryBudgetSetInput,
  zAnalyticsBigQueryQueryCommandInput,
  zAnalyticsBigQueryUsageInput,
  type AnalyticsBigQueryColumn,
  type AnalyticsBigQueryParam,
  type AnalyticsBigQueryQueryRecordView,
  type AnalyticsBigQueryQueryResultView,
  type AnalyticsBigQueryRpcQueryInput,
  type AnalyticsBigQueryUsageView,
  type AnalyticsSourceStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type Actor, type CommandContext, type Runtime } from '@ludy/kernel-runtime';
import { assertReadOnlyBigQuerySql } from './bigquery-sql.ts';
import { analyticsManifest } from './manifest.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export const BIGQUERY_DEFAULT_TIMEOUT_MS = 15_000;
export const BIGQUERY_MAX_TIMEOUT_MS = 30_000;

export interface BigQueryClientQueryRequest {
  orgId: string;
  connectionId: string;
  projectId: string | null;
  location: string | null;
  defaultDataset: string | null;
  // Sealed credential envelope UUID reference only; never raw secret material.
  credentialId: string | null;
  sql: string;
  parameters: readonly AnalyticsBigQueryParam[];
  maximumBytesBilled: number;
  maxResults: number;
  timeoutMs: number;
}

export interface BigQueryClientQueryResponse {
  jobId: string;
  columns: AnalyticsBigQueryColumn[];
  rows: Record<string, unknown>[];
  totalRows: number;
  bytesBilled: number;
  cacheHit: boolean;
}

export interface BigQueryClientPort {
  query(request: BigQueryClientQueryRequest): Promise<BigQueryClientQueryResponse>;
}

export class BigQueryByteCapExceededError extends Error {
  readonly maximumBytesBilled: number;
  readonly bytesRequired: number | null;

  constructor(maximumBytesBilled: number, bytesRequired: number | null = null, message?: string) {
    super(
      message ??
        `BigQuery query exceeded maximumBytesBilled cap of ${maximumBytesBilled} bytes` +
          (bytesRequired !== null ? ` (requires ${bytesRequired} bytes)` : ''),
    );
    this.name = 'BigQueryByteCapExceededError';
    this.maximumBytesBilled = maximumBytesBilled;
    this.bytesRequired = bytesRequired;
  }
}

export const unconfiguredBigQueryClient: BigQueryClientPort = {
  query: async () => {
    throw new DomainError(
      'BIGQUERY_NOT_CONFIGURED',
      503,
      'BigQuery live query client is not configured for this deployment',
    );
  },
};

interface BigQuerySourceRow {
  id: string;
  kind: string;
  layer: string;
  name: string;
  status: AnalyticsSourceStatus;
  credential_id: string | null;
  config_json: unknown;
}

interface QueryUsageRow {
  query_count: number;
  bytes_billed: string;
  max_bytes_per_query: string;
  max_bytes_per_day: string;
}

interface SafeBigQueryConfig {
  projectId: string | null;
  location: string | null;
  defaultDataset: string | null;
  maxBytesPerQuery: number;
  maxBytesPerDay: number;
}

function readOptionalNonEmptyString(record: Record<string, unknown>, key: string, maxLen: number): string | null {
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return null;
  return trimmed;
}

function readBoundedPositiveInt(
  record: Record<string, unknown>,
  key: string,
  fallback: number,
  ceiling: number,
): number {
  const value = record[key];
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= ceiling) {
    return value;
  }
  return fallback;
}

// Allowlist-only extraction from data_source.config_json so no raw credentials or arbitrary keys ever leak.
function extractSafeBigQueryConfig(configJson: unknown): SafeBigQueryConfig {
  const record =
    configJson !== null && typeof configJson === 'object' && !Array.isArray(configJson)
      ? (configJson as Record<string, unknown>)
      : {};

  const maxBytesPerQuery = readBoundedPositiveInt(
    record,
    'maxBytesPerQuery',
    ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
    ANALYTICS_HARD_MAX_BYTES_PER_QUERY,
  );
  const rawMaxBytesPerDay = readBoundedPositiveInt(
    record,
    'maxBytesPerDay',
    ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
    ANALYTICS_HARD_MAX_BYTES_PER_DAY,
  );
  const maxBytesPerDay = Math.max(maxBytesPerQuery, rawMaxBytesPerDay);

  return {
    projectId: readOptionalNonEmptyString(record, 'projectId', 128),
    location: readOptionalNonEmptyString(record, 'location', 64),
    defaultDataset: readOptionalNonEmptyString(record, 'defaultDataset', 128),
    maxBytesPerQuery,
    maxBytesPerDay,
  };
}

function serializeSafeBigQueryConfig(config: SafeBigQueryConfig): string {
  const out: Record<string, unknown> = {
    maxBytesPerQuery: config.maxBytesPerQuery,
    maxBytesPerDay: config.maxBytesPerDay,
  };
  if (config.projectId !== null) out.projectId = config.projectId;
  if (config.location !== null) out.location = config.location;
  if (config.defaultDataset !== null) out.defaultDataset = config.defaultDataset;
  return JSON.stringify(out);
}

function parsePgBigInt(value: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new DomainError('INVALID_USAGE_STATE', 500, 'Invalid byte counter value in query_usage_daily');
  }
  return parsed;
}

async function loadBigQuerySource(ctx: CommandContext, connectionId: string): Promise<BigQuerySourceRow> {
  const row = (await ctx.trx
    .selectFrom('ludy_analytics.data_source')
    .select(['id', 'kind', 'layer', 'name', 'status', 'credential_id', 'config_json'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', connectionId)
    .executeTakeFirst()) as BigQuerySourceRow | undefined;

  if (!row) {
    throw new DomainError('NOT_FOUND', 404, 'Analytics BigQuery connection not found');
  }
  if (row.kind !== 'bigquery' || row.layer !== 'live_query') {
    throw new DomainError('INVALID_SOURCE', 422, 'Data source is not a BigQuery live_query connection');
  }
  return row;
}

function buildUsageView(
  source: BigQuerySourceRow,
  config: SafeBigQueryConfig,
  usageDate: string,
  row: QueryUsageRow | undefined,
): AnalyticsBigQueryUsageView {
  const queryCount = row ? row.query_count : 0;
  const bytesBilled = row ? parsePgBigInt(row.bytes_billed) : 0;
  const maxBytesPerQuery = row ? parsePgBigInt(row.max_bytes_per_query) : config.maxBytesPerQuery;
  const maxBytesPerDay = row ? parsePgBigInt(row.max_bytes_per_day) : config.maxBytesPerDay;
  const remainingBytesToday = Math.max(0, maxBytesPerDay - bytesBilled);

  return {
    connectionId: source.id,
    connectionName: source.name,
    connectionStatus: source.status,
    projectId: config.projectId,
    location: config.location,
    defaultDataset: config.defaultDataset,
    credentialId: source.credential_id,
    hasCredential: source.credential_id !== null,
    usageDate,
    queryCount,
    bytesBilled,
    maxBytesPerQuery,
    maxBytesPerDay,
    remainingBytesToday,
  };
}

export const analyticsBigQueryUsage = defineCommand({
  name: 'analytics.bigquery.usage',
  input: zAnalyticsBigQueryUsageInput,
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsBigQueryUsageView> => {
    const source = await loadBigQuerySource(ctx, input.connectionId);
    const config = extractSafeBigQueryConfig(source.config_json);
    const usageDate = input.usageDate ?? vietnamToday(ctx.now);

    const usageRow = (await ctx.trx
      .selectFrom('ludy_analytics.query_usage_daily')
      .select(['query_count', 'bytes_billed', 'max_bytes_per_query', 'max_bytes_per_day'])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', source.id)
      .where('usage_date', '=', usageDate)
      .executeTakeFirst()) as QueryUsageRow | undefined;

    return buildUsageView(source, config, usageDate, usageRow);
  },
});

export const analyticsBigQueryBudgetSet = defineCommand({
  name: 'analytics.bigquery.budget.set',
  input: zAnalyticsBigQueryBudgetSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'data_source', ['config_json', 'updated_at']),
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'query_usage_daily', [
      'connection_id',
      'usage_date',
      'max_bytes_per_query',
      'max_bytes_per_day',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<AnalyticsBigQueryUsageView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in owners or admins can update BigQuery byte budgets');
    }
    if (input.maxBytesPerDay < input.maxBytesPerQuery) {
      throw new DomainError(
        'INVALID_BUDGET',
        422,
        'Daily byte budget must be greater than or equal to per-query byte cap',
      );
    }

    const source = await loadBigQuerySource(ctx, input.connectionId);
    const existingConfig = extractSafeBigQueryConfig(source.config_json);
    const nextConfig: SafeBigQueryConfig = {
      ...existingConfig,
      maxBytesPerQuery: input.maxBytesPerQuery,
      maxBytesPerDay: input.maxBytesPerDay,
    };
    const usageDate = input.usageDate ?? vietnamToday(ctx.now);

    await ctx.trx
      .updateTable('ludy_analytics.data_source')
      .set({
        config_json: serializeSafeBigQueryConfig(nextConfig),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', source.id)
      .execute();

    const usageRow = (await ctx.trx
      .insertInto('ludy_analytics.query_usage_daily')
      .values({
        org_id: ctx.orgId,
        connection_id: source.id,
        usage_date: usageDate,
        max_bytes_per_query: String(input.maxBytesPerQuery),
        max_bytes_per_day: String(input.maxBytesPerDay),
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'connection_id', 'usage_date']).doUpdateSet({
          max_bytes_per_query: String(input.maxBytesPerQuery),
          max_bytes_per_day: String(input.maxBytesPerDay),
          updated_at: ctx.now,
        }),
      )
      .returning(['query_count', 'bytes_billed', 'max_bytes_per_query', 'max_bytes_per_day'])
      .executeTakeFirstOrThrow()) as QueryUsageRow;

    // ID and byte-count-only audit log (zero credentials, zero SQL).
    ctx.audit({
      connectionId: source.id,
      usageDate,
      maxBytesPerQuery: input.maxBytesPerQuery,
      maxBytesPerDay: input.maxBytesPerDay,
    });

    return buildUsageView(source, nextConfig, usageDate, usageRow);
  },
});

export const analyticsBigQueryQuery = defineCommand({
  name: 'analytics.bigquery.query',
  input: zAnalyticsBigQueryQueryCommandInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  writes: [
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'query_usage_daily', [
      'connection_id',
      'usage_date',
      'query_count',
      'bytes_billed',
      'max_bytes_per_query',
      'max_bytes_per_day',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<AnalyticsBigQueryQueryRecordView> => {
    // Defense in depth: enforce strict read-only SQL validation even on direct Runtime.execute() calls.
    assertReadOnlyBigQuerySql(input.sql);

    const source = await loadBigQuerySource(ctx, input.connectionId);
    if (source.status !== 'active') {
      throw new DomainError('SOURCE_INACTIVE', 422, 'BigQuery connection is not active');
    }

    const config = extractSafeBigQueryConfig(source.config_json);
    const usageDate = input.usageDate ?? vietnamToday(ctx.now);

    // Ensure the daily usage row exists, then lock it FOR UPDATE to enforce D-3 caps atomically.
    await ctx.trx
      .insertInto('ludy_analytics.query_usage_daily')
      .values({
        org_id: ctx.orgId,
        connection_id: source.id,
        usage_date: usageDate,
        query_count: 0,
        bytes_billed: '0',
        max_bytes_per_query: String(config.maxBytesPerQuery),
        max_bytes_per_day: String(config.maxBytesPerDay),
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'connection_id', 'usage_date']).doNothing())
      .execute();

    const locked = (await ctx.trx
      .selectFrom('ludy_analytics.query_usage_daily')
      .select(['query_count', 'bytes_billed', 'max_bytes_per_query', 'max_bytes_per_day'])
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', source.id)
      .where('usage_date', '=', usageDate)
      .forUpdate()
      .executeTakeFirstOrThrow()) as QueryUsageRow;

    const currentBytes = BigInt(locked.bytes_billed);
    const maxPerQuery = BigInt(locked.max_bytes_per_query);
    const maxPerDay = BigInt(locked.max_bytes_per_day);
    const billed = BigInt(input.bytesBilled);

    if (billed > maxPerQuery) {
      throw new DomainError(
        'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED',
        422,
        `Query billed ${input.bytesBilled} bytes, exceeding the per-query cap of ${locked.max_bytes_per_query} bytes`,
      );
    }

    if (currentBytes + billed > maxPerDay) {
      throw new DomainError(
        'ANALYTICS_DAILY_BYTE_BUDGET_EXCEEDED',
        429,
        `Daily BigQuery scan-byte budget of ${locked.max_bytes_per_day} bytes would be exceeded`,
      );
    }

    const nextBytes = currentBytes + billed;
    const nextCount = locked.query_count + 1;

    await ctx.trx
      .updateTable('ludy_analytics.query_usage_daily')
      .set({
        query_count: nextCount,
        bytes_billed: nextBytes.toString(),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', source.id)
      .where('usage_date', '=', usageDate)
      .execute();

    const totalBytesBilledToday = parsePgBigInt(nextBytes.toString());
    const maxBytesPerQuery = parsePgBigInt(locked.max_bytes_per_query);
    const maxBytesPerDay = parsePgBigInt(locked.max_bytes_per_day);
    const remainingBytesToday = Math.max(0, maxBytesPerDay - totalBytesBilledToday);

    // ID and byte-count-only audit log (never logs raw SQL, query parameters, row payloads, or credentials).
    ctx.audit({
      connectionId: source.id,
      usageDate,
      jobId: input.jobId ?? null,
      bytesBilled: input.bytesBilled,
      totalBytesBilledToday,
      queryCount: nextCount,
      maxBytesPerQuery,
      maxBytesPerDay,
      rowCount: input.rowCount ?? 0,
    });

    return {
      connectionId: source.id,
      usageDate,
      jobId: input.jobId ?? null,
      bytesBilled: input.bytesBilled,
      queryCount: nextCount,
      totalBytesBilledToday,
      maxBytesPerQuery,
      maxBytesPerDay,
      remainingBytesToday,
    };
  },
});

export interface ExecuteBigQueryLiveQueryOptions {
  runtime: Runtime;
  client: BigQueryClientPort;
  orgId: string;
  actor: Actor;
  input: AnalyticsBigQueryRpcQueryInput;
  timeoutMs?: number;
}

// Orchestrates Layer 2 BigQuery push-down with network I/O strictly outside DB transactions:
// 1. Validate read-only SQL deterministically.
// 2. Pre-check connection, MODULE_OFF gate, org RLS, and daily byte cap via Runtime.execute('analytics.bigquery.usage').
// 3. Execute BigQuery query outside any DB transaction with maximumBytesBilled capped to min(per-query cap, remaining daily cap).
// 4. Atomically record actual bytes_billed and increment query_count via Runtime.execute('analytics.bigquery.query').
export async function executeBigQueryLiveQuery(
  options: ExecuteBigQueryLiveQueryOptions,
): Promise<AnalyticsBigQueryQueryResultView> {
  const { runtime, client, orgId, actor, input } = options;

  // Step 1: Deterministic read-only SQL validation before any DB or network work.
  const validated = assertReadOnlyBigQuerySql(input.sql);

  // Step 2: DB transaction 1 (pre-check connection, MODULE_OFF, RLS, and D-3 daily budget).
  const usage = await runtime.execute<AnalyticsBigQueryUsageView>(
    'analytics.bigquery.usage',
    {
      connectionId: input.connectionId,
      ...(input.usageDate ? { usageDate: input.usageDate } : {}),
    },
    { actor, orgId },
  );

  if (usage.connectionStatus !== 'active') {
    throw new DomainError('SOURCE_INACTIVE', 422, 'BigQuery connection is not active');
  }

  if (input.maxBytesBilled !== undefined && input.maxBytesBilled > usage.maxBytesPerQuery) {
    throw new DomainError(
      'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED',
      422,
      `Requested maxBytesBilled (${input.maxBytesBilled}) exceeds configured per-query cap (${usage.maxBytesPerQuery})`,
    );
  }

  if (usage.remainingBytesToday <= 0) {
    throw new DomainError(
      'ANALYTICS_DAILY_BYTE_BUDGET_EXCEEDED',
      429,
      `Daily BigQuery scan-byte budget of ${usage.maxBytesPerDay} bytes has been exhausted`,
    );
  }

  const requestedCap = input.maxBytesBilled ?? usage.maxBytesPerQuery;
  const effectiveMaxBytesBilled = Math.min(requestedCap, usage.maxBytesPerQuery, usage.remainingBytesToday);
  const maxResults = Math.min(input.maxResults ?? ANALYTICS_BIGQUERY_MAX_ROWS, ANALYTICS_BIGQUERY_MAX_ROWS);
  const timeoutMs = Math.min(Math.max(1_000, options.timeoutMs ?? BIGQUERY_DEFAULT_TIMEOUT_MS), BIGQUERY_MAX_TIMEOUT_MS);

  // Step 3: Network I/O strictly outside any DB transaction.
  let response: BigQueryClientQueryResponse;
  try {
    response = await client.query({
      orgId,
      connectionId: usage.connectionId,
      projectId: usage.projectId,
      location: usage.location,
      defaultDataset: usage.defaultDataset,
      credentialId: usage.credentialId,
      sql: validated.normalizedSql,
      parameters: input.parameters ?? [],
      maximumBytesBilled: effectiveMaxBytesBilled,
      maxResults,
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof BigQueryByteCapExceededError) {
      throw new DomainError('ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', 422, error.message);
    }
    throw error;
  }

  if (!Number.isSafeInteger(response.bytesBilled) || response.bytesBilled < 0) {
    throw new DomainError('BIGQUERY_INVALID_RESPONSE', 502, 'BigQuery client returned an invalid bytesBilled value');
  }

  if (response.bytesBilled > effectiveMaxBytesBilled) {
    throw new DomainError(
      'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED',
      422,
      `Query billed ${response.bytesBilled} bytes, exceeding the enforced cap of ${effectiveMaxBytesBilled} bytes`,
    );
  }

  const rows = response.rows.slice(0, maxResults);

  // Step 4: DB transaction 2 (atomic usage recording & ID/byte-count-only audit log).
  const recorded = await runtime.execute<AnalyticsBigQueryQueryRecordView>(
    'analytics.bigquery.query',
    {
      connectionId: usage.connectionId,
      sql: validated.normalizedSql,
      bytesBilled: response.bytesBilled,
      rowCount: rows.length,
      jobId: response.jobId,
      usageDate: usage.usageDate,
    },
    {
      actor,
      orgId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
  );

  return {
    connectionId: usage.connectionId,
    jobId: response.jobId,
    usageDate: recorded.usageDate,
    columns: response.columns,
    rows,
    totalRows: Math.max(rows.length, response.totalRows),
    bytesBilled: recorded.bytesBilled,
    cacheHit: response.cacheHit,
    usage: {
      queryCount: recorded.queryCount,
      bytesBilledToday: recorded.totalBytesBilledToday,
      maxBytesPerQuery: recorded.maxBytesPerQuery,
      maxBytesPerDay: recorded.maxBytesPerDay,
      remainingBytesToday: recorded.remainingBytesToday,
    },
  };
}

export const bigqueryCommands = [analyticsBigQueryUsage, analyticsBigQueryBudgetSet, analyticsBigQueryQuery];
