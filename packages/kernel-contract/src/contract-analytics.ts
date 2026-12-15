// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 oRPC contract procedures (issue #9128, docs/plan/analytics-v1.md D-2 & D-3).
import { oc } from '@orpc/contract';
import {
  zAnalyticsBigQueryBudgetSetRpcInput,
  zAnalyticsBigQueryQueryResultView,
  zAnalyticsBigQueryRpcQueryInput,
  zAnalyticsBigQueryUsageInput,
  zAnalyticsBigQueryUsageView,
} from './analytics.ts';

export const analyticsContract = {
  bigquery: {
    usage: oc.input(zAnalyticsBigQueryUsageInput).output(zAnalyticsBigQueryUsageView),
    budgetSet: oc.input(zAnalyticsBigQueryBudgetSetRpcInput).output(zAnalyticsBigQueryUsageView),
    query: oc.input(zAnalyticsBigQueryRpcQueryInput).output(zAnalyticsBigQueryQueryResultView),
  },
};
