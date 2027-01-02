// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 53-1 (#14457):
// finance.flow.einvoice_draft_health_eval reuses ludy_finance.einvoice_draft
// (existing entity indexes used by these predicates: einvoice_draft_entity_idx on (legal_entity_id, org_id)
// and einvoice_draft_entity_date_id_idx on (org_id, legal_entity_id, invoice_date DESC, id DESC);
// other partial indexes on this table (einvoice_draft_check_idx and einvoice_draft_eod_pending_idx)
// cover next_check_at / EOD worker sweeps rather than this health scan)
// to detect VN sales e-invoice drafts needing human attention before tax-compliance misses:
//   - failed_or_rejected: state IN ('failed', 'rejected') OR (state = 'draft' AND error_code IS NOT NULL)
//     (matching releaseDraft() reset behavior in modules/finance/src/einvoice-job.ts)
//   - stuck_submitting_or_pending: state IN ('submitting', 'pending') past 30 minutes from submitted_at
//     (well above IN_FLIGHT_SECONDS = 150 and matching the max nextCheckDelaySeconds cap of 30 minutes)
//   - issued_missing_files: state = 'issued' AND signed_file_id IS NULL past 6 hours from issued_at
//     (matching filesPending in modules/finance/src/einvoice-job.ts and the first FILES_RETRY_STEPS tier;
//     pdf: null is a legitimate provider response with no PDF refetch path once signed_file_id is stored,
//     so missingPdfCount is reported as informational context on triggered rows only)
// VN-only gating: returns [] immediately when ludy_kernel.tenant.localization_pack = 'global'
// (matching einvoice-issue.ts and einvoice-notice-flow.ts).
// Strictly emits non-PII aggregate counts by escalation bucket and state only:
// zero buyer tax codes, names, addresses, emails, identities, nationalities, amounts,
// issued numbers, authority codes, provider refs, error codes/messages, late reasons,
// or draft/series/party/file/connection/user UUIDs in outbound LLM context,
// zero auto-issue, zero auto-retry, and zero nested R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { orgLocale } from './book-currency.ts';
import { IN_FLIGHT_SECONDS, STATUS_DEADLINE_HOURS } from './domain/einvoice-job.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

// Keep SQL thresholds coupled to domain/einvoice-job.ts constants
// (IN_FLIGHT_SECONDS = 150, STATUS_DEADLINE_HOURS = 24, max check delay 30 min,
// first FILES_RETRY_STEPS window 6 hours).
export const EINVOICE_DRAFT_STUCK_MINUTES = 30;
export const EINVOICE_DRAFT_MISSING_FILES_HOURS = 6;
if (IN_FLIGHT_SECONDS !== 150) {
  throw new Error('Expected IN_FLIGHT_SECONDS to equal 150 seconds');
}
if (STATUS_DEADLINE_HOURS !== 24) {
  throw new Error('Expected STATUS_DEADLINE_HOURS to equal 24 hours');
}
if (EINVOICE_DRAFT_STUCK_MINUTES !== 30) {
  throw new Error('Expected EINVOICE_DRAFT_STUCK_MINUTES to equal 30 minutes');
}
if (EINVOICE_DRAFT_MISSING_FILES_HOURS !== 6) {
  throw new Error('Expected EINVOICE_DRAFT_MISSING_FILES_HOURS to equal 6 hours');
}

export const EINVOICE_DRAFT_HEALTH_BUCKET_KEYS = [
  'failed_or_rejected',
  'stuck_submitting_or_pending',
  'issued_missing_files',
] as const;
export type EinvoiceDraftHealthBucketKey = (typeof EINVOICE_DRAFT_HEALTH_BUCKET_KEYS)[number];

export interface FlowEinvoiceDraftHealthEntry {
  readonly period: string;
  readonly bucket: EinvoiceDraftHealthBucketKey;
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly failedOrRejectedCount: number;
  readonly failedCount: number;
  readonly rejectedCount: number;
  readonly releasedWithErrorCount: number;
  readonly stuckSubmittingOrPendingCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckPendingCount: number;
  readonly issuedMissingFilesCount: number;
  readonly missingXmlCount: number;
  readonly missingPdfCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly runKey: string;
}

export interface FlowEinvoiceDraftHealthCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: EinvoiceDraftHealthBucketKey;
  readonly matchingBuckets: readonly EinvoiceDraftHealthBucketKey[];
  readonly matchingEntries: readonly FlowEinvoiceDraftHealthEntry[];
  readonly bucketDraftCount: number;
  readonly attentionTotalCount: number;
  readonly failedOrRejectedCount: number;
  readonly failedCount: number;
  readonly rejectedCount: number;
  readonly releasedWithErrorCount: number;
  readonly stuckSubmittingOrPendingCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckPendingCount: number;
  readonly issuedMissingFilesCount: number;
  readonly missingXmlCount: number;
  readonly missingPdfCount: number;
  readonly maxDaysPending: number;
  readonly oldestPendingDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface EinvoiceDraftHealthAggregateRow {
  attention_total_count: string;
  failed_count: string;
  rejected_count: string;
  released_with_error_count: string;
  stuck_submitting_count: string;
  stuck_pending_count: string;
  issued_missing_files_count: string;
  missing_xml_count: string;
  missing_pdf_count: string;
  max_days_pending: number;
  oldest_pending_date: string | null;
  failed_or_rejected_fp: string;
  stuck_submitting_or_pending_fp: string;
  issued_missing_files_fp: string;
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

// Compact entity UUID + escalation bucket + YYYY-MM period + 12-hex bucket set fingerprint
// run key (<= 81 chars, fitting sched:<flowId>:einvdraft:<runKey> <= 134 <= 160 chars) with zero tax codes,
// buyer names/emails, amounts, error codes, or raw draft/series/file UUIDs embedded.
// The SQL fingerprint hashes (org_id, ordered list of id:idempotency_key) per bucket:
//   - A brand-new failure/rejection on the SAME calendar day changes the set -> alerts immediately
//     (so a permanently failed STATUS_UNKNOWN draft never silences later failures in the same day or month).
//   - A draft that is fixed, re-issued, and fails again rotates idempotency_key -> alerts immediately.
//   - A middle-member swap with unchanged count/min/max changes the full-set hash -> alerts immediately.
//   - Editing a released draft updates updated_at without changing id or idempotency_key -> zero duplicate alert.
//   - Trade-off (no schema migration): partially clearing a backlog ({A,B,C} -> {B,C}) produces a new
//     full-set hash and emits an updated snapshot for the remaining rows; per-member tracking can be
//     added as a follow-up if needed.
//   - Escalations (issued_missing_files -> stuck_submitting_or_pending -> failed_or_rejected) emit immediately.
export function compactEinvoiceDraftHealthRunKey(
  legalEntityId: string,
  bucket: EinvoiceDraftHealthBucketKey,
  periodKey: string,
  bucketFingerprint: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}:${bucketFingerprint}`;
}

// When asOfDate is no longer today (e.g. a sweep ran at 23:59 VN time and dispatch/preflight
// runs at 00:01 the next morning), evaluate against the end of asOfDate capped at now() so
// rows that crossed the threshold during asOfDate remain visible instead of being dropped.
function cutoffBaseSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  if (useLiveCutoff) {
    return sql`pg_catalog.now()`;
  }
  return sql`LEAST(pg_catalog.now(), ((${asOfDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))`;
}

function stuckSubmittingOrPendingSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`d.submitted_at < (${base} - interval '30 minutes')`;
}

function issuedMissingFilesSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  return sql`d.issued_at < (${base} - interval '6 hours')`;
}

function einvoiceDraftHealthWhereSql(
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const stuckCond = stuckSubmittingOrPendingSql(asOfDate, useLiveCutoff);
  const missingFilesCond = issuedMissingFilesSql(asOfDate, useLiveCutoff);
  return sql`(
    d.state IN ('failed', 'rejected')
    OR (d.state = 'draft' AND d.error_code IS NOT NULL)
    OR (d.state IN ('submitting', 'pending') AND ${stuckCond})
    OR (d.state = 'issued' AND d.signed_file_id IS NULL AND ${missingFilesCond})
  )`;
}

function einvoiceDraftHealthEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND d.legal_entity_id = ${entityExpr}` : sql``;
  const whereClause = einvoiceDraftHealthWhereSql(asOfDate, useLiveCutoff);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.einvoice_draft d
    WHERE d.org_id = ${orgExpr}
      ${entityClause}
      AND ${whereClause}
  )`;
}

const flowEinvoiceDraftHealthInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(EINVOICE_DRAFT_HEALTH_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityEinvoiceDraftHealth(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    useLiveCutoff: boolean;
    period: string;
    preferredBucket: EinvoiceDraftHealthBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowEinvoiceDraftHealthCandidate | null> {
  const { asOfDate, useLiveCutoff, period, preferredBucket, excludedRunKeys } = params;
  const whereClause = einvoiceDraftHealthWhereSql(asOfDate, useLiveCutoff);

  // Aggregates strictly over sales e-invoice drafts needing human attention.
  // Never returns id, series_id, buyer_party_id, buyer_tax_code, buyer_name, buyer_address,
  // buyer_email, buyer_identity, buyer_identity_kind, buyer_nationality, subtotal, vat_amount,
  // total, currency, idempotency_key, provider_ref, issued_number, authority_code, error_code,
  // channel_connection_id, created_by, late_reason, pinned_seller_name, original_draft_id,
  // agreement_file_id, signed_file_id, or pdf_file_id (uses IS NULL checks for XML/PDF and
  // computes an irreversible 12-hex md5 fingerprint of org_id + ordered id:idempotency_key set inside SQL only).
  // Note: without a schema migration (error_at column), updated_at is used as the best available
  // age estimate for failed/rejected/released draft rows; bucket fingerprints ignore updated_at so
  // user edits to a released draft never trigger duplicate alerts.
  // Filters on (org_id, legal_entity_id) aligned with einvoice_draft_entity_idx / einvoice_draft_entity_date_id_idx.
  const { rows } = await sql<EinvoiceDraftHealthAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS attention_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'failed')::text AS failed_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'rejected')::text AS rejected_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'draft')::text AS released_with_error_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'submitting')::text AS stuck_submitting_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'pending')::text AS stuck_pending_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'issued')::text AS issued_missing_files_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'issued' AND sub.missing_xml)::text AS missing_xml_count,
      pg_catalog.count(*) FILTER (WHERE sub.state = 'issued' AND sub.missing_pdf)::text AS missing_pdf_count,
      COALESCE(pg_catalog.max(sub.days_pending), 0)::int AS max_days_pending,
      pg_catalog.min(sub.pending_date)::text AS oldest_pending_date,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':failed_or_rejected:' ||
          COALESCE(
            pg_catalog.string_agg(sub.bucket_key, ',' ORDER BY sub.bucket_key)
              FILTER (WHERE sub.state IN ('failed', 'rejected', 'draft')),
            ''
          )
        ),
        1,
        12
      ) AS failed_or_rejected_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':stuck_submitting_or_pending:' ||
          COALESCE(
            pg_catalog.string_agg(sub.bucket_key, ',' ORDER BY sub.bucket_key)
              FILTER (WHERE sub.state IN ('submitting', 'pending')),
            ''
          )
        ),
        1,
        12
      ) AS stuck_submitting_or_pending_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':issued_missing_files:' ||
          COALESCE(
            pg_catalog.string_agg(sub.bucket_key, ',' ORDER BY sub.bucket_key)
              FILTER (WHERE sub.state = 'issued'),
            ''
          )
        ),
        1,
        12
      ) AS issued_missing_files_fp
    FROM (
      SELECT
        d.state,
        (d.id::text || ':' || d.idempotency_key::text) AS bucket_key,
        (d.signed_file_id IS NULL) AS missing_xml,
        (d.pdf_file_id IS NULL) AS missing_pdf,
        ((CASE
          WHEN d.state IN ('submitting', 'pending') THEN d.submitted_at
          WHEN d.state = 'issued' THEN d.issued_at
          ELSE d.updated_at
        END) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS pending_date,
        GREATEST(
          0,
          (${asOfDate}::date - ((CASE
            WHEN d.state IN ('submitting', 'pending') THEN d.submitted_at
            WHEN d.state = 'issued' THEN d.issued_at
            ELSE d.updated_at
          END) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::int
        ) AS days_pending
      FROM ludy_finance.einvoice_draft d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${entity}::uuid
        AND ${whereClause}
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const attentionTotalCount = parseSqlCount(agg.attention_total_count);
  if (attentionTotalCount === 0 || !agg.oldest_pending_date) return null;

  const failedCount = parseSqlCount(agg.failed_count);
  const rejectedCount = parseSqlCount(agg.rejected_count);
  const releasedWithErrorCount = parseSqlCount(agg.released_with_error_count);
  const failedOrRejectedCount = failedCount + rejectedCount + releasedWithErrorCount;
  const stuckSubmittingCount = parseSqlCount(agg.stuck_submitting_count);
  const stuckPendingCount = parseSqlCount(agg.stuck_pending_count);
  const stuckSubmittingOrPendingCount = stuckSubmittingCount + stuckPendingCount;
  const issuedMissingFilesCount = parseSqlCount(agg.issued_missing_files_count);
  const missingXmlCount = parseSqlCount(agg.missing_xml_count);
  const missingPdfCount = parseSqlCount(agg.missing_pdf_count);
  const maxDaysPending = Number.isFinite(agg.max_days_pending)
    ? Math.max(0, Math.trunc(agg.max_days_pending))
    : 0;
  const oldestPendingDate = agg.oldest_pending_date;

  const bucketCounts = new Map<EinvoiceDraftHealthBucketKey, number>([
    ['failed_or_rejected', failedOrRejectedCount],
    ['stuck_submitting_or_pending', stuckSubmittingOrPendingCount],
    ['issued_missing_files', issuedMissingFilesCount],
  ]);
  const bucketFingerprints = new Map<EinvoiceDraftHealthBucketKey, string>([
    ['failed_or_rejected', agg.failed_or_rejected_fp],
    ['stuck_submitting_or_pending', agg.stuck_submitting_or_pending_fp],
    ['issued_missing_files', agg.issued_missing_files_fp],
  ]);

  // Highest urgency first: failed/rejected/released-with-error drafts surface before
  // stuck submitting/pending drafts and issued drafts missing signed XML.
  const allActiveBuckets = EINVOICE_DRAFT_HEALTH_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const runKeyFor = (bucket: EinvoiceDraftHealthBucketKey): string =>
    compactEinvoiceDraftHealthRunKey(
      entity,
      bucket,
      period,
      bucketFingerprints.get(bucket) ?? '000000000000',
    );

  const buildEntry = (
    bucket: EinvoiceDraftHealthBucketKey,
  ): FlowEinvoiceDraftHealthEntry => ({
    period,
    bucket,
    bucketDraftCount: bucketCounts.get(bucket) ?? 0,
    attentionTotalCount,
    failedOrRejectedCount,
    failedCount,
    rejectedCount,
    releasedWithErrorCount,
    stuckSubmittingOrPendingCount,
    stuckSubmittingCount,
    stuckPendingCount,
    issuedMissingFilesCount,
    missingXmlCount,
    missingPdfCount,
    maxDaysPending,
    oldestPendingDate,
    runKey: runKeyFor(bucket),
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
      bucketDraftCount: preferredEntry.bucketDraftCount,
      attentionTotalCount: preferredEntry.attentionTotalCount,
      failedOrRejectedCount: preferredEntry.failedOrRejectedCount,
      failedCount: preferredEntry.failedCount,
      rejectedCount: preferredEntry.rejectedCount,
      releasedWithErrorCount: preferredEntry.releasedWithErrorCount,
      stuckSubmittingOrPendingCount: preferredEntry.stuckSubmittingOrPendingCount,
      stuckSubmittingCount: preferredEntry.stuckSubmittingCount,
      stuckPendingCount: preferredEntry.stuckPendingCount,
      issuedMissingFilesCount: preferredEntry.issuedMissingFilesCount,
      missingXmlCount: preferredEntry.missingXmlCount,
      missingPdfCount: preferredEntry.missingPdfCount,
      maxDaysPending: preferredEntry.maxDaysPending,
      oldestPendingDate: preferredEntry.oldestPendingDate,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  const nonExcludedBuckets = allActiveBuckets.filter(
    (b) => !excludedRunKeys.has(runKeyFor(b).toLowerCase()),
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
    bucketDraftCount: primary.bucketDraftCount,
    attentionTotalCount: primary.attentionTotalCount,
    failedOrRejectedCount: primary.failedOrRejectedCount,
    failedCount: primary.failedCount,
    rejectedCount: primary.rejectedCount,
    releasedWithErrorCount: primary.releasedWithErrorCount,
    stuckSubmittingOrPendingCount: primary.stuckSubmittingOrPendingCount,
    stuckSubmittingCount: primary.stuckSubmittingCount,
    stuckPendingCount: primary.stuckPendingCount,
    issuedMissingFilesCount: primary.issuedMissingFilesCount,
    missingXmlCount: primary.missingXmlCount,
    missingPdfCount: primary.missingPdfCount,
    maxDaysPending: primary.maxDaysPending,
    oldestPendingDate: primary.oldestPendingDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowEinvoiceDraftHealthCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowEinvoiceDraftHealthInput>,
): Promise<FlowEinvoiceDraftHealthCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  // VN-only gating: sales e-invoice issuance applies only to Vietnamese localization pack orgs
  // (matching einvoice-issue.ts and einvoice-notice-flow.ts).
  const locale = await orgLocale(ctx);
  if (locale.localizationPack === 'global') {
    return [];
  }

  const dbToday = await databaseToday(ctx.trx);
  const asOfDate = input.asOfDate ?? dbToday;
  const useLiveCutoff = asOfDate === dbToday;
  const period = input.period ?? asOfDate.slice(0, 7);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_attention: boolean }>`
      SELECT ${einvoiceDraftHealthEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
        useLiveCutoff,
      )} AS has_attention`.execute(ctx.trx);
    if (hasRows[0]?.has_attention !== true) {
      return [];
    }
    const item = await evaluateEntityEinvoiceDraftHealth(ctx, entity, {
      asOfDate,
      useLiveCutoff,
      period,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero e-invoice drafts needing attention immediately.
  const { rows: orgRows } = await sql<{ has_attention: boolean }>`
    SELECT ${einvoiceDraftHealthEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
      useLiveCutoff,
    )} AS has_attention`.execute(ctx.trx);
  if (orgRows[0]?.has_attention !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with active attention buckets in SQL
  // BEFORE batch limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowEinvoiceDraftHealthCandidate[] = [];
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
        AND ${einvoiceDraftHealthEntityExistsSql(
          sql`le.org_id`,
          sql`le.id`,
          asOfDate,
          useLiveCutoff,
        )}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityEinvoiceDraftHealth(ctx, row.id, {
        asOfDate,
        useLiveCutoff,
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
export const financeFlowEinvoiceDraftHealthQuery = defineQuery({
  name: 'finance.flow.einvoice_draft_health_eval',
  input: flowEinvoiceDraftHealthInput,
  access: 'system',
  handler: findFlowEinvoiceDraftHealthCandidates,
});

export const einvoiceDraftHealthFlowQueries = [
  financeFlowEinvoiceDraftHealthQuery,
];
