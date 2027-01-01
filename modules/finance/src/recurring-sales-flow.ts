// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 47-1 (#14271):
// finance.flow.recurring_sales_due_candidates reuses evaluateRecurringSalesSummary
// (modules/finance/src/recurring-sales.ts) on ludy_finance.recurring_sales_invoice and
// recurring_sales_invoice_run to surface recurring sales invoices due or overdue before
// VAT cutoff as strictly non-PII aggregate counts and canonical decimal.js totals.
// Zero customer names, zero buyer tax codes, zero invoice IDs, zero schedule IDs, zero line
// descriptions, zero auto-issue, and zero outbound sends.
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { orgBookCurrency } from './book-currency.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { evaluateRecurringSalesSummary } from './recurring-sales.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const DEFAULT_HORIZON_DAYS = 14;

export const RECURRING_SALES_DUE_BUCKET_KEYS = [
  'overdue',
  'failed_runs',
  'due_today',
  'upcoming',
] as const;
export type RecurringSalesDueBucketKey = (typeof RECURRING_SALES_DUE_BUCKET_KEYS)[number];

export interface FlowRecurringSalesDueCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly horizonDays: number;
  readonly currency: string;
  readonly bucket: RecurringSalesDueBucketKey;
  readonly matchingBuckets: readonly RecurringSalesDueBucketKey[];
  readonly activeScheduleCount: number;
  readonly pausedScheduleCount: number;
  readonly endedScheduleCount: number;
  readonly dueTodayCount: number;
  readonly dueWithinHorizonCount: number;
  readonly dueWithinHorizonTotal: string;
  readonly unissuedCount: number;
  readonly unissuedTotal: string;
  readonly overdueCount: number;
  readonly failedRunCount: number;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

// Compact UUID + urgency bucket + YYYY-MM run key (<= 52 chars, fitting sched:<flowId>:rs:<runKey> <= 98 <= 160 chars)
// with zero customer names, invoice IDs, schedule IDs, line descriptions, or monetary totals embedded.
export function compactRecurringSalesRunKey(
  legalEntityId: string,
  bucket: RecurringSalesDueBucketKey,
  periodYm: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodYm}`;
}

function classifyRecurringSalesBuckets(summary: {
  overdueUnissuedDraftCount: number;
  failedRunCount: number;
  dueTodayCount: number;
  dueWithinHorizonCount: number;
  unissuedDraftCount: number;
}): RecurringSalesDueBucketKey[] {
  const buckets: RecurringSalesDueBucketKey[] = [];
  if (summary.overdueUnissuedDraftCount > 0) buckets.push('overdue');
  if (summary.failedRunCount > 0) buckets.push('failed_runs');
  if (summary.dueTodayCount > 0) buckets.push('due_today');
  const hasFutureDue = summary.dueWithinHorizonCount > summary.dueTodayCount;
  const hasCurrentUnissued = summary.unissuedDraftCount > summary.overdueUnissuedDraftCount;
  if (hasFutureDue || hasCurrentUnissued) {
    buckets.push('upcoming');
  }
  return buckets;
}

const flowRecurringSalesDueCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  horizonDays: z.number().int().min(1).max(90).default(DEFAULT_HORIZON_DAYS),
  preferredBucket: z.enum(RECURRING_SALES_DUE_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityRecurringSalesDue(
  ctx: QueryContext,
  entity: string,
  params: {
    horizonDays: number;
    currency: string;
    preferredBucket: RecurringSalesDueBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowRecurringSalesDueCandidate | null> {
  const { horizonDays, currency, preferredBucket, excludedRunKeys } = params;
  const { summary, truncated } = await evaluateRecurringSalesSummary(ctx, entity, horizonDays);

  const buckets = classifyRecurringSalesBuckets(summary);
  if (buckets.length === 0) {
    return null;
  }

  const period = summary.asOfDate.slice(0, 7);
  // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
  // bucket to still be active in the authoritative DB summary so a stale trigger never runs
  // under one bucket's dedup key with another bucket's content.
  if (preferredBucket !== null) {
    if (!buckets.includes(preferredBucket)) {
      return null;
    }
    const preferredKey = compactRecurringSalesRunKey(entity, preferredBucket, period);
    if (excludedRunKeys.has(preferredKey)) {
      return null;
    }
    return {
      legalEntityId: entity,
      hasData: true,
      status: 'active',
      asOfDate: summary.asOfDate,
      period,
      horizonDays: summary.horizonDays,
      currency,
      bucket: preferredBucket,
      matchingBuckets: [preferredBucket],
      activeScheduleCount: summary.activeScheduleCount,
      pausedScheduleCount: summary.pausedScheduleCount,
      endedScheduleCount: summary.endedScheduleCount,
      dueTodayCount: summary.dueTodayCount,
      dueWithinHorizonCount: summary.dueWithinHorizonCount,
      dueWithinHorizonTotal: summary.dueWithinHorizonTotal,
      unissuedCount: summary.unissuedDraftCount,
      unissuedTotal: summary.unissuedDraftTotal,
      overdueCount: summary.overdueUnissuedDraftCount,
      failedRunCount: summary.failedRunCount,
      needsReview: true,
      truncated,
      runKey: preferredKey,
    };
  }

  const matchingBuckets = buckets.filter(
    (b) => !excludedRunKeys.has(compactRecurringSalesRunKey(entity, b, period)),
  );
  if (matchingBuckets.length === 0) {
    return null;
  }
  const bucket = matchingBuckets[0]!;
  const runKey = compactRecurringSalesRunKey(entity, bucket, period);

  // Strictly emit non-PII aggregate counts and canonical decimal.js totals.
  // Zero customer names, buyer tax codes, invoice IDs, schedule IDs, or line descriptions.
  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate: summary.asOfDate,
    period,
    horizonDays: summary.horizonDays,
    currency,
    bucket,
    matchingBuckets,
    activeScheduleCount: summary.activeScheduleCount,
    pausedScheduleCount: summary.pausedScheduleCount,
    endedScheduleCount: summary.endedScheduleCount,
    dueTodayCount: summary.dueTodayCount,
    dueWithinHorizonCount: summary.dueWithinHorizonCount,
    dueWithinHorizonTotal: summary.dueWithinHorizonTotal,
    unissuedCount: summary.unissuedDraftCount,
    unissuedTotal: summary.unissuedDraftTotal,
    overdueCount: summary.overdueUnissuedDraftCount,
    failedRunCount: summary.failedRunCount,
    needsReview: true,
    truncated,
    runKey,
  };
}

async function findFlowRecurringSalesDueCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowRecurringSalesDueCandidatesInput>,
): Promise<FlowRecurringSalesDueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const currency = await orgBookCurrency(ctx);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasScheduleRows } = await sql<{ has_schedules: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.recurring_sales_invoice rsi
        WHERE rsi.org_id = ${ctx.orgId}::uuid
          AND rsi.legal_entity_id = ${entity}::uuid
      ) AS has_schedules`.execute(ctx.trx);
    if (hasScheduleRows[0]?.has_schedules !== true) {
      return [];
    }
    const item = await evaluateEntityRecurringSalesDue(ctx, entity, {
      horizonDays: input.horizonDays,
      currency,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with recurring_sales_invoice rows in SQL BEFORE batch
  // limit (including paused/ended schedules that may still hold unissued drafts or recent failed runs),
  // and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowRecurringSalesDueCandidate[] = [];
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
          SELECT 1 FROM ludy_finance.recurring_sales_invoice rsi
          WHERE rsi.org_id = le.org_id
            AND rsi.legal_entity_id = le.id
        )
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityRecurringSalesDue(ctx, row.id, {
        horizonDays: input.horizonDays,
        currency,
        preferredBucket: input.preferredBucket ?? null,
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

export const financeFlowRecurringSalesDueCandidatesCommand = defineCommand({
  name: 'finance.flow.recurring_sales_due_candidates',
  input: flowRecurringSalesDueCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowRecurringSalesDueCandidates,
});

// Read-only system query counterpart to finance.flow.recurring_sales_due_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14104).
export const financeFlowRecurringSalesDueCandidatesQuery = defineQuery({
  name: 'finance.flow.recurring_sales_due_candidates_eval',
  input: flowRecurringSalesDueCandidatesInput,
  access: 'system',
  handler: findFlowRecurringSalesDueCandidates,
});

export const recurringSalesFlowCommands = [financeFlowRecurringSalesDueCandidatesCommand];
export const recurringSalesFlowQueries = [financeFlowRecurringSalesDueCandidatesQuery];
