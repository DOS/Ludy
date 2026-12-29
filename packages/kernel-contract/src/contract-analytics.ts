// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 oRPC contract procedures (issues #9127, #9128, docs/plan/analytics-v1.md D-2 & D-3).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zAnalyticsAlertAcknowledgeInput,
  zAnalyticsAlertListInput,
  zAnalyticsAlertListView,
  zAnalyticsAlertView,
  zAnalyticsBigQueryBudgetSetRpcInput,
  zAnalyticsBigQueryQueryResultView,
  zAnalyticsBigQueryRpcQueryInput,
  zAnalyticsBigQueryUsageInput,
  zAnalyticsBigQueryUsageView,
  zAnalyticsMetricImportCsvInput,
  zAnalyticsMetricImportCsvResult,
  zAnalyticsOverviewGetInput,
  zAnalyticsOverviewSeriesInput,
  zAnalyticsOverviewSeriesView,
  zAnalyticsOverviewView,
  zAnalyticsSourceCreateInput,
  zAnalyticsSourceListInput,
  zAnalyticsSourceListView,
  zAnalyticsSourceView,
} from './analytics.ts';

const zAnalyticsSourceCreateRpcInput = z.strictObject({
  ...zAnalyticsSourceCreateInput.shape,
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const zAnalyticsMetricImportCsvRpcInput = z.strictObject({
  ...zAnalyticsMetricImportCsvInput.shape,
  idempotencyKey: z.string().min(1).max(128).optional(),
});

const zAnalyticsAlertAcknowledgeRpcInput = z.strictObject({
  ...zAnalyticsAlertAcknowledgeInput.shape,
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export const analyticsContract = {
  overview: {
    get: oc.input(zAnalyticsOverviewGetInput).output(zAnalyticsOverviewView),
    series: oc.input(zAnalyticsOverviewSeriesInput).output(zAnalyticsOverviewSeriesView),
  },
  alert: {
    list: oc.input(zAnalyticsAlertListInput).output(zAnalyticsAlertListView),
    acknowledge: oc.input(zAnalyticsAlertAcknowledgeRpcInput).output(zAnalyticsAlertView),
  },
  source: {
    list: oc.input(zAnalyticsSourceListInput).output(zAnalyticsSourceListView),
    create: oc.input(zAnalyticsSourceCreateRpcInput).output(zAnalyticsSourceView),
  },
  metric: {
    importCsv: oc.input(zAnalyticsMetricImportCsvRpcInput).output(zAnalyticsMetricImportCsvResult),
  },
  bigquery: {
    usage: oc.input(zAnalyticsBigQueryUsageInput).output(zAnalyticsBigQueryUsageView),
    budgetSet: oc.input(zAnalyticsBigQueryBudgetSetRpcInput).output(zAnalyticsBigQueryUsageView),
    query: oc.input(zAnalyticsBigQueryRpcQueryInput).output(zAnalyticsBigQueryQueryResultView),
  },
};
