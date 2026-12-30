// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Slice 2 finance domain handlers (#11760, Refs #11267, ADR-0070):
// Read queries and Runtime.execute()-gated write commands for /partner/v1/* endpoints.
// Every handler enforces explicit org_id scoping on top of RLS, decimal-string money serialization,
// microsecond-preserving cursor pagination (<= 100), and zero direct ledger posting (all partner
// proposals enter the human approval queue as pending tainted proposals).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { eligibleApprovers } from '@ludy/kernel';
import {
  BANK_VOUCHER_LINK_WINDOW_DAYS,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  vietnamToday,
  voucherCode,
  zCountryCode,
  zId,
  zJournalVoucherProposal,
  zLocalDate,
  zLocalizationPack,
  zPartnerBankLinesQuery,
  zPartnerDocumentRequestCreateInput,
  zPartnerDocumentRequestsListQuery,
  zPartnerDossiersQuery,
  zPartnerJournalProposalCreateInput,
  zPartnerProposalsListQuery,
  zPartnerReconciliationProposalCreateInput,
  zPartnerSyncDeltaQuery,
  zPartnerTaxSnapshotsQuery,
  zPartnerTrialBalanceQuery,
  zPartnerVouchersQuery,
  type DocumentRequestStatus,
  type JournalVoucherProposal,
  type LocalizationPack,
  type PartnerBankLineItem,
  type PartnerBankLinesResponse,
  type PartnerBankReconciliationStatus,
  type PartnerDeltaEntityType,
  type PartnerDocumentRequestCreateResponse,
  type PartnerDocumentRequestSummary,
  type PartnerDocumentRequestsListResponse,
  type PartnerDossierSummary,
  type PartnerDossiersResponse,
  type PartnerOrgProfileResponse,
  type PartnerProposalCreateResponse,
  type PartnerProposalKind,
  type PartnerProposalStatus,
  type PartnerProposalSummary,
  type PartnerProposalsListResponse,
  type PartnerSyncDeltaEvent,
  type PartnerSyncDeltaResponse,
  type PartnerTaxSnapshotItem,
  type PartnerTaxSnapshotsResponse,
  type PartnerTaxType,
  type PartnerTrialBalanceLine,
  type PartnerTrialBalanceResponse,
  type PartnerVoucherKind,
  type PartnerVoucherSummary,
  type PartnerVouchersResponse,
  type VoucherType,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type PartnerGrant, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { chartAccounts } from './accounts.ts';
import { refuseSecondBadDebtProvision } from './bad-debt-provision-entry.ts';
import { bankLineStates, bankVoucherType, lockBankLine } from './bank-match.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { assertBookAmount, orgBookCurrency, orgLocale } from './book-currency.ts';
import { stampBooks } from './books-stamp.ts';
import { booksOn, regimeOf } from './books.ts';
import { refuseSecondCarryResult } from './carry-result.ts';
import { checkCitPriorVoucher, refuseSecondCitEntry } from './cit-proposal.ts';
import { customsKeyReserved } from './customs.ts';
import { POS_PREVIEW_TAG_PREFIX, posPreviewTagReserved } from './pos-preview-proposal.ts';
import { daysBetweenIsoDates } from './domain/bank-match.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { JOURNAL_VOUCHER_SOURCE, journalVoucherTitle, journalVoucherTotal } from './domain/journal-voucher.ts';
import { canonical } from './domain/money.ts';
import { addDays } from './domain/payment-reminder.ts';
import { VAT_OFFSET_KEY_PREFIX } from './domain/vat-offset.ts';
import { FCT_KEY_PREFIX, fctKeyReserved, refuseSecondFctEntry } from './fct.ts';
import { refuseSecondFxRevaluation } from './fx-revaluation-entry.ts';
import { checkJournalVoucherLines, refuseSecondInventoryProvision } from './journal-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { refuseSecondFeeAccrual } from './marketplace-fee-accrual-guard.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { latestRevision, reversedSource } from './source-entry.ts';
import { refuseSecondVatOffset, vatOffsetKeyReserved } from './vat-offset.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const PARTNER_PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/;
const ISO_TS_US_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
const ZERO = money('0');

function requirePartner(ctx: Pick<QueryContext, 'actor' | 'orgId'>): PartnerGrant {
  if (ctx.actor.type !== 'user' || !ctx.actor.partner || ctx.actor.partner.orgId !== ctx.orgId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quyền kết nối đối tác kế toán hợp lệ mới dùng được truy vấn này');
  }
  return ctx.actor.partner;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatMoney(value: string | DecimalValue | null | undefined): string {
  if (value === null || value === undefined || value === '') return '0';
  return canonical(value instanceof Decimal ? value : money(value));
}

function formatOptionalMoney(value: string | DecimalValue | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return canonical(value instanceof Decimal ? value : money(value));
}

const zDateIdCursor = z.strictObject({
  d: z.string().min(1).max(64),
  id: z.uuid(),
});

function encodeCursor(d: string, id: string): string {
  return Buffer.from(JSON.stringify({ d, id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: string): { d: string; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    const result = zDateIdCursor.safeParse(parsed);
    if (!result.success) {
      throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
    }
    return result.data;
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
  }
}

// Preserves full Postgres microsecond precision (YYYY-MM-DDTHH24:MI:SS.USZ) so pagination never loops or skips rows.
function decodeTimestampCursor(raw: string): { ts: string; id: string } {
  const { d, id } = decodeCursor(raw);
  if (!ISO_TS_US_RE.test(d) || !Number.isFinite(Date.parse(d))) {
    throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
  }
  return { ts: d, id };
}

function decodeLocalDateCursor(raw: string): { date: string; id: string } {
  const { d, id } = decodeCursor(raw);
  if (!zLocalDate.safeParse(d).success) {
    throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
  }
  return { date: d, id };
}

const zTaxSnapshotCursor = z.strictObject({
  d: z.string().regex(ISO_TS_US_RE),
  t: z.enum(['vat', 'cit']),
  id: z.uuid(),
});

function encodeTaxSnapshotCursor(d: string, t: PartnerTaxType, id: string): string {
  return Buffer.from(JSON.stringify({ d, t, id }), 'utf8').toString('base64url');
}

function decodeTaxSnapshotCursor(raw: string): { ts: string; taxType: PartnerTaxType; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    const result = zTaxSnapshotCursor.safeParse(parsed);
    if (!result.success || !Number.isFinite(Date.parse(result.data.d))) {
      throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
    }
    return { ts: result.data.d, taxType: result.data.t, id: result.data.id };
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
  }
}

function committedBeforeInFlight(alias: string) {
  const xminCol = sql.ref(`${alias}.xmin`);
  return sql<boolean>`pg_catalog.age(${xminCol}) > pg_catalog.age(((pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text::bigint) % 4294967296)::text::xid)`;
}

const zDeltaCursor = z.strictObject({
  x: z.string().regex(/^\d{1,10}$/),
  t: z.enum(['voucher', 'bank_line', 'document_request', 'proposal_decision']),
  c: z.enum(['created', 'updated', 'voided']),
  id: z.uuid(),
});

function encodeDeltaCursor(
  xid: string,
  entityType: PartnerDeltaEntityType,
  changeType: 'created' | 'updated' | 'voided',
  id: string,
): string {
  return Buffer.from(JSON.stringify({ x: xid, t: entityType, c: changeType, id }), 'utf8').toString('base64url');
}

function decodeDeltaCursor(raw: string): {
  xid: string;
  entityType: PartnerDeltaEntityType;
  changeType: 'created' | 'updated' | 'voided';
  id: string;
} {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    const result = zDeltaCursor.safeParse(parsed);
    if (!result.success) {
      throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
    }
    const n = Number(result.data.x);
    if (!Number.isSafeInteger(n) || n < 0 || n > 4_294_967_295) {
      throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
    }
    return { xid: result.data.x, entityType: result.data.t, changeType: result.data.c, id: result.data.id };
  } catch (err) {
    if (err instanceof DomainError) throw err;
    throw new DomainError('INVALID_CURSOR', 400, 'Invalid pagination cursor');
  }
}

function mapProposalStatus(dbStatus: string): PartnerProposalStatus {
  switch (dbStatus) {
    case 'pending':
      return 'pending_approval';
    case 'approved':
      return 'approved';
    case 'executed':
      return 'applied';
    default:
      return 'rejected';
  }
}

function dbStatusesForPartnerStatus(status: PartnerProposalStatus): readonly string[] {
  switch (status) {
    case 'pending_approval':
      return ['pending'];
    case 'approved':
      return ['approved'];
    case 'applied':
      return ['executed'];
    case 'rejected':
      return ['rejected', 'expired', 'failed'];
  }
}

// ---------------------------------------------------------------------------
// 1. GET /partner/v1/org
// ---------------------------------------------------------------------------
export const partnerOrgGet = defineQuery({
  name: 'finance.partner.org.get',
  input: z.strictObject({}),
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx): Promise<PartnerOrgProfileResponse> => {
    requirePartner(ctx);
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['org_id', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!tenant) {
      throw new DomainError('ORG_NOT_FOUND', 404, 'Organization not found');
    }
    const locale = await orgLocale(ctx);
    const defaultEntity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst();
    const books = defaultEntity ? await booksOn(ctx, defaultEntity.id, vietnamToday()) : null;
    const parsedCountry = zCountryCode.safeParse(locale.countryCode);
    const parsedPack = zLocalizationPack.safeParse(locale.localizationPack);
    const countryCode = parsedCountry.success ? parsedCountry.data : 'VN';
    const localizationPack: LocalizationPack = parsedPack.success ? parsedPack.data : 'vn';
    return {
      orgId: tenant.org_id,
      name: tenant.name,
      taxCode: defaultEntity?.tax_code ?? tenant.tax_code ?? null,
      countryCode,
      localizationPack,
      baseCurrency: locale.baseCurrency,
      accountingStandard: regimeOf(books),
    };
  },
});

// ---------------------------------------------------------------------------
// 2. GET /partner/v1/ledger/trial-balance
// ---------------------------------------------------------------------------
export const partnerTrialBalanceGet = defineQuery({
  name: 'finance.partner.trial_balance.get',
  input: zPartnerTrialBalanceQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx, input): Promise<PartnerTrialBalanceResponse> => {
    requirePartner(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const currency = await orgBookCurrency(ctx);
    const chart = await chartAccounts(ctx, undefined, { legalEntityId, date: input.toDate });

    const { rows } = await sql<{
      account_code: string;
      open_debit: string;
      open_credit: string;
      move_debit: string;
      move_credit: string;
    }>`
      SELECT
        l.account_code,
        COALESCE(pg_catalog.sum(l.debit) FILTER (WHERE e.entry_date < ${input.fromDate}::date), 0)::text AS open_debit,
        COALESCE(pg_catalog.sum(l.credit) FILTER (WHERE e.entry_date < ${input.fromDate}::date), 0)::text AS open_credit,
        COALESCE(pg_catalog.sum(l.debit) FILTER (WHERE e.entry_date >= ${input.fromDate}::date AND e.entry_date <= ${input.toDate}::date), 0)::text AS move_debit,
        COALESCE(pg_catalog.sum(l.credit) FILTER (WHERE e.entry_date >= ${input.fromDate}::date AND e.entry_date <= ${input.toDate}::date), 0)::text AS move_credit
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e
        ON e.org_id = l.org_id AND e.id = l.entry_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${legalEntityId}::uuid
        AND e.entry_date <= ${input.toDate}::date
      GROUP BY l.account_code
      ORDER BY l.account_code COLLATE pg_catalog.ucs_basic ASC
    `.execute(ctx.trx);

    let totalOpeningDebit = ZERO;
    let totalOpeningCredit = ZERO;
    let totalMovementDebit = ZERO;
    let totalMovementCredit = ZERO;
    let totalClosingDebit = ZERO;
    let totalClosingCredit = ZERO;

    const lines: PartnerTrialBalanceLine[] = [];
    for (const row of rows) {
      const openNet = money(row.open_debit).minus(money(row.open_credit));
      const openingDebit = openNet.greaterThan(0) ? openNet : ZERO;
      const openingCredit = openNet.lessThan(0) ? openNet.abs() : ZERO;
      const movementDebit = money(row.move_debit);
      const movementCredit = money(row.move_credit);
      const closeNet = openNet.plus(movementDebit).minus(movementCredit);
      const closingDebit = closeNet.greaterThan(0) ? closeNet : ZERO;
      const closingCredit = closeNet.lessThan(0) ? closeNet.abs() : ZERO;

      if (
        openingDebit.isZero() &&
        openingCredit.isZero() &&
        movementDebit.isZero() &&
        movementCredit.isZero() &&
        closingDebit.isZero() &&
        closingCredit.isZero()
      ) {
        continue;
      }

      totalOpeningDebit = totalOpeningDebit.plus(openingDebit);
      totalOpeningCredit = totalOpeningCredit.plus(openingCredit);
      totalMovementDebit = totalMovementDebit.plus(movementDebit);
      totalMovementCredit = totalMovementCredit.plus(movementCredit);
      totalClosingDebit = totalClosingDebit.plus(closingDebit);
      totalClosingCredit = totalClosingCredit.plus(closingCredit);

      const account = chart.get(row.account_code);
      lines.push({
        accountCode: row.account_code,
        accountName: account?.name ?? row.account_code,
        openingDebit: canonical(openingDebit),
        openingCredit: canonical(openingCredit),
        movementDebit: canonical(movementDebit),
        movementCredit: canonical(movementCredit),
        closingDebit: canonical(closingDebit),
        closingCredit: canonical(closingCredit),
      });
    }

    return {
      orgId: ctx.orgId,
      legalEntityId,
      fromDate: input.fromDate,
      toDate: input.toDate,
      currency,
      lines,
      totals: {
        openingDebit: canonical(totalOpeningDebit),
        openingCredit: canonical(totalOpeningCredit),
        movementDebit: canonical(totalMovementDebit),
        movementCredit: canonical(totalMovementCredit),
        closingDebit: canonical(totalClosingDebit),
        closingCredit: canonical(totalClosingCredit),
      },
    };
  },
});

// ---------------------------------------------------------------------------
// 3. GET /partner/v1/vouchers
// ---------------------------------------------------------------------------
export const partnerVouchersList = defineQuery({
  name: 'finance.partner.vouchers.list',
  input: zPartnerVouchersQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx, input): Promise<PartnerVouchersResponse> => {
    requirePartner(ctx);
    const currency = await orgBookCurrency(ctx);
    const legalEntityId = input.legalEntityId ? await resolveLegalEntity(ctx, input.legalEntityId) : null;
    const cursor = input.cursor ? decodeLocalDateCursor(input.cursor) : null;
    const limit = input.limit;

    const { rows } = await sql<{
      id: string;
      kind: PartnerVoucherKind;
      voucher_number: string;
      voucher_date: string;
      legal_entity_id: string | null;
      party_name: string | null;
      party_tax_code: string | null;
      currency: string;
      subtotal: string;
      vat_total: string;
      total: string;
      status: 'posted' | 'voided';
      updated_at: Date;
    }>`
      WITH unified AS (
        SELECT
          pd.id,
          CASE WHEN pd.direction = 'sale' THEN 'sales_invoice' ELSE 'purchase_bill' END AS kind,
          CASE
            WHEN pg_catalog.btrim(COALESCE(pd.invoice_series, '')) <> '' THEN pd.invoice_series || '-' || pd.invoice_number
            ELSE pd.invoice_number
          END AS voucher_number,
          pd.invoice_date AS voucher_date_raw,
          pd.legal_entity_id,
          pa.name AS party_name,
          pa.tax_code AS party_tax_code,
          CASE
            WHEN pd.foreign_total IS NOT NULL AND NULLIF(pg_catalog.upper(pg_catalog.btrim(pd.currency)), '') IS NOT NULL
              THEN pg_catalog.upper(pg_catalog.btrim(pd.currency))
            ELSE ${currency}::text
          END AS currency,
          CASE
            WHEN pd.foreign_total IS NOT NULL AND NULLIF(pg_catalog.upper(pg_catalog.btrim(pd.currency)), '') IS NOT NULL
              THEN COALESCE(pd.foreign_subtotal, 0)::text
            ELSE pd.subtotal::text
          END AS subtotal,
          CASE
            WHEN pd.foreign_total IS NOT NULL AND NULLIF(pg_catalog.upper(pg_catalog.btrim(pd.currency)), '') IS NOT NULL
              THEN COALESCE(pd.foreign_vat_amount, 0)::text
            ELSE pd.vat_amount::text
          END AS vat_total,
          CASE
            WHEN pd.foreign_total IS NOT NULL AND NULLIF(pg_catalog.upper(pg_catalog.btrim(pd.currency)), '') IS NOT NULL
              THEN pd.foreign_total::text
            ELSE pd.total::text
          END AS total,
          CASE
            WHEN EXISTS (
              SELECT 1 FROM ludy_finance.purchase_document_void v
              WHERE v.org_id = pd.org_id AND v.document_id = pd.id
            ) THEN 'voided'
            ELSE 'posted'
          END AS status,
          pd.created_at AS updated_at
        FROM ludy_finance.purchase_document pd
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = pd.org_id AND pa.id = pd.party_id
        WHERE pd.org_id = ${ctx.orgId}::uuid
          AND (${legalEntityId}::uuid IS NULL OR pd.legal_entity_id = ${legalEntityId}::uuid)
          AND (${input.fromDate ?? null}::date IS NULL OR pd.invoice_date >= ${input.fromDate ?? null}::date)
          AND (${input.toDate ?? null}::date IS NULL OR pd.invoice_date <= ${input.toDate ?? null}::date)
          AND (${cursor?.date ?? null}::date IS NULL OR (pd.invoice_date, pd.id) < (${cursor?.date ?? null}::date, ${cursor?.id ?? null}::uuid))

        UNION ALL

        SELECT
          cv.id,
          'cash_voucher' AS kind,
          (cv.voucher_type || '#' || cv.number::text) AS voucher_number,
          cv.voucher_date AS voucher_date_raw,
          cv.legal_entity_id,
          COALESCE(pa.name, cv.person_name) AS party_name,
          pa.tax_code AS party_tax_code,
          ${currency}::text AS currency,
          cv.amount::text AS subtotal,
          '0'::text AS vat_total,
          cv.amount::text AS total,
          CASE WHEN ${reversedSource('cv', VOUCHER_SOURCE)} THEN 'voided' ELSE 'posted' END AS status,
          cv.created_at AS updated_at
        FROM ludy_finance.cash_voucher cv
        LEFT JOIN ludy_kernel.party pa ON pa.org_id = cv.org_id AND pa.id = cv.party_id
        WHERE cv.org_id = ${ctx.orgId}::uuid
          AND (${legalEntityId}::uuid IS NULL OR cv.legal_entity_id = ${legalEntityId}::uuid)
          AND (${input.fromDate ?? null}::date IS NULL OR cv.voucher_date >= ${input.fromDate ?? null}::date)
          AND (${input.toDate ?? null}::date IS NULL OR cv.voucher_date <= ${input.toDate ?? null}::date)
          AND (${cursor?.date ?? null}::date IS NULL OR (cv.voucher_date, cv.id) < (${cursor?.date ?? null}::date, ${cursor?.id ?? null}::uuid))

        UNION ALL

        SELECT
          jv.id,
          'journal_voucher' AS kind,
          ('NVK' || pg_catalog.lpad(jv.number::text, 5, '0')) AS voucher_number,
          jv.voucher_date AS voucher_date_raw,
          jv.legal_entity_id,
          NULL::text AS party_name,
          NULL::text AS party_tax_code,
          ${currency}::text AS currency,
          COALESCE(jv_tot.total_debit, '0') AS subtotal,
          '0'::text AS vat_total,
          COALESCE(jv_tot.total_debit, '0') AS total,
          CASE WHEN ${reversedSource('jv', JOURNAL_VOUCHER_SOURCE)} THEN 'voided' ELSE 'posted' END AS status,
          jv.created_at AS updated_at
        FROM ludy_finance.journal_voucher jv
        LEFT JOIN LATERAL (
          SELECT pg_catalog.sum(jl.debit)::text AS total_debit
          FROM ludy_finance.journal_entry je
          JOIN ludy_finance.journal_line jl ON jl.org_id = je.org_id AND jl.entry_id = je.id
          WHERE je.org_id = jv.org_id
            AND je.source_type = ${JOURNAL_VOUCHER_SOURCE}
            AND je.source_id = jv.id
            AND je.reverses_entry_id IS NULL
            AND ${latestRevision('je')}
        ) jv_tot ON true
        WHERE jv.org_id = ${ctx.orgId}::uuid
          AND (${legalEntityId}::uuid IS NULL OR jv.legal_entity_id = ${legalEntityId}::uuid)
          AND (${input.fromDate ?? null}::date IS NULL OR jv.voucher_date >= ${input.fromDate ?? null}::date)
          AND (${input.toDate ?? null}::date IS NULL OR jv.voucher_date <= ${input.toDate ?? null}::date)
          AND (${cursor?.date ?? null}::date IS NULL OR (jv.voucher_date, jv.id) < (${cursor?.date ?? null}::date, ${cursor?.id ?? null}::uuid))
      )
      SELECT
        id,
        kind,
        voucher_number,
        pg_catalog.to_char(voucher_date_raw, 'YYYY-MM-DD') AS voucher_date,
        legal_entity_id,
        party_name,
        party_tax_code,
        currency,
        subtotal,
        vat_total,
        total,
        status,
        updated_at
      FROM unified
      ORDER BY voucher_date_raw DESC, id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerVoucherSummary[] = page.map((r) => {
      let voucherNumber = r.voucher_number;
      if (r.kind === 'cash_voucher' && r.voucher_number.includes('#')) {
        const [vType, numStr] = r.voucher_number.split('#');
        const parsedNum = Number.parseInt(numStr ?? '0', 10);
        if (vType && Number.isFinite(parsedNum)) {
          voucherNumber = voucherCode(vType as VoucherType, parsedNum);
        }
      }
      return {
        id: r.id,
        kind: r.kind,
        voucherNumber: voucherNumber.trim() || r.id,
        voucherDate: r.voucher_date,
        legalEntityId: r.legal_entity_id,
        partyName: r.party_name,
        partyTaxCode: r.party_tax_code,
        currency: /^[A-Z]{3}$/.test(r.currency) ? r.currency : currency,
        subtotal: formatMoney(r.subtotal),
        vatTotal: formatMoney(r.vat_total),
        total: formatMoney(r.total),
        status: r.status,
        updatedAt: toIso(r.updated_at),
      };
    });
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor(last.voucherDate, last.id) : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 4. GET /partner/v1/bank-lines
// ---------------------------------------------------------------------------
export const partnerBankLinesList = defineQuery({
  name: 'finance.partner.bank_lines.list',
  input: zPartnerBankLinesQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx, input): Promise<PartnerBankLinesResponse> => {
    requirePartner(ctx);
    const currency = await orgBookCurrency(ctx);
    const cursor = input.cursor ? decodeLocalDateCursor(input.cursor) : null;
    const limit = input.limit;

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string | null;
      bank_account: string;
      value_date: string;
      amount: string;
      description: string;
      counterparty_account: string | null;
      matched_voucher_ids: string[];
      reconciliation_status: PartnerBankReconciliationStatus;
      created_at: Date;
    }>`
      WITH enriched AS (
        SELECT
          bl.id,
          bl.legal_entity_id,
          bl.bank_account,
          bl.value_date AS value_date_raw,
          bl.amount::text AS amount,
          bl.description,
          bl.counterparty_account,
          COALESCE(
            ARRAY(
              SELECT DISTINCT vid FROM (
                SELECT cv.id AS vid
                FROM ludy_finance.cash_voucher cv
                WHERE cv.org_id = bl.org_id
                  AND (cv.bank_line_id = bl.id OR cv.counter_bank_line_id = bl.id)
                  AND NOT ${reversedSource('cv', VOUCHER_SOURCE)}
                UNION ALL
                SELECT blvl.voucher_id AS vid
                FROM ludy_finance.bank_line_voucher_link blvl
                JOIN ludy_finance.cash_voucher cv
                  ON cv.org_id = blvl.org_id AND cv.id = blvl.voucher_id
                WHERE blvl.org_id = bl.org_id
                  AND blvl.bank_line_id = bl.id
                  AND blvl.unlinked_at IS NULL
                  AND NOT ${reversedSource('cv', VOUCHER_SOURCE)}
                UNION ALL
                SELECT jv.id AS vid
                FROM ludy_finance.journal_voucher jv
                WHERE jv.org_id = bl.org_id
                  AND jv.payout_bank_line_id = bl.id
                  AND NOT ${reversedSource('jv', JOURNAL_VOUCHER_SOURCE)}
              ) links
              ORDER BY vid
            ),
            ARRAY[]::uuid[]
          ) AS matched_voucher_ids,
          bl.created_at
        FROM ludy_finance.bank_line bl
        WHERE bl.org_id = ${ctx.orgId}::uuid
          AND ${notFeedRemovedBankLine('bl')}
          AND (${input.fromDate ?? null}::date IS NULL OR bl.value_date >= ${input.fromDate ?? null}::date)
          AND (${input.toDate ?? null}::date IS NULL OR bl.value_date <= ${input.toDate ?? null}::date)
          AND (${cursor?.date ?? null}::date IS NULL OR (bl.value_date, bl.id) < (${cursor?.date ?? null}::date, ${cursor?.id ?? null}::uuid))
      ),
      classified AS (
        SELECT
          e.*,
          CASE
            WHEN pg_catalog.cardinality(e.matched_voucher_ids) > 0 THEN 'matched'
            ELSE 'unmatched'
          END AS reconciliation_status
        FROM enriched e
      )
      SELECT
        id,
        legal_entity_id,
        bank_account,
        pg_catalog.to_char(value_date_raw, 'YYYY-MM-DD') AS value_date,
        amount,
        description,
        counterparty_account,
        matched_voucher_ids,
        reconciliation_status,
        created_at
      FROM classified
      WHERE (${input.reconciliationStatus ?? null}::text IS NULL OR reconciliation_status = ${input.reconciliationStatus ?? null}::text)
      ORDER BY value_date_raw DESC, id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerBankLineItem[] = page.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      bankAccountRef: r.bank_account,
      transactionDate: r.value_date,
      amount: formatMoney(r.amount),
      currency,
      description: r.description,
      counterpartyName: null,
      reconciliationStatus: r.reconciliation_status,
      matchedVoucherIds: r.matched_voucher_ids,
      updatedAt: toIso(r.created_at),
    }));
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? encodeCursor(last.transactionDate, last.id) : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 5. GET /partner/v1/tax/snapshots
// ---------------------------------------------------------------------------
export const partnerTaxSnapshotsList = defineQuery({
  name: 'finance.partner.tax_snapshots.list',
  input: zPartnerTaxSnapshotsQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx, input): Promise<PartnerTaxSnapshotsResponse> => {
    requirePartner(ctx);
    const currency = await orgBookCurrency(ctx);
    const cursor = input.cursor ? decodeTaxSnapshotCursor(input.cursor) : null;
    const limit = input.limit;

    const { rows } = await sql<{
      id: string;
      tax_type: PartnerTaxType;
      period: string;
      taxable_base: string | null;
      output_tax: string;
      input_tax: string;
      net_payable: string;
      calculated_at: Date;
      cursor_ts: string;
    }>`
      WITH latest_vat_brief AS (
        SELECT DISTINCT ON (otc.legal_entity_id, otc.period)
          otc.id,
          otc.legal_entity_id,
          otc.period,
          otc.brief_snapshot,
          otc.confirmed_at
        FROM ludy_finance.owner_tax_confirmation otc
        WHERE otc.org_id = ${ctx.orgId}::uuid
          AND otc.brief_snapshot ? 'vat'
        ORDER BY otc.legal_entity_id, otc.period, otc.confirmed_at DESC, otc.id DESC
      ),
      latest_cit_brief AS (
        SELECT DISTINCT ON (
          otc.legal_entity_id,
          COALESCE(NULLIF(otc.brief_snapshot #>> '{cit,quarter}', ''), otc.period)
        )
          otc.id,
          otc.legal_entity_id,
          COALESCE(NULLIF(otc.brief_snapshot #>> '{cit,quarter}', ''), otc.period) AS period,
          otc.brief_snapshot,
          otc.confirmed_at
        FROM ludy_finance.owner_tax_confirmation otc
        WHERE otc.org_id = ${ctx.orgId}::uuid
          AND otc.brief_snapshot ? 'cit'
        ORDER BY
          otc.legal_entity_id,
          COALESCE(NULLIF(otc.brief_snapshot #>> '{cit,quarter}', ''), otc.period),
          otc.confirmed_at DESC,
          otc.id DESC
      ),
      snapshots AS (
        SELECT
          lb.id,
          'vat'::text AS tax_type,
          lb.period,
          NULLIF(lb.brief_snapshot #>> '{vat,taxableBase}', '') AS taxable_base,
          COALESCE(NULLIF(lb.brief_snapshot #>> '{vat,outputVat}', ''), '0') AS output_tax,
          COALESCE(NULLIF(lb.brief_snapshot #>> '{vat,inputVat}', ''), '0') AS input_tax,
          COALESCE(NULLIF(lb.brief_snapshot #>> '{vat,payable}', ''), '0') AS net_payable,
          lb.confirmed_at AS calculated_at
        FROM latest_vat_brief lb

        UNION ALL

        SELECT
          lb.id,
          'cit'::text AS tax_type,
          lb.period,
          NULLIF(lb.brief_snapshot #>> '{cit,taxableBase}', '') AS taxable_base,
          COALESCE(NULLIF(lb.brief_snapshot #>> '{cit,estimatedQuarter}', ''), '0') AS output_tax,
          '0'::text AS input_tax,
          COALESCE(NULLIF(lb.brief_snapshot #>> '{cit,payable}', ''), '0') AS net_payable,
          lb.confirmed_at AS calculated_at
        FROM latest_cit_brief lb
      )
      SELECT
        id,
        tax_type,
        period,
        taxable_base,
        output_tax,
        input_tax,
        net_payable,
        calculated_at,
        pg_catalog.to_char(calculated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
      FROM snapshots
      WHERE period ~ '^[0-9]{4}-(0[1-9]|1[0-2]|Q[1-4])$'
        AND (${input.period ?? null}::text IS NULL OR period = ${input.period ?? null}::text)
        AND (${input.taxType ?? null}::text IS NULL OR tax_type = ${input.taxType ?? null}::text)
        AND (
          ${cursor?.ts ?? null}::timestamptz IS NULL
          OR (calculated_at, tax_type, id) < (${cursor?.ts ?? null}::timestamptz, ${cursor?.taxType ?? null}::text, ${cursor?.id ?? null}::uuid)
        )
      ORDER BY calculated_at DESC, tax_type DESC, id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerTaxSnapshotItem[] = page
      .filter((r) => PARTNER_PERIOD_RE.test(r.period))
      .map((r) => ({
        id: r.id,
        taxType: r.tax_type,
        period: r.period,
        currency,
        taxableBase: formatOptionalMoney(r.taxable_base),
        outputTax: formatMoney(r.output_tax),
        inputTax: formatMoney(r.input_tax),
        netPayable: formatMoney(r.net_payable),
        calculatedAt: toIso(r.calculated_at),
      }));
    const lastRow = page[page.length - 1];
    return {
      items,
      nextCursor: hasMore && lastRow ? encodeTaxSnapshotCursor(lastRow.cursor_ts, lastRow.tax_type, lastRow.id) : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 6. GET /partner/v1/sync/delta
// ---------------------------------------------------------------------------
export const partnerSyncDeltaList = defineQuery({
  name: 'finance.partner.sync_delta.list',
  input: zPartnerSyncDeltaQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:read' },
  handler: async (ctx, input): Promise<PartnerSyncDeltaResponse> => {
    const grant = requirePartner(ctx);
    const cursor = input.cursor ? decodeDeltaCursor(input.cursor) : null;
    const limit = input.limit;

    // Order strictly by commit-safe (row_xid ASC, entity_id ASC) bounded below pg_snapshot_xmin so
    // long-running transactions that start before a poll and commit afterwards are never skipped.
    const { rows } = await sql<{
      entity_type: PartnerDeltaEntityType;
      entity_id: string;
      change_type: 'created' | 'updated' | 'voided';
      occurred_at: Date;
      row_xid: string;
    }>`
      WITH delta_events AS (
        SELECT 'voucher'::text AS entity_type, pd.id AS entity_id, 'created'::text AS change_type, pd.created_at AS occurred_at, pd.xmin::text::bigint AS row_xid
        FROM ludy_finance.purchase_document pd
        WHERE pd.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('pd')}

        UNION ALL

        SELECT 'voucher'::text AS entity_type, pdv.document_id AS entity_id, 'voided'::text AS change_type, pdv.created_at AS occurred_at, pdv.xmin::text::bigint AS row_xid
        FROM ludy_finance.purchase_document_void pdv
        WHERE pdv.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('pdv')}

        UNION ALL

        SELECT 'voucher'::text AS entity_type, cv.id AS entity_id, 'created'::text AS change_type, cv.created_at AS occurred_at, cv.xmin::text::bigint AS row_xid
        FROM ludy_finance.cash_voucher cv
        WHERE cv.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('cv')}

        UNION ALL

        SELECT 'voucher'::text AS entity_type, orig.source_id AS entity_id, 'voided'::text AS change_type, rev.created_at AS occurred_at, rev.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_entry rev
        JOIN ludy_finance.journal_entry orig
          ON orig.org_id = rev.org_id AND orig.id = rev.reverses_entry_id
        WHERE rev.org_id = ${ctx.orgId}::uuid
          AND orig.source_type IN (${VOUCHER_SOURCE}, ${JOURNAL_VOUCHER_SOURCE})
          AND orig.source_id IS NOT NULL
          AND ${committedBeforeInFlight('rev')}

        UNION ALL

        SELECT 'voucher'::text AS entity_type, jv.id AS entity_id, 'created'::text AS change_type, jv.created_at AS occurred_at, jv.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_voucher jv
        WHERE jv.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('jv')}

        UNION ALL

        SELECT 'bank_line'::text AS entity_type, bl.id AS entity_id, 'created'::text AS change_type, bl.created_at AS occurred_at, bl.xmin::text::bigint AS row_xid
        FROM ludy_finance.bank_line bl
        WHERE bl.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('bl')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          blvl.bank_line_id AS entity_id,
          'updated'::text AS change_type,
          COALESCE(blvl.unlinked_at, blvl.linked_at) AS occurred_at,
          blvl.xmin::text::bigint AS row_xid
        FROM ludy_finance.bank_line_voucher_link blvl
        WHERE blvl.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('blvl')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          cv.bank_line_id AS entity_id,
          'updated'::text AS change_type,
          cv.created_at AS occurred_at,
          cv.xmin::text::bigint AS row_xid
        FROM ludy_finance.cash_voucher cv
        WHERE cv.org_id = ${ctx.orgId}::uuid
          AND cv.bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('cv')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          cv.counter_bank_line_id AS entity_id,
          'updated'::text AS change_type,
          cv.created_at AS occurred_at,
          cv.xmin::text::bigint AS row_xid
        FROM ludy_finance.cash_voucher cv
        WHERE cv.org_id = ${ctx.orgId}::uuid
          AND cv.counter_bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('cv')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          jv.payout_bank_line_id AS entity_id,
          'updated'::text AS change_type,
          jv.created_at AS occurred_at,
          jv.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_voucher jv
        WHERE jv.org_id = ${ctx.orgId}::uuid
          AND jv.payout_bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('jv')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          cv.bank_line_id AS entity_id,
          'updated'::text AS change_type,
          rev.created_at AS occurred_at,
          rev.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_entry rev
        JOIN ludy_finance.journal_entry orig
          ON orig.org_id = rev.org_id AND orig.id = rev.reverses_entry_id
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = orig.org_id AND cv.id = orig.source_id
        WHERE rev.org_id = ${ctx.orgId}::uuid
          AND orig.source_type = ${VOUCHER_SOURCE}
          AND cv.bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('rev')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          cv.counter_bank_line_id AS entity_id,
          'updated'::text AS change_type,
          rev.created_at AS occurred_at,
          rev.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_entry rev
        JOIN ludy_finance.journal_entry orig
          ON orig.org_id = rev.org_id AND orig.id = rev.reverses_entry_id
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = orig.org_id AND cv.id = orig.source_id
        WHERE rev.org_id = ${ctx.orgId}::uuid
          AND orig.source_type = ${VOUCHER_SOURCE}
          AND cv.counter_bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('rev')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          blvl.bank_line_id AS entity_id,
          'updated'::text AS change_type,
          rev.created_at AS occurred_at,
          rev.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_entry rev
        JOIN ludy_finance.journal_entry orig
          ON orig.org_id = rev.org_id AND orig.id = rev.reverses_entry_id
        JOIN ludy_finance.bank_line_voucher_link blvl
          ON blvl.org_id = orig.org_id AND blvl.voucher_id = orig.source_id AND blvl.unlinked_at IS NULL
        WHERE rev.org_id = ${ctx.orgId}::uuid
          AND orig.source_type = ${VOUCHER_SOURCE}
          AND ${committedBeforeInFlight('rev')}

        UNION ALL

        SELECT
          'bank_line'::text AS entity_type,
          jv.payout_bank_line_id AS entity_id,
          'updated'::text AS change_type,
          rev.created_at AS occurred_at,
          rev.xmin::text::bigint AS row_xid
        FROM ludy_finance.journal_entry rev
        JOIN ludy_finance.journal_entry orig
          ON orig.org_id = rev.org_id AND orig.id = rev.reverses_entry_id
        JOIN ludy_finance.journal_voucher jv
          ON jv.org_id = orig.org_id AND jv.id = orig.source_id
        WHERE rev.org_id = ${ctx.orgId}::uuid
          AND orig.source_type = ${JOURNAL_VOUCHER_SOURCE}
          AND jv.payout_bank_line_id IS NOT NULL
          AND ${committedBeforeInFlight('rev')}

        UNION ALL

        SELECT
          'document_request'::text AS entity_type,
          dr.id AS entity_id,
          CASE WHEN dr.updated_at > dr.created_at THEN 'updated'::text ELSE 'created'::text END AS change_type,
          dr.updated_at AS occurred_at,
          dr.xmin::text::bigint AS row_xid
        FROM ludy_finance.document_request dr
        WHERE dr.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('dr')}

        UNION ALL

        SELECT
          'document_request'::text AS entity_type,
          dri.request_id AS entity_id,
          'updated'::text AS change_type,
          COALESCE(dri.resolved_at, dr.updated_at) AS occurred_at,
          dri.xmin::text::bigint AS row_xid
        FROM ludy_finance.document_request_item dri
        JOIN ludy_finance.document_request dr
          ON dr.org_id = dri.org_id
          AND dr.id = dri.request_id
        WHERE dri.org_id = ${ctx.orgId}::uuid
          AND ${committedBeforeInFlight('dri')}

        UNION ALL

        SELECT
          'proposal_decision'::text AS entity_type,
          p.id AS entity_id,
          'updated'::text AS change_type,
          p.decided_at AS occurred_at,
          p.xmin::text::bigint AS row_xid
        FROM ludy_kernel.proposal p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.request_input ->> '_partnerClientId' = ${grant.clientId}
          AND p.decided_at IS NOT NULL
          AND ${committedBeforeInFlight('p')}
      ),
      deduped AS (
        SELECT
          row_xid,
          entity_type,
          change_type,
          entity_id,
          pg_catalog.max(occurred_at) AS occurred_at
        FROM delta_events
        GROUP BY row_xid, entity_type, change_type, entity_id
      )
      SELECT
        entity_type,
        entity_id,
        change_type,
        occurred_at,
        row_xid::text AS row_xid
      FROM deduped
      WHERE (
        ${cursor?.xid ?? null}::bigint IS NULL
        OR (row_xid, entity_type, change_type, entity_id) > (
          ${cursor?.xid ?? null}::bigint,
          ${cursor?.entityType ?? null}::text,
          ${cursor?.changeType ?? null}::text,
          ${cursor?.id ?? null}::uuid
        )
      )
      ORDER BY row_xid ASC, entity_type ASC, change_type ASC, entity_id ASC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const events: PartnerSyncDeltaEvent[] = page.map((r) => ({
      cursor: encodeDeltaCursor(r.row_xid, r.entity_type, r.change_type, r.entity_id),
      entityType: r.entity_type,
      entityId: r.entity_id,
      changeType: r.change_type,
      occurredAt: toIso(r.occurred_at),
    }));
    const last = events[events.length - 1];
    return {
      events,
      nextCursor: hasMore && last ? last.cursor : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 7. GET /partner/v1/dossiers
// ---------------------------------------------------------------------------
function monthRange(ym: string): { fromDate: string; toDate: string } {
  const [yStr, mStr] = ym.split('-');
  const y = Number.parseInt(yStr ?? '2026', 10);
  const m = Number.parseInt(mStr ?? '1', 10);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return {
    fromDate: `${y}-${mm}-01`,
    toDate: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

export const partnerDossiersList = defineQuery({
  name: 'finance.partner.dossiers.list',
  input: zPartnerDossiersQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:dossier' },
  handler: async (ctx, input): Promise<PartnerDossiersResponse> => {
    requirePartner(ctx);
    const cursor = input.cursor ? decodeTimestampCursor(input.cursor) : null;
    const limit = input.limit;

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string | null;
      period_label: string;
      period_from: string | null;
      period_to: string | null;
      readiness_status: 'draft' | 'ready' | 'exported';
      document_count: number;
      generated_at: Date;
      cursor_ts: string;
    }>`
      WITH dossier_rows AS (
        SELECT
          ae.id,
          CASE
            WHEN (ae.detail ->> 'legal_entity_id') ~* '^[0-9a-f-]{36}$' THEN (ae.detail ->> 'legal_entity_id')::uuid
            ELSE NULL::uuid
          END AS legal_entity_id,
          COALESCE(ae.detail ->> 'period', ae.detail ->> 'year', pg_catalog.to_char(ae.occurred_at, 'YYYY-MM')) AS period_label,
          CASE
            WHEN (ae.detail ->> 'period_from') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN ae.detail ->> 'period_from'
            ELSE NULL::text
          END AS period_from,
          CASE
            WHEN (ae.detail ->> 'period_to') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN ae.detail ->> 'period_to'
            ELSE NULL::text
          END AS period_to,
          'exported'::text AS readiness_status,
          CASE
            WHEN (ae.detail ->> 'documents') ~ '^[0-9]+$' THEN (ae.detail ->> 'documents')::int
            ELSE 0
          END AS document_count,
          ae.occurred_at AS generated_at
        FROM ludy_kernel.audit_event ae
        WHERE ae.org_id = ${ctx.orgId}::uuid
          AND ae.command IN ('finance.period_archive.build', 'finance.archive.record', 'finance.tax_audit_dossier.export')
          AND ae.outcome = 'ok'
          AND NOT (ae.detail ? 'duplicate' OR ae.detail ? 'superseded')
          AND (${cursor?.ts ?? null}::timestamptz IS NULL OR (ae.occurred_at, ae.id) < (${cursor?.ts ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))

        UNION ALL

        SELECT
          otc.id,
          otc.legal_entity_id,
          otc.period AS period_label,
          NULL::text AS period_from,
          NULL::text AS period_to,
          'ready'::text AS readiness_status,
          0::int AS document_count,
          otc.confirmed_at AS generated_at
        FROM ludy_finance.owner_tax_confirmation otc
        WHERE otc.org_id = ${ctx.orgId}::uuid
          AND (${cursor?.ts ?? null}::timestamptz IS NULL OR (otc.confirmed_at, otc.id) < (${cursor?.ts ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
      )
      SELECT
        id,
        legal_entity_id,
        period_label,
        period_from,
        period_to,
        readiness_status,
        document_count,
        generated_at,
        pg_catalog.to_char(generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
      FROM dossier_rows
      WHERE (${input.fiscalYear ?? null}::int IS NULL OR pg_catalog.left(period_label, 4) = ${input.fiscalYear ? String(input.fiscalYear) : null}::text)
      ORDER BY generated_at DESC, id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerDossierSummary[] = page.map((r) => {
      let fromDate: string;
      let toDate: string;
      if (r.period_from && r.period_to) {
        fromDate = r.period_from;
        toDate = r.period_to;
      } else if (/^\d{4}-(0[1-9]|1[0-2])$/.test(r.period_label)) {
        const range = monthRange(r.period_label);
        fromDate = range.fromDate;
        toDate = range.toDate;
      } else if (/^\d{4}$/.test(r.period_label)) {
        fromDate = `${r.period_label}-01-01`;
        toDate = `${r.period_label}-12-31`;
      } else {
        const fallbackYm = toIso(r.generated_at).slice(0, 7);
        const range = monthRange(fallbackYm);
        fromDate = range.fromDate;
        toDate = range.toDate;
      }
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        periodLabel: r.period_label,
        fromDate,
        toDate,
        readinessStatus: r.readiness_status,
        documentCount: Math.max(0, Number(r.document_count) || 0),
        manifestUrl: null,
        manifestExpiresAt: null,
        generatedAt: toIso(r.generated_at),
      };
    });
    const lastRow = page[page.length - 1];
    return {
      items,
      nextCursor: hasMore && lastRow ? encodeCursor(lastRow.cursor_ts, lastRow.id) : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 8. GET /partner/v1/document-requests
// ---------------------------------------------------------------------------
export const partnerDocumentRequestsList = defineQuery({
  name: 'finance.partner.document_requests.list',
  input: zPartnerDocumentRequestsListQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:doc-request' },
  handler: async (ctx, input): Promise<PartnerDocumentRequestsListResponse> => {
    requirePartner(ctx);
    const cursor = input.cursor ? decodeTimestampCursor(input.cursor) : null;
    const limit = input.limit;

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      status: DocumentRequestStatus;
      recipient_name: string;
      due_date: string;
      note: string | null;
      open_item_count: number;
      received_count: number;
      created_at: Date;
      updated_at: Date;
      cursor_ts: string;
    }>`
      SELECT
        dr.id,
        dr.legal_entity_id,
        dr.status,
        dr.recipient_name,
        pg_catalog.to_char(dr.due_date, 'YYYY-MM-DD') AS due_date,
        dr.note,
        COALESCE((
          SELECT pg_catalog.count(*)::int
          FROM ludy_finance.document_request_item item
          WHERE item.org_id = dr.org_id AND item.request_id = dr.id AND item.status = 'pending'
        ), 0) AS open_item_count,
        COALESCE((
          SELECT pg_catalog.count(*)::int
          FROM ludy_finance.document_request_item item
          WHERE item.org_id = dr.org_id AND item.request_id = dr.id AND item.status IN ('received', 'matched')
        ), 0) AS received_count,
        dr.created_at,
        dr.updated_at,
        pg_catalog.to_char(dr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
      FROM ludy_finance.document_request dr
      WHERE dr.org_id = ${ctx.orgId}::uuid
        AND (${input.status ?? null}::text IS NULL OR dr.status = ${input.status ?? null}::text)
        AND (${cursor?.ts ?? null}::timestamptz IS NULL OR (dr.created_at, dr.id) < (${cursor?.ts ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
      ORDER BY dr.created_at DESC, dr.id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerDocumentRequestSummary[] = page.map((r) => ({
      id: r.id,
      legalEntityId: r.legal_entity_id,
      status: r.status,
      recipientName: r.recipient_name,
      dueDate: r.due_date,
      note: r.note,
      openItemCount: Number(r.open_item_count),
      receivedCount: Number(r.received_count),
      evidenceLinks: [],
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
    const lastRow = page[page.length - 1];
    return {
      items,
      nextCursor: hasMore && lastRow ? encodeCursor(lastRow.cursor_ts, lastRow.id) : null,
      hasMore,
    };
  },
});

// ---------------------------------------------------------------------------
// 9. POST /partner/v1/document-requests
// ---------------------------------------------------------------------------
export const partnerDocumentRequestCreate = defineCommand({
  name: 'finance.partner.document_request.create',
  input: zPartnerDocumentRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  partner: { scope: 'finance:partner:doc-request' },
  handler: async (ctx, payload): Promise<PartnerDocumentRequestCreateResponse> => {
    const grant = requirePartner(ctx);
    const uniqueBankLineIds = [...new Set(payload.bankLineIds)];
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);

    const ownedLines = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select('l.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.id', 'in', uniqueBankLineIds)
      .where(notFeedRemovedBankLine('l'))
      .execute();

    if (ownedLines.length !== uniqueBankLineIds.length) {
      throw new DomainError(
        'DOCUMENT_REQUEST_BANK_LINE_INVALID',
        422,
        'One or more bank lines do not exist or do not belong to the legal entity',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.document_request_item as item')
      .innerJoin('ludy_finance.document_request as req', (join) =>
        join.onRef('item.org_id', '=', 'req.org_id').onRef('item.request_id', '=', 'req.id'),
      )
      .select('item.bank_line_id')
      .where('req.org_id', '=', ctx.orgId)
      .where('req.legal_entity_id', '=', legalEntityId)
      .where('item.bank_line_id', 'in', uniqueBankLineIds)
      .where('item.status', 'in', ['pending', 'received'])
      .execute();

    if (existing.length > 0) {
      throw new DomainError('DOCUMENT_REQUEST_CONFLICT', 409, 'Some bank lines already have an active document request');
    }

    const dueDate = payload.dueDate ?? addDays(vietnamToday(), 7);
    const remindEveryDays = 3;
    const now = ctx.now;
    const nextRemindAt = new Date(now.getTime() + remindEveryDays * 86_400_000);

    const reqRow = await ctx.trx
      .insertInto('ludy_finance.document_request')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        recipient_name: payload.recipientName,
        recipient_email: payload.recipientEmail ?? null,
        channel: 'zalo_copy',
        due_date: dueDate,
        remind_every_days: remindEveryDays,
        next_remind_at: nextRemindAt,
        note: payload.note ?? null,
        status: 'draft',
        link_token_hash: null,
        link_expires_at: null,
        link_revoked_at: null,
        link_issued_by: null,
        max_uploads: 20,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returning(['id', 'legal_entity_id', 'status', 'recipient_name', 'due_date', 'note', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_finance.document_request_item')
      .values(
        uniqueBankLineIds.map((bankLineId) => ({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          request_id: reqRow.id,
          bank_line_id: bankLineId,
          status: 'pending' as const,
        })),
      )
      .execute();

    ctx.audit({
      document_request_id: reqRow.id,
      bank_line_count: uniqueBankLineIds.length,
      idempotency_key: payload.idempotencyKey,
      partner_grant_id: grant.grantId,
    });

    return {
      request: {
        id: reqRow.id,
        legalEntityId: reqRow.legal_entity_id,
        status: reqRow.status as DocumentRequestStatus,
        recipientName: reqRow.recipient_name,
        dueDate: String(reqRow.due_date).slice(0, 10),
        note: reqRow.note,
        openItemCount: uniqueBankLineIds.length,
        receivedCount: 0,
        evidenceLinks: [],
        createdAt: toIso(reqRow.created_at),
        updatedAt: toIso(reqRow.updated_at),
      },
    };
  },
});

// ---------------------------------------------------------------------------
// 10. POST /partner/v1/proposals/journal (ZERO direct ledger posting)
// ---------------------------------------------------------------------------
export const partnerJournalProposalCreate = defineCommand({
  name: 'finance.partner.proposal.journal.create',
  input: zPartnerJournalProposalCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  partner: { scope: 'finance:partner:propose' },
  handler: async (ctx, input): Promise<PartnerProposalCreateResponse> => {
    const grant = requirePartner(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const bookCurrency = await orgBookCurrency(ctx);
    if (input.currency !== bookCurrency) {
      throw new DomainError(
        'CURRENCY_MISMATCH',
        422,
        `Proposal currency ${input.currency} does not match organization book currency ${bookCurrency}`,
      );
    }

    if (input.description.includes(VAT_OFFSET_KEY_PREFIX)) throw vatOffsetKeyReserved();
    if (input.description.toLowerCase().includes(FCT_KEY_PREFIX)) throw fctKeyReserved();
    if (input.description.includes('[CUSTOMS:')) throw customsKeyReserved();
    if (input.description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) throw posPreviewTagReserved();

    const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
    if (lockedThrough && input.entryDate <= lockedThrough) {
      throw new DomainError(
        'PERIOD_LOCKED',
        422,
        `Accounting period through ${dateLabel(lockedThrough)} is locked; entryDate ${input.entryDate} cannot be proposed`,
      );
    }

    const sortedLines = [...input.lines].sort((a, b) => a.lineNo - b.lineNo);
    const checkedLines = sortedLines.map((l) => ({
      account: l.accountCode,
      partyId: null as string | null,
      debit: formatMoney(l.debit),
      credit: formatMoney(l.credit),
      memo: typeof l.memo === 'string' ? l.memo.trim() : '',
    }));
    await checkJournalVoucherLines(ctx, checkedLines, false, { legalEntityId, date: input.entryDate });
    await refuseSecondFeeAccrual(ctx, legalEntityId, input.description);
    await refuseSecondCitEntry(ctx, legalEntityId, input.description);
    await refuseSecondCarryResult(ctx, legalEntityId, input.description);
    await refuseSecondVatOffset(ctx, legalEntityId, input.description);
    await refuseSecondFctEntry(ctx, legalEntityId, input.description);
    await refuseSecondFxRevaluation(ctx, legalEntityId, input.description);
    await refuseSecondBadDebtProvision(ctx, legalEntityId, input.description);
    await refuseSecondInventoryProvision(ctx, legalEntityId, input.description, input.entryDate, checkedLines);

    const built: JournalVoucherProposal = {
      date: input.entryDate,
      description: input.description.trim(),
      lines: checkedLines.map((l) => ({
        account: l.account,
        party: null,
        debit: l.debit,
        credit: l.credit,
        ...(l.memo ? { memo: l.memo } : {}),
      })),
      total: journalVoucherTotal(checkedLines),
      legalEntityId,
    };

    const parsedProposal = zJournalVoucherProposal.safeParse(built);
    if (!parsedProposal.success) {
      throw new DomainError(
        'JOURNAL_VOUCHER_INVALID',
        422,
        parsedProposal.error.issues[0]?.message ?? 'Journal proposal does not satisfy approval schema limits',
        { fields: [...new Set(parsedProposal.error.issues.map((i) => i.path.join('.')))] },
      );
    }

    await checkCitPriorVoucher(ctx, parsedProposal.data);
    const stampedPayload = await stampBooks(ctx, parsedProposal.data);
    const totalAmount = stampedPayload.total;
    const title = journalVoucherTitle(stampedPayload, bookCurrency);

    const resubmitInput = {
      date: input.entryDate,
      description: input.description.trim(),
      legalEntityId,
      lines: checkedLines.map((l) => ({
        account: l.account,
        debit: l.debit,
        credit: l.credit,
        ...(l.memo ? { memo: l.memo } : {}),
      })),
      _partnerClientId: grant.clientId,
      _partnerGrantId: grant.grantId,
      _partnerProposalKind: 'journal' as const,
    };

    const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, JOURNAL_VOUCHER_COMMAND);
    const authorRef = { type: 'user' as const, id: ctx.actor.type === 'user' ? ctx.actor.userId : grant.grantId };

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: JOURNAL_VOUCHER_KIND,
        command: JOURNAL_VOUCHER_COMMAND,
        title,
        payload: JSON.stringify(stampedPayload),
        request_input: JSON.stringify(resubmitInput),
        eligible_approvers: approvers,
        authors: JSON.stringify([authorRef]),
        tainted: true,
        legal_entity_id: legalEntityId,
      })
      .returning(['id', 'legal_entity_id', 'status', 'title', 'decision_note', 'created_at', 'decided_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      proposal_id: inserted.id,
      proposal_kind: 'journal',
      idempotency_key: input.idempotencyKey,
      partner_grant_id: grant.grantId,
    });
    await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Partner submitted journal proposal');
    await ctx.emit('finance.partner.proposal.created', { proposalId: inserted.id, kind: JOURNAL_VOUCHER_KIND });

    return {
      proposal: {
        id: inserted.id,
        kind: 'journal',
        status: mapProposalStatus(inserted.status),
        legalEntityId: inserted.legal_entity_id,
        summary: inserted.title,
        currency: bookCurrency,
        totalAmount,
        reviewerNote: inserted.decision_note,
        createdAt: toIso(inserted.created_at),
        decidedAt: inserted.decided_at ? toIso(inserted.decided_at) : null,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// 11. POST /partner/v1/proposals/reconciliation (ZERO direct ledger mutation)
// ---------------------------------------------------------------------------
export const partnerReconciliationProposalCreate = defineCommand({
  name: 'finance.partner.proposal.reconciliation.create',
  input: zPartnerReconciliationProposalCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: GRANTORS,
  partner: { scope: 'finance:partner:propose' },
  handler: async (ctx, input): Promise<PartnerProposalCreateResponse> => {
    const grant = requirePartner(ctx);
    const bookCurrency = await orgBookCurrency(ctx);
    if (input.currency !== bookCurrency) {
      throw new DomainError(
        'CURRENCY_MISMATCH',
        422,
        `Proposal currency ${input.currency} does not match organization book currency ${bookCurrency}`,
      );
    }

    assertBookAmount(input.matchedAmount, bookCurrency);
    const matchedDecimal = money(input.matchedAmount);
    if (matchedDecimal.lessThanOrEqualTo(0)) {
      throw new DomainError('INVALID_AMOUNT', 422, 'matchedAmount must be positive');
    }
    const totalAmount = canonical(matchedDecimal);

    await lockBankLine(ctx, input.bankLineId);
    const bankLine = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select(['l.id', 'l.legal_entity_id', 'l.bank_account', 'l.value_date', 'l.amount', 'l.description'])
      .where('l.org_id', '=', ctx.orgId)
      .where('l.id', '=', input.bankLineId)
      .where(notFeedRemovedBankLine('l'))
      .executeTakeFirst();

    if (!bankLine) {
      throw new DomainError('BANK_LINE_NOT_FOUND', 404, 'Bank line not found');
    }

    const legalEntityId = input.legalEntityId
      ? await resolveLegalEntity(ctx, input.legalEntityId)
      : bankLine.legal_entity_id;

    if (bankLine.legal_entity_id !== legalEntityId) {
      throw new DomainError('BANK_LINE_NOT_FOUND', 422, 'Bank line does not belong to the requested legal entity');
    }

    const lineState = (await bankLineStates(ctx, [bankLine.id])).get(bankLine.id);
    if (lineState?.status === 'matched') {
      throw new DomainError('BANK_LINE_MATCHED', 409, 'Bank line is already matched');
    }
    if (lineState?.status === 'proposed') {
      throw new DomainError('BANK_LINE_PROPOSED', 409, 'Bank line already has a pending proposal');
    }

    const existingPendingRecon = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('command', '=', 'finance.partner_reconciliation.apply')
      .where('status', '=', 'pending')
      .where(sql<boolean>`pg_catalog.lower(payload ->> 'bankLineId') = pg_catalog.lower(${bankLine.id})`)
      .executeTakeFirst();
    if (existingPendingRecon) {
      throw new DomainError('BANK_LINE_PROPOSED', 409, 'Bank line already has a pending reconciliation proposal');
    }

    const voucher = await ctx.trx
      .selectFrom('ludy_finance.cash_voucher as cv')
      .select([
        'cv.id',
        'cv.legal_entity_id',
        'cv.voucher_type',
        'cv.number',
        'cv.voucher_date',
        'cv.cash_account',
        'cv.amount',
        'cv.bank_line_id',
        'cv.counter_bank_line_id',
      ])
      .where('cv.org_id', '=', ctx.orgId)
      .where('cv.legal_entity_id', '=', legalEntityId)
      .where('cv.id', '=', input.voucherId)
      .where(sql<boolean>`NOT ${reversedSource('cv', VOUCHER_SOURCE)}`)
      .executeTakeFirst();

    if (!voucher) {
      throw new DomainError('VOUCHER_NOT_FOUND', 404, 'Active bank voucher not found in this legal entity');
    }
    const expectedType = bankVoucherType(bankLine.amount);
    if (voucher.voucher_type !== expectedType) {
      throw new DomainError('VOUCHER_TYPE_MISMATCH', 422, 'Voucher direction does not match bank line direction');
    }
    if (voucher.cash_account !== bankLine.bank_account) {
      throw new DomainError('BANK_ACCOUNT_MISMATCH', 422, 'Voucher bank account does not match bank line account');
    }
    const bankLineDate = String(bankLine.value_date).slice(0, 10);
    const voucherDate = String(voucher.voucher_date).slice(0, 10);
    if (Math.abs(daysBetweenIsoDates(bankLineDate, voucherDate)) > BANK_VOUCHER_LINK_WINDOW_DAYS) {
      throw new DomainError(
        'VOUCHER_DATE_OUT_OF_WINDOW',
        422,
        `Voucher date ${voucherDate} must be within ${BANK_VOUCHER_LINK_WINDOW_DAYS} days of bank line date ${bankLineDate}`,
      );
    }
    const lineAbs = money(bankLine.amount).abs();
    if (!matchedDecimal.equals(lineAbs) || !matchedDecimal.equals(money(voucher.amount))) {
      throw new DomainError('AMOUNT_MISMATCH', 422, 'matchedAmount must equal both bank line amount and voucher amount');
    }
    if (voucher.bank_line_id !== null || voucher.counter_bank_line_id !== null) {
      throw new DomainError('VOUCHER_ALREADY_LINKED', 409, 'Voucher is already linked to a bank line');
    }
    const activeLink = await ctx.trx
      .selectFrom('ludy_finance.bank_line_voucher_link')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('voucher_id', '=', voucher.id)
      .where('unlinked_at', 'is', null)
      .executeTakeFirst();
    if (activeLink) {
      throw new DomainError('VOUCHER_ALREADY_LINKED', 409, 'Voucher is already linked to a bank line');
    }

    // Build proposal title strictly from server-side facts (never partner-controlled free text).
    const code = voucherCode(voucher.voucher_type as VoucherType, voucher.number);
    const summary = `Match bank line ${bankLine.bank_account} (${totalAmount} ${bookCurrency}) with ${code} (${voucherDate})`;

    const payload = {
      legalEntityId,
      bankLineId: bankLine.id,
      voucherId: voucher.id,
      matchedAmount: totalAmount,
      currency: bookCurrency,
      note: input.note ?? null,
    };

    const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, 'finance.partner_reconciliation.apply');
    const authorRef = { type: 'user' as const, id: ctx.actor.type === 'user' ? ctx.actor.userId : grant.grantId };

    const inserted = await ctx.trx
      .insertInto('ludy_kernel.proposal')
      .values({
        org_id: ctx.orgId,
        kind: 'finance.partner_reconciliation',
        command: 'finance.partner_reconciliation.apply',
        title: summary,
        payload: JSON.stringify(payload),
        request_input: JSON.stringify({
          legalEntityId,
          bankLineId: input.bankLineId,
          voucherId: input.voucherId,
          _partnerClientId: grant.clientId,
          _partnerGrantId: grant.grantId,
          _partnerProposalKind: 'reconciliation',
        }),
        eligible_approvers: approvers,
        authors: JSON.stringify([authorRef]),
        tainted: true,
        legal_entity_id: legalEntityId,
      })
      .returning(['id', 'legal_entity_id', 'status', 'title', 'decision_note', 'created_at', 'decided_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      proposal_id: inserted.id,
      proposal_kind: 'reconciliation',
      bank_line_id: input.bankLineId,
      voucher_id: input.voucherId,
      idempotency_key: input.idempotencyKey,
      partner_grant_id: grant.grantId,
    });
    await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Partner submitted reconciliation proposal');
    await ctx.emit('finance.partner.proposal.created', { proposalId: inserted.id, kind: 'finance.partner_reconciliation' });

    return {
      proposal: {
        id: inserted.id,
        kind: 'reconciliation',
        status: mapProposalStatus(inserted.status),
        legalEntityId: inserted.legal_entity_id,
        summary: inserted.title,
        currency: bookCurrency,
        totalAmount,
        reviewerNote: inserted.decision_note,
        createdAt: toIso(inserted.created_at),
        decidedAt: inserted.decided_at ? toIso(inserted.decided_at) : null,
      },
    };
  },
});

// ---------------------------------------------------------------------------
// 12. GET /partner/v1/proposals
// ---------------------------------------------------------------------------
export const partnerProposalsList = defineQuery({
  name: 'finance.partner.proposals.list',
  input: zPartnerProposalsListQuery,
  access: GRANTORS,
  partner: { scope: 'finance:partner:propose' },
  handler: async (ctx, input): Promise<PartnerProposalsListResponse> => {
    const grant = requirePartner(ctx);
    const bookCurrency = await orgBookCurrency(ctx);
    const cursor = input.cursor ? decodeTimestampCursor(input.cursor) : null;
    const limit = input.limit;
    const dbStatuses = input.status ? dbStatusesForPartnerStatus(input.status) : null;
    const kindFilter = input.kind ?? null;

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string | null;
      status: string;
      title: string;
      partner_kind: string | null;
      payload: Record<string, unknown> | null;
      decision_note: string | null;
      created_at: Date;
      decided_at: Date | null;
      cursor_ts: string;
    }>`
      SELECT
        p.id,
        p.legal_entity_id,
        p.status,
        p.title,
        p.request_input ->> '_partnerProposalKind' AS partner_kind,
        p.payload,
        p.decision_note,
        p.created_at,
        p.decided_at,
        pg_catalog.to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.request_input ->> '_partnerClientId' = ${grant.clientId}
        AND (${kindFilter}::text IS NULL OR p.request_input ->> '_partnerProposalKind' = ${kindFilter}::text)
        AND (${dbStatuses === null}::boolean OR p.status = ANY(${dbStatuses ?? []}::text[]))
        AND (${cursor?.ts ?? null}::timestamptz IS NULL OR (p.created_at, p.id) < (${cursor?.ts ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ${limit + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const items: PartnerProposalSummary[] = page.map((r) => {
      const kind: PartnerProposalKind = r.partner_kind === 'reconciliation' ? 'reconciliation' : 'journal';
      const payload = r.payload ?? {};
      const rawCurrency = typeof payload.currency === 'string' ? payload.currency : bookCurrency;
      const rawAmount =
        typeof payload.total === 'string'
          ? payload.total
          : typeof payload.matchedAmount === 'string'
            ? payload.matchedAmount
            : '0';
      return {
        id: r.id,
        kind,
        status: mapProposalStatus(r.status),
        legalEntityId: r.legal_entity_id,
        summary: r.title,
        currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : bookCurrency,
        totalAmount: formatMoney(rawAmount),
        reviewerNote: r.decision_note,
        createdAt: toIso(r.created_at),
        decidedAt: r.decided_at ? toIso(r.decided_at) : null,
      };
    });
    const lastRow = page[page.length - 1];
    return {
      items,
      nextCursor: hasMore && lastRow ? encodeCursor(lastRow.cursor_ts, lastRow.id) : null,
      hasMore,
    };
  },
});

export const partnerApiQueries = [
  partnerOrgGet,
  partnerTrialBalanceGet,
  partnerVouchersList,
  partnerBankLinesList,
  partnerTaxSnapshotsList,
  partnerSyncDeltaList,
  partnerDossiersList,
  partnerDocumentRequestsList,
  partnerProposalsList,
];

// Proposal-only command executed via kernel.proposal.approve when a human approves a partner reconciliation proposal.
const zPartnerReconciliationApplyInput = z.object({
  payload: z.object({
    legalEntityId: zId,
    bankLineId: zId,
    voucherId: zId,
    matchedAmount: z.string(),
    currency: z.string(),
    note: z.string().nullable().optional(),
  }),
  acceptFailedChecks: z.boolean().optional(),
});

export const partnerReconciliationApply = defineCommand({
  name: 'finance.partner_reconciliation.apply',
  input: zPartnerReconciliationApplyInput,
  risk: 'R3',
  sideEffect: 'internal',
  access: 'proposal',
  handler: async (ctx, input) => {
    return ctx.run('finance.bank.link_voucher', {
      legalEntityId: input.payload.legalEntityId,
      bankLineId: input.payload.bankLineId,
      voucherId: input.payload.voucherId,
    });
  },
});

export const partnerApiCommands = [
  partnerDocumentRequestCreate,
  partnerJournalProposalCreate,
  partnerReconciliationProposalCreate,
  partnerReconciliationApply,
];
