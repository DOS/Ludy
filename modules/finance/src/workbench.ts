// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for Accounting Workbench live pending counts (Wave 69a, Issue #8102).
// Strictly scoped by org_id + legal_entity_id via resolveLegalEntity; never writes to DB.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MAX_UPLOAD_BYTES,
  zFinanceWorkbenchSummaryInput,
  type FinanceWorkbenchSummary,
  type FinanceWorkbenchSummaryInput,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { INTAKE_ALLOWED_FILE_SOURCES } from './domain/intake-classifier.ts';
import { buildWorkbenchSummary } from './domain/workbench.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const financeWorkbenchSummaryQuery = defineQuery({
  name: 'finance.workbench.summary',
  access: ALL,
  input: zFinanceWorkbenchSummaryInput,
  handler: async (ctx, input: FinanceWorkbenchSummaryInput): Promise<FinanceWorkbenchSummary> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const intakeResult = await sql<{ purchase_count: string; sale_count: string }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE i.direction = 'purchase')::text AS purchase_count,
        pg_catalog.count(*) FILTER (WHERE i.direction = 'sale')::text AS sale_count
      FROM ludy_finance.intake_item i
      INNER JOIN ludy_kernel.file f
        ON f.org_id = i.org_id
       AND f.id = i.file_id
      WHERE i.org_id = ${ctx.orgId}
        AND i.legal_entity_id = ${legalEntityId}
        AND i.status IN ('pending', 'classified')
        AND (
          f.source = ANY(${[...INTAKE_ALLOWED_FILE_SOURCES]}::text[])
          OR (
            f.source = 'expense_receipt'
            AND (
              EXISTS (
                SELECT 1
                FROM ludy_kernel.extraction x
                WHERE x.org_id = f.org_id
                  AND x.file_id = f.id
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.activity a
                WHERE a.org_id = f.org_id
                  AND a.record_type = 'kernel.file'
                  AND a.record_id = f.id
                  AND a.kind = 'file.received'
              )
            )
          )
        )
        AND f.created_by IS NOT NULL
        AND f.created_by = i.created_by
        AND f.original_deleted_at IS NULL
        AND f.size_bytes > 0
        AND f.size_bytes <= ${MAX_UPLOAD_BYTES}
        AND f.sha256 ~ '^[0-9a-fA-F]{64}$'
        AND f.storage_key = 'org/' || lower(i.org_id::text) || '/' || lower(f.sha256)
        AND (f.upload_entity_id IS NULL OR f.upload_entity_id = i.legal_entity_id)
    `.execute(ctx.trx);

    const proposalResult = await sql<{ purchase_count: string; sale_count: string }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE coalesce(payload ->> 'direction', 'purchase') <> 'sale')::text AS purchase_count,
        pg_catalog.count(*) FILTER (WHERE payload ->> 'direction' = 'sale')::text AS sale_count
      FROM ludy_kernel.proposal
      WHERE org_id = ${ctx.orgId}
        AND legal_entity_id = ${legalEntityId}
        AND status = 'pending'
        AND kind = 'finance.purchase'
    `.execute(ctx.trx);

    const assetResult = await sql<{ assets_count: string; prepaid_count: string }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE kind = 'fixed_asset')::text AS assets_count,
        pg_catalog.count(*) FILTER (WHERE kind = 'prepaid_cost')::text AS prepaid_count
      FROM ludy_finance.fixed_asset
      WHERE org_id = ${ctx.orgId}
        AND legal_entity_id = ${legalEntityId}
        AND ended_month IS NULL
    `.execute(ctx.trx);

    const recurringResult = await sql<{ rules_count: string }>`
      SELECT pg_catalog.count(*)::text AS rules_count
      FROM ludy_finance.recurring_expense_template
      WHERE org_id = ${ctx.orgId}
        AND legal_entity_id = ${legalEntityId}
        AND active = true
    `.execute(ctx.trx);

    const bankOpenResult = await ctx.query<{ accounts: Array<{ open: number }> }>('finance.bank.open_lines', {
      legalEntityId,
    });

    const intakeRow = intakeResult.rows[0];
    const proposalRow = proposalResult.rows[0];
    const assetRow = assetResult.rows[0];
    const recurringRow = recurringResult.rows[0];

    const pendingPurchaseCount =
      Number(intakeRow?.purchase_count ?? 0) + Number(proposalRow?.purchase_count ?? 0);
    const pendingSaleCount =
      Number(intakeRow?.sale_count ?? 0) + Number(proposalRow?.sale_count ?? 0);
    const activeAssetsCount = Number(assetRow?.assets_count ?? 0);
    const activePrepaidCount = Number(assetRow?.prepaid_count ?? 0);
    const dueRecurringRulesCount = Number(recurringRow?.rules_count ?? 0);
    const unmatchedBankLinesCount =
      bankOpenResult.status === 'ok'
        ? bankOpenResult.value.accounts.reduce((sum, account) => sum + account.open, 0)
        : 0;

    return {
      legalEntityId,
      ...buildWorkbenchSummary({
        pendingPurchaseCount,
        pendingSaleCount,
        activeAssetsCount,
        activePrepaidCount,
        dueRecurringRulesCount,
        unmatchedBankLinesCount,
      }),
    };
  },
});
