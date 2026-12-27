// SPDX-License-Identifier: AGPL-3.0-only
// Batched, RLS-scoped queries & R1 audited export command for Wave 8B-1 (issue #11096):
// - finance.tb_supporting.period: 7-account Balance-Sheet Supporting-Docs Roll-Forward
//   (TK 131/141/242/244/331/335/341) using a single indexed period_balance_delta query
//   (prefixConditionSql with COLLATE pg_catalog.ucs_basic) + auto-harvested virtual roll-forward.
// - finance.tax_audit_dossier.preview: 5-folder Tax-Audit Dossier readiness preview
//   (month or fiscal_year respecting readFiscalYearEndMonth), directly reusing
//   evaluateCitExpenseEvidencePeriod from Wave 8A for Folder 04_CIT_Expense_Evidence.
// - finance.tax_audit_dossier.original_files: member+ metadata query for RPC-edge kernel.file.get
//   + readVerified binary reading of original invoice XML/PDF files.
// - finance.tax_audit_dossier.export: R1 audited command (owner/admin/member only; viewer forbidden)
//   returning base64 deterministic 5-folder ZIP + INDEX.csv + MANIFEST.sha256.json and recording
//   metadata-only audit_event via Runtime.execute().
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  TAX_AUDIT_DOSSIER_STATUS,
  TB_SUPPORTING_ACCOUNT_CODES,
  fiscalYearMonths,
  fiscalYearOfDate,
  isInternationalRegime,
  zId,
  zTaxAuditDossierAsk,
  zTaxAuditDossierExportAsk,
  zTbSupportingRollForwardAsk,
  type AccountingRegime,
  type TaxAuditDossierAsk,
  type TaxAuditDossierExportOut,
  type TaxAuditDossierMissingSourceFindingContract,
  type TaxAuditDossierPeriodStatusContract,
  type TaxAuditDossierPreviewOut,
  type TaxAuditDossierTbAccountStatusContract,
  type TbSupportingAccountCodeContract,
  type TbSupportingEvidenceItemContract,
  type TbSupportingRollForwardAsk,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { orgBookCurrency } from './book-currency.ts';
import { evaluateCitExpenseEvidencePeriod } from './cit-expense-evidence.ts';
import { accountFor } from './domain/account-map.ts';
import type { CitEvidenceChecklistResult } from './domain/cit-expense-evidence.ts';
import { monthBounds } from './domain/month-close.ts';
import {
  TAX_AUDIT_DOSSIER_MAX_ENTRIES,
  TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES,
  TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILE_BYTES,
  TAX_AUDIT_DOSSIER_MAX_ORIGINAL_TOTAL_BYTES,
  buildTaxAuditDossierArchive,
  compareCodePoints,
  type DossierBankCheckRecord,
  type DossierInvoiceRecord,
  type DossierOriginalInvoiceFile,
  type DossierTaxFilingReceiptRecord,
  type DossierVatDraftXmlRecord,
  type DossierVatFiledRecord,
} from './tax-audit-dossier-zip.ts';
import {
  evaluateTbSupportingRollForward,
  getTrackedAccountForRegime,
  previousMonthYm,
  trackedAccountPrefixesForRegime,
  type TbSupportingAccountInput,
} from './domain/tb-supporting-rollforward.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { loadVatReport } from './vat.ts';
import { buildVat01Xml } from './vat-xml.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EXPORTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const TB_EVIDENCE_LIMIT = 500;
const DOSSIER_INVOICES_LIMIT = 2_000;
const DOSSIER_RECEIPTS_LIMIT = 500;

export const TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_FILE_SOURCES = ['upload', 'email', 'import', 'expense_receipt'] as const;
export const TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_CONTENT_TYPES = [
  'application/pdf',
  'application/xml',
  'text/xml',
] as const;

export function isAllowedTaxDossierOriginalFileSource(source: string): boolean {
  return (TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_FILE_SOURCES as readonly string[]).includes(source);
}

export function isAllowedTaxDossierOriginalContentType(contentType: string): boolean {
  return (TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_CONTENT_TYPES as readonly string[]).includes(
    contentType.toLowerCase(),
  );
}

export interface TaxAuditDossierOriginalFileCandidate {
  readonly documentId: string;
  readonly fileId: string;
  readonly periodYm: string;
  readonly direction: 'purchase' | 'sale';
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly storageKey: string;
  readonly generation: string | null;
  readonly sizeBytes: number;
  readonly source: string;
}

export interface TaxAuditDossierOriginalFilesMeta {
  readonly legalEntityId: string;
  readonly scope: 'month' | 'fiscal_year';
  readonly period: string;
  readonly candidates: readonly TaxAuditDossierOriginalFileCandidate[];
  readonly truncated: boolean;
  readonly verifiedFiles?: readonly TaxAuditDossierVerifiedFileMeta[];
}

export interface TaxAuditDossierVerifiedFileMeta {
  readonly id: string;
  readonly sha256: string;
  readonly storage_key: string;
  readonly generation: string | null;
  readonly size_bytes: string;
  readonly source: string;
  readonly content_type: string;
}

export interface TaxAuditDossierVerifiedOriginalsGrant {
  readonly orgId: string;
  readonly legalEntityId: string;
  readonly userId: string;
  readonly scope: 'month' | 'fiscal_year';
  readonly period: string;
  readonly files: readonly DossierOriginalInvoiceFile[];
  readonly skippedCount: number;
}

interface VerifiedOriginalsGrantState extends TaxAuditDossierVerifiedOriginalsGrant {
  consumed: boolean;
}

// Single-use per-request capability set keyed by (orgId, legalEntityId, userId, scope, period).
// Uses Map<string, Set<state>> (never restoring prev) so concurrent overlapping exports cannot
// clobber each other or leak up to 16 MiB of verified file buffers when finishing out of order,
// while avoiding AsyncLocalStorage.run() so invariant static analysis never misclassifies it.
const verifiedOriginalsGrants = new Map<string, Set<VerifiedOriginalsGrantState>>();

function verifiedOriginalsKey(
  orgId: string,
  legalEntityId: string,
  userId: string,
  scope: 'month' | 'fiscal_year',
  period: string,
): string {
  return `${orgId.toLowerCase()}:${legalEntityId.toLowerCase()}:${userId.toLowerCase()}:${scope}:${period}`;
}

export function claimTaxAuditDossierOriginalFiles(
  orgId: string,
  legalEntityId: string,
  userId: string,
  scope: 'month' | 'fiscal_year',
  period: string,
): TaxAuditDossierVerifiedOriginalsGrant | null {
  const key = verifiedOriginalsKey(orgId, legalEntityId, userId, scope, period);
  const set = verifiedOriginalsGrants.get(key);
  if (!set) return null;
  for (const state of set) {
    if (!state.consumed) {
      state.consumed = true;
      return state;
    }
  }
  return null;
}

export function activeTaxAuditDossierGrantCount(): number {
  let count = 0;
  for (const set of verifiedOriginalsGrants.values()) {
    count += set.size;
  }
  return count;
}

/**
 * In-process capability scope passing RPC-verified original invoice bytes (checked via
 * kernel.file.get + readVerified) into finance.tax_audit_dossier.export without placing
 * binary blobs into command input payloads.
 */
export async function withTaxAuditDossierOriginalFiles<T>(
  grant: TaxAuditDossierVerifiedOriginalsGrant,
  fn: () => Promise<T>,
): Promise<T> {
  const key = verifiedOriginalsKey(
    grant.orgId,
    grant.legalEntityId,
    grant.userId,
    grant.scope,
    grant.period,
  );
  const state: VerifiedOriginalsGrantState = { ...grant, consumed: false };
  let set = verifiedOriginalsGrants.get(key);
  if (!set) {
    set = new Set();
    verifiedOriginalsGrants.set(key, set);
  }
  set.add(state);
  try {
    return await fn();
  } finally {
    set.delete(state);
    if (set.size === 0 && verifiedOriginalsGrants.get(key) === set) {
      verifiedOriginalsGrants.delete(key);
    }
  }
}

function anyPrefixConditionSql(
  col: ReturnType<typeof sql.ref>,
  prefixes: readonly string[],
): RawBuilder<boolean> {
  if (prefixes.length === 0) throw new Error('Expected at least one account prefix');
  if (prefixes.length === 1) return prefixConditionSql(col, prefixes[0]!);
  return sql<boolean>`(${sql.join(
    prefixes.map((p) => prefixConditionSql(col, p)),
    sql` OR `,
  )})`;
}

function buildTrackedAccountTokenMatchers(regime: AccountingRegime): readonly {
  readonly code: TbSupportingAccountCodeContract;
  readonly regex: RegExp;
}[] {
  const prefixesByCode = trackedAccountPrefixesForRegime(regime);
  const out: Array<{ readonly code: TbSupportingAccountCodeContract; readonly regex: RegExp }> = [];
  for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
    for (const prefix of prefixesByCode[code]) {
      out.push({
        code,
        regex: new RegExp(`(?<![A-Za-z0-9])${prefix}(?![A-Za-z0-9])`),
      });
    }
  }
  return out;
}

function trackedAccountsPgRegex(regime: AccountingRegime): string {
  const prefixesByCode = trackedAccountPrefixesForRegime(regime);
  const allPrefixes = TB_SUPPORTING_ACCOUNT_CODES.flatMap((code) => [...prefixesByCode[code]]);
  return `(^|[^A-Za-z0-9])(${allPrefixes.join('|')})([^A-Za-z0-9]|$)`;
}

export function normalizeExplanationPeriodYm(
  period: string,
  fiscalYearEndMonth = 12,
): string | null {
  if (/^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/.test(period)) return period;
  const qMatch = /^(20[0-9]{2}|2100)-Q([1-4])$/.exec(period);
  if (qMatch) {
    const endMonth = String(Number(qMatch[2]) * 3).padStart(2, '0');
    return `${qMatch[1]}-${endMonth}`;
  }
  if (/^(20[0-9]{2}|2100)$/.test(period)) {
    const endMonth = String(fiscalYearEndMonth).padStart(2, '0');
    return `${period}-${endMonth}`;
  }
  return null;
}

export function detectTrackedAccountsFromExplanation(
  findingCode: string,
  findingKey: string,
  regime: AccountingRegime = 'tt133',
): TbSupportingAccountCodeContract[] {
  const text = `${findingCode} ${findingKey}`;
  const seen = new Set<TbSupportingAccountCodeContract>();
  const hits: TbSupportingAccountCodeContract[] = [];
  for (const { code, regex } of buildTrackedAccountTokenMatchers(regime)) {
    if (!seen.has(code) && regex.test(text)) {
      seen.add(code);
      hits.push(code);
    }
  }
  return hits;
}

export function taxFilingPeriodsForMonths(
  periods: readonly string[],
  fiscalYearEndMonth = 12,
): string[] {
  const out = new Set<string>();
  for (const ym of periods) {
    out.add(ym);
    const year = ym.slice(0, 4);
    const monthNum = Number(ym.slice(5, 7));
    const q = Math.ceil(monthNum / 3);
    out.add(`${year}-Q${q}`);
    out.add(String(fiscalYearOfDate(`${ym}-01`, fiscalYearEndMonth)));
  }
  return [...out].sort(compareCodePoints);
}

/**
 * Evaluates the 7-account Balance-Sheet Supporting-Docs Roll-Forward for one
 * (org_id, legal_entity_id, month). Resolves the entity's active accounting regime via
 * effectiveBooksRegime() (VN TT133/TT99: 131/141/242/244/331/335/341; Global US GAAP/UK GAAP/
 * IFRS for SMEs: 1100/1130/1300/1350/2000/2100/2400-2500). Uses a single indexed
 * period_balance_delta query for non-two-sided accounts, per-canonical-party two-sided
 * journal_line aggregation for AR/AP, plus bounded RLS-scoped auto-harvest (zero migrations).
 */
export async function evaluateTbSupportingRollForwardPeriod(
  ctx: QueryContext,
  input: TbSupportingRollForwardAsk,
  options?: { fiscalYearEndMonth?: number; bookCurrency?: string },
): Promise<TbSupportingRollForwardOut> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const b = monthBounds(input.month);
  const priorMonth = previousMonthYm(b.month);
  const priorBounds = monthBounds(priorMonth);
  const fiscalYearEndMonth =
    options?.fiscalYearEndMonth ?? (await readFiscalYearEndMonth(ctx, entity));
  const { regime } = await effectiveBooksRegime(ctx, entity, b.last);
  const bookCurrency = options?.bookCurrency ?? (await orgBookCurrency(ctx));
  const isIntl = isInternationalRegime(regime);
  const prefixesByCode = trackedAccountPrefixesForRegime(regime);

  // 1A. Single indexed query on ludy_finance.period_balance_delta for non-two-sided accounts
  const deltaRes = await sql<{
    bucket: '141' | '242' | '244' | '335' | '341';
    prior_debit: string;
    prior_credit: string;
    current_debit: string;
    current_credit: string;
    last_movement_ym: string | null;
  }>`
    SELECT
      CASE
        WHEN ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['141'])} THEN '141'
        WHEN ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['242'])} THEN '242'
        WHEN ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['244'])} THEN '244'
        WHEN ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['335'])} THEN '335'
        WHEN ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['341'])} THEN '341'
      END AS bucket,
      COALESCE(pg_catalog.sum(d.debit) FILTER (WHERE d.period_month <= ${priorBounds.from}::date), 0)::text AS prior_debit,
      COALESCE(pg_catalog.sum(d.credit) FILTER (WHERE d.period_month <= ${priorBounds.from}::date), 0)::text AS prior_credit,
      COALESCE(pg_catalog.sum(d.debit), 0)::text AS current_debit,
      COALESCE(pg_catalog.sum(d.credit), 0)::text AS current_credit,
      pg_catalog.to_char(
        pg_catalog.max(d.period_month) FILTER (WHERE d.debit <> 0 OR d.credit <> 0),
        'YYYY-MM'
      ) AS last_movement_ym
    FROM ludy_finance.period_balance_delta d
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${entity}::uuid
      AND d.period_month <= ${b.from}::date
      AND (
        ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['141'])}
        OR ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['242'])}
        OR ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['244'])}
        OR ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['335'])}
        OR ${anyPrefixConditionSql(sql.ref('d.account_code'), prefixesByCode['341'])}
      )
    GROUP BY 1`.execute(ctx.trx);

  const deltaByCode = new Map<
    TbSupportingAccountCodeContract,
    {
      prior_debit: string;
      prior_credit: string;
      current_debit: string;
      current_credit: string;
      last_movement_ym: string | null;
    }
  >(deltaRes.rows.map((r) => [r.bucket, r]));

  // 1B. Two-sided (luong tinh) AR (131/1100) & AP (331/2000) aggregated per canonical party
  //     COALESCE(dp.duplicate_of, jl.party_id) so offsetting customers/suppliers never net to zero.
  const partyDeltaRes = await sql<{
    bucket: '131' | '331';
    prior_debit: string;
    prior_credit: string;
    current_debit: string;
    current_credit: string;
    prior_gross_debit: string;
    prior_gross_credit: string;
    current_gross_debit: string;
    current_gross_credit: string;
    party_balance_changed: boolean;
    last_movement_ym: string | null;
  }>`
    WITH per_party AS (
      SELECT
        CASE
          WHEN ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['131'])} THEN '131'
          WHEN ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['331'])} THEN '331'
        END AS bucket,
        COALESCE(dp.duplicate_of, jl.party_id) AS canonical_party_id,
        COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE je.entry_date <= ${priorBounds.last}::date), 0) AS prior_debit,
        COALESCE(pg_catalog.sum(jl.credit) FILTER (WHERE je.entry_date <= ${priorBounds.last}::date), 0) AS prior_credit,
        COALESCE(pg_catalog.sum(jl.debit), 0) AS current_debit,
        COALESCE(pg_catalog.sum(jl.credit), 0) AS current_credit,
        pg_catalog.max(pg_catalog.to_char(je.entry_date, 'YYYY-MM'))
          FILTER (WHERE jl.debit <> 0 OR jl.credit <> 0) AS last_movement_ym
      FROM ludy_finance.journal_line jl
      INNER JOIN ludy_finance.journal_entry je
        ON je.org_id = jl.org_id
       AND je.id = jl.entry_id
       AND je.legal_entity_id = jl.legal_entity_id
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = jl.org_id
       AND dp.id = jl.party_id
      WHERE jl.org_id = ${ctx.orgId}::uuid
        AND jl.legal_entity_id = ${entity}::uuid
        AND je.org_id = ${ctx.orgId}::uuid
        AND je.legal_entity_id = ${entity}::uuid
        AND je.entry_date <= ${b.last}::date
        AND (
          ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['131'])}
          OR ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['331'])}
        )
      GROUP BY 1, 2
    )
    SELECT
      bucket,
      COALESCE(pg_catalog.sum(prior_debit), 0)::text AS prior_debit,
      COALESCE(pg_catalog.sum(prior_credit), 0)::text AS prior_credit,
      COALESCE(pg_catalog.sum(current_debit), 0)::text AS current_debit,
      COALESCE(pg_catalog.sum(current_credit), 0)::text AS current_credit,
      COALESCE(pg_catalog.sum(GREATEST(prior_debit - prior_credit, 0)), 0)::text AS prior_gross_debit,
      COALESCE(pg_catalog.sum(GREATEST(prior_credit - prior_debit, 0)), 0)::text AS prior_gross_credit,
      COALESCE(pg_catalog.sum(GREATEST(current_debit - current_credit, 0)), 0)::text AS current_gross_debit,
      COALESCE(pg_catalog.sum(GREATEST(current_credit - current_debit, 0)), 0)::text AS current_gross_credit,
      COALESCE(pg_catalog.bool_or((current_debit - current_credit) <> (prior_debit - prior_credit)), FALSE) AS party_balance_changed,
      pg_catalog.max(last_movement_ym) AS last_movement_ym
    FROM per_party
    GROUP BY bucket`.execute(ctx.trx);

  const partyDeltaByCode = new Map(partyDeltaRes.rows.map((r) => [r.bucket, r]));

  const evidenceByCode = new Map<
    TbSupportingAccountCodeContract,
    Array<Omit<TbSupportingEvidenceItemContract, 'carriedForward'>>
  >(TB_SUPPORTING_ACCOUNT_CODES.map((c) => [c, []]));
  const truncatedByCode = new Map<TbSupportingAccountCodeContract, boolean>(
    TB_SUPPORTING_ACCOUNT_CODES.map((c) => [c, false]),
  );

  const pushEvidence = (
    code: TbSupportingAccountCodeContract,
    item: Omit<TbSupportingEvidenceItemContract, 'carriedForward'>,
  ) => {
    evidenceByCode.get(code)?.push({
      ...item,
      id: item.id.slice(0, 128),
      reference: item.reference.slice(0, 256),
      summary: item.summary.slice(0, 512),
      status: item.status ? item.status.slice(0, 64) : null,
      filename: item.filename ? item.filename.slice(0, 512) : null,
    });
  };

  // 2. TK 131 & 331: balance_confirmation_request
  const bcrRes = await sql<{
    id: string;
    direction: '131' | '331';
    as_of_date: string;
    party_name: string;
    closing_balance: string;
    status: string;
  }>`
    SELECT
      r.id::text AS id,
      r.direction,
      pg_catalog.to_char(r.as_of_date, 'YYYY-MM-DD') AS as_of_date,
      r.party_name,
      r.closing_balance::text AS closing_balance,
      r.status
    FROM ludy_finance.balance_confirmation_request r
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.legal_entity_id = ${entity}::uuid
      AND r.direction IN ('131', '331')
      AND r.as_of_date <= ${b.last}::date
      AND r.status = 'confirmed'
    ORDER BY r.as_of_date DESC, r.id ASC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  const bcrTrunc = bcrRes.rows.length > TB_EVIDENCE_LIMIT;
  if (bcrTrunc) {
    truncatedByCode.set('131', true);
    truncatedByCode.set('331', true);
  }
  const displayCode131 = getTrackedAccountForRegime('131', regime).displayAccountCode;
  const displayCode331 = getTrackedAccountForRegime('331', regime).displayAccountCode;
  for (const row of bcrRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    const code: TbSupportingAccountCodeContract = row.direction === '131' ? '131' : '331';
    const displayCode = code === '131' ? displayCode131 : displayCode331;
    pushEvidence(code, {
      id: row.id,
      source: 'balance_confirmation_request',
      date: row.as_of_date,
      periodYm: row.as_of_date.slice(0, 7),
      reference: `BCR-${displayCode}-${row.as_of_date}`,
      summary: isIntl
        ? `Balance confirmation: ${row.party_name}`
        : `Đối chiếu công nợ ${row.party_name}`,
      amount: row.closing_balance,
      status: row.status,
      fileId: null,
      filename: null,
    });
  }

  // 3. TK 141: employee_advance + expense_claim (advance_settlement)
  const advRes = await sql<{
    id: string;
    advance_date: string;
    amount: string;
    purpose: string;
    status: string;
    party_name: string | null;
  }>`
    SELECT
      ea.id::text AS id,
      pg_catalog.to_char(ea.advance_date, 'YYYY-MM-DD') AS advance_date,
      ea.amount::text AS amount,
      ea.purpose,
      ea.status,
      p.name AS party_name
    FROM ludy_finance.employee_advance ea
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = ea.org_id AND p.id = ea.party_id
    WHERE ea.org_id = ${ctx.orgId}::uuid
      AND ea.legal_entity_id = ${entity}::uuid
      AND ea.advance_date <= ${b.last}::date
      AND ea.status IN ('disbursed', 'partially_settled', 'settled')
    ORDER BY ea.advance_date DESC, ea.id ASC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  if (advRes.rows.length > TB_EVIDENCE_LIMIT) truncatedByCode.set('141', true);
  for (const row of advRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    pushEvidence('141', {
      id: row.id,
      source: 'employee_advance',
      date: row.advance_date,
      periodYm: row.advance_date.slice(0, 7),
      reference: `ADV-${row.advance_date}`,
      summary: row.party_name ? `${row.party_name}: ${row.purpose}` : row.purpose,
      amount: row.amount,
      status: row.status,
      fileId: null,
      filename: null,
    });
  }

  const claimRes = await sql<{
    id: string;
    claim_date: string;
    title: string;
    total_amount: string;
    status: string;
  }>`
    SELECT
      ec.id::text AS id,
      pg_catalog.to_char(ec.claim_date, 'YYYY-MM-DD') AS claim_date,
      ec.title,
      ec.total_amount::text AS total_amount,
      ec.status
    FROM ludy_finance.expense_claim ec
    WHERE ec.org_id = ${ctx.orgId}::uuid
      AND ec.legal_entity_id = ${entity}::uuid
      AND ec.kind = 'advance_settlement'
      AND ec.claim_date <= ${b.last}::date
      AND ec.status = 'approved'
    ORDER BY ec.claim_date DESC, ec.id ASC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  if (claimRes.rows.length > TB_EVIDENCE_LIMIT) truncatedByCode.set('141', true);
  for (const row of claimRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    pushEvidence('141', {
      id: row.id,
      source: 'expense_claim',
      date: row.claim_date,
      periodYm: row.claim_date.slice(0, 7),
      reference: `CLM-${row.claim_date}`,
      summary: row.title,
      amount: row.total_amount,
      status: row.status,
      fileId: null,
      filename: null,
    });
  }

  // 4. Prepaid expenses (VN 242 / Global 1300): fixed_asset + depreciation_line
  //    Note: start_month, ended_month, and depreciation_line.month are PostgreSQL date (YYYY-MM-01).
  const prepaidDisplayCode = getTrackedAccountForRegime('242', regime).displayAccountCode;
  const prepaidRes = await sql<{
    id: string;
    name: string;
    cost: string;
    start_month: string;
    months: number;
    ended_month: string | null;
  }>`
    SELECT
      fa.id::text AS id,
      fa.name,
      fa.cost::text AS cost,
      pg_catalog.to_char(fa.start_month, 'YYYY-MM') AS start_month,
      fa.months,
      pg_catalog.to_char(fa.ended_month, 'YYYY-MM') AS ended_month
    FROM ludy_finance.fixed_asset fa
    WHERE fa.org_id = ${ctx.orgId}::uuid
      AND fa.legal_entity_id = ${entity}::uuid
      AND (fa.kind = 'prepaid_cost' OR ${anyPrefixConditionSql(sql.ref('fa.asset_account'), prefixesByCode['242'])})
      AND fa.start_month <= ${b.from}::date
    ORDER BY fa.start_month DESC, fa.id ASC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  if (prepaidRes.rows.length > TB_EVIDENCE_LIMIT) truncatedByCode.set('242', true);
  for (const row of prepaidRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    pushEvidence('242', {
      id: row.id,
      source: 'fixed_asset',
      date: `${row.start_month}-01`,
      periodYm: row.start_month,
      reference: `${prepaidDisplayCode}-${row.start_month}`,
      summary: isIntl ? `${row.name} (${row.months} mo)` : `${row.name} (${row.months} kỳ)`,
      amount: row.cost,
      status: row.ended_month ? 'ended' : 'active',
      fileId: null,
      filename: null,
    });
  }

  const depRes = await sql<{
    id: string;
    month: string;
    amount: string;
    asset_name: string;
  }>`
    SELECT
      dl.id::text AS id,
      pg_catalog.to_char(dl.month, 'YYYY-MM') AS month,
      dl.amount::text AS amount,
      fa.name AS asset_name
    FROM ludy_finance.depreciation_line dl
    INNER JOIN ludy_finance.fixed_asset fa
      ON fa.org_id = dl.org_id AND fa.id = dl.asset_id AND fa.legal_entity_id = dl.legal_entity_id
    WHERE dl.org_id = ${ctx.orgId}::uuid
      AND dl.legal_entity_id = ${entity}::uuid
      AND (fa.kind = 'prepaid_cost' OR ${anyPrefixConditionSql(sql.ref('fa.asset_account'), prefixesByCode['242'])})
      AND dl.month <= ${b.from}::date
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry rev
        WHERE rev.org_id = dl.org_id
          AND rev.reverses_entry_id = dl.entry_id
          AND rev.entry_date <= ${b.last}::date
      )
    ORDER BY dl.month DESC, dl.id ASC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  if (depRes.rows.length > TB_EVIDENCE_LIMIT) truncatedByCode.set('242', true);
  for (const row of depRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    const depBounds = monthBounds(row.month);
    pushEvidence('242', {
      id: row.id,
      source: 'depreciation_line',
      date: depBounds.last,
      periodYm: row.month,
      reference: `ALLOC-${row.month}`,
      summary: isIntl
        ? `Amortization ${row.asset_name} (${row.month})`
        : `Phân bổ ${row.asset_name} kỳ ${row.month}`,
      amount: row.amount,
      status: 'posted',
      fileId: null,
      filename: null,
    });
  }

  // 5. Deposits / Accruals / Loans (VN 244/335/341; Global 1350/2100/2400-2500): bounded LIMIT 500
  //    open-balance sources backed by real supporting evidence (file-attached purchase_document,
  //    bank-line-verified cash_voucher including bank_line_voucher_link, plus linked
  //    document_request_item files). Bare journal_entry / journal_voucher / unverified cash_voucher
  //    rows never self-certify as complete evidence.
  const openSourcesRes = await sql<{
    bucket: '244' | '335' | '341';
    entry_id: string;
    entry_date: string;
    source_type: string;
    source_id: string | null;
    description: string;
    line_amount: string;
    cv_number: string | null;
    cv_bank_line_id: string | null;
    cv_counter_bank_line_id: string | null;
    blvl_bank_line_id: string | null;
    pd_series: string | null;
    pd_number: string | null;
    pd_file_id: string | null;
    pd_filename: string | null;
  }>`
    WITH matched_lines AS (
      SELECT
        CASE
          WHEN ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['244'])} THEN '244'
          WHEN ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['335'])} THEN '335'
          WHEN ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['341'])} THEN '341'
        END AS bucket,
        je.id AS entry_id,
        je.entry_date,
        je.source_type,
        je.source_id,
        je.description,
        pg_catalog.sum(GREATEST(jl.debit, jl.credit))::text AS line_amount
      FROM ludy_finance.journal_entry je
      INNER JOIN ludy_finance.journal_line jl
        ON jl.org_id = je.org_id AND jl.entry_id = je.id AND jl.legal_entity_id = je.legal_entity_id
      WHERE je.org_id = ${ctx.orgId}::uuid
        AND je.legal_entity_id = ${entity}::uuid
        AND je.entry_date <= ${b.last}::date
        AND je.reverses_entry_id IS NULL
        AND je.source_type IN ('finance.cash_voucher', 'finance.purchase_document')
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry later
          WHERE later.org_id = je.org_id
            AND later.source_type = je.source_type
            AND later.source_id = je.source_id
            AND later.source_revision > je.source_revision
            AND later.entry_date <= ${b.last}::date
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry rev
          WHERE rev.org_id = je.org_id
            AND rev.reverses_entry_id = je.id
            AND rev.entry_date <= ${b.last}::date
        )
        AND (
          ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['244'])}
          OR ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['335'])}
          OR ${anyPrefixConditionSql(sql.ref('jl.account_code'), prefixesByCode['341'])}
        )
      GROUP BY 1, je.id, je.entry_date, je.source_type, je.source_id, je.description
      ORDER BY je.entry_date DESC, je.id ASC, 1 ASC
      LIMIT ${TB_EVIDENCE_LIMIT + 1}
    )
    SELECT
      ml.bucket,
      ml.entry_id::text AS entry_id,
      pg_catalog.to_char(ml.entry_date, 'YYYY-MM-DD') AS entry_date,
      ml.source_type,
      ml.source_id::text AS source_id,
      ml.description,
      ml.line_amount,
      cv.number::text AS cv_number,
      cv.bank_line_id::text AS cv_bank_line_id,
      cv.counter_bank_line_id::text AS cv_counter_bank_line_id,
      blvl.bank_line_id::text AS blvl_bank_line_id,
      pd.invoice_series AS pd_series,
      pd.invoice_number AS pd_number,
      f.id::text AS pd_file_id,
      f.filename AS pd_filename
    FROM matched_lines ml
    LEFT JOIN ludy_finance.cash_voucher cv
      ON ml.source_type = 'finance.cash_voucher'
     AND cv.org_id = ${ctx.orgId}::uuid
     AND cv.legal_entity_id = ${entity}::uuid
     AND cv.id = ml.source_id
    LEFT JOIN LATERAL (
      -- bank_line_voucher_link_active_voucher_uq enforces at most one active link per voucher;
      -- LATERAL LIMIT 1 keeps the join strictly 1:1 so openSourcesRes row count matches ml.
      SELECT b.bank_line_id
      FROM ludy_finance.bank_line_voucher_link b
      WHERE b.org_id = cv.org_id
        AND b.legal_entity_id = cv.legal_entity_id
        AND b.voucher_id = cv.id
        AND b.unlinked_at IS NULL
      ORDER BY b.id ASC
      LIMIT 1
    ) blvl ON cv.id IS NOT NULL
    LEFT JOIN ludy_finance.purchase_document pd
      ON ml.source_type = 'finance.purchase_document'
     AND pd.org_id = ${ctx.orgId}::uuid
     AND pd.legal_entity_id = ${entity}::uuid
     AND pd.id = ml.source_id
    LEFT JOIN ludy_kernel.file f
      ON f.org_id = pd.org_id
     AND f.id = pd.source_file_id
     AND f.original_deleted_at IS NULL
    ORDER BY ml.entry_date DESC, ml.entry_id ASC, ml.bucket ASC`.execute(ctx.trx);

  if (openSourcesRes.rows.length > TB_EVIDENCE_LIMIT) {
    truncatedByCode.set('244', true);
    truncatedByCode.set('335', true);
    truncatedByCode.set('341', true);
  }

  const linkedDocBuckets = new Map<string, Set<'244' | '335' | '341'>>();
  const linkedBankLineBuckets = new Map<string, Set<'244' | '335' | '341'>>();
  const addBucketLink = (
    map: Map<string, Set<'244' | '335' | '341'>>,
    id: string | null,
    bucket: '244' | '335' | '341',
  ) => {
    if (!id) return;
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    set.add(bucket);
  };

  for (const row of openSourcesRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    const periodYm = row.entry_date.slice(0, 7);
    if (row.source_type === 'finance.cash_voucher' && row.source_id && row.cv_number) {
      addBucketLink(linkedBankLineBuckets, row.cv_bank_line_id, row.bucket);
      addBucketLink(linkedBankLineBuckets, row.cv_counter_bank_line_id, row.bucket);
      addBucketLink(linkedBankLineBuckets, row.blvl_bank_line_id, row.bucket);
      const effectiveBankLineId =
        row.cv_bank_line_id ?? row.cv_counter_bank_line_id ?? row.blvl_bank_line_id;
      if (effectiveBankLineId) {
        pushEvidence(row.bucket, {
          id: row.source_id,
          source: 'cash_voucher',
          date: row.entry_date,
          periodYm,
          reference: row.cv_number,
          summary: row.description,
          amount: row.line_amount,
          status: 'bank_verified',
          fileId: null,
          filename: null,
        });
      }
    } else if (row.source_type === 'finance.purchase_document' && row.source_id && row.pd_number) {
      addBucketLink(linkedDocBuckets, row.source_id, row.bucket);
      if (row.pd_file_id) {
        pushEvidence(row.bucket, {
          id: row.source_id,
          source: 'purchase_document',
          date: row.entry_date,
          periodYm,
          reference: row.pd_series ? `${row.pd_series}-${row.pd_number}` : row.pd_number,
          summary: row.description,
          amount: row.line_amount,
          status: 'posted',
          fileId: row.pd_file_id,
          filename: row.pd_filename,
        });
      }
    }
  }

  // 6. Harvest ALL unnested document_request_item files linked to 244/335/341 purchase docs or bank lines
  const linkedDocIds = [...linkedDocBuckets.keys()];
  const linkedBankLineIds = [...linkedBankLineBuckets.keys()];
  if (linkedDocIds.length > 0 || linkedBankLineIds.length > 0) {
    const driRes = await sql<{
      id: string;
      matched_document_id: string | null;
      bank_line_id: string;
      status: string;
      ev_date: string;
      file_id: string | null;
      filename: string | null;
    }>`
      SELECT
        dri.id::text AS id,
        dri.matched_document_id::text AS matched_document_id,
        dri.bank_line_id::text AS bank_line_id,
        dri.status,
        pg_catalog.to_char(COALESCE(dri.received_at, dri.created_at), 'YYYY-MM-DD') AS ev_date,
        rf.file_id::text AS file_id,
        rf.filename
      FROM ludy_finance.document_request_item dri
      LEFT JOIN LATERAL (
        SELECT f.id AS file_id, f.filename, u.ord
        FROM pg_catalog.unnest(dri.received_file_ids) WITH ORDINALITY AS u(file_id, ord)
        INNER JOIN ludy_kernel.file f
          ON f.org_id = dri.org_id
         AND f.id = u.file_id
         AND f.original_deleted_at IS NULL
      ) rf ON TRUE
      WHERE dri.org_id = ${ctx.orgId}::uuid
        AND dri.legal_entity_id = ${entity}::uuid
        AND dri.status IN ('received', 'matched')
        AND pg_catalog.to_char(COALESCE(dri.received_at, dri.created_at), 'YYYY-MM-DD') <= ${b.last}
        AND (
          ${linkedDocIds.length > 0 ? sql`dri.matched_document_id = ANY(${linkedDocIds}::uuid[])` : sql`FALSE`}
          OR ${linkedBankLineIds.length > 0 ? sql`dri.bank_line_id = ANY(${linkedBankLineIds}::uuid[])` : sql`FALSE`}
        )
      ORDER BY COALESCE(dri.received_at, dri.created_at) DESC, dri.id ASC, rf.ord ASC NULLS LAST
      LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

    if (driRes.rows.length > TB_EVIDENCE_LIMIT) {
      for (const buckets of linkedDocBuckets.values()) {
        for (const bkt of buckets) truncatedByCode.set(bkt, true);
      }
      for (const buckets of linkedBankLineBuckets.values()) {
        for (const bkt of buckets) truncatedByCode.set(bkt, true);
      }
    }

    for (const row of driRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
      const targetBuckets = new Set<'244' | '335' | '341'>();
      if (row.matched_document_id) {
        for (const bkt of linkedDocBuckets.get(row.matched_document_id) ?? []) {
          targetBuckets.add(bkt);
        }
      }
      for (const bkt of linkedBankLineBuckets.get(row.bank_line_id) ?? []) {
        targetBuckets.add(bkt);
      }
      for (const bucket of targetBuckets) {
        pushEvidence(bucket, {
          id: row.file_id ? `${row.id}:${row.file_id}` : row.id,
          source: 'document_request_item',
          date: row.ev_date,
          periodYm: row.ev_date.slice(0, 7),
          reference: `DOCREQ-${row.ev_date}`,
          summary: isIntl
            ? row.filename
              ? `Supporting document: ${row.filename}`
              : 'Matched supporting document'
            : row.filename
              ? `Chứng từ bổ sung: ${row.filename}`
              : 'Chứng từ đã đối chiếu theo yêu cầu',
          amount: null,
          status: row.status,
          fileId: row.file_id,
          filename: row.filename,
        });
      }
    }
  }

  // 7. Harvest tax_risk_explanation notes/attachments referencing any of the 7 tracked accounts
  //    with SQL-level normalized period cutoff and 7-account token filter before LIMIT + 1.
  const maxYearUpper = `${b.month.slice(0, 4)}-Q4`;
  const fyEndMm = String(fiscalYearEndMonth).padStart(2, '0');
  const expRegex = trackedAccountsPgRegex(regime);
  const expRes = await sql<{
    id: string;
    period: string;
    finding_key: string;
    finding_code: string;
    disposition: string;
    explanation: string;
    file_id: string | null;
    filename: string | null;
  }>`
    SELECT DISTINCT ON (e.period, e.finding_key)
      e.id::text AS id,
      e.period,
      e.finding_key,
      e.finding_code,
      e.disposition,
      e.explanation,
      f.id::text AS file_id,
      f.filename
    FROM ludy_finance.tax_risk_explanation e
    LEFT JOIN ludy_kernel.file f
      ON f.org_id = e.org_id AND f.id = e.attachment_file_id AND f.original_deleted_at IS NULL
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.period <= ${maxYearUpper}
      AND (
        CASE
          WHEN e.period ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$' THEN e.period
          WHEN e.period ~ '^(20[0-9]{2}|2100)-Q[1-4]$' THEN
            pg_catalog.substr(e.period, 1, 4) || '-' ||
            pg_catalog.lpad((pg_catalog.substr(e.period, 7, 1)::int * 3)::text, 2, '0')
          WHEN e.period ~ '^(20[0-9]{2}|2100)$' THEN
            e.period || '-' || ${fyEndMm}
          ELSE NULL
        END
      ) <= ${b.month}
      AND (e.finding_code || ' ' || e.finding_key) ~ ${expRegex}
    ORDER BY e.period DESC, e.finding_key ASC, e.version DESC
    LIMIT ${TB_EVIDENCE_LIMIT + 1}`.execute(ctx.trx);

  if (expRes.rows.length > TB_EVIDENCE_LIMIT) {
    for (const code of TB_SUPPORTING_ACCOUNT_CODES) {
      truncatedByCode.set(code, true);
    }
  }

  for (const row of expRes.rows.slice(0, TB_EVIDENCE_LIMIT)) {
    const periodYm = normalizeExplanationPeriodYm(row.period, fiscalYearEndMonth);
    if (!periodYm || periodYm > b.month) continue;
    const hits = detectTrackedAccountsFromExplanation(row.finding_code, row.finding_key, regime);
    if (hits.length === 0) continue;
    const expBounds = monthBounds(periodYm);
    for (const code of hits) {
      pushEvidence(code, {
        id: row.id,
        source: 'tax_risk_explanation',
        date: expBounds.last,
        periodYm,
        reference: row.finding_code,
        summary: row.explanation.slice(0, 240),
        amount: null,
        status: row.disposition,
        fileId: row.file_id,
        filename: row.filename,
      });
    }
  }

  const accountInputs: TbSupportingAccountInput[] = TB_SUPPORTING_ACCOUNT_CODES.map((code) => {
    if (code === '131' || code === '331') {
      const pd = partyDeltaByCode.get(code);
      return {
        accountCode: code,
        priorCumulativeDebit: pd?.prior_debit ?? '0',
        priorCumulativeCredit: pd?.prior_credit ?? '0',
        currentCumulativeDebit: pd?.current_debit ?? '0',
        currentCumulativeCredit: pd?.current_credit ?? '0',
        twoSided: {
          priorGrossDebit: pd?.prior_gross_debit ?? '0',
          priorGrossCredit: pd?.prior_gross_credit ?? '0',
          currentGrossDebit: pd?.current_gross_debit ?? '0',
          currentGrossCredit: pd?.current_gross_credit ?? '0',
          partyBalanceChanged: pd?.party_balance_changed ?? false,
        },
        evidence: evidenceByCode.get(code) ?? [],
        evidenceTruncated: truncatedByCode.get(code) ?? false,
        lastMovementPeriodYm: pd?.last_movement_ym ?? null,
      };
    }
    const d = deltaByCode.get(code);
    return {
      accountCode: code,
      priorCumulativeDebit: d?.prior_debit ?? '0',
      priorCumulativeCredit: d?.prior_credit ?? '0',
      currentCumulativeDebit: d?.current_debit ?? '0',
      currentCumulativeCredit: d?.current_credit ?? '0',
      evidence: evidenceByCode.get(code) ?? [],
      evidenceTruncated: truncatedByCode.get(code) ?? false,
      lastMovementPeriodYm: d?.last_movement_ym ?? null,
    };
  });

  return evaluateTbSupportingRollForward({
    month: b.month,
    legalEntityId: entity,
    asOfDate: b.last,
    regime,
    bookCurrency,
    accounts: accountInputs,
  });
}

async function resolveScopePeriods(
  ctx: QueryContext,
  legalEntityId: string,
  scope: 'month' | 'fiscal_year',
  period: string,
): Promise<{ fiscalYearEndMonth: number; periods: string[] }> {
  const fiscalYearEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  if (scope === 'month') {
    return { fiscalYearEndMonth, periods: [period] };
  }
  const year = Number(period);
  return { fiscalYearEndMonth, periods: fiscalYearMonths(year, fiscalYearEndMonth) };
}

async function loadOriginalFileCandidates(
  ctx: QueryContext,
  legalEntityId: string,
  periods: readonly string[],
): Promise<{ candidates: TaxAuditDossierOriginalFileCandidate[]; truncated: boolean }> {
  if (periods.length === 0) return { candidates: [], truncated: false };
  const firstFrom = monthBounds(periods[0]!).from;
  const lastTo = monthBounds(periods[periods.length - 1]!).last;

  const { rows } = await sql<{
    document_id: string;
    file_id: string;
    period_ym: string;
    direction: 'purchase' | 'sale';
    invoice_series: string;
    invoice_number: string;
    filename: string;
    content_type: string;
    sha256: string;
    storage_key: string;
    generation: string | null;
    size_bytes: string;
    source: string;
  }>`
    WITH scoped_docs AS MATERIALIZED (
      SELECT
        d.id,
        d.direction,
        d.invoice_series,
        d.invoice_number,
        pg_catalog.to_char(d.invoice_date, 'YYYY-MM') AS period_ym,
        d.source_file_id,
        d.proposal_id
      FROM ludy_finance.purchase_document d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${legalEntityId}::uuid
        AND d.invoice_date >= ${firstFrom}::date
        AND d.invoice_date <= ${lastTo}::date
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )
      ORDER BY d.invoice_date ASC, d.direction ASC, d.id ASC
      LIMIT ${DOSSIER_INVOICES_LIMIT}
    ),
    candidate_links AS (
      SELECT sd.id AS document_id, sd.period_ym, sd.direction, sd.invoice_series, sd.invoice_number, sd.source_file_id AS file_id
      FROM scoped_docs sd
      WHERE sd.source_file_id IS NOT NULL
      UNION
      SELECT sd.id AS document_id, sd.period_ym, sd.direction, sd.invoice_series, sd.invoice_number, x.file_id
      FROM scoped_docs sd
      INNER JOIN ludy_kernel.extraction x
        ON x.org_id = ${ctx.orgId}::uuid
       AND x.original_of_proposal_id = sd.proposal_id
       AND (x.legal_entity_id IS NULL OR x.legal_entity_id = ${legalEntityId}::uuid)
      WHERE sd.proposal_id IS NOT NULL
    )
    SELECT
      cl.document_id::text AS document_id,
      f.id::text AS file_id,
      cl.period_ym,
      cl.direction,
      cl.invoice_series,
      cl.invoice_number,
      f.filename,
      f.content_type,
      pg_catalog.lower(f.sha256) AS sha256,
      f.storage_key,
      f.generation,
      f.size_bytes::text AS size_bytes,
      f.source
    FROM candidate_links cl
    INNER JOIN ludy_kernel.file f
      ON f.org_id = ${ctx.orgId}::uuid
     AND f.id = cl.file_id
    WHERE f.original_deleted_at IS NULL
      AND f.size_bytes > 0
      AND f.source = ANY(${[...TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_FILE_SOURCES]}::text[])
      AND pg_catalog.lower(f.content_type) = ANY(${[...TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_CONTENT_TYPES]}::text[])
      AND (f.upload_entity_id IS NULL OR f.upload_entity_id = ${legalEntityId}::uuid)
    ORDER BY cl.period_ym ASC, cl.direction ASC, cl.document_id ASC, f.id ASC
    LIMIT ${DOSSIER_INVOICES_LIMIT + 1}`.execute(ctx.trx);

  const truncated = rows.length > DOSSIER_INVOICES_LIMIT;
  return {
    truncated,
    candidates: rows.slice(0, DOSSIER_INVOICES_LIMIT).map((r) => ({
      documentId: r.document_id,
      fileId: r.file_id,
      periodYm: r.period_ym,
      direction: r.direction,
      invoiceSeries: r.invoice_series,
      invoiceNumber: r.invoice_number,
      filename: r.filename,
      contentType: r.content_type,
      sha256: r.sha256,
      storageKey: r.storage_key,
      generation: r.generation,
      sizeBytes: Number(r.size_bytes),
      source: r.source,
    })),
  };
}

interface CollectedDossierData {
  readonly legalEntityId: string;
  readonly regime: AccountingRegime;
  readonly bookCurrency: string;
  readonly fiscalYearEndMonth: number;
  readonly periods: readonly string[];
  readonly invoices: readonly DossierInvoiceRecord[];
  readonly invoicesTruncated: boolean;
  readonly originalCandidates: readonly TaxAuditDossierOriginalFileCandidate[];
  readonly bankChecks: readonly DossierBankCheckRecord[];
  readonly tbRollForwards: readonly TbSupportingRollForwardOut[];
  readonly citChecklists: readonly CitEvidenceChecklistResult[];
  readonly taxFilingReceipts: readonly DossierTaxFilingReceiptRecord[];
  readonly vatFiledReturns: readonly DossierVatFiledRecord[];
  readonly vatDraftXmls: readonly DossierVatDraftXmlRecord[];
  readonly vatDraftPeriodCount: number;
  readonly periodStatuses: readonly TaxAuditDossierPeriodStatusContract[];
  readonly missingSourcePeriods: readonly string[];
  readonly missingSourceFindings: readonly TaxAuditDossierMissingSourceFindingContract[];
  readonly tbAccountStatuses: readonly TaxAuditDossierTbAccountStatusContract[];
}

export interface PeriodMissingSourceFindingInput {
  periodYm: string;
  regime?: AccountingRegime;
  invoiceCount: number;
  bankCheckCount: number;
  bankMismatchedCount: number;
  tbAttentionCount: number;
  tbEvidenceTruncated: boolean;
  citIncompleteInvoiceCount: number;
  citWaitingClientInvoiceCount: number;
  citPendingReviewInvoiceCount: number;
  citSourceTruncated: boolean;
  receiptCount: number;
}

/**
 * Pure per-period missing-source / readiness findings collector shared by preview & export.
 * Exported for direct unit testing of Folder 02 mismatch and Folder 04 truncation warnings.
 */
export function collectPeriodMissingSourceFindings(
  input: PeriodMissingSourceFindingInput,
): TaxAuditDossierMissingSourceFindingContract[] {
  const findings: TaxAuditDossierMissingSourceFindingContract[] = [];
  const ym = input.periodYm;
  const regime: AccountingRegime = input.regime ?? 'tt133';
  const isIntl = isInternationalRegime(regime);
  const bankCode = isIntl ? accountFor(regime, 'bank_account') : '112';

  if (input.invoiceCount === 0) {
    findings.push({
      code: 'NO_INVOICES',
      folder: '01_Invoices',
      periodYm: ym,
      severity: 'info',
      messageVi: `Kỳ ${ym} chưa có hóa đơn mua vào hoặc bán ra nào được ghi nhận.`,
      messageEn: `Period ${ym} has no recorded purchase or sales invoices.`,
    });
  }
  if (input.bankCheckCount === 0) {
    findings.push({
      code: 'NO_BANK_RECONCILIATION',
      folder: '02_Bank_Reconciliation',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} chưa có số dư sao kê ngân hàng (${bankCode}) để đối chiếu với sổ cái.`
        : `Kỳ ${ym} chưa có số dư sao kê ngân hàng TK 112 để đối chiếu với sổ cái.`,
      messageEn: isIntl
        ? `Period ${ym} has no imported bank statement running balance (${bankCode}) for reconciliation.`
        : `Period ${ym} has no imported TK 112 bank statement running balance for reconciliation.`,
    });
  } else if (input.bankMismatchedCount > 0) {
    findings.push({
      code: 'BANK_RECONCILIATION_MISMATCH',
      folder: '02_Bank_Reconciliation',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} có ${input.bankMismatchedCount} tài khoản ngân hàng (${bankCode}) lệch số dư giữa sao kê và sổ cái.`
        : `Kỳ ${ym} có ${input.bankMismatchedCount} tài khoản ngân hàng TK 112 lệch số dư giữa sao kê và sổ cái.`,
      messageEn: isIntl
        ? `Period ${ym} has ${input.bankMismatchedCount} bank account(s) (${bankCode}) with statement-vs-ledger balance mismatch.`
        : `Period ${ym} has ${input.bankMismatchedCount} TK 112 bank account(s) with statement-vs-ledger balance mismatch.`,
    });
  }
  if (input.tbAttentionCount > 0) {
    findings.push({
      code: 'TB_EVIDENCE_MISSING',
      folder: '03_TB_Supporting_Docs',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} có ${input.tbAttentionCount} nhóm tài khoản bảng cân đối kế toán cần bổ sung hoặc rà soát chứng từ gốc.`
        : `Kỳ ${ym} có ${input.tbAttentionCount} tài khoản CĐKT cần bổ sung hoặc rà soát chứng từ gốc.`,
      messageEn: `Period ${ym} has ${input.tbAttentionCount} balance-sheet account(s) requiring supporting documents or settlement checks.`,
    });
  }
  if (input.tbEvidenceTruncated) {
    findings.push({
      code: 'SOURCE_TRUNCATED',
      folder: '03_TB_Supporting_Docs',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} có tài khoản bảng cân đối kế toán chạm giới hạn ${TB_EVIDENCE_LIMIT} chứng từ mỗi nguồn; danh sách chứng từ đã được cắt bớt.`
        : `Kỳ ${ym} có tài khoản CĐKT chạm giới hạn ${TB_EVIDENCE_LIMIT} chứng từ mỗi nguồn; danh sách chứng từ đã được cắt bớt.`,
      messageEn: `Period ${ym} has one or more balance-sheet accounts exceeding the ${TB_EVIDENCE_LIMIT}-record per-source evidence cap; supporting docs list was truncated.`,
    });
  }
  const citUnresolvedCount =
    input.citIncompleteInvoiceCount +
    input.citWaitingClientInvoiceCount +
    input.citPendingReviewInvoiceCount;
  if (citUnresolvedCount > 0) {
    const viParts: string[] = [];
    const enParts: string[] = [];
    if (input.citIncompleteInvoiceCount > 0) {
      viParts.push(`${input.citIncompleteInvoiceCount} thiếu chứng từ`);
      enParts.push(`${input.citIncompleteInvoiceCount} incomplete`);
    }
    if (input.citWaitingClientInvoiceCount > 0) {
      viParts.push(`${input.citWaitingClientInvoiceCount} chờ đối tác`);
      enParts.push(`${input.citWaitingClientInvoiceCount} waiting client`);
    }
    if (input.citPendingReviewInvoiceCount > 0) {
      viParts.push(`${input.citPendingReviewInvoiceCount} chờ duyệt`);
      enParts.push(`${input.citPendingReviewInvoiceCount} pending review`);
    }
    findings.push({
      code: 'CIT_EVIDENCE_INCOMPLETE',
      folder: '04_CIT_Expense_Evidence',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} còn ${citUnresolvedCount} hóa đơn chưa hoàn tất chứng từ chi phí (${viParts.join(', ')}).`
        : `Kỳ ${ym} còn ${citUnresolvedCount} hóa đơn chưa hoàn tất chứng từ chi phí được trừ thuế TNDN (${viParts.join(', ')}).`,
      messageEn: isIntl
        ? `Period ${ym} has ${citUnresolvedCount} invoice(s) with unresolved expense supporting evidence (${enParts.join(', ')}).`
        : `Period ${ym} has ${citUnresolvedCount} invoice(s) with unresolved CIT deductible expense evidence (${enParts.join(', ')}).`,
    });
  }
  if (input.citSourceTruncated) {
    findings.push({
      code: 'SOURCE_TRUNCATED',
      folder: '04_CIT_Expense_Evidence',
      periodYm: ym,
      severity: 'warning',
      messageVi: isIntl
        ? `Kỳ ${ym} có danh mục chứng từ chi phí chạm giới hạn quét; một số hóa đơn mua vào chưa được kiểm tra đầy đủ.`
        : `Kỳ ${ym} có danh mục chứng từ chi phí TNDN chạm giới hạn quét; một số hóa đơn mua vào chưa được kiểm tra đầy đủ.`,
      messageEn: isIntl
        ? `Period ${ym} expense evidence checklist reached the scan cap; some purchase invoices were truncated.`
        : `Period ${ym} CIT expense evidence checklist reached the scan cap; some purchase invoices were truncated.`,
    });
  }
  if (input.receiptCount === 0) {
    findings.push({
      code: 'NO_TAX_FILING_RECEIPT',
      folder: '05_Tax_Filings',
      periodYm: ym,
      severity: 'info',
      messageVi: isIntl
        ? `Kỳ ${ym} chưa lưu biên nhận nộp tờ khai nào.`
        : `Kỳ ${ym} chưa lưu biên nhận nộp tờ khai thuế điện tử nào.`,
      messageEn: isIntl
        ? `Period ${ym} has no archived tax filing receipts.`
        : `Period ${ym} has no archived electronic tax filing receipts.`,
    });
  }

  return findings;
}

async function collectTaxAuditDossierData(
  ctx: QueryContext,
  input: TaxAuditDossierAsk,
  options: { generateVatXml: boolean },
): Promise<CollectedDossierData> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const { fiscalYearEndMonth, periods } = await resolveScopePeriods(
    ctx,
    legalEntityId,
    input.scope,
    input.period,
  );
  const firstFrom = monthBounds(periods[0]!).from;
  const lastTo = monthBounds(periods[periods.length - 1]!).last;
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  const today = await databaseToday(ctx.trx);
  const bookCurrency = await orgBookCurrency(ctx);

  // Folder 01: purchase & sales invoices in scope (bounded)
  const invRes = await sql<{
    document_id: string;
    period_ym: string;
    direction: 'purchase' | 'sale';
    invoice_date: string;
    entry_date: string | null;
    invoice_series: string;
    invoice_number: string;
    party_name: string | null;
    party_tax_code: string | null;
    currency: string;
    subtotal: string;
    vat_amount: string;
    total: string;
    foreign_total: string | null;
    exchange_rate: string | null;
    payment_method: string | null;
    tax_authority_code: string | null;
    has_original_file: boolean;
  }>`
    SELECT
      d.id::text AS document_id,
      pg_catalog.to_char(d.invoice_date, 'YYYY-MM') AS period_ym,
      d.direction,
      pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
      je_lat.entry_date,
      d.invoice_series,
      d.invoice_number,
      COALESCE(kp.name, p.name) AS party_name,
      COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS party_tax_code,
      d.currency,
      d.subtotal::text AS subtotal,
      d.vat_amount::text AS vat_amount,
      d.total::text AS total,
      d.foreign_total::text AS foreign_total,
      d.exchange_rate::text AS exchange_rate,
      d.payment_method,
      d.tax_authority_code,
      (d.source_file_id IS NOT NULL) AS has_original_file
    FROM ludy_finance.purchase_document d
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = d.org_id AND p.id = d.party_id
    LEFT JOIN ludy_kernel.party kp
      ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
    LEFT JOIN LATERAL (
      SELECT pg_catalog.to_char(je.entry_date, 'YYYY-MM-DD') AS entry_date
      FROM ludy_finance.journal_entry je
      WHERE je.org_id = d.org_id
        AND je.legal_entity_id = d.legal_entity_id
        AND je.source_type = 'finance.purchase_document'
        AND je.source_id = d.id
        AND je.reverses_entry_id IS NULL
      ORDER BY je.source_revision DESC
      LIMIT 1
    ) je_lat ON TRUE
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${legalEntityId}::uuid
      AND d.invoice_date >= ${firstFrom}::date
      AND d.invoice_date <= ${lastTo}::date
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = d.org_id AND v.document_id = d.id
      )
    ORDER BY d.invoice_date ASC, d.direction ASC, d.id ASC
    LIMIT ${DOSSIER_INVOICES_LIMIT + 1}`.execute(ctx.trx);

  const invoicesTruncated = invRes.rows.length > DOSSIER_INVOICES_LIMIT;
  const { candidates: originalCandidates, truncated: originalCandidatesTruncated } =
    await loadOriginalFileCandidates(ctx, legalEntityId, periods);
  const docsWithOriginalFile = new Set(originalCandidates.map((c) => c.documentId));

  const invoices: DossierInvoiceRecord[] = invRes.rows.slice(0, DOSSIER_INVOICES_LIMIT).map((r) => ({
    documentId: r.document_id,
    periodYm: r.period_ym,
    direction: r.direction,
    invoiceDate: r.invoice_date,
    entryDate: r.entry_date,
    invoiceSeries: r.invoice_series,
    invoiceNumber: r.invoice_number,
    partyName: r.party_name ?? '',
    partyTaxCode: r.party_tax_code,
    currency: r.currency,
    subtotal: r.subtotal,
    vatAmount: r.vat_amount,
    total: r.total,
    foreignTotal: r.foreign_total,
    exchangeRate: r.exchange_rate,
    paymentMethod: r.payment_method,
    taxAuthorityCode: r.tax_authority_code,
    hasOriginalFile: docsWithOriginalFile.has(r.document_id),
  }));

  // Folders 02, 03, 04: sequentially per month on ctx.trx (single pg.Client)
  const bankChecks: DossierBankCheckRecord[] = [];
  const tbRollForwards: TbSupportingRollForwardOut[] = [];
  const citChecklists: CitEvidenceChecklistResult[] = [];

  for (const ym of periods) {
    const checks = await bankBalanceChecks(ctx, legalEntityId, ym, {
      diagnose: options.generateVatXml,
    });
    for (const check of checks) {
      bankChecks.push({ periodYm: ym, check });
    }
    const tbRf = await evaluateTbSupportingRollForwardPeriod(
      ctx,
      { month: ym, legalEntityId },
      { fiscalYearEndMonth, bookCurrency },
    );
    tbRollForwards.push(tbRf);

    // Direct zero-duplication integration with Wave 8A-1 Folder 04_CIT_Expense_Evidence on VN regimes.
    // International regimes (us_gaap, uk_gaap, ifrs_sme) do not apply Vietnam Circular 96/78 CIT rules,
    // VND non-cash/fixed-asset thresholds, or non-VND customs-import assumptions.
    const citCl: CitEvidenceChecklistResult = isInternationalRegime(tbRf.regime ?? 'tt133')
      ? {
          month: ym,
          legalEntityId,
          asOfDate: monthBounds(ym).last,
          summary: {
            scannedDocumentCount: 0,
            flaggedInvoiceCount: 0,
            completeInvoiceCount: 0,
            pendingReviewInvoiceCount: 0,
            waitingClientInvoiceCount: 0,
            incompleteInvoiceCount: 0,
            totalRequiredItems: 0,
            uploadedItemCount: 0,
            receivedPendingReviewItemCount: 0,
            waitingClientItemCount: 0,
            missingItemCount: 0,
            byCategory: {
              non_cash_over_threshold: 0,
              fixed_asset_or_tool: 0,
              services_consulting_marketing: 0,
              office_rent_individual_landlord: 0,
              import_goods: 0,
              cross_period_accrual: 0,
            },
            totalCitExposureVnd: '0',
            citRate: '0',
            sourceTruncated: false,
          },
          invoices: [],
          reminderDrafts: [],
          reminderDraftVi: null,
          sourceTruncated: false,
        }
      : await evaluateCitExpenseEvidencePeriod(ctx, { month: ym, legalEntityId });
    citChecklists.push(citCl);
  }

  // Folder 05: archived non-superseded tax_filing_receipt + vat_return_filed + draft HTKK_01GTGT XML
  // Distinguish annual return basis per VN tax law (packages/kernel-contract/src/tax-calendar.ts):
  // - pit_05_qtt (PIT finalization) always follows the calendar year
  // - cit_03_tndn & fs_annual follow the entity's fiscal year (fiscalYearEndMonth)
  // - monthly/quarterly returns (vat_01_gtgt, vat_01_cnkd, pit_05_kk) match YYYY-MM / YYYY-Qn
  const filingPeriods = taxFilingPeriodsForMonths(periods, fiscalYearEndMonth);
  const subAnnualPeriods = [
    ...new Set(
      periods.flatMap((ym) => [
        ym,
        `${ym.slice(0, 4)}-Q${Math.ceil(Number(ym.slice(5, 7)) / 3)}`,
      ]),
    ),
  ].sort(compareCodePoints);
  const calendarAnnualPeriods = [...new Set(periods.map((ym) => ym.slice(0, 4)))].sort(
    compareCodePoints,
  );
  const fiscalAnnualPeriods = [
    ...new Set(periods.map((ym) => String(fiscalYearOfDate(`${ym}-01`, fiscalYearEndMonth)))),
  ].sort(compareCodePoints);
  const receiptsRes = await sql<{
    id: string;
    period: string;
    return_kind: string;
    file_name: string;
    content_type: string;
    file_sha256: string;
    receipt_number: string | null;
    submitted_on: string | null;
    created_at: Date | string;
  }>`
    SELECT
      r.id::text AS id,
      r.period,
      r.return_kind,
      r.file_name,
      r.content_type,
      pg_catalog.lower(r.file_sha256) AS file_sha256,
      r.receipt_number,
      pg_catalog.to_char(r.submitted_on, 'YYYY-MM-DD') AS submitted_on,
      r.created_at
    FROM ludy_finance.tax_filing_receipt r
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.legal_entity_id = ${legalEntityId}::uuid
      AND (
        (r.return_kind = 'pit_05_qtt' AND r.period = ANY(${calendarAnnualPeriods}::text[]))
        OR (r.return_kind IN ('cit_03_tndn', 'fs_annual') AND r.period = ANY(${fiscalAnnualPeriods}::text[]))
        OR (r.return_kind NOT IN ('pit_05_qtt', 'cit_03_tndn', 'fs_annual') AND r.period = ANY(${subAnnualPeriods}::text[]))
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.tax_filing_receipt s
        WHERE s.org_id = r.org_id
          AND s.supersedes_receipt_id = r.id
      )
    ORDER BY r.period ASC, r.return_kind ASC, r.created_at ASC, r.id ASC
    LIMIT ${DOSSIER_RECEIPTS_LIMIT + 1}`.execute(ctx.trx);

  const receiptsTruncated = receiptsRes.rows.length > DOSSIER_RECEIPTS_LIMIT;
  const taxFilingReceipts: DossierTaxFilingReceiptRecord[] = receiptsRes.rows
    .slice(0, DOSSIER_RECEIPTS_LIMIT)
    .map((r) => ({
      id: r.id,
      period: r.period,
      returnKind: r.return_kind,
      fileName: r.file_name,
      contentType: r.content_type,
      fileSha256: r.file_sha256,
      receiptNumber: r.receipt_number,
      submittedOn: r.submitted_on,
      recordedAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : new Date(String(r.created_at)).toISOString(),
    }));

  const vatFiledRes = await sql<{
    period: string;
    status: string;
    source: string | null;
    carried_in_amount: string | null;
    deductible_amount: string | null;
    carried_out_amount: string | null;
    created_at: Date | string;
  }>`
    SELECT DISTINCT ON (v.period)
      v.period,
      v.status,
      v.source,
      v.carried_in_amount::text AS carried_in_amount,
      v.deductible_amount::text AS deductible_amount,
      v.carried_out_amount::text AS carried_out_amount,
      v.created_at
    FROM ludy_finance.vat_return_filed v
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.legal_entity_id = ${legalEntityId}::uuid
      AND v.period = ANY(${filingPeriods}::text[])
    ORDER BY v.period ASC, v.created_at DESC, v.id DESC`.execute(ctx.trx);

  const vatFiledReturns: DossierVatFiledRecord[] = vatFiledRes.rows.map((r) => ({
    period: r.period,
    status: r.status,
    source: r.source,
    carriedIn: r.carried_in_amount,
    deductible: r.deductible_amount,
    carriedOut: r.carried_out_amount,
    markedAt:
      r.created_at instanceof Date
        ? r.created_at.toISOString()
        : new Date(String(r.created_at)).toISOString(),
  }));

  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name', 'tax_code', 'address', 'vat_filing_period'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['name', 'tax_code', 'kind'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();

  const effectiveTaxCode =
    entityRow?.tax_code?.trim() || tenant?.tax_code?.trim() || null;
  const effectiveTaxpayerName =
    entityRow?.name?.trim() || tenant?.name?.trim() || '';

  const missingSourceFindings: TaxAuditDossierMissingSourceFindingContract[] = [];
  const vatDraftXmls: DossierVatDraftXmlRecord[] = [];
  const vatDraftPeriodsCovered = new Set<string>();
  const latestTb = tbRollForwards[tbRollForwards.length - 1]!;
  const dossierRegime: AccountingRegime = latestTb.regime ?? 'tt133';
  const dossierIsIntl = isInternationalRegime(dossierRegime);

  if (dossierIsIntl) {
    // International regimes (US GAAP, UK GAAP, IFRS for SMEs) do not run Vietnam Circular 96/78
    // CIT expense-evidence checks regardless of entity kind (company or household).
    missingSourceFindings.push({
      code: 'EXPENSE_EVIDENCE_NOT_EVALUATED',
      folder: '04_CIT_Expense_Evidence',
      periodYm: null,
      severity: 'info',
      messageVi:
        'Bỏ qua đánh giá bảng kiểm chi phí theo quy định thuế TNDN Việt Nam trên chế độ kế toán quốc tế; vui lòng tự rà soát chứng từ hóa đơn đầu vào trong thư mục 01_Invoices.',
      messageEn:
        'Vietnam CIT expense-evidence rules are not evaluated under international accounting standards; review source purchase invoices directly in 01_Invoices.',
    });
  }

  if (entityRow?.kind === 'household' || dossierIsIntl) {
    // Household entities file 01/CNKD (TT 40/TT 88) and international regimes do not generate Vietnam HTKK 01/GTGT XML.
  } else if (!effectiveTaxCode) {
    missingSourceFindings.push({
      code: 'VAT_XML_SKIPPED_NO_TAX_CODE',
      folder: '05_Tax_Filings',
      periodYm: null,
      severity: 'info',
      messageVi:
        'Chưa khai báo mã số thuế (MST) nên bỏ qua tệp tờ khai nháp HTKK 01/GTGT XML; hãy cập nhật MST trong Cài đặt nếu cần xuất XML.',
      messageEn:
        'Taxpayer tax code (MST) is not configured, so draft HTKK 01/GTGT XML files were skipped.',
    });
  } else {
    const vatTargets =
      tenant?.vat_filing_period === 'quarter'
        ? [
            ...new Set(
              periods.map((ym) => `${ym.slice(0, 4)}-Q${Math.ceil(Number(ym.slice(5, 7)) / 3)}`),
            ),
          ].sort(compareCodePoints)
        : [...periods];

    // Run identical eligibility validation in both preview and export so hasVatDraftXml,
    // folderCounts.taxFilings, and VAT_XML_SKIPPED_UNSUPPORTED findings match 1-to-1.
    for (const vatPeriodStr of vatTargets) {
      try {
        const report = await loadVatReport(ctx, vatPeriodStr, legalEntityId);
        const xml = buildVat01Xml(
          {
            report,
            taxpayer: {
              taxCode: effectiveTaxCode,
              name: effectiveTaxpayerName,
              address: tenant?.address ?? null,
            },
          },
          today,
          {
            carriedForward: report.carryForward.amount,
            deductible: report.paymentChecks.suggested25,
          },
        );
        if (options.generateVatXml) {
          vatDraftXmls.push({ period: vatPeriodStr, xml });
        }
        vatDraftPeriodsCovered.add(vatPeriodStr);
      } catch (err) {
        if (err instanceof DomainError) {
          missingSourceFindings.push({
            code: 'VAT_XML_SKIPPED_UNSUPPORTED',
            folder: '05_Tax_Filings',
            periodYm: /^\d{4}-\d{2}$/.test(vatPeriodStr) ? vatPeriodStr : null,
            severity: 'warning',
            messageVi: `Không thể tạo tờ khai nháp HTKK 01/GTGT kỳ ${vatPeriodStr} (${err.code}); vẫn giữ bảng tổng hợp và biên nhận.`,
            messageEn: `Skipped draft HTKK 01/GTGT XML for ${vatPeriodStr} (${err.code}); summary and receipts remain included.`,
          });
        } else {
          throw err;
        }
      }
    }
  }

  if (invoicesTruncated) {
    missingSourceFindings.push({
      code: 'SOURCE_TRUNCATED',
      folder: '01_Invoices',
      periodYm: null,
      severity: 'warning',
      messageVi: `Danh mục hóa đơn vượt giới hạn ${DOSSIER_INVOICES_LIMIT} chứng từ trong một lần xuất; hãy chia nhỏ theo tháng để xuất đủ toàn bộ.`,
      messageEn: `Invoice list reached the ${DOSSIER_INVOICES_LIMIT}-document cap for one archive; export monthly for full coverage.`,
    });
  } else if (originalCandidatesTruncated) {
    missingSourceFindings.push({
      code: 'SOURCE_TRUNCATED',
      folder: '01_Invoices',
      periodYm: null,
      severity: 'warning',
      messageVi: `Danh sách tệp gốc hóa đơn vượt giới hạn ${DOSSIER_INVOICES_LIMIT} tệp trong một lần xuất; hãy chia nhỏ theo tháng để xuất đủ toàn bộ.`,
      messageEn: `Original invoice file candidates reached the ${DOSSIER_INVOICES_LIMIT}-file cap for one archive; export monthly for full coverage.`,
    });
  }

  if (receiptsTruncated) {
    missingSourceFindings.push({
      code: 'SOURCE_TRUNCATED',
      folder: '05_Tax_Filings',
      periodYm: null,
      severity: 'warning',
      messageVi: `Danh sách biên nhận nộp tờ khai thuế vượt giới hạn ${DOSSIER_RECEIPTS_LIMIT} bản ghi trong một lần xuất; hãy chia nhỏ theo tháng để xuất đủ toàn bộ.`,
      messageEn: `Tax filing receipts reached the ${DOSSIER_RECEIPTS_LIMIT}-record cap for one archive; export monthly for full coverage.`,
    });
  }

  const periodStatuses: TaxAuditDossierPeriodStatusContract[] = [];
  const missingSourcePeriods: string[] = [];

  for (let i = 0; i < periods.length; i += 1) {
    const ym = periods[i]!;
    const bounds = monthBounds(ym);
    const locked = lockedThrough !== null && lockedThrough >= bounds.last;
    const invCount = invoices.filter((inv) => inv.periodYm === ym).length;
    const bChecks = bankChecks.filter((bc) => bc.periodYm === ym);
    const bankMismatchedCount = bChecks.filter((bc) => !bc.check.matched).length;
    const tbRf = tbRollForwards[i]!;
    const citCl = citChecklists[i]!;
    const quarterOfYm = `${ym.slice(0, 4)}-Q${Math.ceil(Number(ym.slice(5, 7)) / 3)}`;
    const calYearOfYm = ym.slice(0, 4);
    const fyOfYm = String(fiscalYearOfDate(`${ym}-01`, fiscalYearEndMonth));
    const receiptCount = taxFilingReceipts.filter((r) => {
      if (r.returnKind === 'pit_05_qtt') return r.period === calYearOfYm;
      if (r.returnKind === 'cit_03_tndn' || r.returnKind === 'fs_annual') return r.period === fyOfYm;
      return r.period === ym || r.period === quarterOfYm;
    }).length;
    const hasVatDraftXml =
      vatDraftPeriodsCovered.has(ym) || vatDraftPeriodsCovered.has(quarterOfYm);
    const tbHasBalance = tbRf.accounts.some((a) => a.folderStatus !== 'no_balance');

    const hasAnyData =
      invCount > 0 ||
      bChecks.length > 0 ||
      tbHasBalance ||
      citCl.summary.flaggedInvoiceCount > 0 ||
      receiptCount > 0;

    if (!hasAnyData) {
      missingSourcePeriods.push(ym);
    }

    const citUnresolvedCount =
      citCl.summary.incompleteInvoiceCount +
      citCl.summary.waitingClientInvoiceCount +
      citCl.summary.pendingReviewInvoiceCount;
    missingSourceFindings.push(
      ...collectPeriodMissingSourceFindings({
        periodYm: ym,
        regime: tbRf.regime ?? dossierRegime,
        invoiceCount: invCount,
        bankCheckCount: bChecks.length,
        bankMismatchedCount,
        tbAttentionCount: tbRf.summary.attentionRequiredCount,
        tbEvidenceTruncated: tbRf.accounts.some((a) => a.evidenceTruncated),
        citIncompleteInvoiceCount: citCl.summary.incompleteInvoiceCount,
        citWaitingClientInvoiceCount: citCl.summary.waitingClientInvoiceCount,
        citPendingReviewInvoiceCount: citCl.summary.pendingReviewInvoiceCount,
        citSourceTruncated: citCl.sourceTruncated || citCl.summary.sourceTruncated,
        receiptCount,
      }),
    );

    periodStatuses.push({
      periodYm: ym,
      locked,
      invoiceCount: invCount,
      bankAccountCheckCount: bChecks.length,
      bankMismatchedCount,
      tbAttentionCount: tbRf.summary.attentionRequiredCount,
      citFlaggedInvoiceCount: citCl.summary.flaggedInvoiceCount,
      citIncompleteInvoiceCount: citUnresolvedCount,
      taxFilingReceiptCount: receiptCount,
      hasVatDraftXml,
      hasAnyData,
    });
  }

  // Snapshot of the latest period's 7-account statuses (for UI preview & Ly readiness brief)
  const tbAccountStatuses: TaxAuditDossierTbAccountStatusContract[] = latestTb.accounts.map((a) => ({
    accountCode: a.accountCode,
    ...(a.displayAccountCode ? { displayAccountCode: a.displayAccountCode } : {}),
    folderStatus: a.folderStatus,
    balanceChange: a.balanceChange,
    evidenceCount: a.totalEvidenceCount,
  }));

  return {
    legalEntityId,
    regime: dossierRegime,
    bookCurrency,
    fiscalYearEndMonth,
    periods,
    invoices,
    invoicesTruncated,
    originalCandidates,
    bankChecks,
    tbRollForwards,
    citChecklists,
    taxFilingReceipts,
    vatFiledReturns,
    vatDraftXmls,
    vatDraftPeriodCount: vatDraftPeriodsCovered.size,
    periodStatuses,
    missingSourcePeriods,
    missingSourceFindings,
    tbAccountStatuses,
  };
}

export const financeTbSupportingPeriodQuery = defineQuery({
  name: 'finance.tb_supporting.period',
  input: zTbSupportingRollForwardAsk,
  access: ALL,
  handler: async (ctx, input): Promise<TbSupportingRollForwardOut> =>
    evaluateTbSupportingRollForwardPeriod(ctx, input),
});

export const financeTaxAuditDossierPreviewQuery = defineQuery({
  name: 'finance.tax_audit_dossier.preview',
  input: zTaxAuditDossierAsk,
  access: ALL,
  handler: async (ctx, input): Promise<TaxAuditDossierPreviewOut> => {
    const collected = await collectTaxAuditDossierData(ctx, input, { generateVatXml: false });
    const estimatedOriginalFilesBytes = collected.originalCandidates.reduce(
      (sum, c) =>
        sum +
        (c.sizeBytes > 0 && c.sizeBytes <= TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILE_BYTES
          ? c.sizeBytes
          : 0),
      0,
    );

    const folderCounts = {
      invoices: 2, // 00_DanhMucHoaDon.csv + invoices_summary.csv (originals added on export if requested)
      bankReconciliation: 3, // tk112_reconciliation.csv + .json + tk112_summary.csv
      tbSupportingDocs: 2 + TB_SUPPORTING_ACCOUNT_CODES.length * 2, // index + summary + 7 * (csv + json)
      citExpenseEvidence: 2, // cit_expense_evidence.csv + summary.csv
      taxFilings: 2 + collected.vatDraftPeriodCount,
    };

    return {
      scope: input.scope,
      period: input.period,
      fiscalYearEndMonth: collected.fiscalYearEndMonth,
      periods: [...collected.periods],
      legalEntityId: collected.legalEntityId,
      regime: collected.regime,
      bookCurrency: collected.bookCurrency,
      status: TAX_AUDIT_DOSSIER_STATUS,
      humanSigningRequired: true,
      autoSigned: false,
      autoFiled: false,
      nonFilingBannerVi: isInternationalRegime(collected.regime)
        ? TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN
        : TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
      folderCounts,
      tbAccountStatuses: [...collected.tbAccountStatuses],
      periodStatuses: [...collected.periodStatuses],
      missingSourcePeriods: [...collected.missingSourcePeriods],
      missingSourceFindings: [...collected.missingSourceFindings],
      originalFileCandidateCount: collected.originalCandidates.length,
      estimatedOriginalFilesBytes: Math.min(
        estimatedOriginalFilesBytes,
        TAX_AUDIT_DOSSIER_MAX_ORIGINAL_TOTAL_BYTES,
      ),
    };
  },
});

const zTaxAuditDossierOriginalFilesAsk = zTaxAuditDossierAsk.and(
  z.object({
    verifyFileIds: z.array(zId).max(TAX_AUDIT_DOSSIER_MAX_ENTRIES).optional(),
  }),
);

export const financeTaxAuditDossierOriginalFilesQuery = defineQuery({
  name: 'finance.tax_audit_dossier.original_files',
  input: zTaxAuditDossierOriginalFilesAsk,
  access: EXPORTERS,
  handler: async (ctx, input): Promise<TaxAuditDossierOriginalFilesMeta> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.verifyFileIds !== undefined) {
      if (input.verifyFileIds.length === 0) {
        return {
          legalEntityId,
          scope: input.scope,
          period: input.period,
          candidates: [],
          truncated: false,
          verifiedFiles: [],
        };
      }
      const { rows } = await sql<{
        id: string;
        sha256: string;
        storage_key: string;
        generation: string | null;
        size_bytes: string;
        source: string;
        content_type: string;
      }>`
        SELECT
          f.id::text AS id,
          pg_catalog.lower(f.sha256) AS sha256,
          f.storage_key,
          f.generation,
          f.size_bytes::text AS size_bytes,
          f.source,
          f.content_type
        FROM ludy_kernel.file f
        WHERE f.org_id = ${ctx.orgId}::uuid
          AND f.id = ANY(${input.verifyFileIds}::uuid[])
          AND f.original_deleted_at IS NULL
          AND f.size_bytes > 0
          AND f.source = ANY(${[...TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_FILE_SOURCES]}::text[])
          AND pg_catalog.lower(f.content_type) = ANY(${[...TAX_AUDIT_DOSSIER_ALLOWED_ORIGINAL_CONTENT_TYPES]}::text[])
          AND (f.upload_entity_id IS NULL OR f.upload_entity_id = ${legalEntityId}::uuid)`.execute(
        ctx.trx,
      );
      return {
        legalEntityId,
        scope: input.scope,
        period: input.period,
        candidates: [],
        truncated: false,
        verifiedFiles: rows.map((r) => ({
          id: r.id,
          sha256: r.sha256,
          storage_key: r.storage_key,
          generation: r.generation,
          size_bytes: r.size_bytes,
          source: r.source,
          content_type: r.content_type,
        })),
      };
    }

    const { periods } = await resolveScopePeriods(ctx, legalEntityId, input.scope, input.period);
    const { candidates, truncated } = await loadOriginalFileCandidates(ctx, legalEntityId, periods);
    return {
      legalEntityId,
      scope: input.scope,
      period: input.period,
      candidates,
      truncated,
    };
  },
});

export const financeTaxAuditDossierExportCommand = defineCommand({
  name: 'finance.tax_audit_dossier.export',
  input: zTaxAuditDossierExportAsk,
  risk: 'R1',
  sideEffect: 'internal',
  access: EXPORTERS,
  handler: async (ctx, input): Promise<TaxAuditDossierExportOut> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ người dùng có quyền kế toán hoặc quản trị mới được xuất hồ sơ kiểm tra thuế',
      );
    }

    const collected = await collectTaxAuditDossierData(ctx, input, { generateVatXml: true });
    const includeOriginals = input.includeOriginalFiles === true;

    let verifiedOriginals: DossierOriginalInvoiceFile[] = [];
    let originalFilesSkippedCount = 0;
    const findings: TaxAuditDossierMissingSourceFindingContract[] = [
      ...collected.missingSourceFindings,
    ];

    if (includeOriginals) {
      const grant = claimTaxAuditDossierOriginalFiles(
        ctx.orgId,
        collected.legalEntityId,
        ctx.actor.userId,
        input.scope,
        input.period,
      );
      if (grant) {
        // Intersect strictly against RLS-verified candidates in the current DB transaction
        const allowedCandidateIds = new Set(
          collected.originalCandidates.map((c) => `${c.documentId}:${c.fileId}`.toLowerCase()),
        );
        let usedBytes = 0;
        for (const f of grant.files) {
          const key = `${f.documentId}:${f.fileId}`.toLowerCase();
          if (!allowedCandidateIds.has(key)) {
            originalFilesSkippedCount += 1;
            continue;
          }
          if (
            verifiedOriginals.length >= TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES ||
            !f.bytes ||
            f.bytes.byteLength <= 0 ||
            f.bytes.byteLength > TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILE_BYTES ||
            usedBytes + f.bytes.byteLength > TAX_AUDIT_DOSSIER_MAX_ORIGINAL_TOTAL_BYTES
          ) {
            originalFilesSkippedCount += 1;
            continue;
          }
          usedBytes += f.bytes.byteLength;
          verifiedOriginals.push(f);
        }
        originalFilesSkippedCount += grant.skippedCount;
      } else if (collected.originalCandidates.length > 0) {
        originalFilesSkippedCount = collected.originalCandidates.length;
      }

      if (originalFilesSkippedCount > 0) {
        findings.push({
          code: 'ORIGINAL_FILE_SKIPPED',
          folder: '01_Invoices',
          periodYm: null,
          severity: 'warning',
          messageVi: `Đã bỏ qua ${originalFilesSkippedCount} tệp gốc hóa đơn do vượt giới hạn ${TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES} tệp gốc, 2 MiB/tệp, tổng ngân sách 16 MiB tệp gốc, không tồn tại trong kho lưu trữ hoặc lỗi xác thực SHA-256.`,
          messageEn: `Skipped ${originalFilesSkippedCount} original invoice file(s) due to ${TAX_AUDIT_DOSSIER_MAX_ORIGINAL_FILES}-file cap, 2 MiB per-file limit, 16 MiB total original budget, missing storage object, or SHA-256 check.`,
        });
      }
    }

    const built = buildTaxAuditDossierArchive({
      scope: input.scope,
      period: input.period,
      fiscalYearEndMonth: collected.fiscalYearEndMonth,
      periods: collected.periods,
      legalEntityId: collected.legalEntityId,
      regime: collected.regime,
      bookCurrency: collected.bookCurrency,
      invoices: collected.invoices,
      originalFiles: verifiedOriginals,
      originalFilesSkippedCount,
      bankChecks: collected.bankChecks,
      tbRollForwards: collected.tbRollForwards,
      citChecklists: collected.citChecklists,
      taxFilingReceipts: collected.taxFilingReceipts,
      vatFiledReturns: collected.vatFiledReturns,
      vatDraftXmls: collected.vatDraftXmls,
      periodStatuses: collected.periodStatuses,
      missingSourcePeriods: collected.missingSourcePeriods,
      missingSourceFindings: findings,
    });

    // Metadata-only audit event (zero PII, zero amounts, zero file contents)
    ctx.audit({
      scope: input.scope,
      period: input.period,
      legal_entity_id: collected.legalEntityId,
      zip_sha256: built.zipSha256,
      manifest_sha256: built.manifestSha256,
      entry_count: built.entryCount,
      size_bytes: built.zipBytes.byteLength,
      include_original_files: includeOriginals,
      original_files_included: verifiedOriginals.length,
      original_files_skipped: originalFilesSkippedCount,
      missing_source_period_count: collected.missingSourcePeriods.length,
    });

    return {
      scope: input.scope,
      period: input.period,
      legalEntityId: collected.legalEntityId,
      regime: collected.regime,
      bookCurrency: collected.bookCurrency,
      status: TAX_AUDIT_DOSSIER_STATUS,
      humanSigningRequired: true,
      autoSigned: false,
      autoFiled: false,
      nonFilingBannerVi: isInternationalRegime(collected.regime)
        ? TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN
        : TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
      fileName: built.fileName,
      contentType: 'application/zip',
      sizeBytes: built.zipBytes.byteLength,
      zipSha256: built.zipSha256,
      manifestSha256: built.manifestSha256,
      entryCount: built.entryCount,
      folderCounts: built.folderCounts,
      missingSourcePeriods: [...collected.missingSourcePeriods],
      missingSourceFindings: findings,
      originalFilesIncludedCount: verifiedOriginals.length,
      originalFilesSkippedCount,
      contentBase64: Buffer.from(
        built.zipBytes.buffer,
        built.zipBytes.byteOffset,
        built.zipBytes.byteLength,
      ).toString('base64'),
    };
  },
});

export const taxAuditDossierQueries = [
  financeTbSupportingPeriodQuery,
  financeTaxAuditDossierPreviewQuery,
  financeTaxAuditDossierOriginalFilesQuery,
] as const;

export const taxAuditDossierCommands = [financeTaxAuditDossierExportCommand] as const;
