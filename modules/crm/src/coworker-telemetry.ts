// SPDX-License-Identifier: AGPL-3.0-only
// Zero-LLM, zero-PII aggregate telemetry for AI coworker proposal outcomes across Dy (sales), Uy (marketing),
// and Ly (books when finance is enabled and caller is owner/admin) (#9315).
// Strictly scoped by org_id + PostgreSQL RLS (including dy_action_bundle conversation RLS and proposal le_scope)
// and per-org module enablement (appEnabled / apps_off). Never reads or returns customer PII or free text.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  COWORKER_TELEMETRY_WINDOW_DAYS,
  EMPTY_COWORKER_TELEMETRY_METRICS,
  buildCoworkerTelemetryMetrics,
  zCoworkerTelemetrySummaryInput,
  type CoworkerTelemetryKey,
  type CoworkerTelemetryRow,
  type CoworkerTelemetryScope,
  type CoworkerTelemetrySummary,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const SALES_KERNEL_COMMANDS: readonly string[] = [
  'kernel.conversation.reply_approved',
  'kernel.conversation.reply_privately_approved',
  'kernel.conversation.hide_approved',
  'kernel.conversation.follow_up_approved',
  'kernel.conversation.request_info_approved',
  'kernel.party.fill_contact_approved',
];

const MARKETING_KERNEL_COMMANDS: readonly string[] = ['kernel.zalo.broadcast_send_approved'];

interface TelemetryAggRow {
  is_overall: number;
  coworker: CoworkerTelemetryKey | null;
  prepared_count: number;
  pending_count: number;
  accepted_as_is_count: number;
  accepted_with_edit_count: number;
  dismissed_count: number;
  expired_count: number;
  manual_actions_saved: number;
  median_time_to_action_seconds: number | null;
}

async function isModuleEnabled(
  ctx: QueryContext,
  offApps: ReadonlySet<string>,
  moduleId: string,
): Promise<boolean> {
  if (typeof ctx.appEnabled === 'function') {
    return ctx.appEnabled(moduleId);
  }
  return ctx.installed(moduleId) && !offApps.has(moduleId);
}

export const crmCoworkerTelemetrySummary: QueryDef<any, CoworkerTelemetrySummary> = defineQuery({
  name: 'crm.coworker_telemetry.summary',
  input: zCoworkerTelemetrySummaryInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<CoworkerTelemetrySummary> => {
    const windowKey = input.window;
    const days = COWORKER_TELEMETRY_WINDOW_DAYS[windowKey];

    const windowRes = await sql<{ window_from: Date; window_to: Date }>`
      SELECT
        pg_catalog.now() - pg_catalog.make_interval(days => ${days}::int) AS window_from,
        pg_catalog.now() AS window_to`.execute(ctx.trx);
    const win = windowRes.rows[0];
    if (!win) throw new Error('coworker_telemetry window query returned no row');
    const windowFrom = win.window_from;
    const windowTo = win.window_to;

    const isOrgWide = ctx.role === 'owner' || ctx.role === 'admin';
    const scope: CoworkerTelemetryScope = isOrgWide ? 'org' : 'engage';

    let offApps: ReadonlySet<string> = new Set();
    if (typeof ctx.appEnabled !== 'function') {
      const tenantRow = await ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('apps_off')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst();
      offApps = new Set(tenantRow?.apps_off ?? []);
    }

    // Sequential checks on ctx.trx (never parallel queries on one PostgreSQL transaction).
    const crmOn = await isModuleEnabled(ctx, offApps, 'crm');
    const socialOn = await isModuleEnabled(ctx, offApps, 'social');
    const adsOn = await isModuleEnabled(ctx, offApps, 'ads');
    const emailOn = await isModuleEnabled(ctx, offApps, 'email');
    const financeOn = isOrgWide ? await isModuleEnabled(ctx, offApps, 'finance') : false;
    const hrOn = isOrgWide && financeOn ? await isModuleEnabled(ctx, offApps, 'hr') : false;

    const salesEnabled = crmOn;
    const marketingEnabled = socialOn || adsOn || emailOn;
    const booksEnabled = isOrgWide && financeOn;

    const enabledCoworkers: CoworkerTelemetryKey[] = [
      ...(salesEnabled ? (['sales'] as const) : []),
      ...(marketingEnabled ? (['marketing'] as const) : []),
      ...(booksEnabled ? (['books'] as const) : []),
    ];

    if (enabledCoworkers.length === 0) {
      return {
        window: windowKey,
        days,
        from: windowFrom.toISOString(),
        to: windowTo.toISOString(),
        scope,
        enabledCoworkers: [],
        overall: EMPTY_COWORKER_TELEMETRY_METRICS,
        coworkers: [],
      };
    }

    const allowedProposalModules: string[] = [
      ...(crmOn ? ['crm'] : []),
      ...(socialOn ? ['social'] : []),
      ...(adsOn ? ['ads'] : []),
      ...(emailOn ? ['email'] : []),
      ...(booksEnabled ? ['finance'] : []),
      ...(booksEnabled && hrOn ? ['hr'] : []),
    ];

    const allowedKernelCommands: string[] = [
      ...(salesEnabled ? SALES_KERNEL_COMMANDS : []),
      ...(marketingEnabled ? MARKETING_KERNEL_COMMANDS : []),
    ];

    const { rows } = await sql<TelemetryAggRow>`
      WITH telemetry_rows AS (
        SELECT
          'sales'::text AS coworker,
          CASE
            WHEN b.status IN ('applied', 'partially_applied') AND b.edited_before_approve IS FALSE THEN 'accepted_as_is'
            WHEN b.status IN ('applied', 'partially_applied') AND b.edited_before_approve IS TRUE THEN 'accepted_with_edit'
            WHEN b.status = 'dismissed' THEN 'dismissed'
            WHEN b.status = 'expired' THEN 'expired'
            ELSE 'pending'
          END AS outcome,
          CASE
            WHEN b.status IN ('applied', 'partially_applied') AND b.decided_at IS NOT NULL THEN
              GREATEST(EXTRACT(EPOCH FROM (b.decided_at - b.source_occurred_at))::double precision, 0::double precision)
            ELSE NULL::double precision
          END AS latency_seconds,
          CASE
            WHEN b.status IN ('applied', 'partially_applied') THEN pg_catalog.cardinality(b.applied_items)::int
            ELSE 0
          END AS saved_actions
        FROM ludy_crm.dy_action_bundle b
        WHERE ${salesEnabled}::boolean IS TRUE
          AND b.org_id = ${ctx.orgId}::uuid
          AND (
            (b.status IN ('applied', 'partially_applied', 'dismissed')
              AND b.decided_at IS NOT NULL
              AND b.decided_at >= ${windowFrom}::timestamptz
              AND b.decided_at <= ${windowTo}::timestamptz)
            OR (b.status = 'expired'
              AND b.expires_at >= ${windowFrom}::timestamptz
              AND b.expires_at <= ${windowTo}::timestamptz)
            OR (b.status = 'pending'
              AND b.created_at >= ${windowFrom}::timestamptz
              AND b.created_at <= ${windowTo}::timestamptz)
          )

        UNION ALL

        SELECT
          'sales'::text AS coworker,
          CASE
            WHEN ep.status = 'applied' THEN 'accepted_as_is'
            WHEN ep.status = 'dismissed' THEN 'dismissed'
            ELSE 'pending'
          END AS outcome,
          CASE
            WHEN ep.status = 'applied' AND ep.decided_at IS NOT NULL THEN
              GREATEST(EXTRACT(EPOCH FROM (ep.decided_at - ep.created_at))::double precision, 0::double precision)
            ELSE NULL::double precision
          END AS latency_seconds,
          CASE
            WHEN ep.status = 'applied' THEN 1
            ELSE 0
          END AS saved_actions
        FROM ludy_crm.enrichment_external_proposal ep
        WHERE ${salesEnabled}::boolean IS TRUE
          AND ep.org_id = ${ctx.orgId}::uuid
          AND ep.actor_origin = 'mcp'
          AND (
            (ep.status IN ('applied', 'dismissed')
              AND ep.decided_at IS NOT NULL
              AND ep.decided_at >= ${windowFrom}::timestamptz
              AND ep.decided_at <= ${windowTo}::timestamptz)
            OR (ep.status = 'pending'
              AND ep.created_at >= ${windowFrom}::timestamptz
              AND ep.created_at <= ${windowTo}::timestamptz)
          )

        UNION ALL

        SELECT
          mapped.coworker,
          mapped.outcome,
          mapped.latency_seconds,
          mapped.saved_actions
        FROM (
          SELECT
            CASE
              WHEN p.mcp_coworker = 'sales' THEN 'sales'
              WHEN p.mcp_coworker = 'marketing' THEN 'marketing'
              WHEN p.mcp_coworker = 'finance' THEN 'books'
              WHEN p.mcp_coworker = 'gm' THEN NULL
              WHEN at.module IN ('crm', 'conversations') THEN 'sales'
              WHEN at.module IN ('social', 'ads', 'email') THEN 'marketing'
              WHEN at.module IN ('finance', 'hr') THEN 'books'
              WHEN pg_catalog.split_part(p.command, '.', 1) = 'crm' THEN 'sales'
              WHEN p.command = ANY(${SALES_KERNEL_COMMANDS}::text[]) THEN 'sales'
              WHEN p.command = ANY(${MARKETING_KERNEL_COMMANDS}::text[]) THEN 'marketing'
              WHEN pg_catalog.split_part(p.command, '.', 1) IN ('social', 'ads', 'email') THEN 'marketing'
              WHEN pg_catalog.split_part(p.command, '.', 1) IN ('finance', 'hr') THEN 'books'
              ELSE NULL
            END AS coworker,
            CASE
              WHEN p.status = 'executed' AND NOT (
                p.revision > 1
                AND (
                  p.extraction_id IS NULL
                  OR EXISTS (
                    SELECT 1
                    FROM ludy_kernel.activity act
                    WHERE act.org_id = p.org_id
                      AND act.record_type = 'kernel.proposal'
                      AND act.record_id = p.id
                      AND act.kind = 'proposal.edited'
                  )
                )
              ) THEN 'accepted_as_is'
              WHEN p.status = 'executed' THEN 'accepted_with_edit'
              WHEN p.status = 'rejected' THEN 'dismissed'
              WHEN p.status = 'expired' THEN 'expired'
              ELSE 'pending'
            END AS outcome,
            CASE
              WHEN p.status = 'executed' AND p.decided_at IS NOT NULL THEN
                GREATEST(EXTRACT(EPOCH FROM (p.decided_at - p.created_at))::double precision, 0::double precision)
              ELSE NULL::double precision
            END AS latency_seconds,
            CASE
              WHEN p.status = 'executed' THEN 1
              ELSE 0
            END AS saved_actions
          FROM ludy_kernel.proposal p
          LEFT JOIN ludy_kernel.agent ag
            ON ag.org_id = p.org_id AND ag.id = p.requested_by_agent
          LEFT JOIN ludy_kernel.agent_template at
            ON at.key = ag.template_key
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND p.status IN ('pending', 'executed', 'rejected', 'expired')
            AND p.superseded_by IS NULL
            AND (p.requested_by_agent IS NOT NULL OR p.requested_by_grant IS NOT NULL OR p.extraction_id IS NOT NULL)
            AND (
              pg_catalog.split_part(p.command, '.', 1) = ANY(${allowedProposalModules}::text[])
              OR p.command = ANY(${allowedKernelCommands}::text[])
            )
            AND (
              (p.status IN ('executed', 'rejected', 'expired')
                AND COALESCE(p.decided_at, p.created_at) >= ${windowFrom}::timestamptz
                AND COALESCE(p.decided_at, p.created_at) <= ${windowTo}::timestamptz)
              OR (p.status = 'pending'
                AND p.created_at >= ${windowFrom}::timestamptz
                AND p.created_at <= ${windowTo}::timestamptz)
            )
        ) mapped
        WHERE mapped.coworker IS NOT NULL
          AND mapped.coworker = ANY(${enabledCoworkers}::text[])
      )
      SELECT
        GROUPING(coworker)::int AS is_overall,
        coworker,
        pg_catalog.count(*)::int AS prepared_count,
        pg_catalog.count(*) FILTER (WHERE outcome = 'pending')::int AS pending_count,
        pg_catalog.count(*) FILTER (WHERE outcome = 'accepted_as_is')::int AS accepted_as_is_count,
        pg_catalog.count(*) FILTER (WHERE outcome = 'accepted_with_edit')::int AS accepted_with_edit_count,
        pg_catalog.count(*) FILTER (WHERE outcome = 'dismissed')::int AS dismissed_count,
        pg_catalog.count(*) FILTER (WHERE outcome = 'expired')::int AS expired_count,
        COALESCE(pg_catalog.sum(saved_actions), 0)::int AS manual_actions_saved,
        pg_catalog.round(
          (
            pg_catalog.percentile_cont(0.5::double precision)
              WITHIN GROUP (ORDER BY latency_seconds)
              FILTER (WHERE outcome IN ('accepted_as_is', 'accepted_with_edit') AND latency_seconds IS NOT NULL)
          )::numeric
        )::double precision AS median_time_to_action_seconds
      FROM telemetry_rows
      GROUP BY GROUPING SETS ((), (coworker))`.execute(ctx.trx);

    let overallRow: TelemetryAggRow | undefined;
    const byCoworker = new Map<CoworkerTelemetryKey, TelemetryAggRow>();
    for (const row of rows) {
      if (row.is_overall === 1) {
        overallRow = row;
      } else if (row.coworker !== null) {
        byCoworker.set(row.coworker, row);
      }
    }

    const toMetrics = (row: TelemetryAggRow | undefined) =>
      row
        ? buildCoworkerTelemetryMetrics({
            preparedCount: row.prepared_count,
            pendingCount: row.pending_count,
            acceptedAsIsCount: row.accepted_as_is_count,
            acceptedWithEditCount: row.accepted_with_edit_count,
            dismissedCount: row.dismissed_count,
            expiredCount: row.expired_count,
            medianTimeToActionSeconds: row.median_time_to_action_seconds,
            manualActionsSaved: row.manual_actions_saved,
          })
        : EMPTY_COWORKER_TELEMETRY_METRICS;

    const coworkers: CoworkerTelemetryRow[] = enabledCoworkers.map((coworker) => ({
      coworker,
      ...toMetrics(byCoworker.get(coworker)),
    }));

    return {
      window: windowKey,
      days,
      from: windowFrom.toISOString(),
      to: windowTo.toISOString(),
      scope,
      enabledCoworkers,
      overall: toMetrics(overallRow),
      coworkers,
    };
  },
});

export const coworkerTelemetryQueries: readonly QueryDef<any, any>[] = [crmCoworkerTelemetrySummary];
