// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31-1 Ly Auto-Close Autopilot (#13374):
// - finance.close.autopilot_preview (R0, sideEffect: none, all roles scoped by org_id + legal_entity_id + RLS):
//   deterministic close readiness inspection across bank reconciliation, uncategorized purchase proposals,
//   missing tax-portal invoices, pending overhead allocation (composable Wave 30-3 hook), depreciation/prepaid
//   allocation, recurring fixed expenses, VAT offset, CIT proposal, pending accruals/proposals, and lock blockers.
// - finance.close.autopilot_prepare (R1, sideEffect: internal, owner/admin/chief accountant with legal_entity scope):
//   idempotent 1-click draft proposal pack per (org_id, legal_entity_id, month, packVersion).
//   STRICT GUARDRAILS:
//   - Zero auto-posting: every ledger mutation remains an unposted draft proposal requiring explicit human R3 approval.
//   - Blocks locked months (409 PERIOD_LOCKED) and closed fiscal years (409 PERIOD_CLOSED).
//   - Parity across VN regimes (TT133, TT99) and Global COA regimes (US GAAP, UK GAAP, IFRS for SMEs).
//   - All money math uses decimal.js / NUMERIC SQL (never JS floats).
//   - Zero coworker chat endpoints and zero "Hoi Ly" UI actions (Vy remains the sole conversational interface).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CIT_RATE_FIRST_YEAR,
  CLOSE_AUTOPILOT_PACK_VERSION,
  CLOSE_AUTOPILOT_PENDING_IDS_MAX,
  DEPRECIATION_COMMAND,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  UNCLASSIFIED_ACCOUNT_CODE,
  VAT_FILE_PERMISSION,
  closeAutopilotPackKey,
  costingOverheadPeriodPrefix,
  fiscalYearOfDate,
  zFinanceCloseAutopilotPrepareInput,
  zFinanceCloseAutopilotPrepareResult,
  zFinanceCloseAutopilotPreviewInput,
  zFinanceCloseAutopilotPreviewResult,
  type AccountingRegime,
  type CloseAutopilotFailedItem,
  type CloseAutopilotPreparedItem,
  type CloseAutopilotSkippedItem,
  type CloseAutopilotStep,
  type CloseAutopilotStepKey,
  type FinanceCloseAutopilotPrepareInput,
  type FinanceCloseAutopilotPrepareResult,
  type FinanceCloseAutopilotPreviewInput,
  type FinanceCloseAutopilotPreviewResult,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { orgBookCurrency } from './book-currency.ts';
import { dailyCashNets } from './cash-balance.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { pendingCitProposal, standingCitEntries } from './cit-proposal.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { summarizeMonthBankBalanceMismatches } from './domain/bank-balance-check.ts';
import { negativeCashDays } from './domain/cash-balance.ts';
import {
  accountCodesForCloseStep,
  bankReconciliationTotalByAccount,
  buildCloseAutopilotPreview,
  isPositiveDecimal,
  normalizeCloseDecimal,
  sumDecimalAmounts,
} from './domain/close-autopilot.ts';
import { minorUnits } from './domain/money.ts';
import { lockCovers, monthBounds, monthOver, portalPeriods, vatMarkPeriod, type MonthBounds } from './domain/month-close.ts';
import {
  RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES,
  RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES,
} from './domain/recurring-expenses.ts';
import { vatOffsetPlan } from './domain/vat-offset.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { openingDepreciationFor } from './fixed-asset-opening-check.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { openMarketplace, stockCloseOpen, vatMarkOpen } from './month-close.ts';
import { databaseToday, dateLabel, monthOf, periodLockedThrough, shiftMonth } from './period-lock.ts';
import { reconcilePeriod } from './portal-list.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { pendingVatOffsetProposal, standingVatOffsetEntries, vatOffsetBalances } from './vat-offset.ts';
import { isClosed } from './year-closed.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PREPARERS: readonly MemberRole[] = ['owner', 'admin'];

// Matches finance.close.autopilot_prepare authorization exactly (runtime.ts holdsPermission):
// owners/admins org-wide, or members holding finance.vat.file org-wide ('*') or on legalEntityId.
async function mayPrepareAutopilot(
  ctx: QueryContext,
  legalEntityId: string,
): Promise<boolean> {
  if (ctx.actor.type !== 'user' || ctx.role === null) return false;
  if (PREPARERS.includes(ctx.role)) return true;
  const { rows } = await sql<{ entities: string[] | null }>`
    SELECT ludy_kernel.ctx_permission_entities(${VAT_FILE_PERMISSION}::text) AS entities
  `.execute(ctx.trx);
  const entities = rows[0]?.entities ?? [];
  const normalizedTarget = legalEntityId.toLowerCase();
  return entities.some((e) => e === '*' || e.toLowerCase() === normalizedTarget);
}
const PURCHASE_KIND = 'finance.purchase' as const;
const DATE_RE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';
const DECIMAL_RE = '^-?[0-9]+([.][0-9]+)?$';
const MONTH_LABEL = (month: string) => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

export interface OverheadAllocationSnapshot {
  count: number;
  totalAmount: string;
  pendingProposalIds: string[];
  details?: string;
}

/**
 * Composable read hook for Wave 30-3 overhead allocation (641/642, Global 6100-6300).
 * Defaults to scanning pending tagged overhead proposals when Wave 30-3 is not yet wired in.
 */
export type OverheadAllocationHook = (
  ctx: QueryContext,
  args: {
    legalEntityId: string;
    month: string;
    regime: AccountingRegime;
    currency: string;
  },
) => Promise<OverheadAllocationSnapshot>;

export const defaultOverheadAllocationHook: OverheadAllocationHook = async (
  ctx,
  { legalEntityId, month },
) => {
  const prefix = costingOverheadPeriodPrefix(month);
  const { rows: aggRows } = await sql<{ n: string; total: string }>`
    SELECT
      pg_catalog.count(*)::text AS n,
      COALESCE(pg_catalog.sum(
        CASE WHEN (payload->>'total') ~ ${DECIMAL_RE} THEN (payload->>'total')::numeric ELSE 0 END
      ), 0)::text AS total
    FROM ludy_kernel.proposal
    WHERE org_id = ${ctx.orgId}::uuid
      AND legal_entity_id = ${legalEntityId}::uuid
      AND kind = ${JOURNAL_VOUCHER_KIND}
      AND command = ${JOURNAL_VOUCHER_COMMAND}
      AND status IN ('pending', 'approved')
      AND pg_catalog.strpos(pg_catalog.upper(COALESCE(payload->>'description', '')), ${prefix}) > 0`.execute(ctx.trx);

  const idRows = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.upper(COALESCE(payload->>'description', '')), ${prefix}) > 0`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'asc')
    .limit(CLOSE_AUTOPILOT_PENDING_IDS_MAX)
    .execute();

  const count = Number(aggRows[0]?.n ?? 0);
  return {
    count,
    totalAmount: normalizeCloseDecimal(aggRows[0]?.total),
    pendingProposalIds: idRows.map((r) => r.id),
    details:
      count > 0
        ? 'Pending overhead allocation proposals awaiting human approval.'
        : 'Wave 30-3 overhead allocation hook ready; no pending allocation proposals.',
  };
};

interface InternalAutopilotState {
  regime: AccountingRegime;
  preview: FinanceCloseAutopilotPreviewResult;
  depreciation: {
    unpostedCount: number;
    estimatedTotal: string;
    pendingProposalId: string | null;
  };
  recurring: {
    totalActive: number;
    dueCount: number;
    generatableCount: number;
    dueTotal: string;
    pendingProposals: Array<{ proposalId: string; amount: string }>;
  };
  vatOffset: {
    applicable: boolean;
    period: string | null;
    filed: boolean;
    standingExists: boolean;
    pendingProposalId: string | null;
    amount: string;
  };
  cit: {
    applicable: boolean;
    year: number;
    standingExists: boolean;
    pendingProposalId: string | null;
    toBook: string;
    blockedReason: string | null;
  };
  stockClosePending: boolean;
}

async function readFilingPeriod(ctx: QueryContext): Promise<VatFilingPeriod | null> {
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('vat_filing_period')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
}

async function readBankStep(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  regime: AccountingRegime,
  currency: string,
): Promise<CloseAutopilotStep> {
  const openRows = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select([
      'l.bank_account',
      sql<string>`pg_catalog.count(*)::text`.as('n'),
      sql<string>`COALESCE(pg_catalog.sum(pg_catalog.abs(l.amount)), 0)::text`.as('total'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', entity)
    .where('l.value_date', '>=', bounds.from)
    .where('l.value_date', '<', bounds.next)
    .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
    .groupBy('l.bank_account')
    .execute();

  const count = openRows.reduce((sum, r) => sum + Number(r.n ?? 0), 0);
  const openLineTotal = sumDecimalAmounts(openRows.map((r) => r.total));
  const checks = await bankBalanceChecks(ctx, entity, bounds.month, { diagnose: false });
  const mismatch = summarizeMonthBankBalanceMismatches(checks);
  const mismatchDiff = mismatch ? normalizeCloseDecimal(mismatch.difference) : null;
  const totalAmount = mismatchDiff
    ? bankReconciliationTotalByAccount(
        openRows.map((r) => ({ bankAccount: r.bank_account, total: r.total })),
        checks,
      )
    : openLineTotal;
  return {
    key: 'bank_reconciliation',
    status: mismatch ? 'blocked' : count > 0 ? 'action_needed' : 'ready',
    count: count > 0 ? count : (mismatch?.count ?? 0),
    totalAmount,
    currency,
    accountCodes: accountCodesForCloseStep(regime, 'bank_reconciliation'),
    eligibleForDraft: false,
    alreadyPreparedCount: 0,
    pendingProposalIds: [],
    blockerCode: mismatch ? 'BANK_BALANCE_MISMATCH' : null,
    details: mismatch
      ? count > 0
        ? `Open bank lines (${openLineTotal} ${currency}) and ${mismatch.count} account balance mismatch(es) (${mismatchDiff} ${currency}) require reconciliation.`
        : `${mismatch.count} bank account balance mismatch(es) vs statement (${mismatchDiff} ${currency}) require reconciliation.`
      : count > 0
        ? 'Unbooked bank statement lines require reconciliation or voucher proposal.'
        : 'All bank statement lines in the month are booked and balances match.',
  };
}

// Mirrors packages/kernel/src/queries.ts classification and currency resolution: unclassified lines live in
// pending PURCHASE_KIND proposals (accountRule.source = 'unclassified' or account/debitAccount = '000'), because
// recordPurchase() refuses unclassified lines before posting. Book-currency and converted foreign-currency
// invoices (invoice.foreign object present) are summed; unconverted foreign invoices are excluded.
async function readUncategorizedBillsStep(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  regime: AccountingRegime,
  currency: string,
): Promise<CloseAutopilotStep> {
  const { rows: aggRows } = await sql<{ n: string; total: string }>`
    SELECT
      pg_catalog.count(*)::text AS n,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN (p.payload #>> '{invoice,total}') ~ ${DECIMAL_RE}
            AND (
              pg_catalog.jsonb_typeof(p.payload #> '{invoice,foreign}') = 'object'
              OR UPPER(pg_catalog.btrim(COALESCE(p.payload #>> '{invoice,currency}', ${currency}))) = ${currency}
            )
          THEN (p.payload #>> '{invoice,total}')::numeric
          ELSE 0
        END
      ), 0)::text AS total
    FROM ludy_kernel.proposal p
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
        CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
        pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
      ) AS dated
    ) d
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${entity}::uuid
      AND p.kind = ${PURCHASE_KIND}
      AND p.status = 'pending'
      AND d.dated >= ${bounds.from}
      AND d.dated < ${bounds.next}
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_array_elements(
          CASE
            WHEN pg_catalog.jsonb_typeof(p.payload->'lines') = 'array' THEN p.payload->'lines'
            ELSE '[]'::jsonb
          END
        ) AS l
        WHERE l #>> '{accountRule,source}' = 'unclassified'
          OR COALESCE(l->>'account', l->>'debitAccount') = ${UNCLASSIFIED_ACCOUNT_CODE}
          OR NULLIF(pg_catalog.btrim(COALESCE(l->>'account', l->>'debitAccount', '')), '') IS NULL
      )`.execute(ctx.trx);

  const count = Number(aggRows[0]?.n ?? 0);
  const totalAmount = normalizeCloseDecimal(aggRows[0]?.total);
  const ids =
    count === 0
      ? []
      : (
          await sql<{ id: string }>`
            SELECT p.id
            FROM ludy_kernel.proposal p
            CROSS JOIN LATERAL (
              SELECT COALESCE(
                CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
                CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
                pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
              ) AS dated
            ) d
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.legal_entity_id = ${entity}::uuid
              AND p.kind = ${PURCHASE_KIND}
              AND p.status = 'pending'
              AND d.dated >= ${bounds.from}
              AND d.dated < ${bounds.next}
              AND EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements(
                  CASE
                    WHEN pg_catalog.jsonb_typeof(p.payload->'lines') = 'array' THEN p.payload->'lines'
                    ELSE '[]'::jsonb
                  END
                ) AS l
                WHERE l #>> '{accountRule,source}' = 'unclassified'
                  OR COALESCE(l->>'account', l->>'debitAccount') = ${UNCLASSIFIED_ACCOUNT_CODE}
                  OR NULLIF(pg_catalog.btrim(COALESCE(l->>'account', l->>'debitAccount', '')), '') IS NULL
              )
            ORDER BY p.created_at DESC, p.id ASC
            LIMIT ${CLOSE_AUTOPILOT_PENDING_IDS_MAX}::int`.execute(ctx.trx)
        ).rows.map((r) => r.id);

  return {
    key: 'uncategorized_expenses',
    status: count > 0 ? 'action_needed' : 'ready',
    count,
    totalAmount,
    currency,
    accountCodes: accountCodesForCloseStep(regime, 'uncategorized_expenses'),
    eligibleForDraft: false,
    alreadyPreparedCount: 0,
    pendingProposalIds: ids,
    blockerCode: null,
    details:
      count > 0
        ? 'Pending purchase proposals contain unclassified lines (000) requiring account assignment.'
        : 'No unclassified pending purchase proposals found.',
  };
}

async function readMissingInvoicesStep(
  ctx: QueryContext,
  entity: string,
  month: string,
  kind: VatFilingPeriod | null,
  regime: AccountingRegime,
  currency: string,
): Promise<CloseAutopilotStep> {
  const accountCodes = accountCodesForCloseStep(regime, 'missing_invoices');
  if (isInternationalRegime(regime)) {
    return {
      key: 'missing_invoices',
      status: 'not_applicable',
      count: 0,
      totalAmount: '0',
      currency,
      accountCodes,
      eligibleForDraft: false,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: 'VN tax-portal invoice matching is not applicable under global regimes.',
    };
  }

  const preference = portalPeriods(month, kind);
  const lists = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_list')
    .select(['period', 'direction'])
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', preference)
    .where('status', '=', 'done')
    .where('removed_at', 'is', null)
    .execute();

  if (lists.length === 0) {
    return {
      key: 'missing_invoices',
      status: 'not_applicable',
      count: 0,
      totalAmount: '0',
      currency,
      accountCodes,
      eligibleForDraft: false,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: 'No tax-portal invoice list imported for this period.',
    };
  }

  let unmatchedCount = 0;
  let skippedForeignCount = 0;
  const amounts: string[] = [];
  for (const direction of ['purchase', 'sale'] as const) {
    const period = preference.find((p) => lists.some((l) => l.period === p && l.direction === direction));
    if (!period) continue;
    const { reconciliation } = await reconcilePeriod(ctx, period, entity, direction);
    unmatchedCount += reconciliation.summary.missing + reconciliation.summary.amountMismatch;
    for (const item of reconciliation.items) {
      if ((item.outcome === 'missing' || item.outcome === 'amount_mismatch') && item.portal?.total) {
        if ((item.portal.currency ?? currency).toUpperCase() === currency) {
          amounts.push(item.portal.total);
        } else {
          skippedForeignCount += 1;
        }
      }
    }
  }

  return {
    key: 'missing_invoices',
    status: unmatchedCount > 0 ? 'action_needed' : 'ready',
    count: unmatchedCount,
    totalAmount: sumDecimalAmounts(amounts),
    currency,
    accountCodes,
    eligibleForDraft: false,
    alreadyPreparedCount: 0,
    pendingProposalIds: [],
    blockerCode: null,
    details:
      unmatchedCount > 0
        ? skippedForeignCount > 0
          ? `Tax-portal invoices are missing vouchers or mismatched (${skippedForeignCount} foreign-currency excluded from ${currency} total).`
          : 'Tax-portal invoices are missing vouchers or have amount mismatches.'
        : 'All imported tax-portal invoices match vouchers in the books.',
  };
}

// Excludes ended assets whose depreciation entry for this month was reversed, matching buildDepreciation()
// in fixed-assets.ts (which holds those back to prevent double-counting with disposal vouchers).
async function readDepreciationStep(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  isOver: boolean,
  periodLocked: boolean,
  regime: AccountingRegime,
  currency: string,
): Promise<{
  step: CloseAutopilotStep;
  unpostedCount: number;
  estimatedTotal: string;
  pendingProposalId: string | null;
}> {
  const accountCodes = accountCodesForCloseStep(regime, 'depreciation_allocation');
  const minorFactor = new Decimal(10).pow(minorUnits(currency)).toFixed(0);
  const { rows } = await sql<{
    has_assets: boolean;
    unposted_count: string;
    unposted_total: string;
    held_back_count: string;
  }>`
    WITH month_lines AS (
      SELECT
        dl.asset_id,
        pg_catalog.bool_or(${liveDepreciationLine('dl')}) AS has_live,
        pg_catalog.bool_or(NOT ${liveDepreciationLine('dl')}) AS has_reversed
      FROM ludy_finance.depreciation_line dl
      WHERE dl.org_id = ${ctx.orgId}::uuid
        AND dl.legal_entity_id = ${entity}::uuid
        AND dl.month = ${bounds.from}::date
      GROUP BY dl.asset_id
    ),
    due_assets AS (
      SELECT
        f.id,
        COALESCE(ml.has_live, false) AS is_posted,
        (NOT COALESCE(ml.has_live, false) AND COALESCE(ml.has_reversed, false) AND f.ended_month IS NOT NULL) AS is_held_back,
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
        END AS month_amount
      FROM ludy_finance.fixed_asset f
      CROSS JOIN LATERAL (
        SELECT
          ((EXTRACT(YEAR FROM ${bounds.from}::date)::integer - EXTRACT(YEAR FROM f.start_month)::integer) * 12
           + (EXTRACT(MONTH FROM ${bounds.from}::date)::integer - EXTRACT(MONTH FROM f.start_month)::integer)) AS month_index
      ) month_calc
      LEFT JOIN month_lines ml ON ml.asset_id = f.id
      WHERE f.org_id = ${ctx.orgId}::uuid
        AND f.legal_entity_id = ${entity}::uuid
        AND f.start_month <= ${bounds.from}::date
        AND (f.ended_month IS NULL OR f.ended_month >= ${bounds.from}::date)
    )
    SELECT
      EXISTS (SELECT 1 FROM due_assets WHERE month_amount > 0) AS has_assets,
      pg_catalog.count(*) FILTER (WHERE month_amount > 0 AND NOT is_posted AND NOT is_held_back)::text AS unposted_count,
      COALESCE(pg_catalog.sum(month_amount) FILTER (WHERE month_amount > 0 AND NOT is_posted AND NOT is_held_back), 0)::text AS unposted_total,
      pg_catalog.count(*) FILTER (WHERE month_amount > 0 AND is_held_back)::text AS held_back_count
    FROM due_assets`.execute(ctx.trx);

  const hasAssets = rows[0]?.has_assets === true;
  const unpostedCount = Number(rows[0]?.unposted_count ?? 0);
  const heldBackCount = Number(rows[0]?.held_back_count ?? 0);
  const estimatedTotal = normalizeCloseDecimal(rows[0]?.unposted_total);

  const pendingDep = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('command', '=', DEPRECIATION_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->>'depreciationMonth' = ${bounds.month}`)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();

  if (!hasAssets) {
    return {
      step: {
        key: 'depreciation_allocation',
        status: 'not_applicable',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: 0,
        pendingProposalIds: [],
        blockerCode: null,
        details: 'No active fixed assets or prepaid costs due in this month.',
      },
      unpostedCount: 0,
      estimatedTotal: '0',
      pendingProposalId: null,
    };
  }

  const pendingIds = pendingDep ? [pendingDep.id] : [];
  let status: CloseAutopilotStep['status'] = 'ready';
  if (unpostedCount > 0 && pendingDep) status = 'draft_prepared';
  else if (unpostedCount > 0 && periodLocked) status = 'blocked';
  else if (unpostedCount > 0) status = 'action_needed';
  else if (heldBackCount > 0) status = 'blocked';

  return {
    step: {
      key: 'depreciation_allocation',
      status,
      count: unpostedCount,
      totalAmount: estimatedTotal,
      currency,
      accountCodes,
      eligibleForDraft: isOver && !periodLocked && unpostedCount > 0 && !pendingDep,
      alreadyPreparedCount: pendingIds.length,
      pendingProposalIds: pendingIds,
      blockerCode:
        unpostedCount > 0 && periodLocked
          ? 'PERIOD_LOCKED'
          : unpostedCount === 0 && heldBackCount > 0
            ? 'DEPRECIATION_REVERSED'
            : null,
      details: pendingDep
        ? 'Depreciation draft proposal is pending human R3 approval.'
        : unpostedCount > 0
          ? isOver
            ? heldBackCount > 0
              ? `Eligible for depreciation draft (${heldBackCount} ended reversed asset(s) held back for manual review).`
              : 'Eligible for unposted depreciation and prepaid allocation draft proposal.'
            : 'Depreciation schedule ready; draft preparation unlocks after month end.'
          : heldBackCount > 0
            ? `${heldBackCount} ended asset(s) have reversed depreciation requiring manual review.`
            : 'Depreciation and prepaid allocation posted for all due assets.',
    },
    unpostedCount,
    estimatedTotal,
    pendingProposalId: pendingDep?.id ?? null,
  };
}

async function readRecurringExpensesStep(
  ctx: QueryContext,
  entity: string,
  month: string,
  periodLocked: boolean,
  regime: AccountingRegime,
  currency: string,
): Promise<{
  step: CloseAutopilotStep;
  totalActive: number;
  dueCount: number;
  generatableCount: number;
  dueTotal: string;
  pendingProposals: Array<{ proposalId: string; amount: string }>;
}> {
  const accountCodes = accountCodesForCloseStep(regime, 'recurring_expenses');
  const { rows } = await sql<{
    total_active: string;
    executed_count: string;
    blocking_count: string;
    pending_count: string;
    due_total: string;
  }>`
    SELECT
      pg_catalog.count(*)::text AS total_active,
      pg_catalog.count(*) FILTER (WHERE COALESCE(flags.is_executed, false))::text AS executed_count,
      pg_catalog.count(*) FILTER (WHERE COALESCE(flags.is_blocking, false))::text AS blocking_count,
      pg_catalog.count(*) FILTER (WHERE NOT COALESCE(flags.is_executed, false) AND flags.has_pending)::text AS pending_count,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN COALESCE(flags.is_executed, false) THEN 0
          WHEN flags.pending_amount IS NOT NULL THEN flags.pending_amount
          ELSE t.amount
        END
      ), 0)::text AS due_total
    FROM ludy_finance.recurring_expense_template t
    LEFT JOIN LATERAL (
      SELECT
        pg_catalog.bool_or(pr.status IN (${sql.join(RECURRING_EXPENSE_COMPLETED_PROPOSAL_STATUSES)})) IS TRUE AS is_executed,
        pg_catalog.bool_or(pr.status IN (${sql.join(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES)})) IS TRUE AS is_blocking,
        pg_catalog.bool_or(pr.status IN (${sql.join(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES)})) IS TRUE AS has_pending,
        (pg_catalog.array_agg(
          CASE
            WHEN pr.status IN (${sql.join(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES)})
              AND (pr.payload ->> 'total') ~ ${DECIMAL_RE}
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
        AND g.period_ym = ${month}
    ) flags ON true
    WHERE t.org_id = ${ctx.orgId}::uuid
      AND t.legal_entity_id = ${entity}::uuid
      AND t.active = true`.execute(ctx.trx);

  const row = rows[0];
  const totalActive = Number(row?.total_active ?? 0);
  const executedCount = Number(row?.executed_count ?? 0);
  const blockingCount = Number(row?.blocking_count ?? 0);
  const pendingCount = Number(row?.pending_count ?? 0);
  const dueCount = Math.max(0, totalActive - executedCount);
  const generatableCount = Math.max(0, totalActive - blockingCount);
  const dueTotal = normalizeCloseDecimal(row?.due_total);

  const pendingProposals =
    pendingCount === 0
      ? []
      : (
          await sql<{ proposal_id: string; amount: string }>`
            SELECT
              latest.proposal_id,
              COALESCE(latest.amount, '0') AS amount
            FROM ludy_finance.recurring_expense_template t
            CROSS JOIN LATERAL (
              SELECT
                g.proposal_id,
                CASE WHEN (pr.payload->>'total') ~ ${DECIMAL_RE} THEN pr.payload->>'total' ELSE NULL END AS amount
              FROM ludy_finance.recurring_expense_generation g
              INNER JOIN ludy_kernel.proposal pr
                ON pr.org_id = g.org_id AND pr.id = g.proposal_id
              WHERE g.org_id = t.org_id
                AND g.template_id = t.id
                AND g.period_ym = ${month}
                AND pr.status IN (${sql.join(RECURRING_EXPENSE_PENDING_PROPOSAL_STATUSES)})
              ORDER BY g.created_at DESC, g.id DESC
              LIMIT 1
            ) latest
            WHERE t.org_id = ${ctx.orgId}::uuid
              AND t.legal_entity_id = ${entity}::uuid
              AND t.active = true
            ORDER BY latest.proposal_id ASC`.execute(ctx.trx)
        ).rows.map((r) => ({ proposalId: r.proposal_id, amount: normalizeCloseDecimal(r.amount) }));

  if (totalActive === 0) {
    return {
      step: {
        key: 'recurring_expenses',
        status: 'not_applicable',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: 0,
        pendingProposalIds: [],
        blockerCode: null,
        details: 'No active recurring expense templates configured.',
      },
      totalActive: 0,
      dueCount: 0,
      generatableCount: 0,
      dueTotal: '0',
      pendingProposals: [],
    };
  }

  let status: CloseAutopilotStep['status'] = 'ready';
  if (generatableCount > 0 && periodLocked) status = 'blocked';
  else if (generatableCount > 0) status = 'action_needed';
  else if (pendingCount > 0) status = 'draft_prepared';

  return {
    step: {
      key: 'recurring_expenses',
      status,
      count: dueCount,
      totalAmount: dueTotal,
      currency,
      accountCodes,
      eligibleForDraft: !periodLocked && generatableCount > 0,
      alreadyPreparedCount: pendingCount,
      pendingProposalIds: pendingProposals.slice(0, CLOSE_AUTOPILOT_PENDING_IDS_MAX).map((p) => p.proposalId),
      blockerCode: generatableCount > 0 && periodLocked ? 'PERIOD_LOCKED' : null,
      details:
        generatableCount > 0
          ? 'Recurring expense templates ready to generate unposted draft voucher proposals.'
          : pendingCount > 0
            ? 'Recurring expense draft proposals are waiting for human approval.'
            : 'All active recurring expenses are recorded for this month.',
    },
    totalActive,
    dueCount,
    generatableCount,
    dueTotal,
    pendingProposals,
  };
}

// Strict parity with vat-offset.ts filedReturn(): checks period = markPeriod and source IN ('entered', 'computed').
async function readVatOffsetStep(
  ctx: QueryContext,
  entity: string,
  month: string,
  kind: VatFilingPeriod | null,
  isOver: boolean,
  periodLocked: boolean,
  regime: AccountingRegime,
  currency: string,
): Promise<{
  step: CloseAutopilotStep;
  applicable: boolean;
  period: string | null;
  filed: boolean;
  standingExists: boolean;
  pendingProposalId: string | null;
  amount: string;
}> {
  const accountCodes = accountCodesForCloseStep(regime, 'vat_offset');
  const markPeriod = isInternationalRegime(regime) ? null : vatMarkPeriod(month, kind);
  if (!markPeriod) {
    return {
      step: {
        key: 'vat_offset',
        status: 'not_applicable',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: 0,
        pendingProposalIds: [],
        blockerCode: null,
        details: isInternationalRegime(regime)
          ? 'VN VAT offset is not applicable under global regimes.'
          : 'Month does not end the entity VAT filing period.',
      },
      applicable: false,
      period: null,
      filed: false,
      standingExists: false,
      pendingProposalId: null,
      amount: '0',
    };
  }

  const bounds = vatPeriod(markPeriod);
  const filedRow = await ctx.trx
    .selectFrom('ludy_finance.vat_return_filed')
    .select(['status', 'source'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', '=', markPeriod)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  const standing = await standingVatOffsetEntries(ctx, entity, markPeriod);
  const pendingId = await pendingVatOffsetProposal(ctx, entity, markPeriod);
  const balances = await vatOffsetBalances(ctx, entity, bounds.to);

  const filed =
    filedRow?.status === 'filed' &&
    (filedRow.source === 'entered' || filedRow.source === 'computed');
  const plan = vatOffsetPlan(balances);
  const amount = normalizeCloseDecimal(plan.amount);
  const standingExists = standing.length > 0;
  const hasOffsetAmount = isPositiveDecimal(amount);

  if (standingExists || !hasOffsetAmount) {
    return {
      step: {
        key: 'vat_offset',
        status: 'ready',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: pendingId ? 1 : 0,
        pendingProposalIds: pendingId ? [pendingId] : [],
        blockerCode: null,
        details: standingExists
          ? 'VAT offset voucher already stands for this period.'
          : 'No input/output VAT balance available to offset.',
      },
      applicable: true,
      period: markPeriod,
      filed,
      standingExists,
      pendingProposalId: pendingId,
      amount: '0',
    };
  }

  let status: CloseAutopilotStep['status'] = 'action_needed';
  let blockerCode: string | null = null;
  if (pendingId) {
    status = 'draft_prepared';
  } else if (periodLocked) {
    status = 'blocked';
    blockerCode = 'PERIOD_LOCKED';
  } else if (!filed) {
    status = 'blocked';
    blockerCode = 'VAT_OFFSET_NOT_FILED';
  }

  return {
    step: {
      key: 'vat_offset',
      status,
      count: 1,
      totalAmount: amount,
      currency,
      accountCodes,
      eligibleForDraft: isOver && !periodLocked && filed && !pendingId,
      alreadyPreparedCount: pendingId ? 1 : 0,
      pendingProposalIds: pendingId ? [pendingId] : [],
      blockerCode,
      details: pendingId
        ? 'VAT offset draft proposal is waiting for human R3 approval.'
        : !filed
          ? 'Mark the VAT return as filed before preparing the VAT offset proposal.'
          : 'Eligible for unposted VAT offset draft proposal.',
    },
    applicable: true,
    period: markPeriod,
    filed,
    standingExists,
    pendingProposalId: pendingId,
    amount,
  };
}

async function readCitProposalStep(
  ctx: QueryContext,
  entity: string,
  month: string,
  entityKind: string,
  fyEndMonth: number,
  isOver: boolean,
  periodLocked: boolean,
  yearClosed: boolean,
  stockClosePending: boolean,
  regime: AccountingRegime,
  currency: string,
): Promise<{
  step: CloseAutopilotStep;
  applicable: boolean;
  year: number;
  standingExists: boolean;
  pendingProposalId: string | null;
  toBook: string;
  blockedReason: string | null;
}> {
  const accountCodes = accountCodesForCloseStep(regime, 'cit_proposal');
  const year = Number(month.slice(0, 4));
  const isDecember = month.endsWith('-12');
  const vnCalendarCompany =
    !isInternationalRegime(regime) &&
    entityKind !== 'household' &&
    isDecember &&
    fyEndMonth === 12 &&
    year >= CIT_RATE_FIRST_YEAR;

  if (!vnCalendarCompany) {
    return {
      step: {
        key: 'cit_proposal',
        status: 'not_applicable',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: 0,
        pendingProposalIds: [],
        blockerCode: null,
        details: isInternationalRegime(regime)
          ? 'Annual VN CIT accrual proposal applies only to VN calendar-year companies.'
          : !isDecember
            ? 'Annual CIT accrual proposal runs in December only.'
            : entityKind === 'household'
              ? 'Household entities do not record CIT accruals.'
              : 'Entity fiscal year does not match calendar-year CIT worksheet.',
      },
      applicable: false,
      year,
      standingExists: false,
      pendingProposalId: null,
      toBook: '0',
      blockedReason: null,
    };
  }

  const standing = await standingCitEntries(ctx, entity, year);
  const pendingId = await pendingCitProposal(ctx, entity, year);
  if (standing.length > 0) {
    return {
      step: {
        key: 'cit_proposal',
        status: 'ready',
        count: 0,
        totalAmount: '0',
        currency,
        accountCodes,
        eligibleForDraft: false,
        alreadyPreparedCount: pendingId ? 1 : 0,
        pendingProposalIds: pendingId ? [pendingId] : [],
        blockerCode: null,
        details: 'Year-end CIT accrual voucher already stands.',
      },
      applicable: true,
      year,
      standingExists: true,
      pendingProposalId: pendingId,
      toBook: '0',
      blockedReason: null,
    };
  }

  let toBook = '0';
  let blockedReason: string | null = null;
  if (isOver && !yearClosed) {
    try {
      const estimate = await financeCitEstimate(ctx, { quarter: `${year}-Q4`, legalEntityId: entity });
      toBook = normalizeCloseDecimal(estimate.toBook);
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        blockedReason = error.code;
      } else {
        throw error;
      }
    }
  } else if (yearClosed) {
    blockedReason = 'CIT_YEAR_CLOSED';
  } else {
    blockedReason = 'CIT_YEAR_NOT_ENDED';
  }

  const hasAmount = isPositiveDecimal(toBook);
  let status: CloseAutopilotStep['status'] = 'ready';
  if (pendingId) status = 'draft_prepared';
  else if (yearClosed) status = 'blocked';
  else if (periodLocked && hasAmount) status = 'blocked';
  else if (stockClosePending && hasAmount) status = 'blocked';
  else if (hasAmount) status = 'action_needed';
  else if (blockedReason && blockedReason !== 'CIT_YEAR_NOT_ENDED') status = 'not_applicable';

  const blockerCode = yearClosed
    ? 'CIT_YEAR_CLOSED'
    : periodLocked && hasAmount
      ? 'PERIOD_LOCKED'
      : !pendingId && stockClosePending && hasAmount
        ? 'STOCK_CLOSE_OPEN'
        : null;

  return {
    step: {
      key: 'cit_proposal',
      status,
      count: hasAmount || pendingId ? 1 : 0,
      totalAmount: toBook,
      currency,
      accountCodes,
      eligibleForDraft:
        isOver &&
        !periodLocked &&
        !yearClosed &&
        !stockClosePending &&
        hasAmount &&
        !pendingId &&
        !blockedReason,
      alreadyPreparedCount: pendingId ? 1 : 0,
      pendingProposalIds: pendingId ? [pendingId] : [],
      blockerCode,
      details: pendingId
        ? 'Year-end CIT accrual draft proposal is awaiting human R3 approval.'
        : stockClosePending && hasAmount
          ? 'Run the stock close to post COGS (632) before preparing the year-end CIT accrual proposal.'
          : hasAmount
            ? 'Eligible for unposted year-end CIT accrual draft proposal.'
            : blockedReason === 'CIT_YEAR_NOT_ENDED'
              ? 'Year has not ended yet; CIT proposal unlocks after 31 December.'
              : 'No additional CIT accrual required.',
    },
    applicable: true,
    year,
    standingExists: false,
    pendingProposalId: pendingId,
    toBook,
    blockedReason,
  };
}

// Reads pending/approved finance.% proposals in the month. Supports both voucher payload.total and
// purchase/sales invoice payload.invoice.total; includes converted foreign purchase invoices (invoice.foreign
// object present, matching resolveProposalConfidenceCurrency) and excludes unconverted foreign invoices.
async function readPendingProposalsStep(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  regime: AccountingRegime,
  currency: string,
): Promise<CloseAutopilotStep> {
  const { rows: aggRows } = await sql<{ n: string; total: string }>`
    SELECT
      pg_catalog.count(*)::text AS n,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN (p.payload->>'total') ~ ${DECIMAL_RE}
            AND UPPER(pg_catalog.btrim(COALESCE(p.payload->>'currency', ${currency}))) = ${currency}
          THEN (p.payload->>'total')::numeric
          WHEN (p.payload #>> '{invoice,total}') ~ ${DECIMAL_RE}
            AND (
              (p.kind = ${PURCHASE_KIND} AND pg_catalog.jsonb_typeof(p.payload #> '{invoice,foreign}') = 'object')
              OR UPPER(pg_catalog.btrim(COALESCE(p.payload #>> '{invoice,currency}', ${currency}))) = ${currency}
            )
          THEN (p.payload #>> '{invoice,total}')::numeric
          ELSE 0
        END
      ), 0)::text AS total
    FROM ludy_kernel.proposal p
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
        CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
        pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
      ) AS dated
    ) d
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${entity}::uuid
      AND p.status IN ('pending', 'approved')
      AND p.command LIKE 'finance.%'
      AND d.dated >= ${bounds.from}
      AND d.dated < ${bounds.next}`.execute(ctx.trx);

  const count = Number(aggRows[0]?.n ?? 0);
  const totalAmount = normalizeCloseDecimal(aggRows[0]?.total);
  const ids =
    count === 0
      ? []
      : (
          await sql<{ id: string }>`
            SELECT p.id
            FROM ludy_kernel.proposal p
            CROSS JOIN LATERAL (
              SELECT COALESCE(
                CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
                CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
                pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
              ) AS dated
            ) d
            WHERE p.org_id = ${ctx.orgId}::uuid
              AND p.legal_entity_id = ${entity}::uuid
              AND p.status IN ('pending', 'approved')
              AND p.command LIKE 'finance.%'
              AND d.dated >= ${bounds.from}
              AND d.dated < ${bounds.next}
            ORDER BY p.created_at DESC, p.id ASC
            LIMIT ${CLOSE_AUTOPILOT_PENDING_IDS_MAX}::int`.execute(ctx.trx)
        ).rows.map((r) => r.id);

  return {
    key: 'accrual_proposals',
    status: count > 0 ? 'draft_prepared' : 'ready',
    count,
    totalAmount,
    currency,
    accountCodes: accountCodesForCloseStep(regime, 'accrual_proposals'),
    eligibleForDraft: false,
    alreadyPreparedCount: count,
    pendingProposalIds: ids,
    blockerCode: null,
    details:
      count > 0
        ? 'Pending finance draft proposals in this month require human R3 approval.'
        : 'No pending finance proposals dated in this month.',
  };
}

async function readOpenStaffAdvancesCount(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  regime: AccountingRegime,
): Promise<number> {
  const advanceAccount = accountFor(regime, 'employee_advances');
  const kept = sql`coalesce(dp.duplicate_of, l.party_id)`;
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM (
      SELECT ${kept} AS party_id, pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)}
        AND j.entry_date <= ${bounds.last}::date
      GROUP BY ${kept}
    ) g
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = g.party_id
    WHERE g.party_id IS NOT NULL AND g.balance > 0`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

async function fetchProposalTotalsByIds(
  ctx: QueryContext,
  entity: string,
  proposalIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (proposalIds.length === 0) return out;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', sql<string | null>`payload->>'total'`.as('total')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('id', 'in', [...proposalIds])
    .execute();
  for (const row of rows) {
    out.set(row.id, normalizeCloseDecimal(row.total));
  }
  return out;
}

async function countDistinctPendingProposals(
  ctx: QueryContext,
  entity: string,
  bounds: MonthBounds,
  extraIds: readonly string[],
): Promise<number> {
  const uniqueExtra = [...new Set(extraIds)];
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(DISTINCT p.id)::text AS n
    FROM ludy_kernel.proposal p
    CROSS JOIN LATERAL (
      SELECT COALESCE(
        CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
        CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
        pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
      ) AS dated
    ) d
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${entity}::uuid
      AND p.status IN ('pending', 'approved')
      AND (
        (p.command LIKE 'finance.%' AND d.dated >= ${bounds.from} AND d.dated < ${bounds.next})
        OR (p.command = ${DEPRECIATION_COMMAND} AND p.payload->>'depreciationMonth' = ${bounds.month})
        OR (${uniqueExtra.length > 0}::boolean AND p.id = ANY(${uniqueExtra}::uuid[]))
      )`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// Sequential queries on ctx.trx match month-close.ts and avoid queueing concurrent commands on one pg.Client.
async function computeAutopilotState(
  ctx: QueryContext,
  input: { month: string; legalEntityId?: string | undefined; limit?: number; offset?: number; packVersion?: string },
  overheadHook: OverheadAllocationHook = defaultOverheadAllocationHook,
): Promise<InternalAutopilotState> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const bounds = monthBounds(input.month);
  const today = await databaseToday(ctx.trx);
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  const currency = await orgBookCurrency(ctx);
  const filingPeriod = await readFilingPeriod(ctx);
  const books = await effectiveBooksRegime(ctx, legalEntityId, bounds.last);
  const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();

  const regime = books.regime;
  const entityKind = entityRow?.kind ?? 'company';
  const periodLocked = lockCovers(lockedThrough, bounds);
  const nextLockMonth = lockedThrough ? shiftMonth(monthOf(lockedThrough), 1) : null;
  const earlierPeriodOpen = nextLockMonth !== null && !periodLocked && bounds.month > nextLockMonth;
  const isOver = monthOver(bounds, today);
  const fiscalYear = fiscalYearOfDate(bounds.last, fyEndMonth);
  const yearClosed = await isClosed(ctx, fiscalYear, legalEntityId, fyEndMonth);
  const cashUpTo = bounds.last < today ? bounds.last : today;

  const bankStep = await readBankStep(ctx, legalEntityId, bounds, regime, currency);
  const uncategorizedStep = await readUncategorizedBillsStep(ctx, legalEntityId, bounds, regime, currency);
  const missingInvoicesStep = await readMissingInvoicesStep(ctx, legalEntityId, bounds.month, filingPeriod, regime, currency);
  const overheadSnapshot = await overheadHook(ctx, { legalEntityId, month: bounds.month, regime, currency });
  const depreciationState = await readDepreciationStep(ctx, legalEntityId, bounds, isOver, periodLocked, regime, currency);
  const recurringState = await readRecurringExpensesStep(ctx, legalEntityId, bounds.month, periodLocked, regime, currency);
  const vatOffsetState = await readVatOffsetStep(ctx, legalEntityId, bounds.month, filingPeriod, isOver, periodLocked, regime, currency);
  const stockOpen = await stockCloseOpen(ctx, legalEntityId, bounds, today);
  const stockClosePending = stockOpen === true;
  const citState = await readCitProposalStep(ctx, legalEntityId, bounds.month, entityKind, fyEndMonth, isOver, periodLocked, yearClosed, stockClosePending, regime, currency);
  const accrualsStep = await readPendingProposalsStep(ctx, legalEntityId, bounds, regime, currency);
  const cashNets = await dailyCashNets(ctx, legalEntityId, { prefix: accountFor(regime, 'cash_on_hand'), upTo: cashUpTo });
  const openAdvances = await readOpenStaffAdvancesCount(ctx, legalEntityId, bounds, regime);
  const openingDep = await openingDepreciationFor(ctx, legalEntityId);
  const marketplaceOpenCount = isOver ? await openMarketplace(ctx, legalEntityId, bounds) : 0;
  const vatReturnPending =
    isOver && vatOffsetState.applicable && vatOffsetState.period !== null
      ? await vatMarkOpen(ctx, legalEntityId, vatOffsetState.period)
      : false;

  const overheadStep: CloseAutopilotStep = {
    key: 'pending_overhead_allocation',
    status: overheadSnapshot.pendingProposalIds.length > 0
      ? 'draft_prepared'
      : overheadSnapshot.count > 0
        ? 'action_needed'
        : 'ready',
    count: overheadSnapshot.count,
    totalAmount: normalizeCloseDecimal(overheadSnapshot.totalAmount),
    currency,
    accountCodes: accountCodesForCloseStep(regime, 'pending_overhead_allocation'),
    eligibleForDraft: false,
    alreadyPreparedCount: overheadSnapshot.pendingProposalIds.length > 0 ? overheadSnapshot.count : 0,
    pendingProposalIds: overheadSnapshot.pendingProposalIds.slice(0, CLOSE_AUTOPILOT_PENDING_IDS_MAX),
    blockerCode: null,
    details:
      overheadSnapshot.details ??
      (overheadSnapshot.count > 0
        ? 'Pending overhead allocation items detected.'
        : 'No pending overhead allocation items.'),
  };

  const negCashCount = negativeCashDays(cashNets, bounds.from, cashUpTo).length;
  const openingDepCount = openingDep?.open ?? 0;
  const marketplacePending = marketplaceOpenCount > 0;
  const bankBalanceMismatch = bankStep.blockerCode === 'BANK_BALANCE_MISMATCH';
  const blockerCount =
    (periodLocked ? 1 : 0) +
    (yearClosed ? 1 : 0) +
    (earlierPeriodOpen ? 1 : 0) +
    (stockClosePending ? 1 : 0) +
    (marketplacePending ? 1 : 0) +
    (bankBalanceMismatch ? 1 : 0) +
    (vatReturnPending ? 1 : 0) +
    (negCashCount > 0 ? 1 : 0) +
    (openAdvances > 0 ? 1 : 0) +
    (openingDepCount > 0 ? 1 : 0);

  const lockBlockerCode = periodLocked
    ? 'PERIOD_LOCKED'
    : yearClosed
      ? 'PERIOD_CLOSED'
      : earlierPeriodOpen
        ? 'EARLIER_PERIOD_OPEN'
        : !isOver
          ? 'PERIOD_NOT_ENDED'
          : stockClosePending
            ? 'STOCK_CLOSE_OPEN'
            : marketplacePending
              ? 'MARKETPLACE_SETTLEMENT_OPEN'
              : bankBalanceMismatch
                ? 'BANK_BALANCE_MISMATCH'
                : vatReturnPending
                  ? 'VAT_RETURN_NOT_FILED'
                  : negCashCount > 0
                    ? 'NEGATIVE_CASH_BALANCE'
                    : openAdvances > 0
                      ? 'OPEN_STAFF_ADVANCES'
                      : openingDepCount > 0
                        ? 'OPENING_DEPRECIATION_MISMATCH'
                        : null;

  const lockStep: CloseAutopilotStep = {
    key: 'lock_blockers',
    status:
      periodLocked ||
      yearClosed ||
      earlierPeriodOpen ||
      stockClosePending ||
      marketplacePending ||
      bankBalanceMismatch ||
      vatReturnPending ||
      negCashCount > 0
        ? 'blocked'
        : openAdvances > 0 || openingDepCount > 0
          ? 'action_needed'
          : 'ready',
    count: blockerCount,
    totalAmount: '0',
    currency,
    accountCodes: accountCodesForCloseStep(regime, 'lock_blockers'),
    eligibleForDraft: false,
    alreadyPreparedCount: 0,
    pendingProposalIds: [],
    blockerCode: lockBlockerCode,
    details: periodLocked
      ? 'Period is already locked.'
      : yearClosed
        ? 'Fiscal year is already closed.'
        : earlierPeriodOpen
          ? `Earlier period ${nextLockMonth ? MONTH_LABEL(nextLockMonth) : ''} must be locked first.`
          : stockClosePending
            ? 'Run the stock close for this month before locking the period.'
            : marketplacePending
              ? 'Post pending marketplace settlements and payouts before locking the period.'
              : bankBalanceMismatch
                ? 'Reconcile bank ledger vs statement balance mismatches before locking.'
                : vatReturnPending
                  ? 'Mark the VAT return as filed for this period before locking.'
                  : blockerCount > 0
                    ? 'Resolve cash, advance, or opening depreciation blockers before locking.'
                    : !isOver
                      ? 'Month has not ended yet.'
                      : 'No period lock blockers detected.',
  };

  const extraPendingIds = [
    ...overheadSnapshot.pendingProposalIds,
    ...(depreciationState.pendingProposalId ? [depreciationState.pendingProposalId] : []),
    ...recurringState.pendingProposals.map((p) => p.proposalId),
    ...(vatOffsetState.pendingProposalId ? [vatOffsetState.pendingProposalId] : []),
    ...(citState.pendingProposalId ? [citState.pendingProposalId] : []),
  ];
  const distinctPendingProposalCount = await countDistinctPendingProposals(
    ctx,
    legalEntityId,
    bounds,
    extraPendingIds,
  );

  const canPrepare = await mayPrepareAutopilot(ctx, legalEntityId);

  const preview = buildCloseAutopilotPreview({
    month: bounds.month,
    legalEntityId,
    regime,
    currency,
    periodLocked,
    yearClosed,
    lockedThrough,
    monthOver: isOver,
    canPrepare,
    distinctPendingProposalCount,
    packVersion: input.packVersion ?? CLOSE_AUTOPILOT_PACK_VERSION,
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
    stepsByKey: {
      bank_reconciliation: bankStep,
      uncategorized_expenses: uncategorizedStep,
      missing_invoices: missingInvoicesStep,
      pending_overhead_allocation: overheadStep,
      depreciation_allocation: depreciationState.step,
      recurring_expenses: recurringState.step,
      vat_offset: vatOffsetState.step,
      cit_proposal: citState.step,
      accrual_proposals: accrualsStep,
      lock_blockers: lockStep,
    },
  });

  return {
    regime,
    preview: zFinanceCloseAutopilotPreviewResult.parse(preview),
    depreciation: {
      unpostedCount: depreciationState.unpostedCount,
      estimatedTotal: depreciationState.estimatedTotal,
      pendingProposalId: depreciationState.pendingProposalId,
    },
    recurring: {
      totalActive: recurringState.totalActive,
      dueCount: recurringState.dueCount,
      generatableCount: recurringState.generatableCount,
      dueTotal: recurringState.dueTotal,
      pendingProposals: recurringState.pendingProposals,
    },
    vatOffset: {
      applicable: vatOffsetState.applicable,
      period: vatOffsetState.period,
      filed: vatOffsetState.filed,
      standingExists: vatOffsetState.standingExists,
      pendingProposalId: vatOffsetState.pendingProposalId,
      amount: vatOffsetState.amount,
    },
    cit: {
      applicable: citState.applicable,
      year: citState.year,
      standingExists: citState.standingExists,
      pendingProposalId: citState.pendingProposalId,
      toBook: citState.toBook,
      blockedReason: citState.blockedReason,
    },
    stockClosePending,
  };
}

export async function runCloseAutopilotPreview(
  ctx: QueryContext,
  input: FinanceCloseAutopilotPreviewInput,
  overheadHook: OverheadAllocationHook = defaultOverheadAllocationHook,
): Promise<FinanceCloseAutopilotPreviewResult> {
  const state = await computeAutopilotState(ctx, input, overheadHook);
  return state.preview;
}

async function runWithSavepoint<T>(
  ctx: CommandContext,
  savepoint: string,
  fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
  await sql`SAVEPOINT ${sql.raw(savepoint)}`.execute(ctx.trx);
  try {
    const value = await fn();
    await sql`RELEASE SAVEPOINT ${sql.raw(savepoint)}`.execute(ctx.trx);
    return { ok: true, value };
  } catch (error: unknown) {
    await sql`ROLLBACK TO SAVEPOINT ${sql.raw(savepoint)}`.execute(ctx.trx);
    await sql`RELEASE SAVEPOINT ${sql.raw(savepoint)}`.execute(ctx.trx);
    if (error instanceof DomainError) {
      return { ok: false, code: error.code, message: error.message.slice(0, 300) };
    }
    return { ok: false, code: 'INTERNAL', message: 'Failed to prepare draft proposal for this step.' };
  }
}

async function hasPendingProfitAffectingProposals(
  ctx: QueryContext,
  legalEntityId: string,
  year: number,
): Promise<boolean> {
  const from = `${year}-01-01`;
  const next = `${year + 1}-01-01`;
  const { rows } = await sql<{ pending: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal p
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          CASE WHEN p.payload->>'date' ~ ${DATE_RE} THEN p.payload->>'date' END,
          CASE WHEN p.payload #>> '{invoice,issueDate}' ~ ${DATE_RE} THEN p.payload #>> '{invoice,issueDate}' END,
          pg_catalog.to_char(p.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
        ) AS dated
      ) d
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.status IN ('pending', 'approved')
        AND p.command LIKE 'finance.%'
        AND p.command NOT IN (${'finance.period.lock'}, ${'finance.vat.return_mark'})
        AND NOT (
          p.command = ${JOURNAL_VOUCHER_COMMAND}
          AND pg_catalog.strpos(COALESCE(p.payload->>'description', ''), ${`[cit:${year}]`}) > 0
        )
        AND d.dated >= ${from}
        AND d.dated < ${next}
    ) AS pending`.execute(ctx.trx);
  return rows[0]?.pending === true;
}

export async function runCloseAutopilotPrepare(
  ctx: CommandContext,
  input: FinanceCloseAutopilotPrepareInput,
  overheadHook: OverheadAllocationHook = defaultOverheadAllocationHook,
): Promise<FinanceCloseAutopilotPrepareResult> {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated user actors can run Auto-Close Autopilot prepare.');
  }
  const packVersion = input.packVersion ?? CLOSE_AUTOPILOT_PACK_VERSION;
  if (packVersion !== CLOSE_AUTOPILOT_PACK_VERSION) {
    throw new DomainError(
      'UNSUPPORTED_PACK_VERSION',
      422,
      `Unsupported close autopilot pack version: ${packVersion}. Expected ${CLOSE_AUTOPILOT_PACK_VERSION}.`,
    );
  }

  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  ctx.permissionEntity(legalEntityId);

  const bounds = monthBounds(input.month);
  // Serialize concurrent autopilot runs per (org, entity, month, version) for strict idempotency.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`${ctx.orgId}:${closeAutopilotPackKey(legalEntityId, input.month, packVersion)}`}, 0))`.execute(
    ctx.trx,
  );

  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  if (lockCovers(lockedThrough, bounds)) {
    throw new DomainError(
      'PERIOD_LOCKED',
      409,
      `Period ${MONTH_LABEL(input.month)} is locked through ${lockedThrough ? dateLabel(lockedThrough) : ''}; unlock it before preparing close drafts.`,
      { month: input.month, lockedThrough },
    );
  }
  const fiscalYear = fiscalYearOfDate(bounds.last, fyEndMonth);
  if (await isClosed(ctx, fiscalYear, legalEntityId, fyEndMonth)) {
    throw new DomainError(
      'PERIOD_CLOSED',
      409,
      `Fiscal year ${fiscalYear} is already closed; reverse the closing entry before preparing close drafts for ${MONTH_LABEL(input.month)}.`,
      { month: input.month, fiscalYear },
    );
  }

  const state = await computeAutopilotState(
    ctx,
    { month: input.month, legalEntityId, packVersion },
    overheadHook,
  );

  const allow = input.includeSteps ? new Set<CloseAutopilotStepKey>(input.includeSteps) : null;
  const shouldRun = (key: CloseAutopilotStepKey) => allow === null || allow.has(key);

  const created: CloseAutopilotPreparedItem[] = [];
  const reused: CloseAutopilotPreparedItem[] = [];
  const skipped: CloseAutopilotSkippedItem[] = [];
  const failed: CloseAutopilotFailedItem[] = [];

  for (const manualKey of [
    'bank_reconciliation',
    'uncategorized_expenses',
    'missing_invoices',
    'pending_overhead_allocation',
    'accrual_proposals',
    'lock_blockers',
  ] as const) {
    skipped.push({
      stepKey: manualKey,
      reason: shouldRun(manualKey) ? 'manual_review_required' : 'excluded_by_request',
      proposalId: null,
    });
  }

  const reusedLookupIds = [
    ...(state.depreciation.pendingProposalId ? [state.depreciation.pendingProposalId] : []),
    ...(state.vatOffset.pendingProposalId ? [state.vatOffset.pendingProposalId] : []),
    ...(state.cit.pendingProposalId ? [state.cit.pendingProposalId] : []),
  ];
  const storedReusedTotals = await fetchProposalTotalsByIds(ctx, legalEntityId, reusedLookupIds);

  // 1) Depreciation & prepaid allocation draft proposal (R3 human approval required).
  if (!shouldRun('depreciation_allocation')) {
    skipped.push({ stepKey: 'depreciation_allocation', reason: 'excluded_by_request', proposalId: null });
  } else if (state.depreciation.pendingProposalId) {
    reused.push({
      stepKey: 'depreciation_allocation',
      proposalId: state.depreciation.pendingProposalId,
      command: DEPRECIATION_COMMAND,
      kind: 'proposal',
      amount:
        storedReusedTotals.get(state.depreciation.pendingProposalId) ??
        state.depreciation.estimatedTotal,
      reused: true,
    });
    skipped.push({
      stepKey: 'depreciation_allocation',
      reason: 'already_prepared',
      proposalId: state.depreciation.pendingProposalId,
    });
  } else if (state.depreciation.unpostedCount === 0) {
    skipped.push({ stepKey: 'depreciation_allocation', reason: 'empty', proposalId: null });
  } else if (!state.preview.monthOver) {
    skipped.push({ stepKey: 'depreciation_allocation', reason: 'period_not_ended', proposalId: null });
  } else {
    const res = await runWithSavepoint(ctx, 'sp_autopilot_dep', () =>
      ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: DEPRECIATION_COMMAND,
        input: { month: input.month, legalEntityId },
      }),
    );
    if (res.ok) {
      created.push({
        stepKey: 'depreciation_allocation',
        proposalId: res.value.proposalId,
        command: DEPRECIATION_COMMAND,
        kind: 'proposal',
        amount: state.depreciation.estimatedTotal,
        reused: false,
      });
    } else {
      failed.push({ stepKey: 'depreciation_allocation', code: res.code, message: res.message });
    }
  }

  // 2) Recurring expense voucher drafts (reuses existing idempotent generator, distinguishes pending vs executed).
  if (!shouldRun('recurring_expenses')) {
    skipped.push({ stepKey: 'recurring_expenses', reason: 'excluded_by_request', proposalId: null });
  } else if (state.recurring.totalActive === 0) {
    skipped.push({ stepKey: 'recurring_expenses', reason: 'not_applicable', proposalId: null });
  } else if (state.recurring.generatableCount === 0) {
    for (const pending of state.recurring.pendingProposals) {
      reused.push({
        stepKey: 'recurring_expenses',
        proposalId: pending.proposalId,
        command: 'finance.voucher.record',
        kind: 'proposal',
        amount: pending.amount,
        reused: true,
      });
    }
    skipped.push({
      stepKey: 'recurring_expenses',
      reason: 'already_prepared',
      proposalId: state.recurring.pendingProposals[0]?.proposalId ?? null,
    });
  } else {
    const pendingIdSet = new Set(state.recurring.pendingProposals.map((p) => p.proposalId));
    const pendingAmountById = new Map(state.recurring.pendingProposals.map((p) => [p.proposalId, p.amount]));
    const res = await runWithSavepoint(ctx, 'sp_autopilot_rec', () =>
      ctx.run<FinanceRecurringExpenseGenerateDraftsResult>('finance.recurring_expense.generate_drafts', {
        month: input.month,
        legalEntityId,
      }),
    );
    if (res.ok) {
      const createdIds = res.value.created.map((item) => item.proposalId);
      const createdAmounts = await fetchProposalTotalsByIds(ctx, legalEntityId, createdIds);
      for (const item of res.value.created) {
        created.push({
          stepKey: 'recurring_expenses',
          proposalId: item.proposalId,
          command: 'finance.voucher.record',
          kind: 'proposal',
          amount: createdAmounts.get(item.proposalId) ?? '0',
          reused: false,
        });
      }
      for (const item of res.value.skipped) {
        // Only treat still-pending proposals as reused drafts; already-executed vouchers are posted history.
        if (item.proposalId && pendingIdSet.has(item.proposalId)) {
          reused.push({
            stepKey: 'recurring_expenses',
            proposalId: item.proposalId,
            command: 'finance.voucher.record',
            kind: 'proposal',
            amount: pendingAmountById.get(item.proposalId) ?? '0',
            reused: true,
          });
        }
      }
      for (const item of res.value.failed) {
        failed.push({
          stepKey: 'recurring_expenses',
          code: item.code,
          message: item.message.slice(0, 300),
        });
      }
    } else {
      failed.push({ stepKey: 'recurring_expenses', code: res.code, message: res.message });
    }
  }

  // 3) VAT offset proposal (VN regimes only, requires filed VAT return).
  if (!shouldRun('vat_offset')) {
    skipped.push({ stepKey: 'vat_offset', reason: 'excluded_by_request', proposalId: null });
  } else if (!state.vatOffset.applicable || !state.vatOffset.period) {
    skipped.push({ stepKey: 'vat_offset', reason: 'not_applicable', proposalId: null });
  } else if (state.vatOffset.pendingProposalId) {
    reused.push({
      stepKey: 'vat_offset',
      proposalId: state.vatOffset.pendingProposalId,
      command: JOURNAL_VOUCHER_COMMAND,
      kind: 'proposal',
      amount:
        storedReusedTotals.get(state.vatOffset.pendingProposalId) ??
        state.vatOffset.amount,
      reused: true,
    });
    skipped.push({
      stepKey: 'vat_offset',
      reason: 'already_prepared',
      proposalId: state.vatOffset.pendingProposalId,
    });
  } else if (state.vatOffset.standingExists || !isPositiveDecimal(state.vatOffset.amount)) {
    skipped.push({ stepKey: 'vat_offset', reason: 'empty', proposalId: null });
  } else if (!state.preview.monthOver) {
    skipped.push({ stepKey: 'vat_offset', reason: 'period_not_ended', proposalId: null });
  } else if (!state.vatOffset.filed) {
    skipped.push({
      stepKey: 'vat_offset',
      reason: 'prerequisite_missing',
      proposalId: null,
      code: 'VAT_OFFSET_NOT_FILED',
    });
  } else {
    const res = await runWithSavepoint(ctx, 'sp_autopilot_vat', () =>
      ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: JOURNAL_VOUCHER_COMMAND,
        input: { vatOffset: { period: state.vatOffset.period, legalEntityId } },
      }),
    );
    if (res.ok) {
      created.push({
        stepKey: 'vat_offset',
        proposalId: res.value.proposalId,
        command: JOURNAL_VOUCHER_COMMAND,
        kind: 'proposal',
        amount: state.vatOffset.amount,
        reused: false,
      });
    } else {
      failed.push({ stepKey: 'vat_offset', code: res.code, message: res.message });
    }
  }

  // 4) Annual CIT accrual proposal (December, VN calendar-year companies only).
  if (!shouldRun('cit_proposal')) {
    skipped.push({ stepKey: 'cit_proposal', reason: 'excluded_by_request', proposalId: null });
  } else if (!state.cit.applicable) {
    skipped.push({ stepKey: 'cit_proposal', reason: 'not_applicable', proposalId: null });
  } else if (state.cit.pendingProposalId) {
    reused.push({
      stepKey: 'cit_proposal',
      proposalId: state.cit.pendingProposalId,
      command: JOURNAL_VOUCHER_COMMAND,
      kind: 'proposal',
      amount:
        storedReusedTotals.get(state.cit.pendingProposalId) ??
        state.cit.toBook,
      reused: true,
    });
    skipped.push({
      stepKey: 'cit_proposal',
      reason: 'already_prepared',
      proposalId: state.cit.pendingProposalId,
    });
  } else if (state.cit.standingExists || (!isPositiveDecimal(state.cit.toBook) && !state.cit.blockedReason)) {
    skipped.push({ stepKey: 'cit_proposal', reason: 'empty', proposalId: null });
  } else if (state.cit.blockedReason === 'CIT_YEAR_NOT_ENDED') {
    skipped.push({ stepKey: 'cit_proposal', reason: 'period_not_ended', proposalId: null });
  } else if (state.cit.blockedReason) {
    skipped.push({
      stepKey: 'cit_proposal',
      reason: 'prerequisite_missing',
      proposalId: null,
      code: state.cit.blockedReason,
    });
  } else if (state.stockClosePending) {
    // Defer CIT draft until stock close posts COGS (632), avoiding CIT_STALE or under-costed tax accrual.
    skipped.push({
      stepKey: 'cit_proposal',
      reason: 'prerequisite_missing',
      proposalId: null,
      code: 'STOCK_CLOSE_OPEN',
    });
  } else if (
    created.length > 0 ||
    reused.length > 0 ||
    (await hasPendingProfitAffectingProposals(ctx, legalEntityId, state.cit.year))
  ) {
    // Defer CIT draft until profit-affecting proposals are posted or rejected to avoid CIT_STALE on approval.
    skipped.push({
      stepKey: 'cit_proposal',
      reason: 'prerequisite_missing',
      proposalId: null,
      code: 'PROFIT_AFFECTING_PROPOSALS_PENDING',
    });
  } else {
    const res = await runWithSavepoint(ctx, 'sp_autopilot_cit', () =>
      ctx.run<{ proposalId: string }>('kernel.proposal.request', {
        command: JOURNAL_VOUCHER_COMMAND,
        input: { cit: { year: state.cit.year, legalEntityId } },
      }),
    );
    if (res.ok) {
      created.push({
        stepKey: 'cit_proposal',
        proposalId: res.value.proposalId,
        command: JOURNAL_VOUCHER_COMMAND,
        kind: 'proposal',
        amount: state.cit.toBook,
        reused: false,
      });
    } else {
      failed.push({ stepKey: 'cit_proposal', code: res.code, message: res.message });
    }
  }

  const updatedPreview =
    created.length > 0
      ? await runCloseAutopilotPreview(ctx, { month: input.month, legalEntityId, limit: 50, offset: 0 }, overheadHook)
      : state.preview;

  ctx.audit({
    legal_entity_id: legalEntityId,
    month: input.month,
    pack_version: packVersion,
    pack_key: closeAutopilotPackKey(legalEntityId, input.month, packVersion),
    regime: state.regime,
    created_count: created.length,
    reused_count: reused.length,
    skipped_count: skipped.length,
    failed_count: failed.length,
    posted_entries_created: 0,
  });

  return zFinanceCloseAutopilotPrepareResult.parse({
    packVersion,
    packKey: closeAutopilotPackKey(legalEntityId, input.month, packVersion),
    month: input.month,
    legalEntityId,
    regime: state.preview.regime,
    currency: state.preview.currency,
    postedEntriesCreated: 0,
    requiresHumanApproval: true,
    created,
    reused,
    skipped,
    failed,
    preview: updatedPreview,
  });
}

export const financeCloseAutopilotPreviewCommand = defineCommand({
  name: 'finance.close.autopilot_preview',
  input: zFinanceCloseAutopilotPreviewInput,
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: (ctx, input): Promise<FinanceCloseAutopilotPreviewResult> =>
    runCloseAutopilotPreview(ctx, input),
});

export const financeCloseAutopilotPrepareCommand = defineCommand({
  name: 'finance.close.autopilot_prepare',
  input: zFinanceCloseAutopilotPrepareInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PREPARERS,
  permission: 'finance.vat.file',
  permissionScope: 'legal_entity',
  handler: (ctx, input): Promise<FinanceCloseAutopilotPrepareResult> =>
    runCloseAutopilotPrepare(ctx, input),
});

export const closeAutopilotCommands = [
  financeCloseAutopilotPreviewCommand,
  financeCloseAutopilotPrepareCommand,
];
