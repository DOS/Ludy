// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 55-1 (#14500):
// finance.flow.disbursement_batch_attention_eval reuses ludy_finance.disbursement_batch,
// ludy_finance.disbursement_batch_item, and ludy_finance.supplier_payment using existing
// indexes (disbursement_batch_status_idx, disbursement_batch_entity_idx,
// disbursement_batch_item_batch_idx, disbursement_batch_item_payment_idx,
// disbursement_batch_item_document_idx) to detect supplier disbursement batches needing
// human attention:
//   - ambiguous: status = 'ambiguous' (unknown bank outcome; highest double-pay risk)
//   - failed: status = 'failed' with at least one unresolved failed item (supplier_payment
//     still 'approved' with no other live/succeeded item for the same payment or invoice, OR
//     durable LATE_*_DUPLICATE evidence requiring manual resolution), OR status IN ('submitted',
//     'submitting') carrying durable LATE_*_DUPLICATE evidence (for a stuck 'submitting' batch
//     the submitting item amount is added too, and runKey rotates when crossing the 30m cutoff)
//   - partial: status = 'partial' with at least one unresolved failed item (same rule);
//     sums ONLY unresolved failed item amounts, never already-paid items
//   - stuck_queued_or_submitting:
//       * status = 'submitting' and COALESCE(max(item.submitting_at, item.updated_at), batch.updated_at)
//         <= cutoffBase - DISBURSEMENT_BATCH_STUCK_SUBMITTING_MINUTES
//       * status = 'queued' and runnable (hold_until is NULL or <= cutoffBase) and
//         GREATEST(created_at, COALESCE(hold_until, created_at))
//         <= cutoffBase - DISBURSEMENT_BATCH_STUCK_QUEUED_MINUTES
// Entry times for ambiguous/failed/partial come from the causing items (max(i.updated_at)),
// never batch.updated_at, because reconcile_status bumps batch.updated_at on every sibling
// poll even when the batch status is unchanged.
// Terminal ('succeeded', 'cancelled'), normal in-flight ('submitted'), and fully resolved
// failed/partial batches are excluded.
// Strictly emits non-PII aggregate counts and decimal-string VND totals (computed via decimal.js)
// by status bucket only:
// zero provider names, vendor names, bank accounts, references, cancel reasons, proposal UUIDs,
// approver/canceller UUIDs, or batch UUIDs returned (id is fed only into an irreversible 12-hex
// SQL md5 fingerprint scoped by org_id + bucket).
// Zero auto-dispatch, zero auto-cancel, zero JE writes, and zero nested R0 audit_event rows (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { booksOn, regimeOf } from './books.ts';
import { disbursementVoucherAccounts } from './disbursement.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { namedPaymentsByDocument } from './named-receipts.ts';
import { databaseToday } from './period-lock.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

export const DISBURSEMENT_BATCH_STUCK_SUBMITTING_MINUTES = 30;
export const DISBURSEMENT_BATCH_STUCK_QUEUED_MINUTES = 60;

export const DISBURSEMENT_BATCH_ATTENTION_BUCKET_KEYS = [
  'ambiguous',
  'failed',
  'partial',
  'stuck_queued_or_submitting',
] as const;
export type DisbursementBatchAttentionBucketKey =
  (typeof DISBURSEMENT_BATCH_ATTENTION_BUCKET_KEYS)[number];

export interface FlowDisbursementBatchAttentionEntry {
  readonly period: string;
  readonly bucket: DisbursementBatchAttentionBucketKey;
  readonly bucketBatchCount: number;
  readonly bucketTotalVnd: string;
  readonly attentionTotalCount: number;
  readonly attentionTotalVnd: string;
  readonly ambiguousCount: number;
  readonly ambiguousTotalVnd: string;
  readonly failedCount: number;
  readonly failedTotalVnd: string;
  readonly partialCount: number;
  readonly partialTotalVnd: string;
  readonly stuckQueuedCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckTotalCount: number;
  readonly stuckTotalVnd: string;
  readonly maxHoursWaiting: number;
  readonly oldestBatchDate: string;
  readonly runKey: string;
}

export interface FlowDisbursementBatchAttentionCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: DisbursementBatchAttentionBucketKey;
  readonly matchingBuckets: readonly DisbursementBatchAttentionBucketKey[];
  readonly matchingEntries: readonly FlowDisbursementBatchAttentionEntry[];
  readonly bucketBatchCount: number;
  readonly bucketTotalVnd: string;
  readonly attentionTotalCount: number;
  readonly attentionTotalVnd: string;
  readonly ambiguousCount: number;
  readonly ambiguousTotalVnd: string;
  readonly failedCount: number;
  readonly failedTotalVnd: string;
  readonly partialCount: number;
  readonly partialTotalVnd: string;
  readonly stuckQueuedCount: number;
  readonly stuckSubmittingCount: number;
  readonly stuckTotalCount: number;
  readonly stuckTotalVnd: string;
  readonly maxHoursWaiting: number;
  readonly oldestBatchDate: string;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface DisbursementBatchAttentionAggregateRow {
  attention_total_count: string;
  ambiguous_count: string;
  ambiguous_total_vnd: string;
  failed_count: string;
  failed_total_vnd: string;
  partial_count: string;
  partial_total_vnd: string;
  stuck_queued_count: string;
  stuck_submitting_count: string;
  stuck_total_vnd: string;
  max_hours_waiting: number;
  oldest_batch_date: string | null;
  ambiguous_fp: string;
  failed_fp: string;
  partial_fp: string;
  stuck_fp: string;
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

function parseMoneyVndString(raw: string | null | undefined): DecimalValue {
  if (!raw) return money('0');
  try {
    const d = money(raw);
    return d.isFinite() && !d.isNegative() ? d : money('0');
  } catch {
    return money('0');
  }
}

function formatMoneyVndString(val: DecimalValue): string {
  return val.isInteger() ? val.toFixed(0) : val.toFixed(4).replace(/[.]?0+$/, '');
}

// Compact entity UUID + status bucket + YYYY-MM period + 12-hex bucket-entry fingerprint run key
// (<= 80 chars, fitting sched:<flowId>:disb:<runKey> <= 128 <= 160 chars) with zero vendor names,
// bank accounts, references, error messages, proposal UUIDs, or raw batch UUIDs embedded.
// Per-bucket SQL fingerprint hashes (org_id, bucket, max(bucket_entry_at|created_at|id)) in O(1) memory:
//   - ambiguous uses max(item.updated_at) over status = 'ambiguous' items (fallback batch.created_at).
//   - failed/partial use max(item.updated_at) over unresolved failed items.
//   - stuck_queued_or_submitting uses max(item.submitting_at|updated_at) + 30m (submitting) or
//     GREATEST(created_at, COALESCE(hold_until, created_at)) + 60m (queued).
//   - Bumping batch.updated_at during sibling reconcile_status polling never rotates runKey.
//   - Trade-off (zero schema migration): if multiple batches enter in the same bucket and the newest
//     entrant is resolved/cancelled, max() falls back to the previous entrant (deduped only if that
//     earlier entrant was already alerted individually in the 90-day window; otherwise emits one
//     updated snapshot).
export function compactDisbursementBatchAttentionRunKey(
  legalEntityId: string,
  bucket: DisbursementBatchAttentionBucketKey,
  periodKey: string,
  bucketFingerprint: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}:${bucketFingerprint}`;
}

// When asOfDate is no longer today (e.g. a sweep ran at 23:59 VN time and dispatch/preflight
// runs at 00:01 the next morning), evaluate against the end of asOfDate capped at now() so
// batches that crossed the threshold during asOfDate remain visible instead of being dropped.
function cutoffBaseSql(asOfDate: string, useLiveCutoff: boolean): RawBuilder<unknown> {
  if (useLiveCutoff) {
    return sql`pg_catalog.now()`;
  }
  return sql`LEAST(pg_catalog.now(), ((${asOfDate}::date + 1)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh'))`;
}

function submittingIntervalSql(): RawBuilder<unknown> {
  return sql`(${DISBURSEMENT_BATCH_STUCK_SUBMITTING_MINUTES}::int * interval '1 minute')`;
}

function queuedIntervalSql(): RawBuilder<unknown> {
  return sql`(${DISBURSEMENT_BATCH_STUCK_QUEUED_MINUTES}::int * interval '1 minute')`;
}

// True when a failed disbursement_batch_item still requires human action:
//   - durable LATE_*_DUPLICATE evidence (manual resolution required even if repaid/voided), OR
//   - not yet handed off to a manual bank-file/VietQR rail (export_count = 0), invoice is not
//     voided (purchase_document_void) and not already settled via manual vouchers
//     (namedPaymentsByDocument), linked supplier_payment is still 'approved' (or 'stale' with
//     no newer 'approved'/'paid' payment on the same purchase_document_id), and no other
//     live/succeeded/LATE_*_DUPLICATE/newer-failed item covers the same payment or invoice.
function unresolvedFailedItemSql(settledDocIds: readonly string[] = []): RawBuilder<unknown> {
  const settledExclude =
    settledDocIds.length > 0
      ? sql`AND NOT (i.purchase_document_id = ANY(${sql.val([...settledDocIds])}::uuid[]))`
      : sql``;
  return sql`(
    i.status = 'failed'
    AND (
      i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
      OR (
        p.export_count = 0
        ${settledExclude}
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = i.org_id
            AND v.document_id = i.purchase_document_id
        )
        AND (
          p.status = 'approved'
          OR (
            p.status = 'stale'
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_finance.supplier_payment newer_p
              WHERE newer_p.org_id = p.org_id
                AND newer_p.purchase_document_id = p.purchase_document_id
                AND newer_p.id <> p.id
                AND newer_p.status IN ('approved', 'paid')
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.disbursement_batch_item other
          WHERE other.org_id = i.org_id
            AND other.id <> i.id
            AND (
              other.supplier_payment_id = i.supplier_payment_id
              OR other.purchase_document_id = i.purchase_document_id
            )
            AND (
              other.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
              OR other.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
              OR (
                other.status = 'failed'
                AND (other.created_at, other.id) > (i.created_at, i.id)
              )
            )
        )
      )
    )
  )`;
}

function batchItemAggLateralSql(settledDocIds: readonly string[] = []): RawBuilder<unknown> {
  const unresolved = unresolvedFailedItemSql(settledDocIds);
  return sql`LEFT JOIN LATERAL (
    SELECT
      pg_catalog.count(*) FILTER (WHERE i.status = 'ambiguous')::int AS ambiguous_item_count,
      COALESCE(pg_catalog.sum(i.amount) FILTER (WHERE i.status = 'ambiguous'), 0) AS ambiguous_item_amount,
      pg_catalog.max(i.updated_at) FILTER (WHERE i.status = 'ambiguous') AS ambiguous_entry_at,
      pg_catalog.count(*) FILTER (WHERE ${unresolved})::int AS unresolved_failed_count,
      COALESCE(pg_catalog.sum(i.amount) FILTER (WHERE ${unresolved}), 0) AS unresolved_failed_amount,
      pg_catalog.max(i.updated_at) FILTER (WHERE ${unresolved}) AS failed_entry_at,
      pg_catalog.max(
        CASE
          WHEN i.voucher_proposal_id IS NOT NULL OR i.provider_code = 'MANUAL_RECONCILE_REQUIRED'
            THEN i.updated_at
          ELSE i.settled_at
        END
      ) FILTER (WHERE i.status = 'succeeded') AS succeeded_settled_at,
      pg_catalog.count(*) FILTER (
        WHERE i.status = 'failed'
          AND i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
      )::int AS late_dup_count,
      COALESCE(
        pg_catalog.sum(i.amount) FILTER (
          WHERE i.status = 'failed'
            AND i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
        ),
        0
      ) AS late_dup_amount,
      pg_catalog.max(i.updated_at) FILTER (
        WHERE i.status = 'failed'
          AND i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
      ) AS late_dup_entry_at,
      pg_catalog.max(COALESCE(i.submitting_at, i.updated_at)) FILTER (WHERE i.status = 'submitting') AS submitting_entry_at,
      pg_catalog.count(*) FILTER (WHERE i.status IN ('queued', 'submitting'))::int AS stuck_item_count,
      COALESCE(pg_catalog.sum(i.amount) FILTER (WHERE i.status IN ('queued', 'submitting')), 0) AS stuck_item_amount
    FROM ludy_finance.disbursement_batch_item i
    LEFT JOIN ludy_finance.supplier_payment p
      ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
    WHERE i.org_id = b.org_id
      AND i.batch_id = b.id
  ) item_agg ON true`;
}

function disbursementBatchAttentionWhereSql(
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  const subInt = submittingIntervalSql();
  const qInt = queuedIntervalSql();
  return sql`(
    b.status IN ('ambiguous', 'failed', 'partial', 'submitted', 'submitting', 'queued')
    AND (
      (
        b.status = 'ambiguous'
        AND COALESCE(item_agg.ambiguous_entry_at, b.created_at) <= ${base}
      )
      OR (
        b.status = 'failed'
        AND item_agg.unresolved_failed_count > 0
        AND item_agg.failed_entry_at <= ${base}
      )
      OR (
        b.status = 'partial'
        AND item_agg.unresolved_failed_count > 0
        AND GREATEST(item_agg.failed_entry_at, COALESCE(item_agg.succeeded_settled_at, item_agg.failed_entry_at)) <= ${base}
      )
      OR (
        b.status IN ('submitted', 'submitting')
        AND item_agg.late_dup_count > 0
        AND item_agg.late_dup_entry_at <= ${base}
      )
      OR (
        b.status = 'submitting'
        AND COALESCE(item_agg.submitting_entry_at, b.updated_at) <= (${base} - ${subInt})
      )
      OR (
        b.status = 'queued'
        AND (b.hold_until IS NULL OR b.hold_until <= ${base})
        AND GREATEST(b.created_at, COALESCE(b.hold_until, b.created_at)) <= (${base} - ${qInt})
      )
    )
  )`;
}

function disbursementBatchAttentionEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  asOfDate: string,
  useLiveCutoff: boolean,
): RawBuilder<unknown> {
  const entityClause = entityExpr ? sql`AND b.legal_entity_id = ${entityExpr}` : sql``;
  const itemAgg = batchItemAggLateralSql();
  const whereClause = disbursementBatchAttentionWhereSql(asOfDate, useLiveCutoff);
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.disbursement_batch b
    ${itemAgg}
    WHERE b.org_id = ${orgExpr}
      ${entityClause}
      AND ${whereClause}
  )`;
}

const flowDisbursementBatchAttentionInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(DISBURSEMENT_BATCH_ATTENTION_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityDisbursementBatchAttention(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    useLiveCutoff: boolean;
    period: string;
    preferredBucket: DisbursementBatchAttentionBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowDisbursementBatchAttentionCandidate | null> {
  const { asOfDate, useLiveCutoff, period, preferredBucket, excludedRunKeys } = params;
  const base = cutoffBaseSql(asOfDate, useLiveCutoff);
  const subInt = submittingIntervalSql();
  const qInt = queuedIntervalSql();
  // Exclude non-LATE_*_DUPLICATE failed items whose invoice already has zero remaining open AP
  // using the same regime-specific AP prefix and namedPaymentsByDocument basis as disbursement.ts
  // (keyset-paged in batches of 500 by purchase_document_id; document UUIDs never leave this function).
  const initialUnresolved = unresolvedFailedItemSql();
  const regime = regimeOf(await booksOn(ctx, entity, asOfDate));
  const apAccountPrefix = disbursementVoucherAccounts(regime)?.apAccount;
  const settledDocIds: string[] = [];
  if (apAccountPrefix) {
    let afterDocId: string | null = null;
    for (let page = 0; page < 100; page += 1) {
      const docCursor: RawBuilder<unknown> = afterDocId
        ? sql`AND i.purchase_document_id > ${afterDocId}::uuid`
        : sql``;
      const queryRes: { rows: Array<{ purchase_document_id: string; doc_total: string }> } =
        await sql<{ purchase_document_id: string; doc_total: string }>`
        SELECT i.purchase_document_id::text AS purchase_document_id, d.total::text AS doc_total
        FROM ludy_finance.disbursement_batch b
        INNER JOIN ludy_finance.disbursement_batch_item i
          ON i.org_id = b.org_id AND i.batch_id = b.id
        INNER JOIN ludy_finance.supplier_payment p
          ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
        INNER JOIN ludy_finance.purchase_document d
          ON d.org_id = i.org_id AND d.id = i.purchase_document_id
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND b.legal_entity_id = ${entity}::uuid
          AND b.status IN ('ambiguous', 'failed', 'partial')
          AND ${initialUnresolved}
          AND (i.provider_code IS NULL OR i.provider_code NOT IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE'))
          ${docCursor}
        GROUP BY i.purchase_document_id, d.total
        ORDER BY i.purchase_document_id ASC
        LIMIT 500`.execute(ctx.trx);
      const nonLateDocs = queryRes.rows;
      if (nonLateDocs.length === 0) break;
      const namedPaid = await namedPaymentsByDocument(
        ctx,
        nonLateDocs.map((d) => d.purchase_document_id),
        undefined,
        apAccountPrefix,
      );
      for (const d of nonLateDocs) {
        const paid = namedPaid.get(d.purchase_document_id.toLowerCase()) ?? money('0');
        if (money(d.doc_total).minus(paid).lte(0)) {
          settledDocIds.push(d.purchase_document_id);
        }
      }
      if (nonLateDocs.length < 500) break;
      afterDocId = nonLateDocs[nonLateDocs.length - 1]!.purchase_document_id;
    }
  }
  const itemAgg = batchItemAggLateralSql(settledDocIds);
  const whereClause = disbursementBatchAttentionWhereSql(asOfDate, useLiveCutoff);
  const submittingLateDup = sql`(b.status = 'submitting' AND item_agg.late_dup_count > 0 AND item_agg.late_dup_entry_at <= ${base})`;
  const submittingIsStuck = sql`(COALESCE(item_agg.submitting_entry_at, b.updated_at) <= (${base} - ${subInt}))`;

  // Aggregates strictly over supplier disbursement batches needing human attention.
  // Never returns id, proposal_id, provider, approved_by, approver_step_up_at,
  // cancelled_by, cancelled_at, cancel_reason, hold_until, or any disbursement_batch_item,
  // supplier_payment, bank account, or party columns.
  // Filters on (org_id, status, created_at DESC) / (legal_entity_id, org_id) aligned with
  // disbursement_batch_status_idx and disbursement_batch_entity_idx.
  const { rows } = await sql<DisbursementBatchAttentionAggregateRow>`
    SELECT
      pg_catalog.count(*)::text AS attention_total_count,
      pg_catalog.count(*) FILTER (WHERE sub.effective_bucket = 'ambiguous')::text AS ambiguous_count,
      COALESCE(pg_catalog.sum(sub.at_risk_amount) FILTER (WHERE sub.effective_bucket = 'ambiguous'), 0)::text AS ambiguous_total_vnd,
      pg_catalog.count(*) FILTER (WHERE sub.effective_bucket = 'failed')::text AS failed_count,
      COALESCE(pg_catalog.sum(sub.at_risk_amount) FILTER (WHERE sub.effective_bucket = 'failed'), 0)::text AS failed_total_vnd,
      pg_catalog.count(*) FILTER (WHERE sub.effective_bucket = 'partial')::text AS partial_count,
      COALESCE(pg_catalog.sum(sub.at_risk_amount) FILTER (WHERE sub.effective_bucket = 'partial'), 0)::text AS partial_total_vnd,
      pg_catalog.count(*) FILTER (WHERE sub.effective_bucket = 'stuck_queued_or_submitting' AND sub.status = 'queued')::text AS stuck_queued_count,
      pg_catalog.count(*) FILTER (WHERE sub.effective_bucket = 'stuck_queued_or_submitting' AND sub.status = 'submitting')::text AS stuck_submitting_count,
      COALESCE(pg_catalog.sum(sub.at_risk_amount) FILTER (WHERE sub.effective_bucket = 'stuck_queued_or_submitting'), 0)::text AS stuck_total_vnd,
      COALESCE(pg_catalog.max(sub.hours_waiting), 0)::int AS max_hours_waiting,
      pg_catalog.min(sub.batch_date)::text AS oldest_batch_date,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':ambiguous:' ||
          COALESCE(
            pg_catalog.max(sub.entry_key) FILTER (WHERE sub.effective_bucket = 'ambiguous'),
            ''
          )
        ),
        1,
        12
      ) AS ambiguous_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':failed:' ||
          COALESCE(
            pg_catalog.max(sub.entry_key) FILTER (WHERE sub.effective_bucket = 'failed'),
            ''
          )
        ),
        1,
        12
      ) AS failed_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':partial:' ||
          COALESCE(
            pg_catalog.max(sub.entry_key) FILTER (WHERE sub.effective_bucket = 'partial'),
            ''
          )
        ),
        1,
        12
      ) AS partial_fp,
      pg_catalog.substr(
        pg_catalog.md5(
          ${ctx.orgId}::text || ':stuck_queued_or_submitting:' ||
          COALESCE(
            pg_catalog.max(sub.entry_key) FILTER (WHERE sub.effective_bucket = 'stuck_queued_or_submitting'),
            ''
          )
        ),
        1,
        12
      ) AS stuck_fp
    FROM (
      SELECT
        b.status,
        CASE
          WHEN b.status = 'ambiguous' THEN 'ambiguous'
          WHEN b.status IN ('failed', 'submitted') OR ${submittingLateDup} THEN 'failed'
          WHEN b.status = 'partial' THEN 'partial'
          ELSE 'stuck_queued_or_submitting'
        END AS effective_bucket,
        CASE
          WHEN b.status = 'ambiguous' THEN
            (CASE WHEN item_agg.ambiguous_item_count > 0 THEN item_agg.ambiguous_item_amount ELSE b.total_amount END)
            + item_agg.unresolved_failed_amount
          WHEN b.status = 'submitted' THEN
            item_agg.late_dup_amount
          WHEN ${submittingLateDup} THEN
            item_agg.late_dup_amount
            + CASE WHEN ${submittingIsStuck} THEN item_agg.stuck_item_amount ELSE 0 END
          WHEN b.status IN ('failed', 'partial') THEN
            item_agg.unresolved_failed_amount
          ELSE
            CASE WHEN item_agg.stuck_item_count > 0 THEN item_agg.stuck_item_amount ELSE b.total_amount END
        END AS at_risk_amount,
        (
          pg_catalog.to_char(
            (CASE
              WHEN b.status = 'ambiguous' THEN COALESCE(item_agg.ambiguous_entry_at, b.created_at)
              WHEN b.status = 'submitted' THEN item_agg.late_dup_entry_at
              WHEN ${submittingLateDup} THEN
                CASE
                  WHEN ${submittingIsStuck}
                    THEN GREATEST(
                      item_agg.late_dup_entry_at,
                      COALESCE(item_agg.submitting_entry_at, b.updated_at) + ${subInt}
                    )
                  ELSE item_agg.late_dup_entry_at
                END
              WHEN b.status = 'partial' THEN GREATEST(item_agg.failed_entry_at, COALESCE(item_agg.succeeded_settled_at, item_agg.failed_entry_at))
              WHEN b.status = 'failed' THEN item_agg.failed_entry_at
              WHEN b.status = 'submitting' THEN COALESCE(item_agg.submitting_entry_at, b.updated_at) + ${subInt}
              ELSE GREATEST(b.created_at, COALESCE(b.hold_until, b.created_at)) + ${qInt}
            END) AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          ) || '|' ||
          pg_catalog.to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ||
          '|' || b.id::text
        ) AS entry_key,
        ((CASE
          WHEN b.status = 'ambiguous' THEN COALESCE(item_agg.ambiguous_entry_at, b.created_at)
          WHEN b.status = 'submitted' THEN item_agg.late_dup_entry_at
          WHEN ${submittingLateDup} THEN
            CASE
              WHEN ${submittingIsStuck}
                THEN LEAST(
                  item_agg.late_dup_entry_at,
                  COALESCE(item_agg.submitting_entry_at, b.updated_at)
                )
              ELSE item_agg.late_dup_entry_at
            END
          WHEN b.status = 'partial' THEN GREATEST(item_agg.failed_entry_at, COALESCE(item_agg.succeeded_settled_at, item_agg.failed_entry_at))
          WHEN b.status = 'failed' THEN item_agg.failed_entry_at
          WHEN b.status = 'submitting' THEN COALESCE(item_agg.submitting_entry_at, b.updated_at)
          ELSE GREATEST(b.created_at, COALESCE(b.hold_until, b.created_at))
        END) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS batch_date,
        GREATEST(
          0,
          pg_catalog.floor(
            EXTRACT(
              EPOCH FROM (
                ${base} - (CASE
                  WHEN b.status = 'ambiguous' THEN COALESCE(item_agg.ambiguous_entry_at, b.created_at)
                  WHEN b.status = 'submitted' THEN item_agg.late_dup_entry_at
                  WHEN ${submittingLateDup} THEN
                    CASE
                      WHEN ${submittingIsStuck}
                        THEN LEAST(
                          item_agg.late_dup_entry_at,
                          COALESCE(item_agg.submitting_entry_at, b.updated_at)
                        )
                      ELSE item_agg.late_dup_entry_at
                    END
                  WHEN b.status = 'partial' THEN GREATEST(item_agg.failed_entry_at, COALESCE(item_agg.succeeded_settled_at, item_agg.failed_entry_at))
                  WHEN b.status = 'failed' THEN item_agg.failed_entry_at
                  WHEN b.status = 'submitting' THEN COALESCE(item_agg.submitting_entry_at, b.updated_at)
                  ELSE GREATEST(b.created_at, COALESCE(b.hold_until, b.created_at))
                END)
              )
            ) / 3600
          )::int
        ) AS hours_waiting
      FROM ludy_finance.disbursement_batch b
      ${itemAgg}
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.legal_entity_id = ${entity}::uuid
        AND ${whereClause}
    ) sub`.execute(ctx.trx);

  const agg = rows[0];
  if (!agg) return null;

  const attentionTotalCount = parseSqlCount(agg.attention_total_count);
  if (attentionTotalCount === 0 || !agg.oldest_batch_date) return null;

  const ambiguousCount = parseSqlCount(agg.ambiguous_count);
  const failedCount = parseSqlCount(agg.failed_count);
  const partialCount = parseSqlCount(agg.partial_count);
  const stuckQueuedCount = parseSqlCount(agg.stuck_queued_count);
  const stuckSubmittingCount = parseSqlCount(agg.stuck_submitting_count);
  const stuckTotalCount = stuckQueuedCount + stuckSubmittingCount;

  const ambiguousTotal = parseMoneyVndString(agg.ambiguous_total_vnd);
  const failedTotal = parseMoneyVndString(agg.failed_total_vnd);
  const partialTotal = parseMoneyVndString(agg.partial_total_vnd);
  const stuckTotal = parseMoneyVndString(agg.stuck_total_vnd);
  const attentionTotal = ambiguousTotal.plus(failedTotal).plus(partialTotal).plus(stuckTotal);

  const ambiguousTotalVnd = formatMoneyVndString(ambiguousTotal);
  const failedTotalVnd = formatMoneyVndString(failedTotal);
  const partialTotalVnd = formatMoneyVndString(partialTotal);
  const stuckTotalVnd = formatMoneyVndString(stuckTotal);
  const attentionTotalVnd = formatMoneyVndString(attentionTotal);

  const maxHoursWaiting = Number.isFinite(agg.max_hours_waiting)
    ? Math.max(0, Math.trunc(agg.max_hours_waiting))
    : 0;
  const oldestBatchDate = agg.oldest_batch_date;

  const bucketCounts = new Map<DisbursementBatchAttentionBucketKey, number>([
    ['ambiguous', ambiguousCount],
    ['failed', failedCount],
    ['partial', partialCount],
    ['stuck_queued_or_submitting', stuckTotalCount],
  ]);
  const bucketTotals = new Map<DisbursementBatchAttentionBucketKey, string>([
    ['ambiguous', ambiguousTotalVnd],
    ['failed', failedTotalVnd],
    ['partial', partialTotalVnd],
    ['stuck_queued_or_submitting', stuckTotalVnd],
  ]);
  const bucketFingerprints = new Map<DisbursementBatchAttentionBucketKey, string>([
    ['ambiguous', agg.ambiguous_fp],
    ['failed', agg.failed_fp],
    ['partial', agg.partial_fp],
    ['stuck_queued_or_submitting', agg.stuck_fp],
  ]);

  const allActiveBuckets = DISBURSEMENT_BATCH_ATTENTION_BUCKET_KEYS.filter(
    (b) => (bucketCounts.get(b) ?? 0) > 0,
  );
  if (allActiveBuckets.length === 0) return null;

  const runKeyFor = (bucket: DisbursementBatchAttentionBucketKey): string =>
    compactDisbursementBatchAttentionRunKey(
      entity,
      bucket,
      period,
      bucketFingerprints.get(bucket) ?? '000000000000',
    );

  const buildEntry = (
    bucket: DisbursementBatchAttentionBucketKey,
  ): FlowDisbursementBatchAttentionEntry => ({
    period,
    bucket,
    bucketBatchCount: bucketCounts.get(bucket) ?? 0,
    bucketTotalVnd: bucketTotals.get(bucket) ?? '0',
    attentionTotalCount,
    attentionTotalVnd,
    ambiguousCount,
    ambiguousTotalVnd,
    failedCount,
    failedTotalVnd,
    partialCount,
    partialTotalVnd,
    stuckQueuedCount,
    stuckSubmittingCount,
    stuckTotalCount,
    stuckTotalVnd,
    maxHoursWaiting,
    oldestBatchDate,
    runKey: runKeyFor(bucket),
  });

  // Strict bucket pinning on dispatch: require the exact preferred bucket to still be active.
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
      bucketBatchCount: preferredEntry.bucketBatchCount,
      bucketTotalVnd: preferredEntry.bucketTotalVnd,
      attentionTotalCount: preferredEntry.attentionTotalCount,
      attentionTotalVnd: preferredEntry.attentionTotalVnd,
      ambiguousCount: preferredEntry.ambiguousCount,
      ambiguousTotalVnd: preferredEntry.ambiguousTotalVnd,
      failedCount: preferredEntry.failedCount,
      failedTotalVnd: preferredEntry.failedTotalVnd,
      partialCount: preferredEntry.partialCount,
      partialTotalVnd: preferredEntry.partialTotalVnd,
      stuckQueuedCount: preferredEntry.stuckQueuedCount,
      stuckSubmittingCount: preferredEntry.stuckSubmittingCount,
      stuckTotalCount: preferredEntry.stuckTotalCount,
      stuckTotalVnd: preferredEntry.stuckTotalVnd,
      maxHoursWaiting: preferredEntry.maxHoursWaiting,
      oldestBatchDate: preferredEntry.oldestBatchDate,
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
    bucketBatchCount: primary.bucketBatchCount,
    bucketTotalVnd: primary.bucketTotalVnd,
    attentionTotalCount: primary.attentionTotalCount,
    attentionTotalVnd: primary.attentionTotalVnd,
    ambiguousCount: primary.ambiguousCount,
    ambiguousTotalVnd: primary.ambiguousTotalVnd,
    failedCount: primary.failedCount,
    failedTotalVnd: primary.failedTotalVnd,
    partialCount: primary.partialCount,
    partialTotalVnd: primary.partialTotalVnd,
    stuckQueuedCount: primary.stuckQueuedCount,
    stuckSubmittingCount: primary.stuckSubmittingCount,
    stuckTotalCount: primary.stuckTotalCount,
    stuckTotalVnd: primary.stuckTotalVnd,
    maxHoursWaiting: primary.maxHoursWaiting,
    oldestBatchDate: primary.oldestBatchDate,
    needsReview: true,
    runKey: primary.runKey,
  };
}

async function findFlowDisbursementBatchAttentionCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowDisbursementBatchAttentionInput>,
): Promise<FlowDisbursementBatchAttentionCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const dbToday = await databaseToday(ctx.trx);
  const requestedAsOfDate = input.asOfDate ?? dbToday;
  // Cap explicit future dates and periods to databaseToday so a spoofed payload cannot flag fresh batches early.
  const asOfDate = requestedAsOfDate > dbToday ? dbToday : requestedAsOfDate;
  const useLiveCutoff = asOfDate === dbToday;
  const maxPeriod = asOfDate.slice(0, 7);
  const period = input.period && input.period <= maxPeriod ? input.period : maxPeriod;
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    const { rows: hasRows } = await sql<{ has_attention: boolean }>`
      SELECT ${disbursementBatchAttentionEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        asOfDate,
        useLiveCutoff,
      )} AS has_attention`.execute(ctx.trx);
    if (hasRows[0]?.has_attention !== true) {
      return [];
    }
    const item = await evaluateEntityDisbursementBatchAttention(ctx, entity, {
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

  // Skip orgs with zero disbursement batches needing attention immediately.
  const { rows: orgRows } = await sql<{ has_attention: boolean }>`
    SELECT ${disbursementBatchAttentionEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      asOfDate,
      useLiveCutoff,
    )} AS has_attention`.execute(ctx.trx);
  if (orgRows[0]?.has_attention !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with attention-needing batches in SQL BEFORE batch limit,
  // and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowDisbursementBatchAttentionCandidate[] = [];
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
        AND ${disbursementBatchAttentionEntityExistsSql(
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
      const item = await evaluateEntityDisbursementBatchAttention(ctx, row.id, {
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
export const financeFlowDisbursementBatchAttentionQuery = defineQuery({
  name: 'finance.flow.disbursement_batch_attention_eval',
  input: flowDisbursementBatchAttentionInput,
  access: 'system',
  handler: findFlowDisbursementBatchAttentionCandidates,
});

export const disbursementBatchAttentionFlowQueries = [
  financeFlowDisbursementBatchAttentionQuery,
];
