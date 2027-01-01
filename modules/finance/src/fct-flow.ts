// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 48-1 (#14297):
// finance.flow.fct_unassessed_candidates reuses loadFctPeriodReport (modules/finance/src/fct.ts)
// and FCT_LIABILITY_ACCOUNT (modules/finance/src/domain/fct.ts) to catch unassessed foreign-currency
// vendor invoices (SaaS, ads, cloud -> Circular 103/2014 Form 01/NTNN), draft fct_assessment counts
// (monthly and quarterly), and missing fct_01_ntnn filing receipt status for closed periods as
// strictly non-PII canonical decimal.js aggregates.
// Zero supplier names, zero tax codes, zero invoice numbers or IDs, zero free text,
// zero auto-posting, zero auto-filing, and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId, zVatPeriod } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { orgLocale } from './book-currency.ts';
import { FCT_LIABILITY_ACCOUNT } from './domain/fct.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { FCT_ASSESSMENT_LIMIT, FCT_CANDIDATE_LIMIT, loadFctPeriodReport } from './fct.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const FCT_UNASSESSED_DUE_BUCKET_KEYS = [
  'unassessed',
  'draft_assessments',
  'missing_receipt',
] as const;
export type FctUnassessedDueBucketKey = (typeof FCT_UNASSESSED_DUE_BUCKET_KEYS)[number];

export interface FlowFctUnassessedDueEntry {
  readonly period: string;
  readonly bucket: FctUnassessedDueBucketKey;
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
  readonly truncated: boolean;
  readonly runKey: string;
}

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
  readonly matchingEntries: readonly FlowFctUnassessedDueEntry[];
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

interface TargetPeriodSpec {
  readonly period: string;
  readonly isClosed: boolean;
  readonly isQuarter: boolean;
}

interface TargetPeriods {
  readonly orderedPeriods: readonly TargetPeriodSpec[];
  readonly allPeriods: readonly string[];
  readonly closedPeriods: readonly string[];
  readonly minMonthlyFrom: string;
  readonly maxMonthlyTo: string;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function previousMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${String(m - 1).padStart(2, '0')}`;
}

function quarterOfMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  return `${y}-Q${Math.ceil(m / 3)}`;
}

function previousQuarterKey(quarter: string): string {
  const [yStr, qStr] = quarter.split('-Q') as [string, string];
  const y = Number(yStr);
  const q = Number(qStr);
  return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
}

function resolveFctTargetPeriods(asOfDate: string): TargetPeriods {
  const currentMonth = asOfDate.slice(0, 7);
  const previousMonth = previousMonthYm(currentMonth);
  const currentQuarter = quarterOfMonthYm(currentMonth);
  const previousQuarter = previousQuarterKey(currentQuarter);
  // Monthly FCT 01/NTNN filing is due on the 20th of the following month, so evaluate the
  // previous closed month first (including missing_receipt), then the open current month
  // (unassessed + draft_assessments only), then previous closed quarter and current open quarter
  // (draft_assessments / missing_receipt only, avoiding double-counting monthly foreign invoices).
  const orderedPeriods: TargetPeriodSpec[] = [
    { period: previousMonth, isClosed: true, isQuarter: false },
    { period: currentMonth, isClosed: false, isQuarter: false },
    { period: previousQuarter, isClosed: true, isQuarter: true },
    { period: currentQuarter, isClosed: false, isQuarter: true },
  ];
  const prevBounds = vatPeriod(previousMonth);
  const currBounds = vatPeriod(currentMonth);
  return {
    orderedPeriods,
    allPeriods: orderedPeriods.map((p) => p.period),
    closedPeriods: orderedPeriods.filter((p) => p.isClosed).map((p) => p.period),
    minMonthlyFrom: prevBounds.from,
    maxMonthlyTo: currBounds.to,
  };
}

// Compact UUID + urgency bucket + YYYY-MM or YYYY-Qn + open|closed phase run key (<= 65 chars,
// fitting sched:<flowId>:fct:<runKey> <= 112 <= 160 chars) with zero supplier names, tax codes,
// invoice numbers, invoice IDs, or monetary totals embedded.
// Including the phase ensures an early open-period alert never suppresses the closed-period
// deadline reminder when the month or quarter closes.
export function compactFctUnassessedRunKey(
  legalEntityId: string,
  bucket: FctUnassessedDueBucketKey,
  periodKey: string,
  phase: 'open' | 'closed' = 'closed',
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}:${phase}`;
}

function classifyFctUnassessedBuckets(summary: {
  unassessedCount: number;
  draftCount: number;
  postedCount: number;
  filingLifecycle: 'not_filed' | 'receipt_stored';
  isClosedPeriod: boolean;
  isQuarter: boolean;
}): FctUnassessedDueBucketKey[] {
  const buckets: FctUnassessedDueBucketKey[] = [];
  if (!summary.isQuarter && summary.unassessedCount > 0) {
    buckets.push('unassessed');
  }
  if (summary.draftCount > 0) {
    buckets.push('draft_assessments');
  }
  if (summary.isClosedPeriod && summary.postedCount > 0 && summary.filingLifecycle === 'not_filed') {
    buckets.push('missing_receipt');
  }
  return buckets;
}

function fctEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  targets: TargetPeriods,
): RawBuilder<unknown> {
  const docEntityClause = entityExpr ? sql`AND d.legal_entity_id = ${entityExpr}` : sql``;
  const assessEntityClause = entityExpr ? sql`AND a.legal_entity_id = ${entityExpr}` : sql``;
  return sql`(
    EXISTS (
      SELECT 1
      FROM ludy_finance.purchase_document d
      WHERE d.org_id = ${orgExpr}
        ${docEntityClause}
        AND d.direction = 'purchase'
        AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND'
        AND d.invoice_date >= ${targets.minMonthlyFrom}::date
        AND d.invoice_date <= ${targets.maxMonthlyTo}::date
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
      WHERE a.org_id = ${orgExpr}
        ${assessEntityClause}
        AND a.period = ANY(${sql.val([...targets.allPeriods])}::text[])
        AND (
          a.status = 'draft'
          OR (
            a.status = 'posted'
            AND a.period = ANY(${sql.val([...targets.closedPeriods])}::text[])
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_finance.tax_filing_receipt r
              WHERE r.org_id = a.org_id
                AND r.legal_entity_id = a.legal_entity_id
                AND r.period = a.period
                AND r.return_kind = 'fct_01_ntnn'
            )
          )
        )
    )
  )`;
}

const flowFctUnassessedCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: zVatPeriod.optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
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
    targetPeriods: readonly TargetPeriodSpec[];
    preferredBucket: FctUnassessedDueBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowFctUnassessedDueCandidate | null> {
  const { asOfDate, targetPeriods, preferredBucket, excludedRunKeys } = params;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOfDate);
  if (regime !== 'tt133' && regime !== 'tt99') {
    return null;
  }
  const matchingEntries: FlowFctUnassessedDueEntry[] = [];
  let primaryBuckets: FctUnassessedDueBucketKey[] | null = null;
  let primaryPeriod: string | null = null;

  for (const spec of targetPeriods) {
    const report = await loadFctPeriodReport(ctx, spec.period, entity);
    let unassessedCount = spec.isQuarter ? 0 : report.candidates.length;
    let unassessedTotal = money(0);
    let draftCount = report.totals.draftCount;
    let postedCount = report.totals.postedCount;
    let voidedCount = report.totals.voidedCount;
    let assessmentCount = report.totals.count;
    let assessedBase = money(report.totals.baseVnd);
    let citAmount = money(report.totals.citAmountVnd);
    let vatAmount = money(report.totals.vatAmountVnd);
    let totalTax = money(report.totals.totalTaxVnd);
    const filingLifecycle = report.filingLifecycle;

    // When a period exceeds FCT_CANDIDATE_LIMIT (200), compute exact unassessed candidate count
    // and VND total directly in SQL so conditions like fct.unassessedCount > 200 and monetary
    // totals never truncate.
    if (!spec.isQuarter) {
      if (report.candidates.length >= FCT_CANDIDATE_LIMIT) {
        const bounds = vatPeriod(spec.period);
        const { rows: candRows } = await sql<{
          candidate_count: string;
          candidate_total_vnd: string;
        }>`
          SELECT
            pg_catalog.count(*)::text AS candidate_count,
            pg_catalog.coalesce(pg_catalog.sum(d.total), 0)::text AS candidate_total_vnd
          FROM ludy_finance.purchase_document d
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.legal_entity_id = ${entity}::uuid
            AND d.direction = 'purchase'
            AND pg_catalog.upper(pg_catalog.btrim(d.currency)) <> 'VND'
            AND d.invoice_date >= ${bounds.from}::date
            AND d.invoice_date <= ${bounds.to}::date
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.purchase_document_void v
              WHERE v.org_id = d.org_id AND v.document_id = d.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.fct_assessment fa
              WHERE fa.org_id = d.org_id
                AND fa.purchase_document_id = d.id
                AND fa.status <> 'voided'
            )`.execute(ctx.trx);
        const cand = candRows[0];
        if (cand) {
          unassessedCount = Number(cand.candidate_count);
          unassessedTotal = money(cand.candidate_total_vnd);
        }
      } else {
        for (const doc of report.candidates) {
          unassessedTotal = unassessedTotal.plus(money(doc.totalVnd));
        }
      }
    }

    // When a period exceeds FCT_ASSESSMENT_LIMIT (500), compute exact status counts and monetary
    // totals directly in SQL (as decimal strings via decimal.js) so older rows beyond the report
    // cap never get dropped from bucket classification or totals.
    if (report.assessments.length >= FCT_ASSESSMENT_LIMIT) {
      const { rows: countRows } = await sql<{
        draft_count: string;
        posted_count: string;
        voided_count: string;
        base_vnd: string;
        cit_amount_vnd: string;
        vat_amount_vnd: string;
      }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE a.status = 'draft')::text AS draft_count,
          pg_catalog.count(*) FILTER (WHERE a.status = 'posted')::text AS posted_count,
          pg_catalog.count(*) FILTER (WHERE a.status = 'voided')::text AS voided_count,
          pg_catalog.coalesce(pg_catalog.sum(a.base_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text AS base_vnd,
          pg_catalog.coalesce(pg_catalog.sum(a.cit_amount_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text AS cit_amount_vnd,
          pg_catalog.coalesce(pg_catalog.sum(a.vat_amount_vnd) FILTER (WHERE a.status <> 'voided'), 0)::text AS vat_amount_vnd
        FROM ludy_finance.fct_assessment a
        WHERE a.org_id = ${ctx.orgId}::uuid
          AND a.legal_entity_id = ${entity}::uuid
          AND a.period = ${spec.period}`.execute(ctx.trx);
      const counts = countRows[0];
      if (counts) {
        draftCount = Number(counts.draft_count);
        postedCount = Number(counts.posted_count);
        voidedCount = Number(counts.voided_count);
        assessmentCount = draftCount + postedCount;
        assessedBase = money(counts.base_vnd);
        citAmount = money(counts.cit_amount_vnd);
        vatAmount = money(counts.vat_amount_vnd);
        totalTax = citAmount.plus(vatAmount);
      }
    }

    const buckets = classifyFctUnassessedBuckets({
      unassessedCount,
      draftCount,
      postedCount,
      filingLifecycle,
      isClosedPeriod: spec.isClosed,
      isQuarter: spec.isQuarter,
    });
    if (buckets.length === 0) {
      continue;
    }

    const truncated =
      report.assessments.length >= FCT_ASSESSMENT_LIMIT ||
      (!spec.isQuarter && report.candidates.length >= FCT_CANDIDATE_LIMIT);

    // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
    // bucket to still be active in the authoritative DB report so a stale trigger never runs
    // under one bucket's dedup key with another bucket's content.
    if (preferredBucket !== null) {
      if (!buckets.includes(preferredBucket)) {
        continue;
      }
      const phase: 'open' | 'closed' = spec.isClosed ? 'closed' : 'open';
      const preferredKey = compactFctUnassessedRunKey(entity, preferredBucket, spec.period, phase);
      if (excludedRunKeys.has(preferredKey.toLowerCase())) {
        continue;
      }
      const entry: FlowFctUnassessedDueEntry = {
        period: spec.period,
        bucket: preferredBucket,
        unassessedCount,
        unassessedTotalVnd: unassessedTotal.toFixed(0),
        draftCount,
        postedCount,
        voidedCount,
        assessmentCount,
        assessedBaseVnd: assessedBase.toFixed(0),
        citAmountVnd: citAmount.toFixed(0),
        vatAmountVnd: vatAmount.toFixed(0),
        totalTaxVnd: totalTax.toFixed(0),
        filingLifecycle,
        hasReceipt: filingLifecycle === 'receipt_stored',
        truncated,
        runKey: preferredKey,
      };
      return {
        legalEntityId: entity,
        hasData: true,
        status: 'active',
        asOfDate,
        period: entry.period,
        currency: 'VND',
        liabilityAccount: FCT_LIABILITY_ACCOUNT,
        bucket: entry.bucket,
        matchingBuckets: [entry.bucket],
        matchingEntries: [entry],
        unassessedCount: entry.unassessedCount,
        unassessedTotalVnd: entry.unassessedTotalVnd,
        draftCount: entry.draftCount,
        postedCount: entry.postedCount,
        voidedCount: entry.voidedCount,
        assessmentCount: entry.assessmentCount,
        assessedBaseVnd: entry.assessedBaseVnd,
        citAmountVnd: entry.citAmountVnd,
        vatAmountVnd: entry.vatAmountVnd,
        totalTaxVnd: entry.totalTaxVnd,
        filingLifecycle: entry.filingLifecycle,
        hasReceipt: entry.hasReceipt,
        needsReview: true,
        truncated: entry.truncated,
        runKey: entry.runKey,
      };
    }

    const phase: 'open' | 'closed' = spec.isClosed ? 'closed' : 'open';
    const activeBuckets = buckets.filter(
      (b) =>
        !excludedRunKeys.has(compactFctUnassessedRunKey(entity, b, spec.period, phase).toLowerCase()),
    );
    if (activeBuckets.length === 0) {
      continue;
    }

    if (primaryPeriod === null) {
      primaryPeriod = spec.period;
      primaryBuckets = activeBuckets;
    }

    for (const bucket of activeBuckets) {
      matchingEntries.push({
        period: spec.period,
        bucket,
        unassessedCount,
        unassessedTotalVnd: unassessedTotal.toFixed(0),
        draftCount,
        postedCount,
        voidedCount,
        assessmentCount,
        assessedBaseVnd: assessedBase.toFixed(0),
        citAmountVnd: citAmount.toFixed(0),
        vatAmountVnd: vatAmount.toFixed(0),
        totalTaxVnd: totalTax.toFixed(0),
        filingLifecycle,
        hasReceipt: filingLifecycle === 'receipt_stored',
        truncated,
        runKey: compactFctUnassessedRunKey(entity, bucket, spec.period, phase),
      });
    }
  }

  if (matchingEntries.length === 0 || primaryBuckets === null) {
    return null;
  }

  const primary = matchingEntries[0]!;
  // Strictly emit non-PII aggregate counts and canonical decimal.js VND totals.
  // Zero supplier names, tax codes, invoice numbers/series, invoice IDs, or free text.
  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate,
    period: primary.period,
    currency: 'VND',
    liabilityAccount: FCT_LIABILITY_ACCOUNT,
    bucket: primary.bucket,
    matchingBuckets: primaryBuckets,
    matchingEntries,
    unassessedCount: primary.unassessedCount,
    unassessedTotalVnd: primary.unassessedTotalVnd,
    draftCount: primary.draftCount,
    postedCount: primary.postedCount,
    voidedCount: primary.voidedCount,
    assessmentCount: primary.assessmentCount,
    assessedBaseVnd: primary.assessedBaseVnd,
    citAmountVnd: primary.citAmountVnd,
    vatAmountVnd: primary.vatAmountVnd,
    totalTaxVnd: primary.totalTaxVnd,
    filingLifecycle: primary.filingLifecycle,
    hasReceipt: primary.hasReceipt,
    needsReview: true,
    truncated: primary.truncated,
    runKey: primary.runKey,
  };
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

  // FCT (Circular 103/2014 Form 01/NTNN) applies only to VN/VND tenants on TT133/TT99 books.
  const locale = await orgLocale(ctx);
  if (locale.localizationPack !== 'vn' || locale.baseCurrency.trim().toUpperCase() !== 'VND') {
    return [];
  }

  const asOfDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  const targets = resolveFctTargetPeriods(asOfDate);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    if (input.period) {
      const bounds = vatPeriod(input.period);
      const spec: TargetPeriodSpec = {
        period: bounds.period,
        isClosed: bounds.to < asOfDate,
        isQuarter: bounds.kind === 'quarter',
      };
      const item = await evaluateEntityFctUnassessed(ctx, entity, {
        asOfDate,
        targetPeriods: [spec],
        preferredBucket: input.preferredBucket ?? null,
        excludedRunKeys,
      });
      return item ? [item] : [];
    }
    const { rows: hasFctRows } = await sql<{ has_fct: boolean }>`
      SELECT ${fctEntityExistsSql(sql`${ctx.orgId}::uuid`, sql`${entity}::uuid`, targets)} AS has_fct`.execute(
      ctx.trx,
    );
    if (hasFctRows[0]?.has_fct !== true) {
      return [];
    }
    const item = await evaluateEntityFctUnassessed(ctx, entity, {
      asOfDate,
      targetPeriods: targets.orderedPeriods,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero actionable FCT items across target periods immediately.
  const { rows: orgFctRows } = await sql<{ has_fct: boolean }>`
    SELECT ${fctEntityExistsSql(sql`${ctx.orgId}::uuid`, null, targets)} AS has_fct`.execute(
    ctx.trx,
  );
  if (orgFctRows[0]?.has_fct !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with actionable FCT items in SQL BEFORE batch
  // limit, and keyset-paginate past 50 legal entities until input.limit is filled.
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
        AND ${fctEntityExistsSql(sql`le.org_id`, sql`le.id`, targets)}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityFctUnassessed(ctx, row.id, {
        asOfDate,
        targetPeriods: targets.orderedPeriods,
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
