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

// Wave 1 Slice 2A bounds (#9127): bounded CSV metric import and daily rollup series window.
export const ANALYTICS_CSV_MAX_ROWS = 500;
export const ANALYTICS_CSV_MAX_CHARS = 256_000;
export const ANALYTICS_SERIES_MAX_DAYS = 366;

// Anomaly alert listing bounds (#13848).
export const ANALYTICS_ALERT_DEFAULT_LIMIT = 50;
export const ANALYTICS_ALERT_MAX_LIMIT = 100;

const zIsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const zCurrencyCode = z.string().regex(/^[A-Z]{3}$/);
const zTimeZone = z.string().trim().min(1).max(64);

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
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  timeZone: zTimeZone.optional(),
});
export type AnalyticsOverviewGetInput = z.infer<typeof zAnalyticsOverviewGetInput>;

export const zAnalyticsMetricImportCsvInput = z.strictObject({
  sourceId: zId,
  csv: z.string().min(1).max(ANALYTICS_CSV_MAX_CHARS),
  defaultCurrencyCode: zCurrencyCode.optional(),
});
export type AnalyticsMetricImportCsvInput = z.infer<typeof zAnalyticsMetricImportCsvInput>;

export const zAnalyticsOverviewSeriesInput = z.strictObject({
  from: zIsoDate.optional(),
  to: zIsoDate.optional(),
  sourceId: zId.optional(),
  metricKey: z.string().trim().min(1).max(120).optional(),
  timeZone: zTimeZone.optional(),
  includeKpis: z.boolean().optional(),
});
export type AnalyticsOverviewSeriesInput = z.infer<typeof zAnalyticsOverviewSeriesInput>;

export const zAnalyticsKpiDelta = z.object({
  current: z.string(),
  previous: z.string(),
  delta: z.string(),
  deltaPct: z.string().nullable(),
});
export type AnalyticsKpiDelta = z.infer<typeof zAnalyticsKpiDelta>;

export const zAnalyticsOverviewComparison = z.object({
  timeZone: z.string(),
  previousFrom: z.string(),
  previousTo: z.string(),
  finance: z.object({
    available: z.boolean(),
    from: z.string(),
    to: z.string(),
    previousFrom: z.string(),
    previousTo: z.string(),
    snapshotFrom: z.string(),
    snapshotTo: z.string(),
    snapshotPreviousFrom: z.string(),
    snapshotPreviousTo: z.string(),
    revenue: zAnalyticsKpiDelta,
    expenses: zAnalyticsKpiDelta,
    profit: zAnalyticsKpiDelta,
    cash: zAnalyticsKpiDelta,
  }),
  marketing: z.object({
    available: z.boolean(),
    from: z.string(),
    to: z.string(),
    previousFrom: z.string(),
    previousTo: z.string(),
    adSpend: zAnalyticsKpiDelta,
    blendedRoas: zAnalyticsKpiDelta.nullable(),
  }),
  crm: z.object({
    available: z.boolean(),
    from: z.string(),
    to: z.string(),
    previousFrom: z.string(),
    previousTo: z.string(),
    wonDealsCount: zAnalyticsKpiDelta,
    wonAmount: zAnalyticsKpiDelta,
    truncated: z.boolean().optional(),
  }),
});
export type AnalyticsOverviewComparison = z.infer<typeof zAnalyticsOverviewComparison>;

export const zAnalyticsAlertListInput = z.strictObject({
  unacknowledgedOnly: z.boolean().optional(),
  severity: z.enum(ANALYTICS_ALERT_SEVERITIES).optional(),
  sourceId: zId.optional(),
  metricKey: z.string().trim().min(1).max(120).optional(),
  limit: z.number().int().min(1).max(ANALYTICS_ALERT_MAX_LIMIT).optional(),
});
export type AnalyticsAlertListInput = z.infer<typeof zAnalyticsAlertListInput>;

export const zAnalyticsAlertAcknowledgeInput = z.strictObject({
  alertId: zId,
});
export type AnalyticsAlertAcknowledgeInput = z.infer<typeof zAnalyticsAlertAcknowledgeInput>;

export const zAnalyticsAlertView = z.object({
  id: z.string(),
  sourceId: z.string().nullable(),
  metricKey: z.string(),
  metricDate: z.string(),
  baselineValue: z.string(),
  actualValue: z.string(),
  deltaPct: z.string(),
  currencyCode: z.string(),
  severity: z.enum(ANALYTICS_ALERT_SEVERITIES),
  aiSummary: z.string().nullable(),
  acknowledgedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AnalyticsAlertView = z.infer<typeof zAnalyticsAlertView>;

export const zAnalyticsAlertListView = z.object({
  items: z.array(zAnalyticsAlertView),
  unacknowledgedCount: z.number().int().min(0),
});
export type AnalyticsAlertListView = z.infer<typeof zAnalyticsAlertListView>;

export const zAnalyticsSourceView = z.object({
  id: z.string(),
  kind: z.enum(ANALYTICS_SOURCE_KINDS),
  layer: z.enum(ANALYTICS_SOURCE_LAYERS),
  name: z.string(),
  status: z.enum(ANALYTICS_SOURCE_STATUSES),
  refreshCadence: z.enum(ANALYTICS_REFRESH_CADENCES),
  configJson: z.record(z.string(), z.unknown()),
  lastSyncedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AnalyticsSourceView = z.infer<typeof zAnalyticsSourceView>;

export const zAnalyticsSourceListView = z.object({
  items: z.array(zAnalyticsSourceView),
});
export type AnalyticsSourceListView = z.infer<typeof zAnalyticsSourceListView>;

export const zAnalyticsOverviewView = z.object({
  month: z.string(),
  currencyCode: z.string(),
  sources: z.object({
    total: z.number().int(),
    active: z.number().int(),
  }),
  finance: z.object({
    available: z.boolean(),
    revenue: z.string(),
    expenses: z.string(),
    profit: z.string(),
    cash: z.string(),
  }),
  crm: z.object({
    available: z.boolean(),
    openDealsCount: z.number().int(),
    wonDealsCount: z.number().int(),
    pipelineAmount: z.string(),
    wonAmount: z.string(),
  }),
  marketing: z.object({
    available: z.boolean(),
    adAccountsCount: z.number().int(),
    adSpend: z.string(),
  }),
  alerts: z.object({
    unacknowledgedCount: z.number().int(),
  }),
  comparison: zAnalyticsOverviewComparison.optional(),
});
export type AnalyticsOverviewView = z.infer<typeof zAnalyticsOverviewView>;

export const zAnalyticsMetricImportCsvResult = z.object({
  sourceId: z.string(),
  rowsProcessed: z.number().int(),
  rowsUpserted: z.number().int(),
  metricKeys: z.array(z.string()),
  dateRange: z.object({
    from: z.string(),
    to: z.string(),
  }),
});
export type AnalyticsMetricImportCsvResult = z.infer<typeof zAnalyticsMetricImportCsvResult>;

export const zAnalyticsDailyMetricPoint = z.object({
  date: z.string(),
  metricKey: z.string(),
  currencyCode: z.string(),
  value: z.string(),
  sampleCount: z.number().int(),
  rowCount: z.number().int(),
});
export type AnalyticsDailyMetricPoint = z.infer<typeof zAnalyticsDailyMetricPoint>;

export const zAnalyticsOverviewSeriesView = z.object({
  from: z.string(),
  to: z.string(),
  currencyCode: z.string(),
  sources: z.object({
    total: z.number().int(),
    active: z.number().int(),
  }),
  finance: z.object({
    available: z.boolean(),
    revenue: z.string(),
    expenses: z.string(),
    profit: z.string(),
    cash: z.string(),
  }),
  crm: z.object({
    available: z.boolean(),
    openDealsCount: z.number().int(),
    wonDealsCount: z.number().int(),
    pipelineAmount: z.string(),
    wonAmount: z.string(),
  }),
  marketing: z.object({
    available: z.boolean(),
    adAccountsCount: z.number().int(),
    adSpend: z.string(),
    blendedRoas: z.string().nullable(),
  }),
  alerts: z.object({
    unacknowledgedCount: z.number().int(),
  }),
  metricKeys: z.array(z.string()),
  series: z.array(zAnalyticsDailyMetricPoint),
  comparison: zAnalyticsOverviewComparison.optional(),
});
export type AnalyticsOverviewSeriesView = z.infer<typeof zAnalyticsOverviewSeriesView>;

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

export const zAnalyticsBigQueryColumn = z.strictObject({
  name: z.string(),
  type: z.string(),
});
export type AnalyticsBigQueryColumn = z.infer<typeof zAnalyticsBigQueryColumn>;

export const zAnalyticsBigQueryReserveInput = z.strictObject({
  connectionId: zId,
  sql: z.string().min(1).max(ANALYTICS_BIGQUERY_MAX_SQL_BYTES),
  maxBytesBilled: z.number().int().min(1).max(ANALYTICS_HARD_MAX_BYTES_PER_QUERY).optional(),
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  requestHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type AnalyticsBigQueryReserveInput = z.infer<typeof zAnalyticsBigQueryReserveInput>;

export const zAnalyticsBigQueryReleaseInput = z.strictObject({
  connectionId: zId,
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reservedBytes: z.number().int().min(0).optional(),
  jobId: z.string().trim().min(1).max(200).optional(),
  reservationKey: z.string().trim().min(1).max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});
export type AnalyticsBigQueryReleaseInput = z.infer<typeof zAnalyticsBigQueryReleaseInput>;

export const zAnalyticsBigQueryQueryCommandInput = z.strictObject({
  connectionId: zId,
  sql: z.string().min(1).max(ANALYTICS_BIGQUERY_MAX_SQL_BYTES),
  bytesBilled: z.number().int().min(0),
  reservedBytes: z.number().int().min(0).optional(),
  rowCount: z.number().int().min(0).max(ANALYTICS_BIGQUERY_MAX_ROWS).optional(),
  jobId: z.string().trim().min(1).max(200).optional(),
  usageDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reservationKey: z.string().trim().min(1).max(128).optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  requestHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  resultPayload: z
    .strictObject({
      columns: z.array(zAnalyticsBigQueryColumn),
      rows: z.array(z.record(z.string(), z.unknown())),
      totalRows: z.number().int().min(0),
      cacheHit: z.boolean(),
    })
    .optional(),
  overbilledMessage: z.string().min(1).max(500).optional(),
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
