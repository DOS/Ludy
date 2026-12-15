// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1 contracts (issue #9060, docs/plan/analytics-v1.md, decisions D-1 to D-4).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const ANALYTICS_SOURCE_KINDS = [
  'ludy_internal',
  'ga4',
  'appsflyer',
  'unity_analytics',
  'ads',
  'app_store',
  'google_play',
  'bigquery',
  'postgres',
  'clickhouse',
  'webhook',
  'csv',
] as const;
export type AnalyticsSourceKind = (typeof ANALYTICS_SOURCE_KINDS)[number];

export const ANALYTICS_SOURCE_LAYERS = ['rollup', 'live_query', 'fallback'] as const;
export type AnalyticsSourceLayer = (typeof ANALYTICS_SOURCE_LAYERS)[number];

export const ANALYTICS_SOURCE_STATUSES = ['active', 'paused', 'error', 'disconnected'] as const;
export type AnalyticsSourceStatus = (typeof ANALYTICS_SOURCE_STATUSES)[number];

export const ANALYTICS_REFRESH_CADENCES = ['daily', 'hourly'] as const;
export type AnalyticsRefreshCadence = (typeof ANALYTICS_REFRESH_CADENCES)[number];

export const ANALYTICS_CHART_TYPES = ['line', 'bar', 'area', 'funnel', 'cohort', 'kpi', 'table'] as const;
export type AnalyticsChartType = (typeof ANALYTICS_CHART_TYPES)[number];

export const ANALYTICS_ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type AnalyticsAlertSeverity = (typeof ANALYTICS_ALERT_SEVERITIES)[number];

// Owner decision D-3 default BigQuery live-query scan-byte caps (1 GiB/query, 10 GiB/day)
// and owner/admin configurable hard ceilings (10 GiB/query, 100 GiB/day).
export const ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY = 1_073_741_824;
export const ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY = 10_737_418_240;
export const ANALYTICS_HARD_MAX_BYTES_PER_QUERY = 10_737_418_240;
export const ANALYTICS_HARD_MAX_BYTES_PER_DAY = 107_374_182_400;
export const ANALYTICS_BIGQUERY_MAX_ROWS = 1_000;
export const ANALYTICS_BIGQUERY_MAX_SQL_BYTES = 16_384;
export const ANALYTICS_BIGQUERY_MAX_PARAMETERS = 50;

export const zAnalyticsSourceListInput = z.strictObject({
  kind: z.enum(ANALYTICS_SOURCE_KINDS).optional(),
  layer: z.enum(ANALYTICS_SOURCE_LAYERS).optional(),
  status: z.enum(ANALYTICS_SOURCE_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
export type AnalyticsSourceListInput = z.infer<typeof zAnalyticsSourceListInput>;

export const zAnalyticsSourceCreateInput = z.strictObject({
  kind: z.enum(ANALYTICS_SOURCE_KINDS),
  layer: z.enum(ANALYTICS_SOURCE_LAYERS),
  name: z.string().trim().min(1).max(120),
  refreshCadence: z.enum(ANALYTICS_REFRESH_CADENCES).optional(),
  configJson: z.record(z.string(), z.unknown()).optional(),
});
export type AnalyticsSourceCreateInput = z.infer<typeof zAnalyticsSourceCreateInput>;

export const zAnalyticsOverviewGetInput = z.strictObject({
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
});
export type AnalyticsOverviewGetInput = z.infer<typeof zAnalyticsOverviewGetInput>;

export interface AnalyticsSourceView {
  id: string;
  kind: AnalyticsSourceKind;
  layer: AnalyticsSourceLayer;
  name: string;
  status: AnalyticsSourceStatus;
  refreshCadence: AnalyticsRefreshCadence;
  configJson: Record<string, unknown>;
  lastSyncedAt: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AnalyticsSourceListView {
  items: AnalyticsSourceView[];
}

export interface AnalyticsOverviewView {
  month: string;
  currencyCode: string;
  sources: {
    total: number;
    active: number;
  };
  finance: {
    available: boolean;
    revenue: string;
    expenses: string;
    profit: string;
    cash: string;
  };
  crm: {
    available: boolean;
    openDealsCount: number;
    wonDealsCount: number;
    pipelineAmount: string;
    wonAmount: string;
  };
  marketing: {
    available: boolean;
    adAccountsCount: number;
    adSpend: string;
  };
  alerts: {
    unacknowledgedCount: number;
  };
}

export const zAnalyticsSourceId = zId;

export const zAnalyticsBigQueryParam = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/),
  type: z.enum(['STRING', 'INT64', 'FLOAT64', 'NUMERIC', 'BOOL', 'DATE', 'TIMESTAMP']),
  value: z.union([z.string().max(4096), z.number().finite(), z.boolean(), z.null()]),
});
export type AnalyticsBigQueryParam = z.infer<typeof zAnalyticsBigQueryParam>;

export const zAnalyticsBigQueryUsageInput = z.strictObject({
  connectionId: zId,
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type AnalyticsBigQueryUsageInput = z.infer<typeof zAnalyticsBigQueryUsageInput>;

export const zAnalyticsBigQueryBudgetSetInput = z.strictObject({
  connectionId: zId,
  maxBytesPerQuery: z.number().int().min(1).max(ANALYTICS_HARD_MAX_BYTES_PER_QUERY),
  maxBytesPerDay: z.number().int().min(1).max(ANALYTICS_HARD_MAX_BYTES_PER_DAY),
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type AnalyticsBigQueryBudgetSetInput = z.infer<typeof zAnalyticsBigQueryBudgetSetInput>;

export const zAnalyticsBigQueryBudgetSetRpcInput = zAnalyticsBigQueryBudgetSetInput.extend({
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});
export type AnalyticsBigQueryBudgetSetRpcInput = z.infer<typeof zAnalyticsBigQueryBudgetSetRpcInput>;

export const zAnalyticsBigQueryQueryCommandInput = z.strictObject({
  connectionId: zId,
  sql: z.string().min(1).max(ANALYTICS_BIGQUERY_MAX_SQL_BYTES),
  bytesBilled: z.number().int().min(0).max(ANALYTICS_HARD_MAX_BYTES_PER_QUERY),
  rowCount: z.number().int().min(0).max(ANALYTICS_BIGQUERY_MAX_ROWS).optional(),
  jobId: z.string().trim().min(1).max(200).optional(),
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
export type AnalyticsBigQueryQueryCommandInput = z.infer<typeof zAnalyticsBigQueryQueryCommandInput>;

export const zAnalyticsBigQueryRpcQueryInput = z.strictObject({
  connectionId: zId,
  sql: z.string().min(1).max(ANALYTICS_BIGQUERY_MAX_SQL_BYTES),
  parameters: z.array(zAnalyticsBigQueryParam).max(ANALYTICS_BIGQUERY_MAX_PARAMETERS).optional(),
  maxBytesBilled: z.number().int().min(1).max(ANALYTICS_HARD_MAX_BYTES_PER_QUERY).optional(),
  maxResults: z.number().int().min(1).max(ANALYTICS_BIGQUERY_MAX_ROWS).optional(),
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});
export type AnalyticsBigQueryRpcQueryInput = z.infer<typeof zAnalyticsBigQueryRpcQueryInput>;

export const zAnalyticsBigQueryUsageView = z.strictObject({
  connectionId: zId,
  connectionName: z.string(),
  connectionStatus: z.enum(ANALYTICS_SOURCE_STATUSES),
  projectId: z.string().nullable(),
  location: z.string().nullable(),
  defaultDataset: z.string().nullable(),
  credentialId: zId.nullable(),
  hasCredential: z.boolean(),
  usageDate: z.string(),
  queryCount: z.number().int().min(0),
  bytesBilled: z.number().int().min(0),
  maxBytesPerQuery: z.number().int().min(1),
  maxBytesPerDay: z.number().int().min(1),
  remainingBytesToday: z.number().int().min(0),
});
export type AnalyticsBigQueryUsageView = z.infer<typeof zAnalyticsBigQueryUsageView>;

export const zAnalyticsBigQueryQueryRecordView = z.strictObject({
  connectionId: zId,
  usageDate: z.string(),
  jobId: z.string().nullable(),
  bytesBilled: z.number().int().min(0),
  queryCount: z.number().int().min(0),
  totalBytesBilledToday: z.number().int().min(0),
  maxBytesPerQuery: z.number().int().min(1),
  maxBytesPerDay: z.number().int().min(1),
  remainingBytesToday: z.number().int().min(0),
});
export type AnalyticsBigQueryQueryRecordView = z.infer<typeof zAnalyticsBigQueryQueryRecordView>;

export const zAnalyticsBigQueryColumn = z.strictObject({
  name: z.string(),
  type: z.string(),
});
export type AnalyticsBigQueryColumn = z.infer<typeof zAnalyticsBigQueryColumn>;

export const zAnalyticsBigQueryQueryResultView = z.strictObject({
  connectionId: zId,
  jobId: z.string(),
  usageDate: z.string(),
  columns: z.array(zAnalyticsBigQueryColumn),
  rows: z.array(z.record(z.string(), z.unknown())),
  totalRows: z.number().int().min(0),
  bytesBilled: z.number().int().min(0),
  cacheHit: z.boolean(),
  usage: z.strictObject({
    queryCount: z.number().int().min(0),
    bytesBilledToday: z.number().int().min(0),
    maxBytesPerQuery: z.number().int().min(1),
    maxBytesPerDay: z.number().int().min(1),
    remainingBytesToday: z.number().int().min(0),
  }),
});
export type AnalyticsBigQueryQueryResultView = z.infer<typeof zAnalyticsBigQueryQueryResultView>;
