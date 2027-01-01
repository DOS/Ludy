// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 49-1 (#14334):
// finance.flow.document_request_overdue_eval reuses ludy_finance.document_request,
// ludy_finance.document_request_item, and the existing partial indexes
// (document_request_open_due_date_idx, document_request_due_remind_idx,
// document_request_item_request_idx; see modules/finance/src/document-request.ts)
// to detect overdue bank-line-linked missing-document requests grouped by day-overdue
// escalation buckets (overdue_d8_plus, overdue_d4_7, overdue_d1_3).
// Strictly emits non-PII aggregate counts and bucket metadata only:
// zero recipient names, zero recipient emails, zero bank line descriptions/notes,
// zero link tokens, zero request/item/bank-line UUIDs in outbound LLM context,
// zero auto-send (finance.document_request.remind stays human-approved),
// and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

export const DOCUMENT_REQUEST_OVERDUE_BUCKET_KEYS = [
  'overdue_d8_plus',
  'overdue_d4_7',
  'overdue_d1_3',
] as const;
export type DocumentRequestOverdueBucketKey = (typeof DOCUMENT_REQUEST_OVERDUE_BUCKET_KEYS)[number];

export interface FlowDocumentRequestOverdueEntry {
  readonly period: string;
  readonly bucket: DocumentRequestOverdueBucketKey;
  readonly bucketRequestCount: number;
  readonly overdueRequestCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly openItemCount: number;
  readonly pendingItemCount: number;
  readonly receivedItemCount: number;
  readonly receivedPendingReviewCount: number;
  readonly reminderDueCount: number;
  readonly hasActiveLinkCount: number;
  readonly channelEmailCount: number;
  readonly channelLinkCount: number;
  readonly channelZaloCopyCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string;
  readonly runKey: string;
}

export interface FlowDocumentRequestOverdueCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: DocumentRequestOverdueBucketKey;
  readonly matchingBuckets: readonly DocumentRequestOverdueBucketKey[];
  readonly matchingEntries: readonly FlowDocumentRequestOverdueEntry[];
  readonly bucketRequestCount: number;
  readonly overdueRequestCount: number;
  readonly bucketD1to3Count: number;
  readonly bucketD4to7Count: number;
  readonly bucketD8PlusCount: number;
  readonly openItemCount: number;
  readonly pendingItemCount: number;
  readonly receivedItemCount: number;
  readonly receivedPendingReviewCount: number;
  readonly reminderDueCount: number;
  readonly hasActiveLinkCount: number;
  readonly channelEmailCount: number;
  readonly channelLinkCount: number;
  readonly channelZaloCopyCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface DocumentRequestAggregateRow {
  overdue_request_count: string;
  bucket_d1_3_count: string;
  bucket_d4_7_count: string;
  bucket_d8_plus_count: string;
  open_item_count: string;
  pending_item_count: string;
  received_item_count: string;
  received_pending_review_count: string;
  reminder_due_count: string;
  has_active_link_count: string;
  channel_email_count: string;
  channel_link_count: string;
  channel_zalo_copy_count: string;
  max_days_overdue: number;
  oldest_due_date: string | null;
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

// Compact entity UUID + day-overdue bucket + YYYY-MM period run key (<= 56 chars,
// fitting sched:<flowId>:docreq:<runKey> <= 106 <= 160 chars) with zero recipient names,
// emails, bank line notes, request IDs, or token hashes embedded.
// Same-bucket alerts dedup within a calendar month while escalations
// (overdue_d1_3 -> overdue_d4_7 -> overdue_d8_plus) emit immediately.
export function compactDocumentRequestOverdueRunKey(
  legalEntityId: string,
  bucket: DocumentRequestOverdueBucketKey,
  periodKey: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}`;
}

function documentRequestOverdueEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND r.legal_entity_id = ${entityExpr}` : sql``;
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.document_request r
    WHERE r.org_id = ${orgExpr}
      ${entityClause}
      AND r.status IN ('draft', 'sent', 'partially_received')
      AND r.due_date < ${asOfDate}::date
      AND EXISTS (
        SELECT 1
        FROM ludy_finance.document_request_item i
        WHERE i.org_id = r.org_id
          AND i.request_id = r.id
          AND i.legal_entity_id = r.legal_entity_id
          AND i.status IN ('pending', 'received')
      )
  )`;
}

const flowDocumentRequestOverdueInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(DOCUMENT_REQUEST_OVERDUE_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityDocumentRequestOverdue(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    period: string;
    preferredBucket: DocumentRequestOverdueBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowDocumentRequestOverdueCandidate | null> {
  const { asOfDate, period, preferredBucket, excludedRunKeys } = params;

  // Aggregates strictly over open overdue document requests with at least one open item.
  // Never selects recipient_name, recipient_email, note, bank_line.description, or link_token_hash.
  // Filters on (org_id, legal_entity_id, status, due_date) hitting document_request_open_due_date_idx
  // and also reports reminderDueCount aligned with document_request_due_remind_idx.
  const { rows } = await sql<DocumentRequestAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS overdue_request_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_overdue BETWEEN 1 AND 3)::text AS bucket_d1_3_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_overdue BETWEEN 4 AND 7)::text AS bucket_d4_7_count,
      pg_catalog.count(*) FILTER (WHERE sub.days_overdue >= 8)::text AS bucket_d8_plus_count,
      pg_catalog.coalesce(pg_catalog.sum(sub.open_item_count), 0)::text AS open_item_count,
      pg_catalog.coalesce(pg_catalog.sum(sub.pending_item_count), 0)::text AS pending_item_count,
      pg_catalog.coalesce(pg_catalog.sum(sub.received_item_count), 0)::text AS received_item_count,
      pg_catalog.count(*) FILTER (WHERE sub.has_received_pending_review)::text AS received_pending_review_count,
      pg_catalog.count(*) FILTER (WHERE sub.reminder_due)::text AS reminder_due_count,
      pg_catalog.count(*) FILTER (WHERE sub.has_active_link)::text AS has_active_link_count,
      pg_catalog.count(*) FILTER (WHERE sub.channel = 'email')::text AS channel_email_count,
      pg_catalog.count(*) FILTER (WHERE sub.channel = 'link')::text AS channel_link_count,
      pg_catalog.count(*) FILTER (WHERE sub.channel = 'zalo_copy')::text AS channel_zalo_copy_count,
      pg_catalog.coalesce(pg_catalog.max(sub.days_overdue), 0)::int AS max_days_overdue,
      pg_catalog.min(sub.due_date)::text AS oldest_due_date
    FROM (
      SELECT
        r.id,
        r.due_date,
        r.channel,
        (${asOfDate}::date - r.due_date)::int AS days_overdue,
        (r.next_remind_at IS NOT NULL AND r.next_remind_at <= pg_catalog.now()) AS reminder_due,
        (
          r.link_token_hash IS NOT NULL
          AND r.link_revoked_at IS NULL
          AND r.link_expires_at IS NOT NULL
          AND r.link_expires_at > pg_catalog.now()
        ) AS has_active_link,
        pg_catalog.count(i.id) AS open_item_count,
        pg_catalog.count(i.id) FILTER (WHERE i.status = 'pending') AS pending_item_count,
        pg_catalog.count(i.id) FILTER (WHERE i.status = 'received') AS received_item_count,
        (
          pg_catalog.cardinality(r.general_file_ids) > 0
          OR pg_catalog.bool_or(pg_catalog.cardinality(i.received_file_ids) > 0)
        ) AS has_received_pending_review
      FROM ludy_finance.document_request r
      JOIN ludy_finance.document_request_item i
        ON i.org_id = r.org_id
       AND i.request_id = r.id
       AND i.legal_entity_id = r.legal_entity_id
       AND i.status IN ('pending', 'received')
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${entity}::uuid
        AND r.status IN ('draft', 'sent', 'partially_received')
        AND r.due_date < ${asOfDate}::date
      GROUP BY
        r.id,
        r.due_date,
        r.channel,
        r.next_remind_at,
        r.link_token_hash,
        r.link_revoked_at,
        r.link_expires_at,
        r.general_file_ids
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const overdueRequestCount = parseSqlCount(agg.overdue_request_count);
  if (overdueRequestCount === 0 || !agg.oldest_due_date) return null;

  const bucketD1to3Count = parseSqlCount(agg.bucket_d1_3_count);
  const bucketD4to7Count = parseSqlCount(agg.bucket_d4_7_count);
  const bucketD8PlusCount = parseSqlCount(agg.bucket_d8_plus_count);
  const openItemCount = parseSqlCount(agg.open_item_count);
  const pendingItemCount = parseSqlCount(agg.pending_item_count);
  const receivedItemCount = parseSqlCount(agg.received_item_count);
  const receivedPendingReviewCount = parseSqlCount(agg.received_pending_review_count);
  const reminderDueCount = parseSqlCount(agg.reminder_due_count);
  const hasActiveLinkCount = parseSqlCount(agg.has_active_link_count);
  const channelEmailCount = parseSqlCount(agg.channel_email_count);
  const channelLinkCount = parseSqlCount(agg.channel_link_count);
  const channelZaloCopyCount = parseSqlCount(agg.channel_zalo_copy_count);
  const maxDaysOverdue = Number.isFinite(agg.max_days_overdue) ? Math.max(0, Math.trunc(agg.max_days_overdue)) : 0;
  const oldestDueDate = agg.oldest_due_date;

  const bucketCounts = new Map<DocumentRequestOverdueBucketKey, number>([
    ['overdue_d8_plus', bucketD8PlusCount],
    ['overdue_d4_7', bucketD4to7Count],
    ['overdue_d1_3', bucketD1to3Count],
  ]);

  // Highest urgency first so escalations surface before lower-urgency buckets.
  const allActiveBuckets = DOCUMENT_REQUEST_OVERDUE_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const buildEntry = (bucket: DocumentRequestOverdueBucketKey): FlowDocumentRequestOverdueEntry => ({
    period,
    bucket,
    bucketRequestCount: bucketCounts.get(bucket) ?? 0,
    overdueRequestCount,
    bucketD1to3Count,
    bucketD4to7Count,
    bucketD8PlusCount,
    openItemCount,
    pendingItemCount,
    receivedItemCount,
    receivedPendingReviewCount,
    reminderDueCount,
    hasActiveLinkCount,
    channelEmailCount,
    channelLinkCount,
    channelZaloCopyCount,
    maxDaysOverdue,
    oldestDueDate,
    runKey: compactDocumentRequestOverdueRunKey(entity, bucket, period),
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
      bucketRequestCount: preferredEntry.bucketRequestCount,
      overdueRequestCount: preferredEntry.overdueRequestCount,
      bucketD1to3Count: preferredEntry.bucketD1to3Count,
      bucketD4to7Count: preferredEntry.bucketD4to7Count,
      bucketD8PlusCount: preferredEntry.bucketD8PlusCount,
      openItemCount: preferredEntry.openItemCount,
      pendingItemCount: preferredEntry.pendingItemCount,
      receivedItemCount: preferredEntry.receivedItemCount,
      receivedPendingReviewCount: preferredEntry.receivedPendingReviewCount,
      reminderDueCount: preferredEntry.reminderDueCount,
      hasActiveLinkCount: preferredEntry.hasActiveLinkCount,
      channelEmailCount: preferredEntry.channelEmailCount,
      channelLinkCount: preferredEntry.channelLinkCount,
      channelZaloCopyCount: preferredEntry.channelZaloCopyCount,
      maxDaysOverdue: preferredEntry.maxDaysOverdue,
      oldestDueDate: preferredEntry.oldestDueDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) => !excludedRunKeys.has(compactDocumentRequestOverdueRunKey(entity, b, period).toLowerCase()),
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
    bucketRequestCount: primary.bucketRequestCount,
    overdueRequestCount: primary.overdueRequestCount,
    bucketD1to3Count: primary.bucketD1to3Count,
    bucketD4to7Count: primary.bucketD4to7Count,
    bucketD8PlusCount: primary.bucketD8PlusCount,
    openItemCount: primary.openItemCount,
    pendingItemCount: primary.pendingItemCount,
    receivedItemCount: primary.receivedItemCount,
    receivedPendingReviewCount: primary.receivedPendingReviewCount,
    reminderDueCount: primary.reminderDueCount,
    hasActiveLinkCount: primary.hasActiveLinkCount,
    channelEmailCount: primary.channelEmailCount,
    channelLinkCount: primary.channelLinkCount,
    channelZaloCopyCount: primary.channelZaloCopyCount,
    maxDaysOverdue: primary.maxDaysOverdue,
    oldestDueDate: primary.oldestDueDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowDocumentRequestOverdueCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowDocumentRequestOverdueInput>,
): Promise<FlowDocumentRequestOverdueCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const asOfDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  const period = input.period ?? asOfDate.slice(0, 7);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_overdue: boolean }>`
      SELECT ${documentRequestOverdueEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
      )} AS has_overdue`.execute(ctx.trx);
    if (hasRows[0]?.has_overdue !== true) {
      return [];
    }
    const item = await evaluateEntityDocumentRequestOverdue(ctx, entity, {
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

  // Skip orgs with zero open overdue document requests immediately.
  const { rows: orgRows } = await sql<{ has_overdue: boolean }>`
    SELECT ${documentRequestOverdueEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
    )} AS has_overdue`.execute(ctx.trx);
  if (orgRows[0]?.has_overdue !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with overdue document requests in SQL BEFORE
  // batch limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowDocumentRequestOverdueCandidate[] = [];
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
        AND ${documentRequestOverdueEntityExistsSql(sql`le.org_id`, sql`le.id`, asOfDate)}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityDocumentRequestOverdue(ctx, row.id, {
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
export const financeFlowDocumentRequestOverdueQuery = defineQuery({
  name: 'finance.flow.document_request_overdue_eval',
  input: flowDocumentRequestOverdueInput,
  access: 'system',
  handler: findFlowDocumentRequestOverdueCandidates,
});

export const documentRequestOverdueFlowQueries = [financeFlowDocumentRequestOverdueQuery];
