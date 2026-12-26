// SPDX-License-Identifier: AGPL-3.0-only
// Batched, RLS-scoped read-only query for Wave 8A-1 (issue #11093):
// finance.cit_evidence.period + reusable server helper evaluateCitExpenseEvidencePeriod
// (shared directly by Wave 8B Folder 04_CIT_Expense_Evidence with zero duplication).
// Zero migrations, zero N+1 loops, bounded LIMIT 1000 with explicit sourceTruncated flag,
// strictly org_id + resolveLegalEntity + caller RLS scoped.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CIT_RATE_FIRST_YEAR,
  zCitEvidenceChecklistAsk,
  type CitEvidenceChecklistAsk,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankLineStates } from './bank-match.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import {
  CIT_EVIDENCE_SCAN_DOC_LIMIT,
  evaluateCitExpenseEvidence,
  type CitEvidenceCandidateFile,
  type CitEvidenceChecklistResult,
  type CitEvidenceDocumentInput,
  type CitEvidenceDocumentRequest,
} from './domain/cit-expense-evidence.ts';
import { canonical } from './domain/money.ts';
import { monthBounds, type MonthBounds } from './domain/month-close.ts';
import { addDays } from './domain/payment-reminder.ts';
import { foldVietnamese } from './domain/portal-status.ts';
import { DEFAULT_CIT_EXPOSURE_RATE, normalizeSellerKey } from './domain/supplier-risk.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { latestRevision, reversedSource } from './source-entry.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const INVOICE_SOURCE = 'finance.purchase_document';
const CANDIDATE_BANK_LINES_CAP = 1000;
const DIRECT_INTAKE_ROWS_CAP = 5000;
const SUPPORT_ROWS_CAP = 500;
const EXPLANATION_ROWS_CAP = 200;
const RECEIPT_ROWS_CAP = 200;
const BANK_MATCH_BEFORE_DAYS = 7;
const BANK_MATCH_AFTER_DAYS = 45;

export const zCitEvidencePeriodInput = zCitEvidenceChecklistAsk;
export type CitEvidencePeriodInput = z.infer<typeof zCitEvidencePeriodInput>;

async function resolveCitRate(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
): Promise<string> {
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entity)
    .executeTakeFirst();
  if (entityRow?.kind === 'household') return '0';

  const year = Number(b.month.slice(0, 4));
  const monthNumber = Number(b.month.slice(5, 7));
  if (!Number.isInteger(year) || year < CIT_RATE_FIRST_YEAR) {
    return DEFAULT_CIT_EXPOSURE_RATE;
  }
  const quarter = `${year}-Q${Math.ceil(monthNumber / 3)}`;
  try {
    const est = await financeCitEstimate(ctx, { quarter, legalEntityId: entity }, b.last);
    return money(est.rate.percent).dividedBy(100).toFixed();
  } catch (err) {
    if (err instanceof DomainError) {
      if (err.code === 'CIT_TT58_PERCENTAGE_METHOD') return '0';
      return DEFAULT_CIT_EXPOSURE_RATE;
    }
    throw err;
  }
}

function receiptPeriodsForMonth(month: string): string[] {
  const year = month.slice(0, 4);
  const monthNum = Number(month.slice(5, 7));
  const quarter = `${year}-Q${Math.ceil(monthNum / 3)}`;
  return [month, quarter, year];
}

function computeHasActiveLink(
  row: {
    link_token_hash: string | null;
    link_revoked_at: Date | string | null;
    link_expires_at: Date | string | null;
    request_status: string;
  },
  nowMs: number,
): boolean {
  if (!row.link_token_hash || row.link_revoked_at !== null || !row.link_expires_at) return false;
  if (
    row.request_status !== 'draft' &&
    row.request_status !== 'sent' &&
    row.request_status !== 'partially_received'
  ) {
    return false;
  }
  const expMs =
    row.link_expires_at instanceof Date
      ? row.link_expires_at.getTime()
      : Date.parse(String(row.link_expires_at));
  return Number.isFinite(expMs) && expMs > nowMs;
}

function normalizeToken(raw: string): string {
  return foldVietnamese(raw)
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CALENDAR_YEAR_TOKEN_RE = /^(19|20|21)\d{2}$/;
const EXCLUDED_CIT_RECEIPT_RETURN_KINDS = new Set(['vat_01_gtgt', 'cit_03_tndn', 'fs_annual']);

export function invoiceNumberNeedles(invoiceNumber: string): string[] {
  const raw = normalizeToken(invoiceNumber);
  const needles: string[] = [];
  if (raw.length >= 4 && !CALENDAR_YEAR_TOKEN_RE.test(raw)) needles.push(raw);
  const stripped = raw.replace(/^0+/, '');
  if (stripped.length >= 4 && stripped !== raw && !CALENDAR_YEAR_TOKEN_RE.test(stripped)) {
    needles.push(stripped);
  }
  return needles;
}

function hasExactToken(normalizedHaystack: string, needle: string): boolean {
  if (normalizedHaystack.length === 0 || needle.length === 0) return false;
  return ` ${normalizedHaystack} `.includes(` ${needle} `);
}

function hasAnyInvoiceToken(normalizedHaystack: string, needles: readonly string[]): boolean {
  return needles.some((n) => hasExactToken(normalizedHaystack, n));
}

function hasBoundedDigits(raw: string, digits: string): boolean {
  if (digits.length === 0 || raw.length < digits.length) return false;
  let idx = raw.indexOf(digits);
  while (idx !== -1) {
    const beforeOk = idx === 0 || raw.charCodeAt(idx - 1) < 48 || raw.charCodeAt(idx - 1) > 57;
    const end = idx + digits.length;
    const afterOk = end === raw.length || raw.charCodeAt(end) < 48 || raw.charCodeAt(end) > 57;
    if (beforeOk && afterOk) return true;
    idx = raw.indexOf(digits, idx + 1);
  }
  return false;
}

const SELLER_STOP_TOKENS = new Set([
  'cong',
  'tnhh',
  'co',
  'phan',
  'dich',
  'thuong',
  'trach',
  'nhiem',
  'huu',
  'han',
  'mot',
  'thanh',
  'vien',
]);

function distinctiveSellerTokens(sellerName: string): string[] {
  return normalizeToken(sellerName)
    .split(' ')
    .filter((t) => t.length >= 4 && !SELLER_STOP_TOKENS.has(t));
}

export function matchTaxFilingReceiptForDoc(
  receiptRaw: string,
  receiptNorm: string,
  returnKind: string,
  docInvoiceNeedles: readonly string[],
  seriesToken: string,
  sellerTaxDigits: string,
  sellerTokens: readonly string[],
): { matched: true; verified: boolean } | null {
  if (EXCLUDED_CIT_RECEIPT_RETURN_KINDS.has(returnKind)) return null;
  const hasInvoiceMatch = hasAnyInvoiceToken(receiptNorm, docInvoiceNeedles);
  const hasBoundedMst = sellerTaxDigits.length >= 10 && hasBoundedDigits(receiptRaw, sellerTaxDigits);
  if (!hasInvoiceMatch && !hasBoundedMst) return null;
  if (!hasInvoiceMatch) {
    // Bounded seller MST alone without invoice number token stays received_pending_review
    // so one receipt never auto-verifies multiple invoices of the same seller.
    return { matched: true, verified: false };
  }
  // Invoice number token matched: require corroborating bounded seller MST, invoice series,
  // or distinctive seller name token before auto-verifying (otherwise cap at received_pending_review).
  const corroborated =
    hasBoundedMst ||
    (seriesToken.length >= 3 && hasExactToken(receiptNorm, seriesToken)) ||
    sellerTokens.some((tok) => hasExactToken(receiptNorm, tok));
  return { matched: true, verified: corroborated };
}

interface CandidateBankLineRow {
  id: string;
  value_date: string;
  amount: string;
  description: string;
  bank_ref: string | null;
}

function indexCandidateBankLinesByAbsAmount(
  bankLines: readonly CandidateBankLineRow[],
): Map<string, CandidateBankLineRow[]> {
  const byAmount = new Map<string, CandidateBankLineRow[]>();
  for (const line of bankLines) {
    const key = canonical(money(line.amount).abs());
    const bucket = byAmount.get(key);
    if (bucket) bucket.push(line);
    else byAmount.set(key, [line]);
  }
  return byAmount;
}

function pickCandidateBankLine(
  doc: {
    invoiceDate: string;
    invoiceNumber: string;
    sellerName: string;
    sellerTaxCode: string | null;
    total: string;
  },
  bankLinesByAbsAmount: ReadonlyMap<string, readonly CandidateBankLineRow[]>,
  alreadyClaimedLineIds: Set<string>,
): string | null {
  const docTotal = money(doc.total);
  if (!docTotal.greaterThan(0)) return null;
  const sameAmountLines = bankLinesByAbsAmount.get(canonical(docTotal));
  if (!sameAmountLines || sameAmountLines.length === 0) return null;

  const minDate = addDays(doc.invoiceDate, -BANK_MATCH_BEFORE_DAYS);
  const maxDate = addDays(doc.invoiceDate, BANK_MATCH_AFTER_DAYS);

  const exactAmountLines = sameAmountLines.filter(
    (line) =>
      !alreadyClaimedLineIds.has(line.id) &&
      line.value_date >= minDate &&
      line.value_date <= maxDate,
  );
  if (exactAmountLines.length === 0) return null;

  const invNeedles = invoiceNumberNeedles(doc.invoiceNumber);
  const taxNeedle = doc.sellerTaxCode?.replace(/\D/g, '') ?? '';
  const sellerTokens = distinctiveSellerTokens(doc.sellerName);

  let bestId: string | null = null;
  let bestScore = -1;
  for (const line of exactAmountLines) {
    const descNorm = normalizeToken(`${line.description} ${line.bank_ref ?? ''}`);
    let score = 0;
    if (hasAnyInvoiceToken(descNorm, invNeedles)) score += 100;
    if (taxNeedle.length >= 10 && `${line.description} ${line.bank_ref ?? ''}`.replace(/\D/g, '').includes(taxNeedle)) {
      score += 80;
    }
    if (sellerTokens.some((tok) => descNorm.includes(tok))) score += 40;
    if (line.value_date >= doc.invoiceDate) score += 5;
    if (score > bestScore) {
      bestScore = score;
      bestId = line.id;
    }
  }

  // Require either a text signal or a unique exact-amount outflow in the payment window.
  if (bestScore >= 40) return bestId;
  if (exactAmountLines.length === 1) return exactAmountLines[0]!.id;
  return null;
}

/**
 * Reusable server helper evaluating the per-invoice CIT deductible expense evidence checklist
 * for one (org_id, legal_entity_id, month). Shared directly by finance.cit_evidence.period
 * and Wave 8B Folder 04_CIT_Expense_Evidence.
 */
export async function evaluateCitExpenseEvidencePeriod(
  ctx: QueryContext,
  input: CitEvidenceChecklistAsk,
): Promise<CitEvidenceChecklistResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const b = monthBounds(input.month);
  const today = await databaseToday(ctx.trx);

  // Stage 1: bounded purchase document scan (in-period by invoice_date hitting
  // purchase_document_direction_date_idx UNION ALL strictly disjoint cross-period posted in
  // selected month) + CIT rate, awaited sequentially on ctx.trx (single pg.Client).
  const rawDocsRes = await sql<{
      id: string;
      invoice_date: string;
      due_date: string | null;
      canonical_party_id: string | null;
      party_name: string | null;
      party_kind: string | null;
      tax_code: string | null;
      invoice_series: string;
      invoice_number: string;
      currency: string;
      subtotal: string;
      vat_amount: string;
      total: string;
      foreign_total: string | null;
      payment_method: string | null;
    }>`
      WITH in_period_ids AS (
        SELECT d.id
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.direction = 'purchase'
          AND d.invoice_date >= ${b.from}::date
          AND d.invoice_date <= ${b.last}::date
          AND d.legal_entity_id = ${entity}::uuid
      ),
      cross_period_candidates AS MATERIALIZED (
        SELECT
          d.id,
          e.id AS entry_id,
          e.source_id,
          e.source_revision
        FROM ludy_finance.journal_entry e
        JOIN ludy_finance.purchase_document d
          ON d.org_id = e.org_id
         AND d.id = e.source_id
         AND d.legal_entity_id = e.legal_entity_id
         AND d.direction = 'purchase'
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${entity}::uuid
          AND e.source_type = ${INVOICE_SOURCE}
          AND e.entry_date >= ${b.from}::date
          AND e.entry_date <= ${b.last}::date
          AND e.reverses_entry_id IS NULL
          AND (d.invoice_date < ${b.from}::date OR d.invoice_date > ${b.last}::date)
      ),
      cross_period_ids AS (
        SELECT DISTINCT c.id
        FROM cross_period_candidates c
        WHERE NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry later
          WHERE later.org_id = ${ctx.orgId}::uuid
            AND later.source_type = ${INVOICE_SOURCE}
            AND later.source_id = c.source_id
            AND later.source_revision > c.source_revision
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.reverses_entry_id = c.entry_id
        )
      ),
      scoped_doc_ids AS (
        SELECT id FROM in_period_ids
        UNION ALL
        SELECT id FROM cross_period_ids
      )
      SELECT
        d.id::text AS id,
        pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
        pg_catalog.to_char(d.due_date, 'YYYY-MM-DD') AS due_date,
        COALESCE(p.duplicate_of, d.party_id)::text AS canonical_party_id,
        COALESCE(kp.name, p.name) AS party_name,
        COALESCE(kp.kind, p.kind) AS party_kind,
        COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS tax_code,
        d.invoice_series,
        d.invoice_number,
        d.currency,
        d.subtotal::text AS subtotal,
        d.vat_amount::text AS vat_amount,
        d.total::text AS total,
        d.foreign_total::text AS foreign_total,
        d.payment_method
      FROM scoped_doc_ids s
      JOIN ludy_finance.purchase_document d
        ON d.org_id = ${ctx.orgId}::uuid AND d.id = s.id AND d.legal_entity_id = ${entity}::uuid
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      LEFT JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
      WHERE NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = d.org_id AND v.document_id = d.id
      )
      ORDER BY d.invoice_date DESC, d.id ASC
      LIMIT ${CIT_EVIDENCE_SCAN_DOC_LIMIT + 1}`.execute(ctx.trx);
  const citRate = await resolveCitRate(ctx, entity, b);

  const rawDocs = rawDocsRes.rows;
  const sourceTruncated = rawDocs.length > CIT_EVIDENCE_SCAN_DOC_LIMIT;
  const docs = sourceTruncated ? rawDocs.slice(0, CIT_EVIDENCE_SCAN_DOC_LIMIT) : rawDocs;

  if (docs.length === 0) {
    return evaluateCitExpenseEvidence([], {
      month: b.month,
      legalEntityId: entity,
      asOfDate: today,
      citRate,
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      sourceTruncated: false,
    });
  }

  const docIds = docs.map((d) => d.id);
  let minInvoiceDate = docs[0]!.invoice_date;
  let maxInvoiceDate = docs[0]!.invoice_date;
  for (const d of docs) {
    if (d.invoice_date < minInvoiceDate) minInvoiceDate = d.invoice_date;
    if (d.invoice_date > maxInvoiceDate) maxInvoiceDate = d.invoice_date;
  }
  const bankWindowFrom = addDays(minInvoiceDate, -BANK_MATCH_BEFORE_DAYS);
  const bankWindowTo = addDays(maxInvoiceDate, BANK_MATCH_AFTER_DAYS);
  const receiptPeriods = receiptPeriodsForMonth(b.month);

  // Stage 2: batched sargable enrichment queries across all scanned docIds (zero N+1),
  // awaited sequentially on ctx.trx so a single pg.Client never queues concurrent queries.
  const purchaseLinesRes = await sql<{
    document_id: string;
    debit_account: string | null;
    description: string;
    has_source_link: boolean;
  }>`
      SELECT
        pl.document_id::text AS document_id,
        pl.debit_account,
        pl.description,
        (pl.source_kind IS NOT NULL) AS has_source_link
      FROM ludy_finance.purchase_line pl
      WHERE pl.org_id = ${ctx.orgId}::uuid
        AND pl.legal_entity_id = ${entity}::uuid
        AND pl.document_id = ANY(${docIds}::uuid[])`.execute(ctx.trx);

  const journalMetaRes = await sql<{
    document_id: string;
    entry_date: string;
    description: string;
    account_code: string;
  }>`
      WITH target_ids AS MATERIALIZED (
        SELECT DISTINCT u.id
        FROM pg_catalog.unnest(${docIds}::uuid[]) AS u(id)
      ),
      live_entries AS MATERIALIZED (
        SELECT
          e.id,
          e.source_id,
          e.entry_date,
          e.description,
          pg_catalog.row_number() OVER (
            PARTITION BY e.source_id
            ORDER BY e.source_revision DESC
          ) AS rn
        FROM target_ids t
        JOIN ludy_finance.journal_entry e
          ON e.org_id = ${ctx.orgId}::uuid
         AND e.source_type = ${INVOICE_SOURCE}
         AND e.source_id = t.id
        WHERE e.legal_entity_id = ${entity}::uuid
          AND e.reverses_entry_id IS NULL
      )
      SELECT
        le.source_id::text AS document_id,
        pg_catalog.to_char(le.entry_date, 'YYYY-MM-DD') AS entry_date,
        COALESCE(le.description, '') AS description,
        jl.account_code
      FROM live_entries le
      JOIN ludy_finance.journal_line jl
        ON jl.org_id = ${ctx.orgId}::uuid
       AND jl.legal_entity_id = ${entity}::uuid
       AND jl.entry_id = le.id
      WHERE le.rn = 1
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = ${ctx.orgId}::uuid AND r.reverses_entry_id = le.id
        )
        AND jl.debit > 0
        AND jl.account_code NOT LIKE '133%'`.execute(ctx.trx);

  const vatChecksRes = await sql<{ document_id: string; outcome: string }>`
      SELECT DISTINCT ON (c.document_id)
        c.document_id::text AS document_id,
        c.outcome
      FROM ludy_finance.input_vat_check c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entity}::uuid
        AND c.document_id = ANY(${docIds}::uuid[])
      ORDER BY c.document_id, c.created_at DESC, c.id DESC`.execute(ctx.trx);

  const supplierPaymentsRes = await sql<{
    document_id: string;
    currency: string;
    paid_amount: string;
    bank_line_id: string | null;
  }>`
      SELECT
        sp.purchase_document_id::text AS document_id,
        pg_catalog.upper(pg_catalog.btrim(sp.currency)) AS currency,
        COALESCE(pg_catalog.sum(sp.amount), 0)::text AS paid_amount,
        (pg_catalog.array_agg(linked.bank_line_id ORDER BY sp.id) FILTER (WHERE linked.bank_line_id IS NOT NULL))[1]::text AS bank_line_id
      FROM ludy_finance.supplier_payment sp
      LEFT JOIN LATERAL (
        SELECT COALESCE(
          cv.bank_line_id,
          (
            SELECT blvl.bank_line_id
            FROM ludy_finance.bank_line_voucher_link blvl
            WHERE blvl.org_id = cv.org_id
              AND blvl.legal_entity_id = cv.legal_entity_id
              AND blvl.voucher_id = cv.id
              AND blvl.unlinked_at IS NULL
            ORDER BY blvl.linked_at DESC
            LIMIT 1
          )
        ) AS bank_line_id
        FROM ludy_finance.cash_voucher cv
        WHERE cv.org_id = sp.org_id
          AND cv.legal_entity_id = sp.legal_entity_id
          AND cv.supplier_payment_id = sp.id
          AND NOT ${reversedSource('cv', VOUCHER_SOURCE)}
        ORDER BY cv.id DESC
        LIMIT 1
      ) linked ON true
      WHERE sp.org_id = ${ctx.orgId}::uuid
        AND sp.legal_entity_id = ${entity}::uuid
        AND sp.purchase_document_id = ANY(${docIds}::uuid[])
        AND sp.status = 'paid'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.cash_voucher cvr
          WHERE cvr.org_id = sp.org_id
            AND cvr.legal_entity_id = sp.legal_entity_id
            AND cvr.supplier_payment_id = sp.id
            AND ${reversedSource('cvr', VOUCHER_SOURCE)}
        )
      GROUP BY sp.purchase_document_id, pg_catalog.upper(pg_catalog.btrim(sp.currency))`.execute(ctx.trx);

  // Reuses the 4-way non-cash bank cash_voucher settlement CTE from tax-risk-audit.ts
  // while surfacing bank_line_id via cash_voucher.bank_line_id or active bank_line_voucher_link
  // and separating FX settlements (cash_voucher.fx_settlements) for fx_bank_transfer auto-detection.
  const matchedVouchersRes = await sql<{
    document_id: string;
    voucher_amount: string;
    fx_voucher_amount: string;
    fx_voucher_foreign: string;
    bank_line_id: string | null;
  }>`
      WITH target_ids AS MATERIALIZED (
        SELECT DISTINCT u.id
        FROM pg_catalog.unnest(${docIds}::uuid[]) AS u(id)
      ),
      target_docs AS MATERIALIZED (
        SELECT
          d.id,
          COALESCE(pd.duplicate_of, d.party_id) AS party_group_id,
          d.invoice_series,
          d.invoice_number
        FROM target_ids t
        JOIN ludy_finance.purchase_document d
          ON d.org_id = ${ctx.orgId}::uuid
         AND d.id = t.id
         AND d.legal_entity_id = ${entity}::uuid
        LEFT JOIN ludy_kernel.party pd
          ON pd.org_id = d.org_id AND pd.id = d.party_id
      ),
      distinct_party_groups AS MATERIALIZED (
        SELECT DISTINCT party_group_id
        FROM target_docs
        WHERE party_group_id IS NOT NULL
      ),
      target_party_ids AS MATERIALIZED (
        SELECT
          p.id AS raw_party_id,
          COALESCE(p.duplicate_of, p.id) AS party_group_id
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND (
            p.id IN (SELECT party_group_id FROM distinct_party_groups)
            OR p.duplicate_of IN (SELECT party_group_id FROM distinct_party_groups)
          )
      ),
      active_bank_vouchers AS (
        SELECT
          cv.org_id,
          cv.id AS voucher_id,
          tp.party_group_id,
          cv.amount,
          cv.fx_settlements,
          COALESCE(
            cv.bank_line_id,
            (
              SELECT blvl.bank_line_id
              FROM ludy_finance.bank_line_voucher_link blvl
              WHERE blvl.org_id = cv.org_id
                AND blvl.legal_entity_id = cv.legal_entity_id
                AND blvl.voucher_id = cv.id
                AND blvl.unlinked_at IS NULL
              ORDER BY blvl.linked_at DESC
              LIMIT 1
            )
          ) AS resolved_bank_line_id,
          q.payload AS proposal_payload
        FROM target_party_ids tp
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.party_id = tp.raw_party_id
         AND cv.party_id IS NOT NULL
         AND cv.legal_entity_id = ${entity}::uuid
         AND cv.voucher_type = 'bank_debit'
         AND cv.supplier_payment_id IS NULL
        LEFT JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
      ),
      per_voucher_doc AS (
        -- 1. Explicit per-invoice allocations (payload.invoiceAllocations)
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          bv.resolved_bank_line_id,
          (elem ->> 'amount')::numeric AS applied,
          0::numeric AS fx_applied,
          0::numeric AS fx_foreign_applied
        FROM active_bank_vouchers bv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE
            WHEN bv.proposal_payload IS NOT NULL
              AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') = 'array'
            THEN bv.proposal_payload -> 'invoiceAllocations'
            ELSE '[]'::jsonb
          END
        ) AS elem
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.id::text = pg_catalog.lower(elem ->> 'documentId')
        WHERE (elem ->> 'amount') ~ '^[0-9]{1,15}(\\.[0-9]+)?$'
        UNION ALL
        -- 2. Net-of-fee bank settlements (payload.feeSettlement)
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          bv.resolved_bank_line_id,
          (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}')::numeric AS applied,
          0::numeric AS fx_applied,
          0::numeric AS fx_foreign_applied
        FROM active_bank_vouchers bv
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.id::text = pg_catalog.lower(bv.proposal_payload #>> '{feeSettlement,documentId}')
        WHERE bv.proposal_payload IS NOT NULL
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') = 'object'
          AND (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}') ~ '^[0-9]{1,15}(\\.[0-9]+)?$'
        UNION ALL
        -- 3. FX settlements (cash_voucher.fx_settlements bookVnd & foreignAmount)
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          bv.resolved_bank_line_id,
          (elem ->> 'bookVnd')::numeric AS applied,
          (elem ->> 'bookVnd')::numeric AS fx_applied,
          CASE
            WHEN (elem ->> 'foreignAmount') ~ '^[0-9]{1,15}(\\.[0-9]+)?$'
            THEN (elem ->> 'foreignAmount')::numeric
            ELSE 0::numeric
          END AS fx_foreign_applied
        FROM active_bank_vouchers bv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE
            WHEN bv.fx_settlements IS NOT NULL
              AND pg_catalog.jsonb_typeof(bv.fx_settlements) = 'array'
            THEN bv.fx_settlements
            ELSE '[]'::jsonb
          END
        ) AS elem
        JOIN target_docs td
          ON td.id::text = pg_catalog.lower(elem ->> 'documentId')
        WHERE (elem ->> 'bookVnd') ~ '^[0-9]+(\\.[0-9]+)?$'
        UNION ALL
        -- 4. Single-invoice proposal matchedBy.invoice fallback (capped to actual 331 payable debit)
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          bv.resolved_bank_line_id,
          GREATEST(0, LEAST(bv.amount::numeric, COALESCE(x.settled_331, 0))) AS applied,
          0::numeric AS fx_applied,
          0::numeric AS fx_foreign_applied
        FROM active_bank_vouchers bv
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.invoice_series = bv.proposal_payload #>> '{matchedBy,invoice,series}'
         AND td.invoice_number = bv.proposal_payload #>> '{matchedBy,invoice,number}'
        CROSS JOIN LATERAL (
          SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0) AS settled_331
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l
            ON l.org_id = e.org_id AND l.entry_id = e.id
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.legal_entity_id = ${entity}::uuid
            AND e.source_type = ${VOUCHER_SOURCE}
            AND e.source_id = bv.voucher_id
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND ${prefixConditionSql(sql.ref('l.account_code'), '331')}
        ) x
        WHERE bv.fx_settlements IS NULL
          AND bv.proposal_payload IS NOT NULL
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') IS DISTINCT FROM 'object'
          AND bv.proposal_payload #>> '{matchedBy,invoice,number}' IS NOT NULL
        UNION ALL
        -- 5a. Active bank cash_voucher linked directly via cash_voucher.bank_line_id (hits cash_voucher_bank_line_idx);
        --     excluded when the voucher carries explicit invoiceAllocations / feeSettlement / fx_settlements.
        SELECT
          td.id AS document_id,
          cv.org_id,
          cv.id AS voucher_id,
          dri.bank_line_id AS resolved_bank_line_id,
          cv.amount::numeric AS applied,
          0::numeric AS fx_applied,
          0::numeric AS fx_foreign_applied
        FROM ludy_finance.document_request_item dri
        JOIN target_docs td
          ON td.id = dri.matched_document_id
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.bank_line_id = dri.bank_line_id
         AND cv.legal_entity_id = ${entity}::uuid
         AND cv.voucher_type = 'bank_debit'
         AND cv.supplier_payment_id IS NULL
         AND cv.fx_settlements IS NULL
        LEFT JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
        WHERE dri.org_id = ${ctx.orgId}::uuid
          AND dri.legal_entity_id = ${entity}::uuid
          AND dri.matched_document_id IS NOT NULL
          AND dri.status = 'matched'
          AND (
            q.payload IS NULL
            OR (
              pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
              AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') IS DISTINCT FROM 'object'
            )
          )
        UNION ALL
        -- 5b. Active bank cash_voucher linked via active bank_line_voucher_link;
        --     excluded when the voucher carries explicit invoiceAllocations / feeSettlement / fx_settlements.
        SELECT
          td.id AS document_id,
          cv.org_id,
          cv.id AS voucher_id,
          dri.bank_line_id AS resolved_bank_line_id,
          cv.amount::numeric AS applied,
          0::numeric AS fx_applied,
          0::numeric AS fx_foreign_applied
        FROM ludy_finance.document_request_item dri
        JOIN target_docs td
          ON td.id = dri.matched_document_id
        JOIN ludy_finance.bank_line_voucher_link blvl
          ON blvl.org_id = dri.org_id
         AND blvl.legal_entity_id = dri.legal_entity_id
         AND blvl.bank_line_id = dri.bank_line_id
         AND blvl.unlinked_at IS NULL
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = blvl.org_id
         AND cv.id = blvl.voucher_id
         AND cv.legal_entity_id = ${entity}::uuid
         AND cv.voucher_type = 'bank_debit'
         AND cv.supplier_payment_id IS NULL
         AND cv.fx_settlements IS NULL
        LEFT JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
        WHERE dri.org_id = ${ctx.orgId}::uuid
          AND dri.legal_entity_id = ${entity}::uuid
          AND dri.matched_document_id IS NOT NULL
          AND dri.status = 'matched'
          AND (
            q.payload IS NULL
            OR (
              pg_catalog.jsonb_typeof(q.payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
              AND pg_catalog.jsonb_typeof(q.payload -> 'feeSettlement') IS DISTINCT FROM 'object'
            )
          )
      ),
      deduped AS (
        SELECT
          document_id,
          org_id,
          voucher_id AS id,
          (pg_catalog.array_agg(resolved_bank_line_id) FILTER (WHERE resolved_bank_line_id IS NOT NULL))[1] AS bank_line_id,
          pg_catalog.max(applied) AS applied,
          pg_catalog.max(fx_applied) AS fx_applied,
          pg_catalog.max(fx_foreign_applied) AS fx_foreign_applied
        FROM per_voucher_doc
        GROUP BY document_id, org_id, voucher_id
      ),
      live_deduped AS (
        SELECT d.document_id, d.bank_line_id, d.applied, d.fx_applied, d.fx_foreign_applied
        FROM deduped d
        WHERE NOT ${reversedSource('d', VOUCHER_SOURCE)}
      )
      SELECT
        document_id::text AS document_id,
        COALESCE(pg_catalog.sum(applied), 0)::text AS voucher_amount,
        COALESCE(pg_catalog.sum(fx_applied), 0)::text AS fx_voucher_amount,
        COALESCE(pg_catalog.sum(fx_foreign_applied), 0)::text AS fx_voucher_foreign,
        (pg_catalog.array_agg(bank_line_id ORDER BY bank_line_id) FILTER (WHERE bank_line_id IS NOT NULL))[1]::text AS bank_line_id
      FROM live_deduped
      GROUP BY document_id`.execute(ctx.trx);

  // Hits fixed_asset_source_uq (org_id, source_document_id, source_line_no)
  const fixedAssetsRes = await sql<{ document_id: string }>`
      SELECT DISTINCT fa.source_document_id::text AS document_id
      FROM ludy_finance.fixed_asset fa
      WHERE fa.org_id = ${ctx.orgId}::uuid
        AND fa.legal_entity_id = ${entity}::uuid
        AND fa.source_document_id = ANY(${docIds}::uuid[])`.execute(ctx.trx);

  // Hits tax_risk_explanation_entity_period_finding_idx (org_id, legal_entity_id, period, finding_key, version DESC)
  const explanationsRes = await sql<{
    finding_key: string;
    finding_code: string;
    evidence_snapshot: unknown;
    file_id: string;
    filename: string;
  }>`
      SELECT DISTINCT ON (e.finding_key)
        e.finding_key,
        e.finding_code,
        e.evidence_snapshot,
        e.attachment_file_id::text AS file_id,
        f.filename
      FROM ludy_finance.tax_risk_explanation e
      JOIN ludy_kernel.file f
        ON f.org_id = e.org_id AND f.id = e.attachment_file_id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.period = ${b.month}
        AND e.attachment_file_id IS NOT NULL
      ORDER BY e.finding_key, e.version DESC
      LIMIT ${EXPLANATION_ROWS_CAP + 1}`.execute(ctx.trx);
  const explanationsTruncated = explanationsRes.rows.length > EXPLANATION_ROWS_CAP;
  const explanationRows = explanationsTruncated
    ? explanationsRes.rows.slice(0, EXPLANATION_ROWS_CAP)
    : explanationsRes.rows;

  // Direct routed intake items scoped strictly to our scanned docIds (never silently dropped by heuristic rows),
  // plus bounded unrouted supporting_doc items for heuristic fallback. Truncation in either sets sourceTruncated.
  const directIntakeRes = await sql<{
    file_id: string;
    filename: string;
    status: string;
    routed_entity_id: string;
  }>`
      SELECT
        i.file_id::text AS file_id,
        i.filename,
        i.status,
        i.routed_entity_id::text AS routed_entity_id
      FROM ludy_finance.intake_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.legal_entity_id = ${entity}::uuid
        AND i.status IN ('approved', 'routed', 'classified', 'pending')
        AND i.routed_entity_id = ANY(${docIds}::uuid[])
      ORDER BY i.created_at DESC
      LIMIT ${DIRECT_INTAKE_ROWS_CAP + 1}`.execute(ctx.trx);
  const directIntakeTruncated = directIntakeRes.rows.length > DIRECT_INTAKE_ROWS_CAP;
  const directIntakeRows = directIntakeTruncated
    ? directIntakeRes.rows.slice(0, DIRECT_INTAKE_ROWS_CAP)
    : directIntakeRes.rows;

  const heuristicIntakeRes = await sql<{
    file_id: string;
    filename: string;
    status: string;
    extracted_preview: unknown;
  }>`
      SELECT
        i.file_id::text AS file_id,
        i.filename,
        i.status,
        i.extracted_preview
      FROM ludy_finance.intake_item i
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND i.legal_entity_id = ${entity}::uuid
        AND i.status IN ('approved', 'routed', 'classified', 'pending')
        AND i.routed_entity_id IS NULL
        AND i.target_kind = 'supporting_doc'
        AND i.created_at >= (${b.from}::date - 35)
        AND i.created_at < (${b.next}::date + 35)
      ORDER BY i.created_at DESC
      LIMIT ${SUPPORT_ROWS_CAP + 1}`.execute(ctx.trx);
  const heuristicIntakeTruncated = heuristicIntakeRes.rows.length > SUPPORT_ROWS_CAP;
  const heuristicIntakeRows = heuristicIntakeTruncated
    ? heuristicIntakeRes.rows.slice(0, SUPPORT_ROWS_CAP)
    : heuristicIntakeRes.rows;

  // For cross-period invoices (invoice_date outside selected YYYY-MM), fetch full same-day seller totals
  // across ALL non-voided purchase documents on those exact dates so split invoices posted in another
  // month still contribute to the 5M / 20M same-day seller aggregate.
  const crossPeriodDates = [
    ...new Set(docs.filter((d) => d.invoice_date < b.from || d.invoice_date > b.last).map((d) => d.invoice_date)),
  ];
  const crossPeriodSameDayTotals = new Map<string, string>();
  if (crossPeriodDates.length > 0) {
    const crossDayDocsRes = await sql<{
      invoice_date: string;
      canonical_party_id: string | null;
      tax_code: string | null;
      total: string;
    }>`
      SELECT
        pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
        COALESCE(p.duplicate_of, d.party_id)::text AS canonical_party_id,
        COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS tax_code,
        d.total::text AS total
      FROM ludy_finance.purchase_document d
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      LEFT JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${entity}::uuid
        AND d.direction = 'purchase'
        AND d.invoice_date = ANY(${crossPeriodDates}::date[])
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )`.execute(ctx.trx);
    const accum = new Map<string, ReturnType<typeof money>>();
    for (const row of crossDayDocsRes.rows) {
      const totalDec = money(row.total);
      if (!totalDec.greaterThan(0)) continue;
      const seller = normalizeSellerKey(row.tax_code, row.canonical_party_id);
      if (!seller) continue;
      const key = `${seller.key}\0${row.invoice_date}`;
      accum.set(key, (accum.get(key) ?? money(0)).plus(totalDec));
    }
    for (const [key, dec] of accum.entries()) {
      crossPeriodSameDayTotals.set(key, canonical(dec));
    }
  }

  const taxReceiptsRes = await sql<{
    file_id: string;
    file_name: string;
    return_kind: string;
    receipt_number: string | null;
  }>`
      SELECT
        r.file_id::text AS file_id,
        r.file_name,
        r.return_kind,
        r.receipt_number
      FROM ludy_finance.tax_filing_receipt r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${entity}::uuid
        AND r.period = ANY(${receiptPeriods}::text[])
        AND r.return_kind NOT IN ('vat_01_gtgt', 'cit_03_tndn', 'fs_annual')
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.tax_filing_receipt s
          WHERE s.org_id = r.org_id AND s.supersedes_receipt_id = r.id
        )
      ORDER BY r.submitted_on DESC, r.created_at DESC
      LIMIT ${RECEIPT_ROWS_CAP + 1}`.execute(ctx.trx);
  const taxReceiptsTruncated = taxReceiptsRes.rows.length > RECEIPT_ROWS_CAP;
  const taxReceiptRows = taxReceiptsTruncated
    ? taxReceiptsRes.rows.slice(0, RECEIPT_ROWS_CAP)
    : taxReceiptsRes.rows;

  const candidateBankLinesRes = await sql<CandidateBankLineRow>`
      SELECT
        bl.id::text AS id,
        pg_catalog.to_char(bl.value_date, 'YYYY-MM-DD') AS value_date,
        bl.amount::text AS amount,
        bl.description,
        bl.bank_ref
      FROM ludy_finance.bank_line bl
      WHERE bl.org_id = ${ctx.orgId}::uuid
        AND bl.legal_entity_id = ${entity}::uuid
        AND bl.amount < 0
        AND bl.value_date >= ${bankWindowFrom}::date
        AND bl.value_date <= ${bankWindowTo}::date
        AND ${notFeedRemovedBankLine('bl')}
      ORDER BY bl.value_date DESC, bl.id ASC
      LIMIT ${CANDIDATE_BANK_LINES_CAP + 1}`.execute(ctx.trx);
  const candidateBankLinesTruncated = candidateBankLinesRes.rows.length > CANDIDATE_BANK_LINES_CAP;
  const candidateBankLineRows = candidateBankLinesTruncated
    ? candidateBankLinesRes.rows.slice(0, CANDIDATE_BANK_LINES_CAP)
    : candidateBankLinesRes.rows;

  // Index Stage 2 outputs in memory per document_id.
  const lineAccountsByDoc = new Map<string, Set<string>>();
  const lineDescriptionsByDoc = new Map<string, string[]>();
  const purchaseLineSourceLinkedDocs = new Set<string>();
  for (const r of purchaseLinesRes.rows) {
    if (r.has_source_link) purchaseLineSourceLinkedDocs.add(r.document_id);
    if (r.debit_account) {
      let set = lineAccountsByDoc.get(r.document_id);
      if (!set) {
        set = new Set();
        lineAccountsByDoc.set(r.document_id, set);
      }
      set.add(r.debit_account);
    }
    if (r.description) {
      let list = lineDescriptionsByDoc.get(r.document_id);
      if (!list) {
        list = [];
        lineDescriptionsByDoc.set(r.document_id, list);
      }
      list.push(r.description);
    }
  }

  const entryDateByDoc = new Map<string, string>();
  const entryDescriptionByDoc = new Map<string, string>();
  for (const r of journalMetaRes.rows) {
    if (!entryDateByDoc.has(r.document_id)) entryDateByDoc.set(r.document_id, r.entry_date);
    if (!entryDescriptionByDoc.has(r.document_id) && r.description) {
      entryDescriptionByDoc.set(r.document_id, r.description);
    }
    let set = lineAccountsByDoc.get(r.document_id);
    if (!set) {
      set = new Set();
      lineAccountsByDoc.set(r.document_id, set);
    }
    set.add(r.account_code);
  }

  const paidByInputVatCheckDocs = new Set<string>();
  for (const r of vatChecksRes.rows) {
    if (r.outcome === 'paid_by_bank') paidByInputVatCheckDocs.add(r.document_id);
  }

  const supplierPaidVndByDoc = new Map<string, ReturnType<typeof money>>();
  const supplierPaidForeignByDoc = new Map<string, ReturnType<typeof money>>();
  const matchedBankLineByDoc = new Map<string, string>();

  const docCurrencyById = new Map(docs.map((d) => [d.id, d.currency.trim().toUpperCase()]));
  for (const r of supplierPaymentsRes.rows) {
    const docCurrency = docCurrencyById.get(r.document_id) ?? 'VND';
    if (r.currency === 'VND') {
      const prev = supplierPaidVndByDoc.get(r.document_id) ?? money(0);
      supplierPaidVndByDoc.set(r.document_id, prev.plus(money(r.paid_amount)));
    } else if (r.currency === docCurrency) {
      const prev = supplierPaidForeignByDoc.get(r.document_id) ?? money(0);
      supplierPaidForeignByDoc.set(r.document_id, prev.plus(money(r.paid_amount)));
    }
    if (r.bank_line_id && !matchedBankLineByDoc.has(r.document_id)) {
      matchedBankLineByDoc.set(r.document_id, r.bank_line_id);
    }
  }

  const bankVoucherSettledByDoc = new Map<string, ReturnType<typeof money>>();
  const fxBankVoucherSettledByDoc = new Map<string, ReturnType<typeof money>>();
  const fxBankVoucherSettledForeignByDoc = new Map<string, ReturnType<typeof money>>();
  for (const r of matchedVouchersRes.rows) {
    bankVoucherSettledByDoc.set(r.document_id, money(r.voucher_amount));
    fxBankVoucherSettledByDoc.set(r.document_id, money(r.fx_voucher_amount));
    fxBankVoucherSettledForeignByDoc.set(r.document_id, money(r.fx_voucher_foreign));
    if (r.bank_line_id && !matchedBankLineByDoc.has(r.document_id)) {
      matchedBankLineByDoc.set(r.document_id, r.bank_line_id);
    }
  }

  const fixedAssetDocs = new Set<string>(fixedAssetsRes.rows.map((r) => r.document_id));

  // Pre-index candidate bank lines once by canonical abs(amount) to avoid O(D*B) Decimal allocations.
  const candidateBankLinesByAbsAmount = indexCandidateBankLinesByAbsAmount(candidateBankLineRows);
  const claimedBankLines = new Set<string>(matchedBankLineByDoc.values());
  const candidateBankLineByDoc = new Map<string, string>();
  for (const d of docs) {
    if (matchedBankLineByDoc.has(d.id)) continue;
    const candidateId = pickCandidateBankLine(
      {
        invoiceDate: d.invoice_date,
        invoiceNumber: d.invoice_number,
        sellerName: d.party_name ?? '',
        sellerTaxCode: d.tax_code,
        total: d.total,
      },
      candidateBankLinesByAbsAmount,
      claimedBankLines,
    );
    if (candidateId) {
      candidateBankLineByDoc.set(d.id, candidateId);
      claimedBankLines.add(candidateId);
    }
  }

  // Stage 3: Batched Wave 6A document_request_item lookup hitting document_request_item_bank_line_idx
  // (plus matched_document_id fallback) + batched ludy_kernel.file metadata lookup.
  const allBankLineIds = [...new Set([...matchedBankLineByDoc.values(), ...candidateBankLineByDoc.values()])];
  const docReqRows =
    allBankLineIds.length > 0
      ? (
          await sql<{
            item_id: string;
            request_id: string;
            bank_line_id: string;
            matched_document_id: string | null;
            request_status: string;
            item_status: string;
            due_date: string;
            received_file_ids: string[];
            general_file_ids: string[];
            link_token_hash: string | null;
            link_expires_at: Date | string | null;
            link_revoked_at: Date | string | null;
            created_at: Date | string;
          }>`
            SELECT
              item.id::text AS item_id,
              req.id::text AS request_id,
              item.bank_line_id::text AS bank_line_id,
              item.matched_document_id::text AS matched_document_id,
              req.status AS request_status,
              item.status AS item_status,
              pg_catalog.to_char(req.due_date, 'YYYY-MM-DD') AS due_date,
              item.received_file_ids,
              req.general_file_ids,
              req.link_token_hash,
              req.link_expires_at,
              req.link_revoked_at,
              item.created_at
            FROM ludy_finance.document_request_item item
            JOIN ludy_finance.document_request req
              ON req.org_id = item.org_id AND req.id = item.request_id
            WHERE item.org_id = ${ctx.orgId}::uuid
              AND item.legal_entity_id = ${entity}::uuid
              AND req.status <> 'cancelled'
              AND item.status <> 'waived'
              AND item.bank_line_id = ANY(${allBankLineIds}::uuid[])
            UNION
            SELECT
              item.id::text AS item_id,
              req.id::text AS request_id,
              item.bank_line_id::text AS bank_line_id,
              item.matched_document_id::text AS matched_document_id,
              req.status AS request_status,
              item.status AS item_status,
              pg_catalog.to_char(req.due_date, 'YYYY-MM-DD') AS due_date,
              item.received_file_ids,
              req.general_file_ids,
              req.link_token_hash,
              req.link_expires_at,
              req.link_revoked_at,
              item.created_at
            FROM ludy_finance.document_request_item item
            JOIN ludy_finance.document_request req
              ON req.org_id = item.org_id AND req.id = item.request_id
            WHERE item.org_id = ${ctx.orgId}::uuid
              AND item.legal_entity_id = ${entity}::uuid
              AND req.status <> 'cancelled'
              AND item.status <> 'waived'
              AND item.matched_document_id = ANY(${docIds}::uuid[])
            ORDER BY created_at DESC`.execute(ctx.trx)
        ).rows
      : (
          await sql<{
            item_id: string;
            request_id: string;
            bank_line_id: string;
            matched_document_id: string | null;
            request_status: string;
            item_status: string;
            due_date: string;
            received_file_ids: string[];
            general_file_ids: string[];
            link_token_hash: string | null;
            link_expires_at: Date | string | null;
            link_revoked_at: Date | string | null;
            created_at: Date | string;
          }>`
            SELECT
              item.id::text AS item_id,
              req.id::text AS request_id,
              item.bank_line_id::text AS bank_line_id,
              item.matched_document_id::text AS matched_document_id,
              req.status AS request_status,
              item.status AS item_status,
              pg_catalog.to_char(req.due_date, 'YYYY-MM-DD') AS due_date,
              item.received_file_ids,
              req.general_file_ids,
              req.link_token_hash,
              req.link_expires_at,
              req.link_revoked_at,
              item.created_at
            FROM ludy_finance.document_request_item item
            JOIN ludy_finance.document_request req
              ON req.org_id = item.org_id AND req.id = item.request_id
            WHERE item.org_id = ${ctx.orgId}::uuid
              AND item.legal_entity_id = ${entity}::uuid
              AND req.status <> 'cancelled'
              AND item.status <> 'waived'
              AND item.matched_document_id = ANY(${docIds}::uuid[])
            ORDER BY item.created_at DESC`.execute(ctx.trx)
        ).rows;

  // Filter out stale historical document_request_items whose bank line was subsequently unlinked
  // (mirrors documentRequestByBankLines in document-request.ts).
  const matchedDocReqLineIds = [
    ...new Set(docReqRows.filter((r) => r.item_status === 'matched').map((r) => r.bank_line_id)),
  ];
  const matchedLineStates =
    matchedDocReqLineIds.length > 0 ? await bankLineStates(ctx, matchedDocReqLineIds) : undefined;
  const liveDocReqRows = docReqRows.filter(
    (row) => row.item_status !== 'matched' || matchedLineStates?.get(row.bank_line_id)?.status === 'matched',
  );

  const allDocReqFileIds = new Set<string>();
  for (const row of liveDocReqRows) {
    for (const fid of row.received_file_ids ?? []) allDocReqFileIds.add(fid);
    for (const fid of row.general_file_ids ?? []) allDocReqFileIds.add(fid);
  }

  const fileNameById = new Map<string, string>();
  if (allDocReqFileIds.size > 0) {
    const fileIdList = [...allDocReqFileIds];
    const { rows: fileRows } = await sql<{ id: string; filename: string }>`
      SELECT f.id::text AS id, f.filename
      FROM ludy_kernel.file f
      WHERE f.org_id = ${ctx.orgId}::uuid
        AND f.id = ANY(${fileIdList}::uuid[])`.execute(ctx.trx);
    for (const f of fileRows) {
      fileNameById.set(f.id.toLowerCase(), f.filename);
    }
  }

  const docReqByBankLine = new Map<string, (typeof liveDocReqRows)[number]>();
  const docReqByMatchedDoc = new Map<string, (typeof liveDocReqRows)[number]>();
  for (const row of liveDocReqRows) {
    if (!docReqByBankLine.has(row.bank_line_id)) {
      docReqByBankLine.set(row.bank_line_id, row);
    }
    // Only treat a document_request_item as a matched-bank-line source when item_status === 'matched'
    // (already verified against bankLineStates above so unlinked or non-matched rows never falsely
    // classify bankLineMatchKind as 'matched').
    if (row.matched_document_id && row.item_status === 'matched' && !docReqByMatchedDoc.has(row.matched_document_id)) {
      docReqByMatchedDoc.set(row.matched_document_id, row);
    }
  }

  // Pre-compute normalized search metadata once (avoids O(docs * files) JSON.stringify & foldVietnamese).
  const preppedExplanations = explanationRows.map((exp) => {
    const snapshotStr = exp.evidence_snapshot ? JSON.stringify(exp.evidence_snapshot) : '';
    const rawCombined = `${exp.finding_key} ${exp.filename} ${snapshotStr}`;
    return {
      fileId: exp.file_id,
      filename: exp.filename,
      rawCombined,
      keyLower: exp.finding_key.toLowerCase(),
      keyNorm: normalizeToken(exp.finding_key),
      snapshotLower: snapshotStr.toLowerCase(),
      snapshotNorm: snapshotStr ? normalizeToken(snapshotStr) : '',
      fnameNorm: normalizeToken(exp.filename),
    };
  });

  const intakeByRoutedDoc = new Map<
    string,
    Array<{ fileId: string; filename: string; verified: boolean }>
  >();
  for (const item of directIntakeRows) {
    const verified = item.status === 'approved' || item.status === 'routed';
    const list = intakeByRoutedDoc.get(item.routed_entity_id);
    const entry = { fileId: item.file_id, filename: item.filename, verified };
    if (list) list.push(entry);
    else intakeByRoutedDoc.set(item.routed_entity_id, [entry]);
  }

  const supportingIntakeItems: Array<{
    fileId: string;
    filename: string;
    verified: boolean;
    rawCombined: string;
    fnameNorm: string;
    previewNorm: string;
  }> = heuristicIntakeRows.map((item) => {
    const verified = item.status === 'approved' || item.status === 'routed';
    const previewStr = item.extracted_preview ? JSON.stringify(item.extracted_preview) : '';
    return {
      fileId: item.file_id,
      filename: item.filename,
      verified,
      rawCombined: `${item.filename} ${previewStr}`,
      fnameNorm: normalizeToken(item.filename),
      previewNorm: previewStr ? normalizeToken(previewStr) : '',
    };
  });

  const preppedReceipts = taxReceiptRows.map((r) => {
    const combined = `${r.file_name} ${r.receipt_number ?? ''}`;
    return {
      fileId: r.file_id,
      filename: r.file_name,
      returnKind: r.return_kind,
      raw: combined,
      norm: normalizeToken(combined),
    };
  });

  const nowMs = Date.now();

  const inputs: CitEvidenceDocumentInput[] = docs.map((d) => {
    const matchedByDocReq = docReqByMatchedDoc.get(d.id);
    const matchedLineId = matchedBankLineByDoc.get(d.id) ?? matchedByDocReq?.bank_line_id ?? null;
    const candidateLineId = matchedLineId === null ? (candidateBankLineByDoc.get(d.id) ?? null) : null;
    const effectiveBankLineId = matchedLineId ?? candidateLineId;
    const bankLineMatchKind: 'matched' | 'candidate' | 'none' =
      matchedLineId !== null ? 'matched' : candidateLineId !== null ? 'candidate' : 'none';

    const bankLineDocReq = effectiveBankLineId ? docReqByBankLine.get(effectiveBankLineId) : undefined;
    // Never inherit a document_request_item already matched to a DIFFERENT invoice.
    const eligibleBankLineDocReq =
      bankLineDocReq &&
      (bankLineDocReq.matched_document_id === null || bankLineDocReq.matched_document_id === d.id)
        ? bankLineDocReq
        : undefined;
    const docReqRow = matchedByDocReq ?? eligibleBankLineDocReq;

    const documentRequest: CitEvidenceDocumentRequest | null = docReqRow
      ? {
          requestId: docReqRow.request_id,
          itemId: docReqRow.item_id,
          bankLineId: docReqRow.bank_line_id,
          requestStatus: docReqRow.request_status as CitEvidenceDocumentRequest['requestStatus'],
          itemStatus: docReqRow.item_status as CitEvidenceDocumentRequest['itemStatus'],
          dueDate: docReqRow.due_date,
          // Item-scoped received_file_ids count strictly separated from request-wide general_file_ids.
          receivedCount: new Set(docReqRow.received_file_ids ?? []).size,
          hasActiveLink: computeHasActiveLink(docReqRow, nowMs),
        }
      : null;

    const candidateFiles: CitEvidenceCandidateFile[] = [];
    const seenFiles = new Set<string>();
    const pushFile = (file: CitEvidenceCandidateFile): void => {
      const k = `${file.source}:${file.fileId.toLowerCase()}:${file.verified ? '1' : '0'}`;
      if (seenFiles.has(k)) return;
      seenFiles.add(k);
      candidateFiles.push(file);
    };

    // 1. Wave 6A document_request_item received_file_ids (item-scoped) + general_file_ids (request-wide).
    //    Item-scoped received_file_ids become verified when the item is matched to a live bank line;
    //    request-wide general_file_ids always remain verified=false (received_pending_review) until
    //    explicitly linked to an invoice, preventing cross-supplier leakage in multi-invoice requests.
    if (docReqRow) {
      const isVerified =
        docReqRow.item_status === 'matched' &&
        (bankLineMatchKind === 'matched' || docReqRow.matched_document_id === d.id);
      for (const fid of docReqRow.received_file_ids ?? []) {
        const fname = fileNameById.get(fid.toLowerCase());
        if (!fname) continue;
        pushFile({
          fileId: fid,
          filename: fname,
          source: 'document_request_item',
          verified: isVerified,
        });
      }
      for (const fid of docReqRow.general_file_ids ?? []) {
        const fname = fileNameById.get(fid.toLowerCase());
        if (!fname) continue;
        pushFile({
          fileId: fid,
          filename: fname,
          source: 'document_request_item',
          verified: false,
          requestWide: true,
        });
      }
    }

    const invNeedles = invoiceNumberNeedles(d.invoice_number);
    const sellerTaxDigits = d.tax_code?.replace(/\D/g, '') ?? '';
    const seriesToken = normalizeToken(d.invoice_series);
    const sellerTokens = distinctiveSellerTokens(d.party_name ?? '');
    const docIdLower = d.id.toLowerCase();

    // 2. tax_risk_explanation attachment_file_id:
    //    Exact documentId match -> verified=true; invoice-number-token match without documentId
    //    requires corroborating series / bounded seller MST / seller name token to be verified
    //    (otherwise capped at received_pending_review to prevent cross-supplier collisions).
    for (const exp of preppedExplanations) {
      const exactDocMatch =
        exp.keyLower.includes(docIdLower) || exp.snapshotLower.includes(docIdLower);
      const tokenMatch =
        !exactDocMatch &&
        (hasAnyInvoiceToken(exp.keyNorm, invNeedles) || hasAnyInvoiceToken(exp.fnameNorm, invNeedles));
      if (exactDocMatch || tokenMatch) {
        const corroborated =
          exactDocMatch ||
          (seriesToken.length >= 3 &&
            (hasExactToken(exp.fnameNorm, seriesToken) ||
              hasExactToken(exp.keyNorm, seriesToken) ||
              hasExactToken(exp.snapshotNorm, seriesToken))) ||
          (sellerTaxDigits.length >= 10 && hasBoundedDigits(exp.rawCombined, sellerTaxDigits)) ||
          sellerTokens.some(
            (tok) =>
              hasExactToken(exp.fnameNorm, tok) ||
              hasExactToken(exp.keyNorm, tok) ||
              hasExactToken(exp.snapshotNorm, tok),
          );
        pushFile({
          fileId: exp.fileId,
          filename: exp.filename,
          source: 'tax_risk_explanation',
          verified: corroborated,
        });
      }
    }

    // 3. intake_item linked directly via routed_entity_id (O(1)) or token-bounded invoice number match;
    //    heuristic supporting_doc matches without direct routed_entity_id require corroborating
    //    invoice series / seller MST / seller name token to remain verified (otherwise capped at
    //    received_pending_review to prevent cross-supplier invoice number collisions).
    for (const direct of intakeByRoutedDoc.get(d.id) ?? []) {
      pushFile({
        fileId: direct.fileId,
        filename: direct.filename,
        source: 'intake_item',
        verified: direct.verified,
      });
    }
    if (invNeedles.length > 0) {
      for (const item of supportingIntakeItems) {
        if (hasAnyInvoiceToken(item.fnameNorm, invNeedles) || hasAnyInvoiceToken(item.previewNorm, invNeedles)) {
          const corroborated =
            (seriesToken.length >= 3 &&
              (hasExactToken(item.fnameNorm, seriesToken) || hasExactToken(item.previewNorm, seriesToken))) ||
            (sellerTaxDigits.length >= 10 && hasBoundedDigits(item.rawCombined, sellerTaxDigits)) ||
            sellerTokens.some(
              (tok) => hasExactToken(item.fnameNorm, tok) || hasExactToken(item.previewNorm, tok),
            );
          pushFile({
            fileId: item.fileId,
            filename: item.filename,
            source: 'intake_item',
            verified: item.verified && corroborated,
          });
        }
      }
    }

    // 4. tax_filing_receipt (non-withholding periodic returns excluded; invoice number token requires
    //    corroborating bounded seller MST, series, or distinctive seller name token to auto-verify;
    //    uncorroborated invoice number or MST-only matches are capped at received_pending_review)
    if (invNeedles.length > 0 || sellerTaxDigits.length >= 10) {
      for (const receipt of preppedReceipts) {
        const match = matchTaxFilingReceiptForDoc(
          receipt.raw,
          receipt.norm,
          receipt.returnKind,
          invNeedles,
          seriesToken,
          sellerTaxDigits,
          sellerTokens,
        );
        if (match !== null) {
          pushFile({
            fileId: receipt.fileId,
            filename: receipt.filename,
            source: 'tax_filing_receipt',
            verified: match.verified,
          });
        }
      }
    }

    return {
      id: d.id,
      partyId: d.canonical_party_id,
      partyKind: d.party_kind,
      sellerName: d.party_name ?? '',
      sellerTaxCode: d.tax_code,
      invoiceSeries: d.invoice_series,
      invoiceNumber: d.invoice_number,
      invoiceDate: d.invoice_date,
      entryDate: entryDateByDoc.get(d.id) ?? null,
      dueDate: d.due_date,
      currency: d.currency,
      subtotal: d.subtotal,
      vatAmount: d.vat_amount,
      total: d.total,
      foreignTotal: d.foreign_total,
      paymentMethod: d.payment_method,
      debitAccounts: [...(lineAccountsByDoc.get(d.id) ?? [])],
      lineDescriptions: lineDescriptionsByDoc.get(d.id) ?? [],
      entryDescription: entryDescriptionByDoc.get(d.id) ?? null,
      paidByInputVatCheck: paidByInputVatCheckDocs.has(d.id),
      supplierPaymentSettledVnd: canonical(supplierPaidVndByDoc.get(d.id) ?? money(0)),
      supplierPaymentSettledForeign: canonical(supplierPaidForeignByDoc.get(d.id) ?? money(0)),
      bankVoucherSettledVnd: canonical(bankVoucherSettledByDoc.get(d.id) ?? money(0)),
      fxBankVoucherSettledVnd: canonical(fxBankVoucherSettledByDoc.get(d.id) ?? money(0)),
      fxBankVoucherSettledForeign: canonical(fxBankVoucherSettledForeignByDoc.get(d.id) ?? money(0)),
      hasFixedAssetRecord: fixedAssetDocs.has(d.id),
      hasPurchaseLineSourceLink: purchaseLineSourceLinkedDocs.has(d.id),
      bankLineId: effectiveBankLineId,
      bankLineMatchKind,
      documentRequest,
      candidateFiles,
    };
  });

  return evaluateCitExpenseEvidence(inputs, {
    month: b.month,
    legalEntityId: entity,
    asOfDate: today,
    citRate,
    ...(input.category !== undefined ? { category: input.category } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(crossPeriodSameDayTotals.size > 0 ? { sameDaySellerTotals: crossPeriodSameDayTotals } : {}),
    sourceTruncated:
      sourceTruncated ||
      directIntakeTruncated ||
      heuristicIntakeTruncated ||
      explanationsTruncated ||
      taxReceiptsTruncated ||
      candidateBankLinesTruncated,
  });
}

export const financeCitEvidencePeriodQuery = defineQuery({
  name: 'finance.cit_evidence.period',
  input: zCitEvidencePeriodInput,
  access: ALL,
  handler: (ctx, input): Promise<CitEvidenceChecklistResult> =>
    evaluateCitExpenseEvidencePeriod(ctx, input),
});
