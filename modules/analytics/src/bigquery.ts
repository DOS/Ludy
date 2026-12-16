// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 2B: BigQuery read-only live query push-down engine & D-3 scan-byte cap guard
// (issue #9128, docs/plan/analytics-v1.md decisions D-2 & D-3).
// Network I/O runs strictly outside DB transactions via an injectable BigQueryClientPort;
// all usage & budget state mutations run through Runtime.execute() with atomic row locking and ID/byte-count-only audit logs.
import { createHash, randomUUID } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_BIGQUERY_MAX_ROWS,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY,
  ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY,
  ANALYTICS_HARD_MAX_BYTES_PER_DAY,
  ANALYTICS_HARD_MAX_BYTES_PER_QUERY,
  columns,
  tableWrite,
  vietnamToday,
  zAnalyticsBigQueryBudgetSetInput,
  zAnalyticsBigQueryQueryCommandInput,
  zAnalyticsBigQueryReleaseInput,
  zAnalyticsBigQueryReserveInput,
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
  // Deterministic job identifier derived from (orgId, connectionId, usageDate, idempotencyKey) when idempotencyKey is set.
  jobId: string;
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

const KERNEL_IDEMPOTENCY_KEY_TABLES = {
  ludy_kernel: {
    idempotency_key: columns(['org_id', 'actor_key', 'key', 'command', 'request_sha256', 'created_at'], {
      response: 'pii',
    }),
  },
};

const IDEMPOTENCY_COMMAND_NAME = 'analytics.bigquery.query';
// Longer than BIGQUERY_MAX_TIMEOUT_MS (30s) so an in-flight query is never preempted, while a reservation
// orphaned by a transient DB failure during post-query finalization can be recovered on retry.
const STALE_RESERVATION_TTL_MS = BIGQUERY_MAX_TIMEOUT_MS + 15_000;
const FINALIZE_MAX_ATTEMPTS = 3;

function actorKeyOf(actor: Actor): string {
  if (actor.type === 'agent') return `agent:${actor.agentId}:${actor.runId}`;
  if (actor.type === 'user') return `user:${actor.userId}`;
  return `system:${actor.component}`;
}

function buildBigQueryJobId(
  orgId: string,
  actorKey: string,
  connectionId: string,
  usageDate: string,
  idempotencyKey?: string,
): string {
  if (idempotencyKey) {
    const digest = createHash('sha256')
      .update(`${orgId}\0${actorKey}\0${connectionId}\0${usageDate}\0${idempotencyKey}`)
      .digest('hex')
      .slice(0, 48);
    return `ludy_bq_${digest}`;
  }
  return `ludy_bq_${randomUUID().replaceAll('-', '')}`;
}

function buildBigQueryRequestHash(input: {
  connectionId: string;
  normalizedSql: string;
  parameters: readonly AnalyticsBigQueryParam[];
  maxBytesBilled?: number | undefined;
  maxResults: number;
  usageDate: string | null;
}): string {
  const canonical = JSON.stringify({
    connectionId: input.connectionId,
    sql: input.normalizedSql,
    parameters: input.parameters,
    maxBytesBilled: input.maxBytesBilled ?? null,
    maxResults: input.maxResults,
    usageDate: input.usageDate,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

type BigQueryReserveResult =
  | { replayed: true; result: AnalyticsBigQueryQueryResultView }
  | {
      replayed: false;
      reservationKey: string;
      connectionId: string;
      projectId: string | null;
      location: string | null;
      defaultDataset: string | null;
      credentialId: string | null;
      usageDate: string;
      jobId: string;
      reservedBytes: number;
      maxBytesPerQuery: number;
      maxBytesPerDay: number;
    };

interface BigQueryReleaseResult {
  connectionId: string;
  usageDate: string;
  releasedBytes: number;
}

interface StoredReservedState {
  state: 'reserved';
  reservedBytes: number;
  connectionId: string;
  usageDate: string;
  jobId: string;
  reservedAt: string;
}

function isStoredCompletedResult(value: unknown): value is { value: AnalyticsBigQueryQueryResultView } {
  return value !== null && typeof value === 'object' && 'value' in value && value.value !== null && typeof value.value === 'object';
}

function isStoredReservedState(value: unknown): value is StoredReservedState {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    record.state === 'reserved' &&
    typeof record.reservedBytes === 'number' &&
    Number.isSafeInteger(record.reservedBytes) &&
    record.reservedBytes >= 0 &&
    typeof record.connectionId === 'string' &&
    typeof record.usageDate === 'string' &&
    typeof record.jobId === 'string' &&
    typeof record.reservedAt === 'string'
  );
}

function isStoredReleasedState(value: unknown): value is { state: 'released' } {
  return value !== null && typeof value === 'object' && (value as { state?: unknown }).state === 'released';
}

function isStoredOverbilledState(value: unknown): value is { state: 'overbilled'; message: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { state?: unknown }).state === 'overbilled' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}

export const analyticsBigQueryReserve = defineCommand({
  name: 'analytics.bigquery.reserve',
  input: zAnalyticsBigQueryReserveInput,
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
    tableWrite(KERNEL_IDEMPOTENCY_KEY_TABLES, 'ludy_kernel', 'idempotency_key', [
      'org_id',
      'actor_key',
      'key',
      'command',
      'request_sha256',
      'response',
    ]),
  ],
  handler: async (ctx, input): Promise<BigQueryReserveResult> => {
    const validated = assertReadOnlyBigQuerySql(input.sql);
    const source = await loadBigQuerySource(ctx, input.connectionId);
    const config = extractSafeBigQueryConfig(source.config_json);
    const usageDate = input.usageDate ?? vietnamToday(ctx.now);
    const actorKey = actorKeyOf(ctx.actor);
    const reservationKey = input.idempotencyKey ?? randomUUID();
    const requestHash =
      input.requestHash ??
      buildBigQueryRequestHash({
        connectionId: source.id,
        normalizedSql: validated.normalizedSql,
        parameters: [],
        maxBytesBilled: input.maxBytesBilled,
        maxResults: ANALYTICS_BIGQUERY_MAX_ROWS,
        usageDate: input.usageDate ?? null,
      });

    // Step A: Pre-call idempotency claim/replay check before reserving daily bytes or invoking BigQuery.
    // Every reservation (idempotent or anonymous) owns a server-authoritative ledger row in idempotency_key.
    // Lock order across reserve/query/release is always (idempotency_key -> query_usage_daily) to prevent deadlocks.
    let staleRelease: { connectionId: string; usageDate: string; jobId: string; reservedBytes: number } | null = null;
    const claimed = await ctx.trx
      .insertInto('ludy_kernel.idempotency_key')
      .values({
        org_id: ctx.orgId,
        actor_key: actorKey,
        key: reservationKey,
        command: IDEMPOTENCY_COMMAND_NAME,
        request_sha256: requestHash,
        response: null,
      })
      .onConflict((oc) => oc.doNothing())
      .returning('key')
      .executeTakeFirst();

    if (!claimed) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.idempotency_key')
        .select(['command', 'request_sha256', 'response'])
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', reservationKey)
        .forUpdate()
        .executeTakeFirst();

      if (!existing || existing.command !== IDEMPOTENCY_COMMAND_NAME || existing.request_sha256 !== requestHash) {
        throw new DomainError(
          'IDEMPOTENCY_MISMATCH',
          422,
          'Idempotency key was already used for a different BigQuery query request',
        );
      }

      if (existing.response === null) {
        throw new DomainError('RETRY', 409, 'BigQuery query with this idempotencyKey is already in progress');
      }
      if (isStoredCompletedResult(existing.response)) {
        return { replayed: true, result: existing.response.value };
      }
      if (isStoredOverbilledState(existing.response)) {
        throw new DomainError('ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', 422, existing.response.message);
      }
      if (isStoredReservedState(existing.response)) {
        const reservedAtMs = Date.parse(existing.response.reservedAt);
        const isStale = Number.isFinite(reservedAtMs) && ctx.now.getTime() - reservedAtMs >= STALE_RESERVATION_TTL_MS;
        if (!isStale) {
          throw new DomainError('RETRY', 409, 'BigQuery query with this idempotencyKey is already in progress');
        }
        staleRelease = {
          connectionId: existing.response.connectionId,
          usageDate: existing.response.usageDate,
          jobId: existing.response.jobId,
          reservedBytes: existing.response.reservedBytes,
        };
      } else if (!isStoredReleasedState(existing.response)) {
        throw new DomainError(
          'IDEMPOTENCY_MISMATCH',
          422,
          'Idempotency key has an incompatible stored response state',
        );
      }
    }

    if (source.status !== 'active') {
      throw new DomainError('SOURCE_INACTIVE', 422, 'BigQuery connection is not active');
    }

    // Release any stale reservation from an orphaned prior attempt (e.g., transient DB failure during finalization).
    if (staleRelease !== null && staleRelease.reservedBytes > 0) {
      const staleRow = (await ctx.trx
        .selectFrom('ludy_analytics.query_usage_daily')
        .select(['query_count', 'bytes_billed', 'max_bytes_per_query', 'max_bytes_per_day'])
        .where('org_id', '=', ctx.orgId)
        .where('connection_id', '=', staleRelease.connectionId)
        .where('usage_date', '=', staleRelease.usageDate)
        .forUpdate()
        .executeTakeFirst()) as QueryUsageRow | undefined;

      if (staleRow) {
        const cur = BigInt(staleRow.bytes_billed);
        const rel = BigInt(staleRelease.reservedBytes);
        const freed = cur > rel ? cur - rel : 0n;
        await ctx.trx
          .updateTable('ludy_analytics.query_usage_daily')
          .set({ bytes_billed: freed.toString(), updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('connection_id', '=', staleRelease.connectionId)
          .where('usage_date', '=', staleRelease.usageDate)
          .execute();
      }
    }

    const effectiveUsageDate = staleRelease?.usageDate ?? usageDate;

    // Step B: Atomically lock and reserve daily scan-byte cap before leaving the DB transaction.
    await ctx.trx
      .insertInto('ludy_analytics.query_usage_daily')
      .values({
        org_id: ctx.orgId,
        connection_id: source.id,
        usage_date: effectiveUsageDate,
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
      .where('usage_date', '=', effectiveUsageDate)
      .forUpdate()
      .executeTakeFirstOrThrow()) as QueryUsageRow;

    const maxBytesPerQuery = parsePgBigInt(locked.max_bytes_per_query);
    const maxBytesPerDay = parsePgBigInt(locked.max_bytes_per_day);
    if (input.maxBytesBilled !== undefined && input.maxBytesBilled > maxBytesPerQuery) {
      throw new DomainError(
        'ANALYTICS_QUERY_BYTE_CAP_EXCEEDED',
        422,
        `Requested maxBytesBilled (${input.maxBytesBilled}) exceeds configured per-query cap (${maxBytesPerQuery})`,
      );
    }

    const currentBytes = BigInt(locked.bytes_billed);
    const remainingBig = BigInt(maxBytesPerDay) - currentBytes;
    if (remainingBig <= 0n) {
      throw new DomainError(
        'ANALYTICS_DAILY_BYTE_BUDGET_EXCEEDED',
        429,
        `Daily BigQuery scan-byte budget of ${maxBytesPerDay} bytes has been exhausted`,
      );
    }

    // Compute the reservation purely in BigInt so large daily budgets never lose precision before capping to per-query limit.
    const requestedCapBig = BigInt(input.maxBytesBilled ?? maxBytesPerQuery);
    const perQueryBig = BigInt(maxBytesPerQuery);
    const minCapBig = requestedCapBig < perQueryBig ? requestedCapBig : perQueryBig;
    const reservedBig = minCapBig < remainingBig ? minCapBig : remainingBig;
    const reservedBytes = Number(reservedBig);
    const nextBytes = currentBytes + reservedBig;

    await ctx.trx
      .updateTable('ludy_analytics.query_usage_daily')
      .set({
        bytes_billed: nextBytes.toString(),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('connection_id', '=', source.id)
      .where('usage_date', '=', effectiveUsageDate)
      .execute();

    const jobId =
      staleRelease?.jobId ?? buildBigQueryJobId(ctx.orgId, actorKey, source.id, effectiveUsageDate, input.idempotencyKey);
    const reservedState: StoredReservedState = {
      state: 'reserved',
      reservedBytes,
      connectionId: source.id,
      usageDate: effectiveUsageDate,
      jobId,
      reservedAt: ctx.now.toISOString(),
    };

    await ctx.trx
      .updateTable('ludy_kernel.idempotency_key')
      .set({ response: JSON.stringify(reservedState) })
      .where('org_id', '=', ctx.orgId)
      .where('actor_key', '=', actorKey)
      .where('key', '=', reservationKey)
      .where('command', '=', IDEMPOTENCY_COMMAND_NAME)
      .execute();

    ctx.audit({
      connectionId: source.id,
      usageDate: effectiveUsageDate,
      jobId,
      reservedBytes,
      maxBytesPerQuery,
      maxBytesPerDay,
    });

    return {
      replayed: false,
      reservationKey,
      connectionId: source.id,
      projectId: config.projectId,
      location: config.location,
      defaultDataset: config.defaultDataset,
      credentialId: source.credential_id,
      usageDate: effectiveUsageDate,
      jobId,
      reservedBytes,
      maxBytesPerQuery,
      maxBytesPerDay,
    };
  },
});

export const analyticsBigQueryRelease = defineCommand({
  name: 'analytics.bigquery.release',
  input: zAnalyticsBigQueryReleaseInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  writes: [
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'query_usage_daily', [
      'bytes_billed',
      'updated_at',
    ]),
    tableWrite(KERNEL_IDEMPOTENCY_KEY_TABLES, 'ludy_kernel', 'idempotency_key', ['response']),
  ],
  handler: async (ctx, input): Promise<BigQueryReleaseResult> => {
    const source = await loadBigQuerySource(ctx, input.connectionId);
    const key = input.reservationKey ?? input.idempotencyKey;
    if (key === undefined) {
      return {
        connectionId: source.id,
        usageDate: input.usageDate,
        releasedBytes: 0,
      };
    }

    const actorKey = actorKeyOf(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.idempotency_key')
      .select(['command', 'response'])
      .where('org_id', '=', ctx.orgId)
      .where('actor_key', '=', actorKey)
      .where('key', '=', key)
      .forUpdate()
      .executeTakeFirst();

    // Only release the server-authoritative reservedBytes if this reservation is still actively 'reserved'.
    // Repeated or forged release calls are strictly no-ops and can never drain bytes_billed.
    if (
      !existing ||
      existing.command !== IDEMPOTENCY_COMMAND_NAME ||
      !isStoredReservedState(existing.response) ||
      existing.response.connectionId !== source.id ||
      existing.response.usageDate !== input.usageDate
    ) {
      return {
        connectionId: source.id,
        usageDate: input.usageDate,
        releasedBytes: 0,
      };
    }

    const authoritativeReservedBytes = existing.response.reservedBytes;

    await ctx.trx
      .updateTable('ludy_kernel.idempotency_key')
      .set({ response: JSON.stringify({ state: 'released' }) })
      .where('org_id', '=', ctx.orgId)
      .where('actor_key', '=', actorKey)
      .where('key', '=', key)
      .where('command', '=', IDEMPOTENCY_COMMAND_NAME)
      .execute();

    let actualReleasedBytes = 0;
    let totalBytesBilledToday = 0;
    if (authoritativeReservedBytes > 0) {
      const locked = (await ctx.trx
        .selectFrom('ludy_analytics.query_usage_daily')
        .select(['query_count', 'bytes_billed', 'max_bytes_per_query', 'max_bytes_per_day'])
        .where('org_id', '=', ctx.orgId)
        .where('connection_id', '=', source.id)
        .where('usage_date', '=', input.usageDate)
        .forUpdate()
        .executeTakeFirst()) as QueryUsageRow | undefined;

      if (locked) {
        const currentBytes = BigInt(locked.bytes_billed);
        const reserved = BigInt(authoritativeReservedBytes);
        const nextBytes = currentBytes > reserved ? currentBytes - reserved : 0n;
        actualReleasedBytes = parsePgBigInt((currentBytes - nextBytes).toString());
        const updatedRow = (await ctx.trx
          .updateTable('ludy_analytics.query_usage_daily')
          .set({
            bytes_billed: nextBytes.toString(),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('connection_id', '=', source.id)
          .where('usage_date', '=', input.usageDate)
          .returning(['bytes_billed'])
          .executeTakeFirst()) as { bytes_billed: string } | undefined;
        totalBytesBilledToday = updatedRow ? parsePgBigInt(updatedRow.bytes_billed) : 0;
      }
    }

    ctx.audit({
      connectionId: source.id,
      usageDate: input.usageDate,
      jobId: input.jobId ?? null,
      totalBytesBilledToday,
    });

    return {
      connectionId: source.id,
      usageDate: input.usageDate,
      releasedBytes: actualReleasedBytes,
    };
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
    tableWrite(KERNEL_IDEMPOTENCY_KEY_TABLES, 'ludy_kernel', 'idempotency_key', ['response']),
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
    const ledgerKey = input.reservationKey ?? input.idempotencyKey;
    const actorKey = ledgerKey !== undefined ? actorKeyOf(ctx.actor) : null;

    // Preserve global lock order (idempotency_key -> query_usage_daily) and read server-authoritative reservation bytes.
    // If a reservation was already released (or never existed), authoritativeReserved is 0 so actual billed bytes are never dropped.
    let authoritativeReserved = 0n;
    let hasLedgerRow = false;
    if (ledgerKey !== undefined && actorKey !== null) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.idempotency_key')
        .select(['command', 'response'])
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', ledgerKey)
        .forUpdate()
        .executeTakeFirst();

      if (existing && existing.command === IDEMPOTENCY_COMMAND_NAME) {
        hasLedgerRow = true;
        if (isStoredCompletedResult(existing.response)) {
          // Finalization already committed on a prior attempt (e.g., post-commit connection drop);
          // return the recorded view without double-counting bytes_billed or query_count.
          const stored = existing.response.value;
          return {
            connectionId: stored.connectionId,
            usageDate: stored.usageDate,
            jobId: stored.jobId,
            bytesBilled: stored.bytesBilled,
            queryCount: stored.usage.queryCount,
            totalBytesBilledToday: stored.usage.bytesBilledToday,
            maxBytesPerQuery: stored.usage.maxBytesPerQuery,
            maxBytesPerDay: stored.usage.maxBytesPerDay,
            remainingBytesToday: stored.usage.remainingBytesToday,
          };
        }
        if (isStoredOverbilledState(existing.response)) {
          throw new DomainError('ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', 422, existing.response.message);
        }
        if (
          isStoredReservedState(existing.response) &&
          existing.response.connectionId === source.id &&
          existing.response.usageDate === usageDate
        ) {
          authoritativeReserved = BigInt(existing.response.reservedBytes);
        }
      }
    }

    // Ensure the daily usage row exists, then lock it FOR UPDATE to reconcile reserved vs actual billed bytes atomically.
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
    const billed = BigInt(input.bytesBilled);

    // Subtract only the active server-authoritative reservation (bounded by currentBytes) and add actual billed bytes unconditionally
    // so incurred BigQuery spend is never under-counted even if a prior release already ran.
    const releasable = currentBytes >= authoritativeReserved ? authoritativeReserved : currentBytes;
    const nextBytes = currentBytes - releasable + billed;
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

    if (hasLedgerRow && ledgerKey !== undefined && actorKey !== null) {
      let storedResponse: string | null = null;
      if (input.overbilledMessage !== undefined) {
        storedResponse = JSON.stringify({ state: 'overbilled', message: input.overbilledMessage });
      } else if (input.resultPayload !== undefined && input.jobId !== undefined) {
        const resultView: AnalyticsBigQueryQueryResultView = {
          connectionId: source.id,
          jobId: input.jobId,
          usageDate,
          columns: input.resultPayload.columns,
          rows: input.resultPayload.rows,
          totalRows: input.resultPayload.totalRows,
          bytesBilled: input.bytesBilled,
          cacheHit: input.resultPayload.cacheHit,
          usage: {
            queryCount: nextCount,
            bytesBilledToday: totalBytesBilledToday,
            maxBytesPerQuery,
            maxBytesPerDay,
            remainingBytesToday,
          },
        };
        storedResponse = JSON.stringify({ value: resultView });
      } else {
        storedResponse = JSON.stringify({ state: 'released' });
      }
      await ctx.trx
        .updateTable('ludy_kernel.idempotency_key')
        .set({ response: storedResponse })
        .where('org_id', '=', ctx.orgId)
        .where('actor_key', '=', actorKey)
        .where('key', '=', ledgerKey)
        .where('command', '=', IDEMPOTENCY_COMMAND_NAME)
        .execute();
    }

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
// 2. Atomically check/claim idempotencyKey and reserve daily byte cap via Runtime.execute('analytics.bigquery.reserve').
// 3. Execute BigQuery query outside any DB transaction with a deterministic jobId and maximumBytesBilled = reservedBytes;
//    release the reservation and idempotency claim if the network call fails.
// 4. Atomically reconcile reserved vs actual bytes_billed, increment query_count, and finalize idempotency replay via
//    Runtime.execute('analytics.bigquery.query') (retrying transient DB errors).
export async function executeBigQueryLiveQuery(
  options: ExecuteBigQueryLiveQueryOptions,
): Promise<AnalyticsBigQueryQueryResultView> {
  const { runtime, client, orgId, actor, input } = options;

  // Step 1: Deterministic read-only SQL validation before any DB or network work.
  const validated = assertReadOnlyBigQuerySql(input.sql);
  const parameters = input.parameters ?? [];
  const maxResults = Math.min(input.maxResults ?? ANALYTICS_BIGQUERY_MAX_ROWS, ANALYTICS_BIGQUERY_MAX_ROWS);
  const timeoutMs = Math.min(Math.max(1_000, options.timeoutMs ?? BIGQUERY_DEFAULT_TIMEOUT_MS), BIGQUERY_MAX_TIMEOUT_MS);
  const requestHash =
    input.idempotencyKey !== undefined
      ? buildBigQueryRequestHash({
          connectionId: input.connectionId,
          normalizedSql: validated.normalizedSql,
          parameters,
          maxBytesBilled: input.maxBytesBilled,
          maxResults,
          usageDate: input.usageDate ?? null,
        })
      : undefined;

  // Step 2: DB transaction 1 (pre-call idempotency claim/replay + atomic D-3 byte-cap reservation).
  const reservation = await runtime.execute<BigQueryReserveResult>(
    'analytics.bigquery.reserve',
    {
      connectionId: input.connectionId,
      sql: validated.normalizedSql,
      ...(input.maxBytesBilled !== undefined ? { maxBytesBilled: input.maxBytesBilled } : {}),
      ...(input.usageDate !== undefined ? { usageDate: input.usageDate } : {}),
      ...(input.idempotencyKey !== undefined && requestHash !== undefined
        ? { idempotencyKey: input.idempotencyKey, requestHash }
        : {}),
    },
    { actor, orgId },
  );

  if (reservation.replayed) {
    return reservation.result;
  }

  // Step 3: Network I/O strictly outside any DB transaction.
  let response: BigQueryClientQueryResponse;
  try {
    response = await client.query({
      orgId,
      connectionId: reservation.connectionId,
      projectId: reservation.projectId,
      location: reservation.location,
      defaultDataset: reservation.defaultDataset,
      credentialId: reservation.credentialId,
      jobId: reservation.jobId,
      sql: validated.normalizedSql,
      parameters,
      maximumBytesBilled: reservation.reservedBytes,
      maxResults,
      timeoutMs,
    });
    if (!Number.isSafeInteger(response.bytesBilled) || response.bytesBilled < 0) {
      throw new DomainError('BIGQUERY_INVALID_RESPONSE', 503, 'BigQuery client returned an invalid bytesBilled value');
    }
  } catch (error) {
    try {
      await runtime.execute<BigQueryReleaseResult>(
        'analytics.bigquery.release',
        {
          connectionId: reservation.connectionId,
          usageDate: reservation.usageDate,
          reservationKey: reservation.reservationKey,
          jobId: reservation.jobId,
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
        },
        { actor, orgId },
      );
    } catch {
      // Preserve the original query error if cleanup also fails.
    }
    if (error instanceof BigQueryByteCapExceededError) {
      throw new DomainError('ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', 422, error.message);
    }
    throw error;
  }

  const rows = response.rows.slice(0, maxResults);
  const totalRows = Math.max(rows.length, response.totalRows);
  const overbilledMessage =
    response.bytesBilled > reservation.reservedBytes
      ? `Query billed ${response.bytesBilled} bytes, exceeding the enforced cap of ${reservation.reservedBytes} bytes`
      : undefined;

  // Step 4: DB transaction 2 (atomic reservation reconciliation, usage recording, idempotency finalization & audit log).
  // Retry transient non-DomainError DB failures so an executed BigQuery job is durably reconciled.
  const finalizeInput = {
    connectionId: reservation.connectionId,
    sql: validated.normalizedSql,
    bytesBilled: response.bytesBilled,
    reservationKey: reservation.reservationKey,
    rowCount: rows.length,
    jobId: response.jobId,
    usageDate: reservation.usageDate,
    ...(input.idempotencyKey !== undefined && requestHash !== undefined
      ? { idempotencyKey: input.idempotencyKey, requestHash }
      : {}),
    ...(overbilledMessage !== undefined
      ? { overbilledMessage }
      : {
          resultPayload: {
            columns: response.columns,
            rows,
            totalRows,
            cacheHit: response.cacheHit,
          },
        }),
  };

  let recorded: AnalyticsBigQueryQueryRecordView | undefined;
  let lastFinalizeError: unknown;
  for (let attempt = 1; attempt <= FINALIZE_MAX_ATTEMPTS; attempt += 1) {
    try {
      recorded = await runtime.execute<AnalyticsBigQueryQueryRecordView>(
        'analytics.bigquery.query',
        finalizeInput,
        { actor, orgId },
      );
      break;
    } catch (error) {
      // Runtime.execute wraps transient DB/connection errors into DomainError (5xx or 409 RETRY);
      // retry those while failing fast on deterministic 4xx business errors.
      const retryable = !(error instanceof DomainError) || error.status >= 500 || error.code === 'RETRY';
      if (!retryable || attempt === FINALIZE_MAX_ATTEMPTS) {
        throw error;
      }
      lastFinalizeError = error;
    }
  }
  if (recorded === undefined) {
    throw lastFinalizeError;
  }

  if (overbilledMessage !== undefined) {
    throw new DomainError('ANALYTICS_QUERY_BYTE_CAP_EXCEEDED', 422, overbilledMessage);
  }

  return {
    connectionId: reservation.connectionId,
    jobId: response.jobId,
    usageDate: recorded.usageDate,
    columns: response.columns,
    rows,
    totalRows,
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

export const bigqueryCommands = [
  analyticsBigQueryUsage,
  analyticsBigQueryBudgetSet,
  analyticsBigQueryReserve,
  analyticsBigQueryRelease,
  analyticsBigQueryQuery,
];
