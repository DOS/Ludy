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

// Owner decision D-3 default BigQuery live-query scan-byte caps (1 GiB/query, 10 GiB/day).
export const ANALYTICS_DEFAULT_MAX_BYTES_PER_QUERY = 1_073_741_824;
export const ANALYTICS_DEFAULT_MAX_BYTES_PER_DAY = 10_737_418_240;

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
