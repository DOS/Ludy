// SPDX-License-Identifier: AGPL-3.0-only
// Analytics anomaly alert list query and idempotent acknowledge command (#13848).
// Strictly org_id-scoped via RLS + explicit predicates; decimal fields stay as strings via @ludy/l10n-vn money helpers.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  ANALYTICS_ALERT_DEFAULT_LIMIT,
  tableWrite,
  zAnalyticsAlertAcknowledgeInput,
  zAnalyticsAlertListInput,
  type AnalyticsAlertListView,
  type AnalyticsAlertSeverity,
  type AnalyticsAlertView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { analyticsManifest } from './manifest.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ACKNOWLEDGE_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

interface AlertRow {
  id: string;
  source_id: string | null;
  metric_key: string;
  metric_date: string;
  baseline_numeric: string;
  actual_numeric: string;
  delta_pct: string;
  currency_code: string;
  severity: AnalyticsAlertSeverity;
  ai_summary: string | null;
  acknowledged_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const ALERT_SELECT = [
  'id',
  'source_id',
  'metric_key',
  sql<string>`to_char(metric_date, 'YYYY-MM-DD')`.as('metric_date'),
  sql<string>`baseline_numeric::text`.as('baseline_numeric'),
  sql<string>`actual_numeric::text`.as('actual_numeric'),
  sql<string>`delta_pct::text`.as('delta_pct'),
  'currency_code',
  'severity',
  'ai_summary',
  'acknowledged_at',
  'created_at',
  'updated_at',
] as const;

function normalizeDecimal(raw: string, places: number): string {
  const formatted = money(raw).toDecimalPlaces(places).toFixed();
  return formatted === '-0' || /^-0\.0+$/.test(formatted) ? '0' : formatted;
}

function toAlertView(row: AlertRow): AnalyticsAlertView {
  return {
    id: row.id,
    sourceId: row.source_id,
    metricKey: row.metric_key,
    metricDate: row.metric_date,
    baselineValue: normalizeDecimal(row.baseline_numeric, 6),
    actualValue: normalizeDecimal(row.actual_numeric, 6),
    deltaPct: normalizeDecimal(row.delta_pct, 4),
    currencyCode: row.currency_code,
    severity: row.severity,
    aiSummary: row.ai_summary,
    acknowledgedAt: row.acknowledged_at ? row.acknowledged_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const analyticsAlertList = defineQuery({
  name: 'analytics.alert.list',
  input: zAnalyticsAlertListInput,
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsAlertListView> => {
    let query = ctx.trx
      .selectFrom('ludy_analytics.anomaly_alert')
      .select(ALERT_SELECT)
      .where('org_id', '=', ctx.orgId);

    if (input.unacknowledgedOnly === true) {
      query = query.where('acknowledged_at', 'is', null);
    }
    if (input.severity !== undefined) {
      query = query.where('severity', '=', input.severity);
    }
    if (input.sourceId !== undefined) {
      query = query.where('source_id', '=', input.sourceId);
    }
    if (input.metricKey !== undefined) {
      query = query.where('metric_key', '=', input.metricKey);
    }

    const limit = input.limit ?? ANALYTICS_ALERT_DEFAULT_LIMIT;
    const rows = (await query
      .orderBy('ludy_analytics.anomaly_alert.metric_date', 'desc')
      .orderBy('ludy_analytics.anomaly_alert.created_at', 'desc')
      .orderBy('ludy_analytics.anomaly_alert.id', 'desc')
      .limit(limit)
      .execute()) as AlertRow[];

    const countRow = await ctx.trx
      .selectFrom('ludy_analytics.anomaly_alert')
      .select(sql<string>`count(*)::text`.as('unacknowledged'))
      .where('org_id', '=', ctx.orgId)
      .where('acknowledged_at', 'is', null)
      .executeTakeFirst();

    return {
      items: rows.map(toAlertView),
      unacknowledgedCount: Number(countRow?.unacknowledged ?? '0'),
    };
  },
});

export const analyticsAlertAcknowledge = defineCommand({
  name: 'analytics.alert.acknowledge',
  input: zAnalyticsAlertAcknowledgeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ACKNOWLEDGE_ROLES,
  writes: [tableWrite(analyticsManifest.tables, 'ludy_analytics', 'anomaly_alert', ['acknowledged_at', 'updated_at'])],
  handler: async (ctx, input): Promise<AnalyticsAlertView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in members can acknowledge anomaly alerts');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_analytics.anomaly_alert')
      .set({
        acknowledged_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.alertId)
      .where('acknowledged_at', 'is', null)
      .returning(ALERT_SELECT)
      .executeTakeFirst()) as AlertRow | undefined;

    if (updated) {
      ctx.audit({
        alertId: updated.id,
        metricKey: updated.metric_key,
        severity: updated.severity,
        alreadyAcknowledged: false,
      });
      return toAlertView(updated);
    }

    const existing = (await ctx.trx
      .selectFrom('ludy_analytics.anomaly_alert')
      .select(ALERT_SELECT)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.alertId)
      .executeTakeFirst()) as AlertRow | undefined;

    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Anomaly alert not found');
    }

    ctx.audit({
      alertId: existing.id,
      metricKey: existing.metric_key,
      severity: existing.severity,
      alreadyAcknowledged: true,
    });
    return toAlertView(existing);
  },
});

export const alertCommands = [analyticsAlertAcknowledge];
export const alertQueries = [analyticsAlertList];
