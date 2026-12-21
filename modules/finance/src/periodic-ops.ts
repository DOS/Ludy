// SPDX-License-Identifier: AGPL-3.0-only
// Read-only kernel query for the Unified Batch Periodic Operations Checklist (Wave 69b, Refs #8103).
// Summarizes fixed-asset depreciation (TK 214), prepaid/CCDC allocation (TK 242), recurring fixed-expense
// templates, and open unmatched bank statement lines for one legal entity and month. Never writes or posts.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  DEPRECIATION_COMMAND,
  zFinancePeriodicChecklist,
  zFinancePeriodicChecklistInput,
  type FinancePeriodicChecklist,
  type FinancePeriodicChecklistInput,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { minorUnits } from './domain/money.ts';
import { monthBounds } from './domain/month-close.ts';
import { buildPeriodicChecklist } from './domain/periodic-ops.ts';
import {
  RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES,
} from './domain/recurring-expenses.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { unbookedBankLines } from './month-close.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const financePeriodicChecklistQuery = defineQuery({
  name: 'finance.periodic.checklist',
  input: zFinancePeriodicChecklistInput,
  access: ALL,
  handler: async (ctx, input: FinancePeriodicChecklistInput): Promise<FinancePeriodicChecklist> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const bookCurrency = await orgBookCurrency(ctx);
    const minorFactor = new Decimal(10).pow(minorUnits(bookCurrency)).toFixed(0);
    const bounds = monthBounds(input.month);

    // Exact server-side SQL aggregation over all active fixed assets and prepaid costs for the entity
    // (no row cap / truncation, #8258). Matches monthAmount in modules/finance/src/domain/depreciation.ts:
    // regular months take floor((cost - brought_forward_amount) / remaining_months), and the final month
    // takes the exact remainder so the schedule sums to cost.
    const assetAgg = await sql<{
      fixed_asset_count: string;
      fixed_asset_unposted_count: string;
      fixed_asset_total: string | null;
      prepaid_count: string;
      prepaid_unposted_count: string;
      prepaid_total: string | null;
    }>`
      WITH posted_assets AS (
        SELECT DISTINCT dl.asset_id
        FROM ludy_finance.depreciation_line dl
        WHERE dl.org_id = ${ctx.orgId}::uuid
          AND dl.legal_entity_id = ${legalEntityId}::uuid
          AND dl.month = ${bounds.from}::date
          AND ${liveDepreciationLine('dl')}
      ),
      active_assets AS (
        SELECT
          f.kind,
          CASE
            WHEN month_calc.month_index >= f.brought_forward_months
              AND month_calc.month_index < f.months
              AND f.months > f.brought_forward_months
            THEN
              CASE
                WHEN month_calc.month_index < f.months - 1
                THEN pg_catalog.div(
                  (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                  NULLIF(f.months - f.brought_forward_months, 0)::numeric
                ) / ${minorFactor}::numeric
                ELSE (f.cost - f.brought_forward_amount)
                  - (pg_catalog.div(
                    (f.cost - f.brought_forward_amount) * ${minorFactor}::numeric,
                    NULLIF(f.months - f.brought_forward_months, 0)::numeric
                  ) / ${minorFactor}::numeric)
                  * (f.months - f.brought_forward_months - 1)
              END
            ELSE 0::numeric
          END AS month_amount,
          (pa.asset_id IS NOT NULL) AS is_posted
        FROM ludy_finance.fixed_asset f
        CROSS JOIN LATERAL (
          SELECT
            ((EXTRACT(YEAR FROM ${bounds.from}::date)::integer - EXTRACT(YEAR FROM f.start_month)::integer) * 12
             + (EXTRACT(MONTH FROM ${bounds.from}::date)::integer - EXTRACT(MONTH FROM f.start_month)::integer)) AS month_index
        ) month_calc
        LEFT JOIN posted_assets pa ON pa.asset_id = f.id
        WHERE f.org_id = ${ctx.orgId}::uuid
          AND f.legal_entity_id = ${legalEntityId}::uuid
          AND f.start_month <= ${bounds.from}::date
          AND (f.ended_month IS NULL OR f.ended_month >= ${bounds.from}::date)
      )
      SELECT
        pg_catalog.count(*) FILTER (WHERE kind = 'fixed_asset')::text AS fixed_asset_count,
        pg_catalog.count(*) FILTER (WHERE kind = 'fixed_asset' AND NOT is_posted)::text AS fixed_asset_unposted_count,
        pg_catalog.sum(month_amount) FILTER (WHERE kind = 'fixed_asset')::text AS fixed_asset_total,
        pg_catalog.count(*) FILTER (WHERE kind <> 'fixed_asset')::text AS prepaid_count,
        pg_catalog.count(*) FILTER (WHERE kind <> 'fixed_asset' AND NOT is_posted)::text AS prepaid_unposted_count,
        pg_catalog.sum(month_amount) FILTER (WHERE kind <> 'fixed_asset')::text AS prepaid_total
      FROM active_assets
      WHERE month_amount > 0`.execute(ctx.trx);

    const assetRow = assetAgg.rows[0];
    const assetTotals = {
      fixedAssetCount: Number(assetRow?.fixed_asset_count ?? 0),
      fixedAssetUnpostedCount: Number(assetRow?.fixed_asset_unposted_count ?? 0),
      fixedAssetEstimatedAmount: assetRow?.fixed_asset_total ?? null,
      prepaidCount: Number(assetRow?.prepaid_count ?? 0),
      prepaidUnpostedCount: Number(assetRow?.prepaid_unposted_count ?? 0),
      prepaidEstimatedAmount: assetRow?.prepaid_total ?? null,
    };

    const pendingDep = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('command', '=', DEPRECIATION_COMMAND)
      .where('status', '=', 'pending')
      .where(sql<boolean>`payload->>'depreciationMonth' = ${input.month}`)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();

    const recurringAgg = await sql<{
      total_active: string;
      executed_count: string;
      blocking_count: string;
      due_amount: string | null;
    }>`
      SELECT
        pg_catalog.count(*)::text AS total_active,
        pg_catalog.count(*) FILTER (WHERE COALESCE(flags.is_executed, false))::text AS executed_count,
        pg_catalog.count(*) FILTER (WHERE COALESCE(flags.is_blocking, false))::text AS blocking_count,
        pg_catalog.sum(
          CASE
            WHEN COALESCE(flags.is_executed, false) THEN 0
            WHEN flags.pending_amount IS NOT NULL THEN flags.pending_amount
            ELSE t.amount
          END
        )::text AS due_amount
      FROM ludy_finance.recurring_expense_template t
      LEFT JOIN LATERAL (
        SELECT
          pg_catalog.bool_or(pr.status IN (${sql.join(RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES)})) IS TRUE AS is_executed,
          pg_catalog.bool_or(pr.status IN (${sql.join(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES)})) IS TRUE AS is_blocking,
          (pg_catalog.array_agg(
            CASE
              WHEN pr.status IN (${sql.join(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES)})
                AND (pr.payload ->> 'total') ~ '^[0-9]+([.][0-9]+)?$'
              THEN (pr.payload ->> 'total')::numeric
              ELSE NULL
            END
            ORDER BY g.created_at DESC, g.id DESC
          ) FILTER (WHERE pr.status IN (${sql.join(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES)})))[1] AS pending_amount
        FROM ludy_finance.recurring_expense_generation g
        INNER JOIN ludy_kernel.proposal pr
          ON pr.org_id = g.org_id AND pr.id = g.proposal_id
        WHERE g.org_id = t.org_id
          AND g.template_id = t.id
          AND g.period_ym = ${input.month}
      ) flags ON true
      WHERE t.org_id = ${ctx.orgId}::uuid
        AND t.legal_entity_id = ${legalEntityId}::uuid
        AND t.active = true`.execute(ctx.trx);

    const recurringRow = recurringAgg.rows[0];
    const recurringRulesTotal = Number(recurringRow?.total_active ?? 0);
    const recurringExecutedCount = Number(recurringRow?.executed_count ?? 0);
    const recurringBlockingCount = Number(recurringRow?.blocking_count ?? 0);
    const recurringDueCount = Math.max(0, recurringRulesTotal - recurringExecutedCount);
    const recurringGeneratableCount = Math.max(0, recurringRulesTotal - recurringBlockingCount);
    const recurringDueEstimatedAmount = recurringDueCount > 0 ? (recurringRow?.due_amount ?? null) : null;

    const unmatchedBankLinesCount = await unbookedBankLines(ctx, legalEntityId, bounds);

    const summary = buildPeriodicChecklist({
      month: input.month,
      bookCurrency,
      assetTotals,
      depreciationPosted: false,
      depreciationPendingProposalId: pendingDep?.id ?? null,
      recurringRulesTotal,
      recurringDueCount,
      recurringGeneratedCount: recurringExecutedCount,
      recurringGeneratableCount,
      recurringDueEstimatedAmount,
      unmatchedBankLinesCount,
    });

    return zFinancePeriodicChecklist.parse({
      month: input.month,
      legalEntityId,
      ...summary,
    });
  },
});
