// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for MISA-style Risk Control hub (Wave 70a, Issue #8125; Audit A9, Issue #8259).
// Scoped by org_id + legal_entity_id via resolveLegalEntity; bounded LIMIT 200 per query with explicit
// total counts and truncation flags so Risk Control never silently reports 'clean' past the scan cap.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  RISK_CONTROL_DEFAULT_STALE_DAYS,
  RISK_CONTROL_ITEM_LIMIT,
  vyLyDraftTitleForRole,
  zFinanceRiskControlSummaryInput,
  type FinanceRiskControlSummary,
  type FinanceRiskControlSummaryInput,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { orgLocale } from './book-currency.ts';
import { monthBounds } from './domain/month-close.ts';
import {
  evaluateRiskControlSummary,
  type RiskControlProposalInput,
  type RiskControlPurchaseDocInput,
} from './domain/risk-control.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const financeRiskControlSummaryQuery = defineQuery({
  name: 'finance.risk_control.summary',
  access: ALL,
  input: zFinanceRiskControlSummaryInput,
  handler: async (ctx, input: FinanceRiskControlSummaryInput): Promise<FinanceRiskControlSummary> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { baseCurrency: bookCurrency, localizationPack } = await orgLocale(ctx);
    const staleDays = input.staleDays ?? RISK_CONTROL_DEFAULT_STALE_DAYS;
    const bounds = monthBounds(input.month);

    const probeLimit = RISK_CONTROL_ITEM_LIMIT + 1;

    const purchaseResult = await sql<{
      document_id: string;
      party_id: string;
      party_name: string;
      invoice_number: string;
      invoice_date: string;
      total: string;
      currency: string;
      exchange_rate: string | null;
      foreign_total: string | null;
      tax_code: string | null;
    }>`
      SELECT
        d.id AS document_id,
        coalesce(p.duplicate_of, d.party_id) AS party_id,
        coalesce(kp.name, p.name, '') AS party_name,
        d.invoice_number,
        d.invoice_date::text AS invoice_date,
        d.total::text AS total,
        d.currency,
        d.exchange_rate::text AS exchange_rate,
        d.foreign_total::text AS foreign_total,
        coalesce(kp.tax_code, p.tax_code) AS tax_code
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      LEFT JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${legalEntityId}::uuid
        AND d.direction = 'purchase'
        AND d.invoice_date >= ${bounds.from}::date
        AND d.invoice_date < ${bounds.next}::date
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )
      ORDER BY d.invoice_date DESC, d.id ASC
      LIMIT ${probeLimit}
    `.execute(ctx.trx);

    const purchaseTruncated = purchaseResult.rows.length > RISK_CONTROL_ITEM_LIMIT;
    const purchaseRows = purchaseTruncated
      ? purchaseResult.rows.slice(0, RISK_CONTROL_ITEM_LIMIT)
      : purchaseResult.rows;

    // Only run the narrow join-free count query when the LIMIT + 1 probe detects truncation,
    // keeping <= 200-invoice periods bounded to a single query without full-set window joins.
    let totalPurchaseInvoices = purchaseRows.length;
    if (purchaseTruncated) {
      const countRes = await sql<{ total_count: number }>`
        SELECT pg_catalog.count(*)::int AS total_count
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${legalEntityId}::uuid
          AND d.direction = 'purchase'
          AND d.invoice_date >= ${bounds.from}::date
          AND d.invoice_date < ${bounds.next}::date
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_finance.purchase_document_void v
            WHERE v.org_id = d.org_id AND v.document_id = d.id
          )
      `.execute(ctx.trx);
      totalPurchaseInvoices = Number(countRes.rows[0]?.total_count ?? purchaseResult.rows.length);
    }

    const proposalResult = await sql<{
      proposal_id: string;
      kind: string;
      command: string;
      title: string;
      created_at: Date | string;
      now_iso: string;
    }>`
      SELECT
        p.id AS proposal_id,
        p.kind,
        p.command,
        p.title,
        p.created_at,
        pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now_iso
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.status = 'pending'
        AND p.command LIKE 'finance.%'
        AND p.created_at <= pg_catalog.now() - pg_catalog.make_interval(days => ${staleDays})
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT ${probeLimit}
    `.execute(ctx.trx);

    const proposalTruncated = proposalResult.rows.length > RISK_CONTROL_ITEM_LIMIT;
    const proposalRows = proposalTruncated
      ? proposalResult.rows.slice(0, RISK_CONTROL_ITEM_LIMIT)
      : proposalResult.rows;

    let totalStaleProposals = proposalRows.length;
    if (proposalTruncated) {
      const countRes = await sql<{ total_count: number }>`
        SELECT pg_catalog.count(*)::int AS total_count
        FROM ludy_kernel.proposal p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.legal_entity_id = ${legalEntityId}::uuid
          AND p.status = 'pending'
          AND p.command LIKE 'finance.%'
          AND p.created_at <= pg_catalog.now() - pg_catalog.make_interval(days => ${staleDays})
      `.execute(ctx.trx);
      totalStaleProposals = Number(countRes.rows[0]?.total_count ?? proposalResult.rows.length);
    }

    const purchaseDocs: RiskControlPurchaseDocInput[] = purchaseRows.map((row) => {
      const currency = row.currency.trim().toUpperCase();
      const isBookCurrency = currency === bookCurrency;
      return {
        documentId: row.document_id,
        partyId: row.party_id,
        partyName: row.party_name,
        invoiceNumber: row.invoice_number,
        invoiceDate: row.invoice_date,
        // Foreign-currency purchase_document rows store the original currency face value in
        // foreign_total, the conversion rate in exchange_rate, and the booked book-currency equivalent in total
        // (enforced jointly by CHECK constraint purchase_document_foreign_amounts). If an unconstrained
        // non-book row ever lacks exchange_rate/foreign_total, leave totalVnd null so we flag missing FX
        // rather than silently comparing raw foreign face value against a book-currency threshold.
        total: isBookCurrency ? row.total : (row.foreign_total ?? row.total),
        currency,
        totalVnd: isBookCurrency ? row.total : row.exchange_rate !== null && row.foreign_total !== null ? row.total : null,
        exchangeRate: isBookCurrency ? null : row.exchange_rate,
        taxCode: row.tax_code,
      };
    });

    const pendingProposals: RiskControlProposalInput[] = proposalRows.map((row) => ({
      proposalId: row.proposal_id,
      command: row.command,
      title: vyLyDraftTitleForRole(row.kind, row.title, ctx.role),
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    }));

    const asOfIso = proposalRows[0]?.now_iso ?? new Date().toISOString();

    return evaluateRiskControlSummary({
      legalEntityId,
      month: input.month,
      purchaseDocs,
      pendingProposals,
      asOfIso,
      staleDays,
      totalPurchaseInvoices,
      totalStaleProposals,
      bookCurrency,
      localizationPack,
    });
  },
});
