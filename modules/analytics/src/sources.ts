// SPDX-License-Identifier: AGPL-3.0-only
// Analytics V1 Wave 1 Slice 1: data source list and creation commands (issue #9060, docs/plan/analytics-v1.md).
import type { MemberRole } from '@ludy/db';
import {
  tableWrite,
  zAnalyticsSourceCreateInput,
  zAnalyticsSourceListInput,
  type AnalyticsRefreshCadence,
  type AnalyticsSourceKind,
  type AnalyticsSourceLayer,
  type AnalyticsSourceListView,
  type AnalyticsSourceStatus,
  type AnalyticsSourceView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { analyticsManifest } from './manifest.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const DEFAULT_LIST_LIMIT = 50;

interface SourceRow {
  id: string;
  kind: AnalyticsSourceKind;
  layer: AnalyticsSourceLayer;
  name: string;
  status: AnalyticsSourceStatus;
  refresh_cadence: AnalyticsRefreshCadence;
  config_json: unknown;
  last_synced_at: Date | null;
  last_error: string | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const SOURCE_COLUMNS = [
  'id',
  'kind',
  'layer',
  'name',
  'status',
  'refresh_cadence',
  'config_json',
  'last_synced_at',
  'last_error',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toSourceView(row: SourceRow): AnalyticsSourceView {
  return {
    id: row.id,
    kind: row.kind,
    layer: row.layer,
    name: row.name,
    status: row.status,
    refreshCadence: row.refresh_cadence,
    configJson: asRecord(row.config_json),
    lastSyncedAt: row.last_synced_at ? row.last_synced_at.toISOString() : null,
    lastError: row.last_error,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export const analyticsSourceList = defineCommand({
  name: 'analytics.source.list',
  input: zAnalyticsSourceListInput,
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input): Promise<AnalyticsSourceListView> => {
    let query = ctx.trx
      .selectFrom('ludy_analytics.data_source')
      .select(SOURCE_COLUMNS)
      .where('org_id', '=', ctx.orgId);

    if (input.kind !== undefined) query = query.where('kind', '=', input.kind);
    if (input.layer !== undefined) query = query.where('layer', '=', input.layer);
    if (input.status !== undefined) query = query.where('status', '=', input.status);

    const rows = (await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit ?? DEFAULT_LIST_LIMIT)
      .execute()) as SourceRow[];

    return { items: rows.map(toSourceView) };
  },
});

export const analyticsSourceCreate = defineCommand({
  name: 'analytics.source.create',
  input: zAnalyticsSourceCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(analyticsManifest.tables, 'ludy_analytics', 'data_source', [
      'kind',
      'layer',
      'name',
      'refresh_cadence',
      'config_json',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<AnalyticsSourceView> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only signed-in owners or admins can configure analytics sources');
    }

    const row = (await ctx.trx
      .insertInto('ludy_analytics.data_source')
      .values({
        org_id: ctx.orgId,
        kind: input.kind,
        layer: input.layer,
        name: input.name,
        refresh_cadence: input.refreshCadence ?? 'daily',
        config_json: JSON.stringify(input.configJson ?? {}),
        created_by: ctx.actor.userId,
      })
      .returning(SOURCE_COLUMNS)
      .executeTakeFirstOrThrow()) as SourceRow;

    ctx.audit({
      sourceId: row.id,
      kind: row.kind,
      layer: row.layer,
      refreshCadence: row.refresh_cadence,
    });

    return toSourceView(row);
  },
});

export const sourceCommands = [analyticsSourceList, analyticsSourceCreate];
