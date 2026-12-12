// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for MISA-style Risk Control hub (Wave 70a, Issue #8125).
// Scoped by org_id + legal_entity_id via resolveLegalEntity; bounded LIMIT 200 per query.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  RISK_CONTROL_DEFAULT_STALE_DAYS,
  RISK_CONTROL_ITEM_LIMIT,
  zFinanceRiskControlSummaryInput,
  type FinanceRiskControlSummary,
  type FinanceRiskControlSummaryInput,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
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
    const staleDays = input.staleDays ?? RISK_CONTROL_DEFAULT_STALE_DAYS;
    const bounds = monthBounds(input.month);

    const purchaseResult = await sql<{
      document_id: string;
      party_id: string;
      party_name: string;
      invoice_number: string;
      invoice_date: string;
      total: string;
      currency: string;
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
      LIMIT ${RISK_CONTROL_ITEM_LIMIT}
    `.execute(ctx.trx);

    const proposalResult = await sql<{
      proposal_id: string;
      command: string;
      title: string;
      created_at: Date | string;
      now_iso: string;
    }>`
      SELECT
        p.id AS proposal_id,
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
      LIMIT ${RISK_CONTROL_ITEM_LIMIT}
    `.execute(ctx.trx);

    const purchaseDocs: RiskControlPurchaseDocInput[] = purchaseResult.rows.map((row) => ({
      documentId: row.document_id,
      partyId: row.party_id,
      partyName: row.party_name,
      invoiceNumber: row.invoice_number,
      invoiceDate: row.invoice_date,
      total: row.total,
      currency: row.currency,
      taxCode: row.tax_code,
    }));

    const pendingProposals: RiskControlProposalInput[] = proposalResult.rows.map((row) => ({
      proposalId: row.proposal_id,
      command: row.command,
      title: row.title,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    }));

    const asOfIso = proposalResult.rows[0]?.now_iso ?? new Date().toISOString();

    return evaluateRiskControlSummary({
      legalEntityId,
      month: input.month,
      purchaseDocs,
      pendingProposals,
      asOfIso,
      staleDays,
    });
  },
});
