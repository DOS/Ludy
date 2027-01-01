// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 46-1 (#14244):
// finance.flow.depreciation_due_candidates reuses evaluateDepreciationPreflight
// (modules/finance/src/depreciation-live.ts, which uses liveDepreciationLine) to surface
// monthly fixed-asset (TK 214/1510) and prepaid-cost (TK 242/1300) depreciation due and
// anomaly pre-flight review aggregates per legal entity and month.
// Zero asset names, zero asset IDs, zero supplier PII, zero auto-posting of depreciation
// vouchers, and zero outbound sends.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { daysInCalendarMonth, zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { evaluateDepreciationPreflight } from './depreciation-live.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const PERIOD_YM_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ASSET_PREFLIGHT_LIMIT = 5000;

export interface FlowDepreciationDueCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly month: string;
  readonly reportingDate: string;
  readonly regime: string;
  readonly currency: string;
  readonly periodLocked: boolean;
  readonly canPrepareProposal: boolean;
  readonly dueCount: number;
  readonly postedCount: number;
  readonly fullyAmortizedCount: number;
  readonly heldBackCount: number;
  readonly fixedAssetDueCount: number;
  readonly prepaidDueCount: number;
  readonly anomalyCount: number;
  readonly blockingAnomalyCount: number;
  readonly warningAnomalyCount: number;
  readonly dueMonthlyCharge: string;
  readonly fixedDueMonthlyCharge: string;
  readonly prepaidDueMonthlyCharge: string;
  readonly postedThisMonthTotal: string;
  readonly closingNbv: string;
  readonly hasAnomalies: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

// Compact UUID + YYYY-MM run key (40 chars, fitting sched:<flowId>:depr:<runKey> <= 88 <= 160 chars)
// with zero asset names, asset IDs, or supplier details embedded.
export function compactDepreciationRunKey(legalEntityId: string, month: string): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${month}`;
}

function periodEndDateOf(periodYm: string): string {
  const [yStr, mStr] = periodYm.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = daysInCalendarMonth(year, month);
  return `${periodYm}-${String(lastDay).padStart(2, '0')}`;
}

const flowDepreciationDueCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  month: z.string().regex(PERIOD_YM_RE).optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityDepreciationDue(
  ctx: QueryContext,
  entity: string,
  params: {
    month: string;
    reportingDate: string;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowDepreciationDueCandidate | null> {
  const { month, reportingDate, excludedRunKeys } = params;
  const runKey = compactDepreciationRunKey(entity, month);
  // Check excludeRunKeys before calling evaluateDepreciationPreflight so already-dispatched
  // entities never trigger unnecessary scans or starve later entities.
  if (excludedRunKeys.has(runKey)) {
    return null;
  }

  const [report, truncationProbe] = await Promise.all([
    evaluateDepreciationPreflight(ctx, { legalEntityId: entity, month }),
    sql<{ cnt: number }>`
      SELECT pg_catalog.count(*)::int AS cnt
      FROM (
        SELECT 1
        FROM ludy_finance.fixed_asset fa
        WHERE fa.org_id = ${ctx.orgId}::uuid
          AND fa.legal_entity_id = ${entity}::uuid
        LIMIT ${ASSET_PREFLIGHT_LIMIT + 1}
      ) sub`.execute(ctx.trx),
  ]);

  if (report.periodLocked) {
    return null;
  }

  const truncated = (truncationProbe.rows[0]?.cnt ?? 0) > ASSET_PREFLIGHT_LIMIT;
  let blockingAnomalyCount = 0;
  let warningAnomalyCount = 0;
  for (const anomaly of report.anomalies) {
    if (anomaly.severity === 'blocking') blockingAnomalyCount += 1;
    else if (anomaly.severity === 'warning') warningAnomalyCount += 1;
  }
  const anomalyCount = report.anomalies.length;
  // Retain the entity for human review when the 5,000-row scan cap is hit even if the oldest
  // 5,000 rows are already posted or fully amortized, so newer due assets are never skipped.
  const needsReview =
    truncated ||
    report.dueCount > 0 ||
    blockingAnomalyCount > 0 ||
    warningAnomalyCount > 0 ||
    report.heldBackCount > 0;
  if (!needsReview) {
    return null;
  }

  // Strictly emit non-PII aggregate counts and canonical decimal.js totals.
  // Discard report.items and report.anomalies (which contain assetId, assetName, and account details).
  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    month: report.month,
    reportingDate,
    regime: report.regime,
    currency: report.currency,
    periodLocked: report.periodLocked,
    canPrepareProposal: report.canPrepareProposal,
    dueCount: report.dueCount,
    postedCount: report.postedCount,
    fullyAmortizedCount: report.fullyAmortizedCount,
    heldBackCount: report.heldBackCount,
    fixedAssetDueCount: report.fixedAssets.dueCount,
    prepaidDueCount: report.prepaidCosts.dueCount,
    anomalyCount,
    blockingAnomalyCount,
    warningAnomalyCount,
    dueMonthlyCharge: report.dueMonthlyCharge,
    fixedDueMonthlyCharge: report.fixedAssets.dueMonthlyCharge,
    prepaidDueMonthlyCharge: report.prepaidCosts.dueMonthlyCharge,
    postedThisMonthTotal: report.postedThisMonthTotal,
    closingNbv: report.closingNbv,
    hasAnomalies: anomalyCount > 0,
    needsReview,
    truncated,
    runKey,
  };
}

async function findFlowDepreciationDueCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowDepreciationDueCandidatesInput>,
): Promise<FlowDepreciationDueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const today = await databaseToday(ctx.trx);
  const month = input.month ?? today.slice(0, 7);
  const reportingDate = periodEndDateOf(month);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasAssetRows } = await sql<{ has_assets: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.fixed_asset fa
        WHERE fa.org_id = ${ctx.orgId}::uuid
          AND fa.legal_entity_id = ${entity}::uuid
      ) AS has_assets`.execute(ctx.trx);
    if (hasAssetRows[0]?.has_assets !== true) {
      return [];
    }
    const item = await evaluateEntityDepreciationDue(ctx, entity, {
      month,
      reportingDate,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with fixed_asset rows in SQL BEFORE batch limit,
  // and keyset-paginate through all active entities until input.limit is filled so orgs with
  // >50 legal entities never starve entities past #50.
  const results: FlowDepreciationDueCandidate[] = [];
  let cursor: { isDefault: boolean; id: string } | null = null;
  if (input.afterLegalEntityId) {
    const anchor = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.afterLegalEntityId)
      .executeTakeFirst();
    if (!anchor) return [];
    cursor = { isDefault: anchor.is_default, id: anchor.id };
  }
  const idListFilter = input.legalEntityIds
    ? sql`AND le.id = ANY(${sql.val([...input.legalEntityIds])}::uuid[])`
    : sql``;

  for (let batch = 0; batch < MAX_ENTITY_BATCHES && results.length < input.limit; batch += 1) {
    const cursorFilter: RawBuilder<unknown> =
      cursor === null
        ? sql``
        : cursor.isDefault
          ? sql`AND ((le.is_default AND le.id > ${cursor.id}::uuid) OR NOT le.is_default)`
          : sql`AND NOT le.is_default AND le.id > ${cursor.id}::uuid`;

    const queryResult: { rows: Array<{ id: string; is_default: boolean }> } =
      await sql<{ id: string; is_default: boolean }>`
      SELECT le.id, le.is_default
      FROM ludy_kernel.legal_entity le
      WHERE le.org_id = ${ctx.orgId}::uuid
        ${idListFilter}
        ${cursorFilter}
        AND EXISTS (
          SELECT 1 FROM ludy_finance.fixed_asset fa
          WHERE fa.org_id = le.org_id
            AND fa.legal_entity_id = le.id
        )
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityDepreciationDue(ctx, row.id, {
        month,
        reportingDate,
        excludedRunKeys,
      });
      if (item) results.push(item);
    }

    if (entityRows.length < ENTITY_BATCH_SIZE) break;
    const last = entityRows[entityRows.length - 1]!;
    cursor = { isDefault: last.is_default, id: last.id };
  }

  return results;
}

export const financeFlowDepreciationDueCandidatesCommand = defineCommand({
  name: 'finance.flow.depreciation_due_candidates',
  input: flowDepreciationDueCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowDepreciationDueCandidates,
});

// Read-only system query counterpart to finance.flow.depreciation_due_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowDepreciationDueCandidatesQuery = defineQuery({
  name: 'finance.flow.depreciation_due_candidates_eval',
  input: flowDepreciationDueCandidatesInput,
  access: 'system',
  handler: findFlowDepreciationDueCandidates,
});

export const depreciationFlowCommands = [financeFlowDepreciationDueCandidatesCommand];
export const depreciationFlowQueries = [financeFlowDepreciationDueCandidatesQuery];
