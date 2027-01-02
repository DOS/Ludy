// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 52-5 (#14436):
// finance.flow.einvoice_notice_pending_eval reuses ludy_finance.einvoice_notice
// and existing indexes (einvoice_notice_entity_idx on (legal_entity_id, org_id),
// einvoice_notice_draft_idx on (org_id, draft_id), and einvoice_notice_mail_idx on
// (org_id, buyer_notice_mail_id) WHERE buyer_notice_mail_id IS NOT NULL) to detect
// issued VN sales e-invoice non-core error notices with pending buyer notification
// (buyer_notice_state = 'todo') or unfiled Form 04/SS-HDDT (form_state = 'todo').
// VN-only gating: returns [] immediately when ludy_kernel.tenant.localization_pack = 'global'
// (mirroring Pack #14 in modules/finance/src/vy-ly-dispatch.ts).
// Strictly emits non-PII aggregate counts by aging bucket, error field, and todo state only:
// zero correct_text, zero party/buyer names or addresses, zero tax codes, zero invoice numbers,
// zero draft/notice/mail/user UUIDs in outbound LLM context, zero auto-send to buyer,
// zero auto-filing, and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { orgLocale } from './book-currency.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

export const EINVOICE_NOTICE_PENDING_BUCKET_KEYS = [
  'pending_d8_plus',
  'pending_d4_7',
  'pending_d1_3',
] as const;
export type EinvoiceNoticePendingBucketKey = (typeof EINVOICE_NOTICE_PENDING_BUCKET_KEYS)[number];

export interface FlowEinvoiceNoticePendingEntry {
  readonly period: string;
  readonly bucket: EinvoiceNoticePendingBucketKey;
  readonly bucketNoticeCount: number;
  readonly pendingTotalCount: number;
  readonly buyerNoticeTodoCount: number;
  readonly buyerNoticeMailLinkedCount: number;
  readonly formTodoCount: number;
  readonly bothTodoCount: number;
  readonly fieldBuyerNameCount: number;
  readonly fieldBuyerAddressCount: number;
  readonly fieldAmountInWordsCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly maxDaysPending: number;
  readonly oldestCreatedDate: string;
  readonly runKey: string;
}

export interface FlowEinvoiceNoticePendingCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: EinvoiceNoticePendingBucketKey;
  readonly matchingBuckets: readonly EinvoiceNoticePendingBucketKey[];
  readonly matchingEntries: readonly FlowEinvoiceNoticePendingEntry[];
  readonly bucketNoticeCount: number;
  readonly pendingTotalCount: number;
  readonly buyerNoticeTodoCount: number;
  readonly buyerNoticeMailLinkedCount: number;
  readonly formTodoCount: number;
  readonly bothTodoCount: number;
  readonly fieldBuyerNameCount: number;
  readonly fieldBuyerAddressCount: number;
  readonly fieldAmountInWordsCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly maxDaysPending: number;
  readonly oldestCreatedDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface EinvoiceNoticeAggregateRow {
  pending_total_count: string;
  buyer_notice_todo_count: string;
  buyer_notice_mail_linked_count: string;
  form_todo_count: string;
  both_todo_count: string;
  field_buyer_name_count: string;
  field_buyer_address_count: string;
  field_amount_in_words_count: string;
  bucket_d1_3_count: string;
  bucket_d4_7_count: string;
  bucket_d8_plus_count: string;
  max_days_pending: number;
  oldest_created_date: string | null;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function parseSqlCount(raw: string | null | undefined): number {
  const n = Number.parseInt(String(raw ?? '0'), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

// Compact entity UUID + aging bucket + YYYY-MM period run key (<= 56 chars,
// fitting sched:<flowId>:einvnotice:<runKey> <= 110 <= 160 chars) with zero correct_text,
// party names, invoice numbers, mail IDs, or notice/draft UUIDs embedded.
// Same-bucket alerts dedup within a calendar month while escalations
// (pending_d1_3 -> pending_d4_7 -> pending_d8_plus) emit immediately.
export function compactEinvoiceNoticePendingRunKey(
  legalEntityId: string,
  bucket: EinvoiceNoticePendingBucketKey,
  periodKey: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}`;
}

function einvoiceNoticePendingEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND n.legal_entity_id = ${entityExpr}` : sql``;
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.einvoice_notice n
    WHERE n.org_id = ${orgExpr}
      ${entityClause}
      AND (n.buyer_notice_state = 'todo' OR n.form_state = 'todo')
      AND (${asOfDate}::date - (n.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) >= 1
  )`;
}

const flowEinvoiceNoticePendingInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(EINVOICE_NOTICE_PENDING_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityEinvoiceNoticePending(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    period: string;
    preferredBucket: EinvoiceNoticePendingBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowEinvoiceNoticePendingCandidate | null> {
  const { asOfDate, period, preferredBucket, excludedRunKeys } = params;

  // Aggregates strictly over pending e-invoice non-core error notices.
  // Never selects id, draft_id, correct_text, buyer_notice_mail_id, or created_by
  // (only checks buyer_notice_mail_id IS NOT NULL as a boolean for aggregate counting).
  // Filters on (org_id, legal_entity_id) aligned with einvoice_notice_entity_idx.
  const { rows } = await sql<EinvoiceNoticeAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS pending_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.buyer_notice_state = 'todo')::text AS buyer_notice_todo_count,
      pg_catalog.count(*) FILTER (
        WHERE sub.buyer_notice_state = 'todo' AND sub.has_buyer_mail
      )::text AS buyer_notice_mail_linked_count,
      pg_catalog.count(*) FILTER (WHERE sub.form_state = 'todo')::text AS form_todo_count,
      pg_catalog.count(*) FILTER (
        WHERE sub.buyer_notice_state = 'todo' AND sub.form_state = 'todo'
      )::text AS both_todo_count,
      pg_catalog.count(*) FILTER (WHERE sub.field = 'buyer_name')::text AS field_buyer_name_count,
      pg_catalog.count(*) FILTER (WHERE sub.field = 'buyer_address')::text AS field_buyer_address_count,
      pg_catalog.count(*) FILTER (WHERE sub.field = 'amount_in_words')::text AS field_amount_in_words_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_pending BETWEEN 1 AND 3)::text AS bucket_d1_3_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_pending BETWEEN 4 AND 7)::text AS bucket_d4_7_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_pending >= 8)::text AS bucket_d8_plus_count,
      COALESCE(pg_catalog.max(sub.days_pending), 0)::int AS max_days_pending,
      pg_catalog.min(sub.created_date)::text AS oldest_created_date
    FROM (
      SELECT
        n.field,
        n.buyer_notice_state,
        n.form_state,
        (n.buyer_notice_mail_id IS NOT NULL) AS has_buyer_mail,
        (n.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS created_date,
        GREATEST(
          0,
          (${asOfDate}::date - (n.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int
        ) AS days_pending
      FROM ludy_finance.einvoice_notice n
      WHERE n.org_id = ${ctx.orgId}::uuid
        AND n.legal_entity_id = ${entity}::uuid
        AND (n.buyer_notice_state = 'todo' OR n.form_state = 'todo')
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const pendingTotalCount = parseSqlCount(agg.pending_total_count);
  if (pendingTotalCount === 0 || !agg.oldest_created_date) return null;

  const buyerNoticeTodoCount = parseSqlCount(agg.buyer_notice_todo_count);
  const buyerNoticeMailLinkedCount = parseSqlCount(agg.buyer_notice_mail_linked_count);
  const formTodoCount = parseSqlCount(agg.form_todo_count);
  const bothTodoCount = parseSqlCount(agg.both_todo_count);
  const fieldBuyerNameCount = parseSqlCount(agg.field_buyer_name_count);
  const fieldBuyerAddressCount = parseSqlCount(agg.field_buyer_address_count);
  const fieldAmountInWordsCount = parseSqlCount(agg.field_amount_in_words_count);
  const bucketD1to3Count = parseSqlCount(agg.bucket_d1_3_count);
  const bucketD4to7Count = parseSqlCount(agg.bucket_d4_7_count);
  const bucketD8PlusCount = parseSqlCount(agg.bucket_d8_plus_count);
  const maxDaysPending = Number.isFinite(agg.max_days_pending)
    ? Math.max(0, Math.trunc(agg.max_days_pending))
    : 0;
  const oldestCreatedDate = agg.oldest_created_date;

  const bucketCounts = new Map<EinvoiceNoticePendingBucketKey, number>([
    ['pending_d8_plus', bucketD8PlusCount],
    ['pending_d4_7', bucketD4to7Count],
    ['pending_d1_3', bucketD1to3Count],
  ]);

  // Highest urgency first so 8+ day pending notices surface before lower buckets.
  const allActiveBuckets = EINVOICE_NOTICE_PENDING_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const buildEntry = (bucket: EinvoiceNoticePendingBucketKey): FlowEinvoiceNoticePendingEntry => ({
    period,
    bucket,
    bucketNoticeCount: bucketCounts.get(bucket) ?? 0,
    pendingTotalCount,
    buyerNoticeTodoCount,
    buyerNoticeMailLinkedCount,
    formTodoCount,
    bothTodoCount,
    fieldBuyerNameCount,
    fieldBuyerAddressCount,
    fieldAmountInWordsCount,
    bucketD1to3Count,
    bucketD4to7Count,
    bucketD8PlusCount,
    maxDaysPending,
    oldestCreatedDate,
    runKey: compactEinvoiceNoticePendingRunKey(entity, bucket, period),
  });

  // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
  // bucket to still be active in the authoritative DB query so a stale trigger never runs
  // under one bucket's dedup key with another bucket's content.
  if (preferredBucket !== null) {
    if (!allActiveBuckets.includes(preferredBucket)) {
      return null;
    }
    const preferredEntry = buildEntry(preferredBucket);
    if (excludedRunKeys.has(preferredEntry.runKey.toLowerCase())) {
      return null;
    }
    return {
      legalEntityId: entity,
      hasData: true,
      status: 'active',
      asOfDate,
      period,
      bucket: preferredEntry.bucket,
      matchingBuckets: [preferredEntry.bucket],
      matchingEntries: [preferredEntry],
      bucketNoticeCount: preferredEntry.bucketNoticeCount,
      pendingTotalCount: preferredEntry.pendingTotalCount,
      buyerNoticeTodoCount: preferredEntry.buyerNoticeTodoCount,
      buyerNoticeMailLinkedCount: preferredEntry.buyerNoticeMailLinkedCount,
      formTodoCount: preferredEntry.formTodoCount,
      bothTodoCount: preferredEntry.bothTodoCount,
      fieldBuyerNameCount: preferredEntry.fieldBuyerNameCount,
      fieldBuyerAddressCount: preferredEntry.fieldBuyerAddressCount,
      fieldAmountInWordsCount: preferredEntry.fieldAmountInWordsCount,
      bucketD1to3Count: preferredEntry.bucketD1to3Count,
      bucketD4to7Count: preferredEntry.bucketD4to7Count,
      bucketD8PlusCount: preferredEntry.bucketD8PlusCount,
      maxDaysPending: preferredEntry.maxDaysPending,
      oldestCreatedDate: preferredEntry.oldestCreatedDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) => !excludedRunKeys.has(compactEinvoiceNoticePendingRunKey(entity, b, period).toLowerCase()),
  );
  if (nonExcludedBuckets.length === 0) {
    return null;
  }

  const matchingEntries = nonExcludedBuckets.map((b) => buildEntry(b));
  const primary = matchingEntries[0]!;

  return {
    legalEntityId: entity,
    hasData: true,
    status: 'active',
    asOfDate,
    period,
    bucket: primary.bucket,
    matchingBuckets: nonExcludedBuckets,
    matchingEntries,
    bucketNoticeCount: primary.bucketNoticeCount,
    pendingTotalCount: primary.pendingTotalCount,
    buyerNoticeTodoCount: primary.buyerNoticeTodoCount,
    buyerNoticeMailLinkedCount: primary.buyerNoticeMailLinkedCount,
    formTodoCount: primary.formTodoCount,
    bothTodoCount: primary.bothTodoCount,
    fieldBuyerNameCount: primary.fieldBuyerNameCount,
    fieldBuyerAddressCount: primary.fieldBuyerAddressCount,
    fieldAmountInWordsCount: primary.fieldAmountInWordsCount,
    bucketD1to3Count: primary.bucketD1to3Count,
    bucketD4to7Count: primary.bucketD4to7Count,
    bucketD8PlusCount: primary.bucketD8PlusCount,
    maxDaysPending: primary.maxDaysPending,
    oldestCreatedDate: primary.oldestCreatedDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowEinvoiceNoticePendingCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowEinvoiceNoticePendingInput>,
): Promise<FlowEinvoiceNoticePendingCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  // VN-only gating: Form 04/SS-HDDT applies only to Vietnamese localization pack orgs
  // (mirroring Pack #14 in modules/finance/src/vy-ly-dispatch.ts).
  const locale = await orgLocale(ctx);
  if (locale.localizationPack === 'global') {
    return [];
  }

  const dbToday = await databaseToday(ctx.trx);
  const asOfDate = input.asOfDate ?? dbToday;
  const period = input.period ?? asOfDate.slice(0, 7);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_pending: boolean }>`
      SELECT ${einvoiceNoticePendingEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
      )} AS has_pending`.execute(ctx.trx);
    if (hasRows[0]?.has_pending !== true) {
      return [];
    }
    const item = await evaluateEntityEinvoiceNoticePending(ctx, entity, {
      asOfDate,
      period,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero aged pending e-invoice notices immediately.
  const { rows: orgRows } = await sql<{ has_pending: boolean }>`
    SELECT ${einvoiceNoticePendingEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
    )} AS has_pending`.execute(ctx.trx);
  if (orgRows[0]?.has_pending !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with aged pending notices in SQL
  // BEFORE batch limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowEinvoiceNoticePendingCandidate[] = [];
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
        AND ${einvoiceNoticePendingEntityExistsSql(
          sql`le.org_id`,
          sql`le.id`,
          asOfDate,
        )}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityEinvoiceNoticePending(ctx, row.id, {
        asOfDate,
        period,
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

// Read-only system query so scheduled sweeps and dispatch hydration never write nested
// R0 audit_event rows (#14104).
export const financeFlowEinvoiceNoticePendingQuery = defineQuery({
  name: 'finance.flow.einvoice_notice_pending_eval',
  input: flowEinvoiceNoticePendingInput,
  access: 'system',
  handler: findFlowEinvoiceNoticePendingCandidates,
});

export const einvoiceNoticePendingFlowQueries = [
  financeFlowEinvoiceNoticePendingQuery,
];
