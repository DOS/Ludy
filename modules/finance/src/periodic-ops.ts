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
import { liveDepreciationLine } from './depreciation-live.ts';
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
const ASSETS_LIMIT = 500;

export const financePeriodicChecklistQuery = defineQuery({
  name: 'finance.periodic.checklist',
  input: zFinancePeriodicChecklistInput,
  access: ALL,
  handler: async (ctx, input: FinancePeriodicChecklistInput): Promise<FinancePeriodicChecklist> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const bounds = monthBounds(input.month);

    const assets = await ctx.trx
      .selectFrom('ludy_finance.fixed_asset')
      .select([
        'id',
        'kind',
        'cost',
        'months',
        'brought_forward_amount',
        'brought_forward_months',
        sql<string>`pg_catalog.to_char(start_month, 'YYYY-MM-DD')`.as('start_month'),
        sql<string | null>`pg_catalog.to_char(ended_month, 'YYYY-MM-DD')`.as('ended_month'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('start_month', '<=', bounds.from)
      .where((eb) => eb.or([eb('ended_month', 'is', null), eb('ended_month', '>=', bounds.from)]))
      .orderBy('id')
      .limit(ASSETS_LIMIT)
      .execute();

    const liveLines =
      assets.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_finance.depreciation_line')
            .select(['asset_id'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', legalEntityId)
            .where('month', '=', bounds.from)
            .where(
              'asset_id',
              'in',
              assets.map((a) => a.id),
            )
            .where(liveDepreciationLine('depreciation_line'))
            .limit(ASSETS_LIMIT)
            .execute();

    const postedAssetIds = new Set(liveLines.map((l) => l.asset_id));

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
      fixedAssets: assets.map((a) => ({
        id: a.id,
        kind: a.kind === 'prepaid_cost' ? 'prepaid_cost' : 'fixed_asset',
        cost: a.cost,
        startMonth: a.start_month,
        months: a.months,
        endedMonth: a.ended_month,
        broughtForwardAmount: a.brought_forward_amount,
        broughtForwardMonths: a.brought_forward_months,
      })),
      postedAssetIds,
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
