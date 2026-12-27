// SPDX-License-Identifier: AGPL-3.0-only
// A depreciation line that still counts (#6715) and the read-only monthly schedule pre-flight query (#13048).
// `ludy_finance.depreciation_line` is append-only: when the journal entry of a month is reversed, the line stays,
// so a plain read of the table still counts a month the books no longer carry. Every read of the lines that answers
// "what is posted" keeps only the lines whose entry has no reversing entry.
import { sql, type RawBuilder, type SqlBool } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zDepreciationPreflightInput,
  type DepreciationPreflightInput,
  type DepreciationPreflightReport,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import {
  addMonths,
  buildDepreciationPreflight,
  firstOfMonth,
  type DepreciationPreflightAssetInput,
} from './domain/depreciation.ts';
import { assetRows } from './fixed-asset-disposal.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function lastDayOfMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

// True for the line `alias` (a table name or alias with org_id and entry_id) when its entry has not been reversed. Say in
// SQL what the database's reversal rule says (one reversal per entry, linked by reverses_entry_id).
export function liveDepreciationLine(alias: string): RawBuilder<SqlBool> {
  const col = (name: string) => sql.ref(`${alias}.${name}`);
  return sql<SqlBool>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = ${col('org_id')} AND r.reverses_entry_id = ${col('entry_id')})`;
}

// Read-only monthly schedule advisor and anomaly pre-flight for fixed assets (214/1510) and prepaid costs (242/1300) (#13048).
// Strictly scoped by ctx.orgId and legalEntityId; writes nothing and never auto-posts.
export async function evaluateDepreciationPreflight(
  ctx: QueryContext,
  input: DepreciationPreflightInput = {},
): Promise<DepreciationPreflightReport> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const month =
    input.month ??
    addMonths(firstOfMonth(await databaseToday(ctx.trx)), -1).slice(0, 7);
  const targetFirst = `${month}-01`;
  const monthEnd = lastDayOfMonth(month);

  const [lockedThrough, bookCurrency, books, assets] = await Promise.all([
    periodLockedThrough(ctx, legalEntityId),
    orgBookCurrency(ctx),
    booksOn(ctx, legalEntityId, monthEnd),
    assetRows(ctx, legalEntityId).orderBy('start_month').orderBy('created_at').orderBy('id').limit(5000).execute(),
  ]);

  const regime = regimeOf(books);
  const periodLocked = Boolean(lockedThrough && monthEnd <= lockedThrough);

  const liveByAsset = new Map<string, Array<{ month: string; amount: string }>>();
  const targetReversedSet = new Set<string>();
  const targetLiveSet = new Set<string>();
  const executedDisposalSet = new Set<string>();

  if (assets.length > 0) {
    const assetIds = assets.map((a) => a.id);
    const endedFixedIds = assets
      .filter((a) => a.kind === 'fixed_asset' && a.ended_month !== null)
      .map((a) => a.id);

    const [lines, endLinks] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_finance.depreciation_line')
        .select([
          'asset_id',
          sql<string>`pg_catalog.to_char(month, 'YYYY-MM-DD')`.as('month'),
          'amount',
          liveDepreciationLine('depreciation_line').as('live'),
        ])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('asset_id', 'in', assetIds)
        .execute(),
      endedFixedIds.length === 0
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_finance.fixed_asset_end_proposal as e')
            .leftJoin('ludy_kernel.proposal as p', (join) =>
              join.onRef('p.org_id', '=', 'e.org_id').onRef('p.id', '=', 'e.proposal_id'),
            )
            .distinctOn('e.asset_id')
            .select(['e.asset_id', 'p.status as proposal_status'])
            .where('e.org_id', '=', ctx.orgId)
            .where('e.legal_entity_id', '=', legalEntityId)
            .where('e.asset_id', 'in', endedFixedIds)
            .orderBy('e.asset_id')
            .orderBy('e.created_at', 'desc')
            .orderBy('e.id', 'desc')
            .execute(),
    ]);

    for (const link of endLinks) {
      if (link.proposal_status === 'executed') {
        executedDisposalSet.add(link.asset_id);
      }
    }

    for (const line of lines) {
      if (line.live) {
        const list = liveByAsset.get(line.asset_id) ?? [];
        list.push({ month: line.month, amount: line.amount });
        liveByAsset.set(line.asset_id, list);
        if (line.month === targetFirst) targetLiveSet.add(line.asset_id);
      } else if (line.month === targetFirst) {
        targetReversedSet.add(line.asset_id);
      }
    }
  }

  const preflightInputs: DepreciationPreflightAssetInput[] = assets.map((a) => ({
    id: a.id,
    kind: a.kind,
    name: a.name,
    cost: a.cost,
    assetAccount: a.asset_account,
    accumulatedAccount: a.accumulated_account,
    expenseAccount: a.expense_account,
    startMonth: a.start_month,
    months: a.months,
    endedMonth: a.ended_month,
    broughtForwardAmount: a.brought_forward_amount,
    broughtForwardMonths: a.brought_forward_months,
    livePostedMonths: liveByAsset.get(a.id) ?? [],
    targetMonthReversed: targetReversedSet.has(a.id) && !targetLiveSet.has(a.id),
    disposalExecuted: executedDisposalSet.has(a.id),
  }));

  const summary = buildDepreciationPreflight({
    month,
    currency: bookCurrency,
    assets: preflightInputs,
  });

  return {
    ...summary,
    legalEntityId,
    regime,
    periodLocked,
    lockedThrough,
    canPrepareProposal: summary.canPrepareProposal && !periodLocked,
    requiresHumanApproval: true,
    deterministicOnly: true,
  };
}

export const depreciationPreflightQuery = defineQuery({
  name: 'finance.fixed_assets.depreciation_preflight',
  input: zDepreciationPreflightInput,
  access: ALL,
  handler: async (ctx, input): Promise<DepreciationPreflightReport> => evaluateDepreciationPreflight(ctx, input),
});
