// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 48-1 (#14297):
// finance.flow.fct_unassessed_candidates reuses loadFctPeriodReport (modules/finance/src/fct.ts)
// and FCT_LIABILITY_ACCOUNT (modules/finance/src/domain/fct.ts) to catch unassessed foreign-currency
// vendor invoices (SaaS, ads, cloud -> Circular 103/2014 Form 01/NTNN), draft fct_assessment counts,
// and missing fct_01_ntnn filing receipt status as strictly non-PII canonical decimal.js aggregates.
// Zero supplier names, zero tax codes, zero invoice numbers or IDs, zero free text,
// zero auto-posting, zero auto-filing, and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { FCT_LIABILITY_ACCOUNT } from './domain/fct.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { FCT_ASSESSMENT_LIMIT, FCT_CANDIDATE_LIMIT, loadFctPeriodReport } from './fct.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;

export const FCT_UNASSESSED_DUE_BUCKET_KEYS = [
  'unassessed',
  'draft_assessments',
  'missing_receipt',
] as const;
export type FctUnassessedDueBucketKey = (typeof FCT_UNASSESSED_DUE_BUCKET_KEYS)[number];

export interface FlowFctUnassessedDueCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly currency: string;
  readonly liabilityAccount: string;
  readonly bucket: FctUnassessedDueBucketKey;
  readonly matchingBuckets: readonly FctUnassessedDueBucketKey[];
  readonly unassessedCount: number;
  readonly unassessedTotalVnd: string;
  readonly draftCount: number;
  readonly postedCount: number;
  readonly voidedCount: number;
  readonly assessmentCount: number;
  readonly assessedBaseVnd: string;
  readonly citAmountVnd: string;
  readonly vatAmountVnd: string;
  readonly totalTaxVnd: string;
  readonly filingLifecycle: 'not_filed' | 'receipt_stored';
  readonly hasReceipt: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

// Compact UUID + urgency bucket + YYYY-MM run key (<= 58 chars, fitting sched:<flowId>:fct:<runKey> <= 105 <= 160 chars)
// with zero supplier names, tax codes, invoice numbers, invoice IDs, or monetary totals embedded.
export function compactFctUnassessedRunKey(
  legalEntityId: string,
  bucket: FctUnassessedDueBucketKey,
  periodYm: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodYm}`;
}

function classifyFctUnassessedBuckets(summary: {
  unassessedCount: number;
  draftCount: number;
  postedCount: number;
  filingLifecycle: 'not_filed' | 'receipt_stored';
}): FctUnassessedDueBucketKey[] {
  const buckets: FctUnassessedDueBucketKey[] = [];
  if (summary.unassessedCount > 0) buckets.push('unassessed');
  if (summary.draftCount > 0) buckets.push('draft_assessments');
  if (summary.postedCount > 0 && summary.filingLifecycle === 'not_filed') {
    buckets.push('missing_receipt');
  }
  return buckets;
}

const flowFctUnassessedCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  preferredBucket: z.enum(FCT_UNASSESSED_DUE_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityFctUnassessed(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    period: string;
    preferredBucket: FctUnassessedDueBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowFctUnassessedDueCandidate | null> {
  const { asOfDate, period, preferredBucket, excludedRunKeys } = params;
  const report = await loadFctPeriodReport(ctx, period, entity);

  const unassessedCount = report.candidates.length;
  const draftCount = report.totals.draftCount;
  const postedCount = report.totals.postedCount;
  const voidedCount = report.totals.voidedCount;
  const assessmentCount = report.totals.count;
  const filingLifecycle = report.filingLifecycle;

  const buckets = classifyFctUnassessedBuckets({
    unassessedCount,
    draftCount,
    postedCount,
    filingLifecycle,
  });
  if (buckets.length === 0) {
    return null;
  }

  let unassessedTotal = money(0);
  for (const doc of report.candidates) {
    unassessedTotal = unassessedTotal.plus(money(doc.totalVnd));
  }
  const truncated =
    report.assessments.length >= FCT_ASSESSMENT_LIMIT ||
    report.candidates.length >= FCT_CANDIDATE_LIMIT;

  const buildCandidate = (
    bucket: FctUnassessedDueBucketKey,
    matchingBuckets: readonly FctUnassessedDueBucketKey[],
    runKey: string,
  ): FlowFctUnassessedDueCandidate => ({
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate,
    period,
    currency: 'VND',
    liabilityAccount: FCT_LIABILITY_ACCOUNT,
    bucket,
    matchingBuckets,
    unassessedCount,
    unassessedTotalVnd: unassessedTotal.toFixed(0),
    draftCount,
    postedCount,
    voidedCount,
    assessmentCount,
    assessedBaseVnd: money(report.totals.baseVnd).toFixed(0),
    citAmountVnd: money(report.totals.citAmountVnd).toFixed(0),
    vatAmountVnd: money(report.totals.vatAmountVnd).toFixed(0),
    totalTaxVnd: money(report.totals.totalTaxVnd).toFixed(0),
    filingLifecycle,
    hasReceipt: filingLifecycle === 'receipt_stored',
    needsReview: true,
    truncated,
    runKey,
  });

  // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
  // bucket to still be active in the authoritative DB report so a stale trigger never runs
  // under one bucket's dedup key with another bucket's content.
  if (preferredBucket !== null) {
    if (!buckets.includes(preferredBucket)) {
      return null;
    }
    const preferredKey = compactFctUnassessedRunKey(entity, preferredBucket, period);
    if (excludedRunKeys.has(preferredKey.toLowerCase())) {
      return null;
    }
    return buildCandidate(preferredBucket, [preferredBucket], preferredKey);
  }

  const matchingBuckets = buckets.filter(
    (b) => !excludedRunKeys.has(compactFctUnassessedRunKey(entity, b, period).toLowerCase()),
  );
  if (matchingBuckets.length === 0) {
    return null;
  }
  const bucket = matchingBuckets[0]!;
  const runKey = compactFctUnassessedRunKey(entity, bucket, period);

  // Strictly emit non-PII aggregate counts and canonical decimal.js VND totals.
  // Zero supplier names, tax codes, invoice numbers/series, invoice IDs, or free text.
  return buildCandidate(bucket, matchingBuckets, runKey);
}

async function findFlowFctUnassessedCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowFctUnassessedCandidatesInput>,
): Promise<FlowFctUnassessedDueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const asOfDate = await databaseToday(ctx.trx);
  const periodBounds = vatPeriod(asOfDate.slice(0, 7));
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasFctRows } = await sql<{ has_fct: boolean }>`
      SELECT (
        EXISTS (
          SELECT 1
          FROM ludy_finance.purchase_document d
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.legal_entity_id = ${entity}::uuid
            AND d.direction = 'purchase'
            AND d.currency <> 'VND'
            AND d.invoice_date >= ${periodBounds.from}::date
            AND d.invoice_date <= ${periodBounds.to}::date
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.purchase_document_void v
              WHERE v.org_id = d.org_id AND v.document_id = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.fct_assessment fa
              WHERE fa.org_id = d.org_id
                AND fa.purchase_document_id = d.id
                AND fa.status <> 'voided'
            )
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_finance.fct_assessment a
          WHERE a.org_id = ${ctx.orgId}::uuid
            AND a.legal_entity_id = ${entity}::uuid
            AND a.period = ${periodBounds.period}
            AND a.status IN ('draft', 'posted')
        )
      ) AS has_fct`.execute(ctx.trx);
    if (hasFctRows[0]?.has_fct !== true) {
      return [];
    }
    const item = await evaluateEntityFctUnassessed(ctx, entity, {
      asOfDate,
      period: periodBounds.period,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero unassessed foreign-currency purchase docs and zero active FCT assessments immediately.
  const { rows: orgFctRows } = await sql<{ has_fct: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.direction = 'purchase'
          AND d.currency <> 'VND'
          AND d.invoice_date >= ${periodBounds.from}::date
          AND d.invoice_date <= ${periodBounds.to}::date
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.purchase_document_void v
            WHERE v.org_id = d.org_id AND v.document_id = d.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.fct_assessment fa
            WHERE fa.org_id = d.org_id
              AND fa.purchase_document_id = d.id
              AND fa.status <> 'voided'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_finance.fct_assessment a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.period = ${periodBounds.period}
          AND a.status IN ('draft', 'posted')
      )
    ) AS has_fct`.execute(ctx.trx);
  if (orgFctRows[0]?.has_fct !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with unassessed foreign purchase invoices or active
  // FCT assessments in SQL BEFORE batch limit, and keyset-paginate past 50 legal entities until
  // input.limit is filled.
  const results: FlowFctUnassessedDueCandidate[] = [];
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
        AND (
          EXISTS (
            SELECT 1
            FROM ludy_finance.purchase_document d
            WHERE d.org_id = le.org_id
              AND d.legal_entity_id = le.id
              AND d.direction = 'purchase'
              AND d.currency <> 'VND'
              AND d.invoice_date >= ${periodBounds.from}::date
              AND d.invoice_date <= ${periodBounds.to}::date
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.purchase_document_void v
                WHERE v.org_id = d.org_id AND v.document_id = d.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.fct_assessment fa
                WHERE fa.org_id = d.org_id
                  AND fa.purchase_document_id = d.id
                  AND fa.status <> 'voided'
              )
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_finance.fct_assessment a
            WHERE a.org_id = le.org_id
              AND a.legal_entity_id = le.id
              AND a.period = ${periodBounds.period}
              AND a.status IN ('draft', 'posted')
          )
        )
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityFctUnassessed(ctx, row.id, {
        asOfDate,
        period: periodBounds.period,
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

export const financeFlowFctUnassessedCandidatesCommand = defineCommand({
  name: 'finance.flow.fct_unassessed_candidates',
  input: flowFctUnassessedCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowFctUnassessedCandidates,
});

// Read-only system query counterpart to finance.flow.fct_unassessed_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14104).
export const financeFlowFctUnassessedCandidatesQuery = defineQuery({
  name: 'finance.flow.fct_unassessed_candidates_eval',
  input: flowFctUnassessedCandidatesInput,
  access: 'system',
  handler: findFlowFctUnassessedCandidates,
});

export const fctFlowCommands = [financeFlowFctUnassessedCandidatesCommand];
export const fctFlowQueries = [financeFlowFctUnassessedCandidatesQuery];
